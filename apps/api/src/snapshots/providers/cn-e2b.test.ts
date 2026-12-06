import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../../config';
import { getSandboxProvider } from './index';
import {
  CN_E2B_GEN2_READY_CMD,
  CN_E2B_GEN2_START_CMD,
  CnE2bSnapshotAdapter,
} from './cn-e2b';
import type { AliyunSandboxOpenApiClient } from './cn-e2b-aliyun-openapi';

describe('cnE2bProvider snapshot adapter', () => {
  test('registers cn-e2b in getSandboxProvider()', () => {
    const registered = getSandboxProvider('cn-e2b');
    expect(registered.id).toBe('cn-e2b');
  });

  test('adopts active prebuilt CN_SANDBOX_TEMPLATE for shared builds without ACR build', async () => {
    const prevKey = config.CN_SANDBOX_API_KEY;
    const prevTpl = config.CN_SANDBOX_TEMPLATE;
    (config as { CN_SANDBOX_API_KEY: string }).CN_SANDBOX_API_KEY = 'e2b_key';
    (config as { CN_SANDBOX_TEMPLATE: string }).CN_SANDBOX_TEMPLATE = 'prebuilt-tpl-id';
    try {
      const adapter = new CnE2bSnapshotAdapter({
        openApiClient: {
          isConfigured: () => false,
          getTemplate: async (id: string) =>
            id === 'prebuilt-tpl-id'
              ? { templateId: 'prebuilt-tpl-id', name: 'prebuilt-tpl', status: 'ready' }
              : null,
        } as unknown as AliyunSandboxOpenApiClient,
      });

      const res = await adapter.buildSnapshot({
        snapshotName: 'kortix-default-hash1',
        image: 'ubuntu:24.04',
        spec: {},
        slug: 'default',
        isShared: true,
      });
      expect(res).toEqual({ externalTemplateId: 'prebuilt-tpl-id' });
      expect(await adapter.getSnapshotState('prebuilt-tpl-id')).toBe('active');
    } finally {
      (config as { CN_SANDBOX_API_KEY: string }).CN_SANDBOX_API_KEY = prevKey;
      (config as { CN_SANDBOX_TEMPLATE: string }).CN_SANDBOX_TEMPLATE = prevTpl;
    }
  });

  test('buildSnapshot stages mirrored Dockerfile, pushes ACR image, creates Gen-2 template, and heartbeats until ready', async () => {
    const prevReg = config.CN_SANDBOX_ACR_REGISTRY;
    const prevNs = config.CN_SANDBOX_ACR_NAMESPACE;
    const prevMirror = config.CN_SANDBOX_DOCKER_MIRROR;
    const prevTpl = config.CN_SANDBOX_TEMPLATE;
    (config as { CN_SANDBOX_ACR_REGISTRY: string }).CN_SANDBOX_ACR_REGISTRY = 'reg.cn-hangzhou.cr.aliyuncs.com';
    (config as { CN_SANDBOX_ACR_NAMESPACE: string }).CN_SANDBOX_ACR_NAMESPACE = 'kortix';
    (config as { CN_SANDBOX_DOCKER_MIRROR: string }).CN_SANDBOX_DOCKER_MIRROR = 'docker.m.daocloud.io';
    (config as { CN_SANDBOX_TEMPLATE: string }).CN_SANDBOX_TEMPLATE = '';

    let stagedDockerfile = '';
    let heartbeats = 0;
    let pollCount = 0;
    const createInputs: Array<Record<string, unknown>> = [];

    try {
      const tmp = mkdtempSync(join(tmpdir(), 'cn-e2b-snap-test-'));
      const dockerfilePath = join(tmp, 'Dockerfile');
      writeFileSync(
        dockerfilePath,
        'FROM ubuntu:24.04\nENV DEBIAN_FRONTEND=noninteractive\nRUN apt-get update && apt-get install -y curl\n',
      );

      try {
        const adapter = new CnE2bSnapshotAdapter({
          pollIntervalMs: 1,
          buildDeadlineMs: 2_000,
          stageBuildContext: async (opts) => {
            expect(opts.snapshotName).toBe('kortix-tpl-test');
            return {
              contextDir: tmp,
              composedPath: dockerfilePath,
              dockerfileName: 'Dockerfile',
              runtimeAssetDigest: '0'.repeat(64),
            };
          },
          runContainerBuildAndPush: async (opts) => {
            stagedDockerfile = await readFile(opts.dockerfilePath, 'utf8');
            expect(opts.imageUri).toBe('reg.cn-hangzhou.cr.aliyuncs.com/kortix/kortix-tpl-test:latest');
            expect(opts.dockerMirror).toBe('docker.m.daocloud.io');
          },
          openApiClient: {
            isConfigured: () => true,
            createTemplate: async (input: unknown) => {
              createInputs.push(input as unknown as Record<string, unknown>);
              return { templateId: 'tpl-new-1', status: 'building' };
            },
            getTemplate: async () => {
              pollCount += 1;
              return {
                templateId: 'tpl-new-1',
                name: 'kortix-tpl-test',
                status: pollCount >= 2 ? 'ready' : 'building',
              };
            },
            listTemplates: async () => [],
            deleteTemplate: async () => {},
          } as unknown as AliyunSandboxOpenApiClient,
        });

        const res = await adapter.buildSnapshot(
          {
            snapshotName: 'kortix-tpl-test',
            image: 'ubuntu:24.04',
            spec: { cpu: 2, memoryGb: 4, diskGb: 20 },
            slug: 'custom',
          },
          {
            heartbeat: async () => {
              heartbeats += 1;
            },
          },
        );

        expect(res).toEqual({ externalTemplateId: 'tpl-new-1' });
        expect(heartbeats).toBeGreaterThanOrEqual(2);
        expect(stagedDockerfile).toContain('FROM docker.m.daocloud.io/library/ubuntu:24.04');
        expect(stagedDockerfile).toContain('mirrors.aliyun.com');
        expect(stagedDockerfile).toContain('https://registry.npmmirror.com');
        expect(createInputs[0]?.startCmd).toBe(
          'if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/kortix-entrypoint --cn-e2b-background; else sudo -n -E /usr/local/bin/kortix-entrypoint --cn-e2b-background; fi',
        );
        expect(createInputs[0]?.startCmd).toBe(CN_E2B_GEN2_START_CMD);
        expect(createInputs[0]?.readyCmd).toBe(CN_E2B_GEN2_READY_CMD);
        expect(createInputs[0]?.cpu).toBe(4);
        expect(createInputs[0]?.memoryMb).toBe(8192);
        expect(createInputs[0]?.diskSizeMb).toBe(20480);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    } finally {
      (config as { CN_SANDBOX_ACR_REGISTRY: string }).CN_SANDBOX_ACR_REGISTRY = prevReg;
      (config as { CN_SANDBOX_ACR_NAMESPACE: string }).CN_SANDBOX_ACR_NAMESPACE = prevNs;
      (config as { CN_SANDBOX_DOCKER_MIRROR: string }).CN_SANDBOX_DOCKER_MIRROR = prevMirror;
      (config as { CN_SANDBOX_TEMPLATE: string }).CN_SANDBOX_TEMPLATE = prevTpl;
    }
  });
});
