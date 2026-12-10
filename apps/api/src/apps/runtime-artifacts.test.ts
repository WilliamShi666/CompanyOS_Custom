import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AppRuntimeArtifactMissingError,
  appCaddyBinaryPath,
  appdBinaryPath,
  appRuntimeArtifactDigest,
  assertAppRuntimeArtifactsReady,
  collectAppSelfHostEnvHints,
  inspectAppRuntimePreflight,
} from './runtime-artifacts';

const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture(): Promise<{
  root: string;
  appd: string;
  caddy: string;
}> {
  const root = await mkdtemp(join(tmpdir(), 'kortix-app-runtime-digest-'));
  cleanup.push(root);
  const appd = join(root, 'custom', 'appd');
  const caddy = join(root, 'custom', 'caddy');
  await mkdir(join(root, 'custom'), { recursive: true });
  await writeFile(appd, 'appd-v1');
  await writeFile(caddy, 'caddy-v1');
  return { root, appd, caddy };
}

describe('appRuntimeArtifactDigest', () => {
  test('honors explicit runtime binary environment paths', async () => {
    const files = await fixture();
    const previousAppd = process.env.KORTIX_APPD_BIN_PATH;
    const previousCaddy = process.env.KORTIX_APP_CADDY_BIN_PATH;
    process.env.KORTIX_APPD_BIN_PATH = files.appd;
    process.env.KORTIX_APP_CADDY_BIN_PATH = files.caddy;
    try {
      expect(appdBinaryPath()).toBe(files.appd);
      expect(appCaddyBinaryPath()).toBe(files.caddy);
    } finally {
      if (previousAppd === undefined) delete process.env.KORTIX_APPD_BIN_PATH;
      else process.env.KORTIX_APPD_BIN_PATH = previousAppd;
      if (previousCaddy === undefined) delete process.env.KORTIX_APP_CADDY_BIN_PATH;
      else process.env.KORTIX_APP_CADDY_BIN_PATH = previousCaddy;
    }
  });

  test('uses explicit runtime binary paths and changes when appd changes', async () => {
    const files = await fixture();
    const first = appRuntimeArtifactDigest({
      repoRoot: files.root,
      appdPath: files.appd,
      caddyPath: files.caddy,
    });

    await writeFile(files.appd, 'appd-v2');

    expect(appRuntimeArtifactDigest({
      repoRoot: files.root,
      appdPath: files.appd,
      caddyPath: files.caddy,
    })).not.toBe(first);
  });

  test('changes when Caddy changes', async () => {
    const files = await fixture();
    const first = appRuntimeArtifactDigest({
      repoRoot: files.root,
      appdPath: files.appd,
      caddyPath: files.caddy,
    });

    await writeFile(files.caddy, 'caddy-v2');

    expect(appRuntimeArtifactDigest({
      repoRoot: files.root,
      appdPath: files.appd,
      caddyPath: files.caddy,
    })).not.toBe(first);
  });

  test('falls back to runtime source when one binary is missing', async () => {
    const files = await fixture();
    const sourceFiles = [
      'apps/kortix-app-runtime/main.go',
      'apps/kortix-app-runtime/go.mod',
      'apps/kortix-app-runtime/caddy/main.go',
      'apps/kortix-app-runtime/caddy/go.mod',
      'apps/kortix-app-runtime/caddy/go.sum',
    ];
    for (const relative of sourceFiles) {
      const path = join(files.root, relative);
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, relative);
    }
    await rm(files.caddy);

    const first = appRuntimeArtifactDigest({
      repoRoot: files.root,
      appdPath: files.appd,
      caddyPath: files.caddy,
    });
    await writeFile(join(files.root, sourceFiles[0]!), 'changed source');

    expect(appRuntimeArtifactDigest({
      repoRoot: files.root,
      appdPath: files.appd,
      caddyPath: files.caddy,
    })).not.toBe(first);
  });
});

describe('inspectAppRuntimePreflight & assertAppRuntimeArtifactsReady', () => {
  test('succeeds when both runtime binaries exist and are non-empty', async () => {
    const files = await fixture();
    const result = inspectAppRuntimePreflight({
      appdPath: files.appd,
      caddyPath: files.caddy,
      env: { KORTIX_APPS_LOCAL: 'true' },
      kortixUrl: 'https://demo.trycloudflare.com',
      supabaseUrl: 'http://127.0.0.1:54321',
      supabasePublicUrl: 'https://supabase.example.test',
    });

    expect(result.ok).toBe(true);
    expect(result.missingArtifacts).toEqual([]);
    expect(result.invalidArtifacts).toEqual([]);
    expect(result.envHints).toEqual([]);
    expect(result.message).toBeNull();
    expect(assertAppRuntimeArtifactsReady({ appdPath: files.appd, caddyPath: files.caddy })).toEqual({
      appdPath: files.appd,
      caddyPath: files.caddy,
    });
  });

  test('reports missing Go binaries with apps/kortix-app-runtime/build.sh and self-hosted env hints', async () => {
    const files = await fixture();
    await rm(files.appd);
    await rm(files.caddy);

    const result = inspectAppRuntimePreflight({
      appdPath: files.appd,
      caddyPath: files.caddy,
      env: { ENV_MODE: 'local' },
      kortixUrl: 'https://demo.trycloudflare.com',
      supabaseUrl: 'http://127.0.0.1:54321',
      supabasePublicUrl: '',
    });

    expect(result.ok).toBe(false);
    expect(result.missingArtifacts.map((a) => a.name)).toEqual([
      'kortix-appd-linux-amd64',
      'caddy-linux-amd64',
    ]);
    expect(result.message).toContain('bash apps/kortix-app-runtime/build.sh');
    expect(result.message).toContain('Go 1.26+');
    expect(result.message).toContain('kortix-appd-linux-amd64');
    expect(result.message).toContain('caddy-linux-amd64');
    expect(result.message).toContain('KORTIX_APPD_BIN_PATH');
    expect(result.message).toContain('KORTIX_APP_CADDY_BIN_PATH');
    expect(result.message).toContain('SUPABASE_PUBLIC_URL');
    expect(result.message).toContain('KORTIX_APPS_LOCAL=true');
    expect(result.message).not.toContain('apps/kortix-sandbox-agent-server');
    expect(result.message).not.toContain('bun run build');

    let caught: unknown;
    try {
      assertAppRuntimeArtifactsReady({
        appdPath: files.appd,
        caddyPath: files.caddy,
        env: { ENV_MODE: 'local' },
        kortixUrl: 'https://demo.trycloudflare.com',
        supabaseUrl: 'http://127.0.0.1:54321',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppRuntimeArtifactMissingError);
    expect((caught as AppRuntimeArtifactMissingError).code).toBe('runtime_artifact_missing');
  });

  test('rejects empty or relative binary paths clearly', async () => {
    const files = await fixture();
    await writeFile(files.caddy, '');

    const result = inspectAppRuntimePreflight({
      appdPath: 'relative/kortix-appd-linux-amd64',
      caddyPath: files.caddy,
      env: { KORTIX_APPS_LOCAL: 'true' },
      supabaseUrl: 'https://supabase.example.test',
    });

    expect(result.ok).toBe(false);
    expect(result.invalidArtifacts).toHaveLength(2);
    expect(result.message).toContain('KORTIX_APPD_BIN_PATH');
    expect(result.message).toContain('absolute path');
    expect(result.message).toContain('KORTIX_APP_CADDY_BIN_PATH');
    expect(result.message).toContain('empty');
  });

  test('collectAppSelfHostEnvHints flags missing SUPABASE_PUBLIC_URL and KORTIX_APPS_LOCAL only when needed', () => {
    expect(collectAppSelfHostEnvHints({
      env: {},
      kortixUrl: 'https://demo.trycloudflare.com',
      supabaseUrl: 'http://127.0.0.1:13740',
      supabasePublicUrl: undefined,
    })).toHaveLength(2);

    expect(collectAppSelfHostEnvHints({
      env: { KORTIX_APPS_LOCAL: 'true' },
      kortixUrl: 'https://demo.trycloudflare.com',
      supabaseUrl: 'http://supabase-kong:8000',
      supabasePublicUrl: 'http://127.0.0.1:13740',
    })).toEqual([
      expect.stringContaining('SUPABASE_PUBLIC_URL'),
    ]);

    expect(collectAppSelfHostEnvHints({
      env: { KORTIX_APPS_BASE_DOMAIN: 'apps.example.test' },
      kortixUrl: 'https://api.example.test',
      supabaseUrl: 'https://supabase.example.test',
      supabasePublicUrl: undefined,
    })).toEqual([]);
  });
});
