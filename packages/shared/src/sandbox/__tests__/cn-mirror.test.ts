import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  PLATFORM_DEFAULT_USER_DOCKERFILE,
  applyCnMirrorToDockerfile,
  buildLayeredDockerfile,
} from '../dockerfile-layer';

const ARTIFACTS = {
  agentBinaryPath: 'kortix-agent.gz',
  cliBinaryPath: 'kortix.gz',
  entrypointScriptPath: 'kortix-entrypoint',
  machineDocPath: 'MACHINE.md',
  slackCliPath: 'kortix-slack-cli',
  managedSkillsPath: 'managed-skills',
};

describe('cn-e2b domestic mirror and Gen-2 sandbox compatibility', () => {
  test('buildLayeredDockerfile with cnMirror unset or false is byte-identical to default', () => {
    const base = buildLayeredDockerfile({
      userDockerfile: PLATFORM_DEFAULT_USER_DOCKERFILE,
      ...ARTIFACTS,
    });
    const explicitFalse = buildLayeredDockerfile({
      userDockerfile: PLATFORM_DEFAULT_USER_DOCKERFILE,
      ...ARTIFACTS,
      cnMirror: false,
    });
    expect(explicitFalse).toBe(base);
  });

  test('cnMirror: true rewrites Docker Hub base image and adds Aliyun/npmmirror/Playwright mirrors', () => {
    const mirrored = buildLayeredDockerfile({
      userDockerfile: PLATFORM_DEFAULT_USER_DOCKERFILE,
      ...ARTIFACTS,
      cnMirror: true,
      dockerMirror: 'docker.m.daocloud.io',
    });
    expect(mirrored).toContain('FROM docker.m.daocloud.io/library/ubuntu:24.04');
    expect(mirrored).toContain('http://mirrors.aliyun.com');
    expect(mirrored).not.toContain('archive.ubuntu.com|https://mirrors.aliyun.com');
    expect(mirrored).toContain('npm_config_registry=https://registry.npmmirror.com');
    expect(mirrored).toContain('UV_INDEX_URL=https://mirrors.aliyun.com/pypi/simple/');
    expect(mirrored).toContain('PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright');

    // Explicit registry host is preserved
    const acrInput = 'FROM reg.cn-hangzhou.cr.aliyuncs.com/ns/base:1.0\nENV DEBIAN_FRONTEND=noninteractive\n';
    expect(applyCnMirrorToDockerfile(acrInput)).toContain(
      'FROM reg.cn-hangzhou.cr.aliyuncs.com/ns/base:1.0',
    );
  });

  test('apps/sandbox/Dockerfile supports CN_MIRROR, DOCKER_MIRROR, and documents envd :49983 reservation', () => {
    const dockerfile = readFileSync(
      resolve(import.meta.dir, '../../../../../apps/sandbox/Dockerfile'),
      'utf8',
    );
    expect(dockerfile).toContain('ARG DOCKER_MIRROR=""');
    expect(dockerfile).toContain('FROM ${DOCKER_MIRROR:+${DOCKER_MIRROR}/library/}ubuntu:24.04');
    expect(dockerfile).toContain('ARG CN_MIRROR=0');
    expect(dockerfile).toContain('http://mirrors.aliyun.com');
    expect(dockerfile).not.toContain('archive.ubuntu.com|https://mirrors.aliyun.com');
    expect(dockerfile).toContain('registry.npmmirror.com');
    expect(dockerfile).toContain('49983');
  });

  test('apps/sandbox/entrypoint.sh supports --cn-e2b-background and CN_SANDBOX_DOMAIN with valid bash syntax', () => {
    const path = resolve(import.meta.dir, '../../../../../apps/sandbox/entrypoint.sh');
    const entrypoint = readFileSync(path, 'utf8');
    expect(entrypoint).toContain('--cn-e2b-background');
    expect(entrypoint).toContain('setsid -f "$0" "$@" >/var/log/kortix-entrypoint.log 2>&1 </dev/null');
    expect(entrypoint).toContain('CN_SANDBOX_DOMAIN');
    const check = spawnSync('bash', ['-n', path], { encoding: 'utf8' });
    expect(check.status).toBe(0);
  });
});
