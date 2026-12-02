import { afterEach, expect, mock, test } from 'bun:test';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as staging from '../build-context';
import * as stagingTar from '../staging-tar';

function setTestEnv(name: string, value: string): void {
  if (!process.env[name] || process.env[name]?.startsWith('encrypted:')) {
    process.env[name] = value;
  }
}

setTestEnv('DATABASE_URL', 'postgres://postgres:postgres@127.0.0.1:54322/postgres');
setTestEnv('SUPABASE_URL', 'http://127.0.0.1:54321');
setTestEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role');
setTestEnv('API_KEY_SECRET', 'test-api-key-secret');
setTestEnv('TUNNEL_SIGNING_SECRET', 'test-tunnel-signing-secret');
setTestEnv('ALLOWED_SANDBOX_PROVIDERS', 'platinum');
setTestEnv('KORTIX_URL', 'https://api.example.test');
setTestEnv('FRONTEND_URL', 'http://localhost:3000');
setTestEnv('INTERNAL_KORTIX_ENV', 'dev');

const stagedDirs: string[] = [];
const tarPaths: string[] = [];

mock.module('../build-context', () => ({
  ...staging,
  stageRuntimeBuildContext: async () => {
    const contextDir = await mkdtemp(join(tmpdir(), 'platinum-tar-iso-'));
    stagedDirs.push(contextDir);
    return {
      contextDir,
      composedPath: join(contextDir, 'Dockerfile'),
      dockerfileName: 'Dockerfile',
    };
  },
}));

mock.module('../staging-tar', () => ({
  ...stagingTar,
  tarBuildContext: async (_contextDir: string, tarPath: string) => {
    tarPaths.push(tarPath);
    await writeFile(tarPath, `archive:${tarPath}`);
  },
}));

const { PlatinumAdapter } = await import('./platinum');
const originalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  for (const dir of stagedDirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {});
  for (const tar of tarPaths.splice(0)) await rm(tar, { force: true }).catch(() => {});
});

test('concurrent buildSnapshot calls for the same snapshotName use isolated tar paths', async () => {
  let uploadCount = 0;
  let releaseSecondUpload!: () => void;
  const secondUploadGate = new Promise<void>((resolve) => {
    releaseSecondUpload = resolve;
  });
  let firstUploadDone!: () => void;
  const firstUploadFinished = new Promise<void>((resolve) => {
    firstUploadDone = resolve;
  });

  const uploadedBodies: string[] = [];

  globalThis.fetch = Object.assign(
    async (_url: string, init?: RequestInit) => {
      const idx = ++uploadCount;
      if (idx === 2) {
        await firstUploadFinished;
        await secondUploadGate;
      }
      const body = init?.body as Blob;
      uploadedBodies.push(await body.text());
      return new Response('', { status: 200 });
    },
    { preconnect: originalFetch.preconnect },
  );

  let templateSeq = 0;
  const adapter = new PlatinumAdapter({
    isConfigured: () => true,
    async json<T>(path: string): Promise<T> {
      if (path.endsWith('/presign')) {
        return Response.json({
          upload_url: 'https://upload.example.test/put',
          context_s3_key: `ctx-${templateSeq}`,
        }).json();
      }
      if (path.endsWith('/from-build')) {
        templateSeq += 1;
        return Response.json({ id: `tpl-${templateSeq}` }).json();
      }
      return Response.json({ id: 'tpl-1', name: 'same-snapshot', state: 'ready' }).json();
    },
  });

  const opts = {
    snapshotName: 'same-snapshot',
    userDockerfile: 'FROM ubuntu:24.04\n',
    spec: { cpu: 2, memoryGb: 4, diskGb: 20 },
    slug: 'mykortix',
    isShared: true,
    runtimeProfile: 'mykortix' as const,
  };

  const firstPromise = adapter.buildSnapshot(opts).then((res) => {
    firstUploadDone();
    return res;
  });
  const secondPromise = adapter.buildSnapshot(opts);

  const firstResult = await firstPromise;
  // First build finished and deleted its own tarPath; the second tarPath must still exist to upload.
  await expect(access(tarPaths[1]!)).resolves.toBeNull();
  releaseSecondUpload();
  const secondResult = await secondPromise;

  expect(firstResult).toEqual({ externalTemplateId: 'tpl-1' });
  expect(secondResult).toEqual({ externalTemplateId: 'tpl-2' });
  expect(tarPaths.length).toBe(2);
  expect(tarPaths[0]).not.toBe(tarPaths[1]);
  expect(uploadedBodies).toEqual([`archive:${tarPaths[0]}`, `archive:${tarPaths[1]}`]);
});
