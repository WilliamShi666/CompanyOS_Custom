import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  CN_SANDBOX_PRESETS,
  configureCnE2bRuntimeAndDrives,
  defaultCnSandboxEndpoints,
  evaluateCnE2bAndDriveDoctorChecks,
  missingRequiredSecrets,
  sandboxProviderConfigured,
} from './self-host';

const CLI_ENTRY = resolve(import.meta.dir, '..', 'index.ts');
setDefaultTimeout(20_000);

function baseSecrets(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    ALLOWED_SANDBOX_PROVIDERS: 'platinum',
    PLATINUM_API_KEY: '',
    CN_SANDBOX_API_KEY: '',
    POSTGRES_PASSWORD: 'p'.repeat(32),
    SUPABASE_JWT_SECRET: 'j'.repeat(64),
    SUPABASE_ANON_KEY: 'anon.jwt.token',
    SUPABASE_SERVICE_ROLE_KEY: 'service.jwt.token',
    DASHBOARD_USERNAME: 'kortix',
    DASHBOARD_PASSWORD: 'd'.repeat(24),
    GATEWAY_INTERNAL_TOKEN: 'g'.repeat(32),
    INTERNAL_SERVICE_KEY: 'i'.repeat(32),
    API_KEY_SECRET: 'a'.repeat(32),
    TUNNEL_SIGNING_SECRET: 't'.repeat(32),
    SECRET_KEY_BASE: 'k'.repeat(48),
    REALTIME_DB_ENC_KEY: 'r'.repeat(8),
    VAULT_ENC_KEY: 'v'.repeat(16),
    PG_META_CRYPTO_KEY: 'm'.repeat(24),
    LOGFLARE_PUBLIC_ACCESS_TOKEN: 'l'.repeat(24),
    LOGFLARE_PRIVATE_ACCESS_TOKEN: 'l'.repeat(24),
    ...overrides,
  };
}

describe('cn-e2b self-host helpers', () => {
  test('sandboxProviderConfigured and missingRequiredSecrets support cn-e2b with CN_SANDBOX_API_KEY', () => {
    const missingEnv = baseSecrets({ ALLOWED_SANDBOX_PROVIDERS: 'cn-e2b', CN_SANDBOX_API_KEY: '' });
    expect(sandboxProviderConfigured(missingEnv)).toBe(false);
    const missing = missingRequiredSecrets(missingEnv);
    expect(missing).toEqual([
      {
        label: 'Agent sandbox runtime (cn-e2b API key)',
        hint: 'kortix self-host env set CN_SANDBOX_API_KEY=<key>',
      },
    ]);

    const readyEnv = baseSecrets({
      ALLOWED_SANDBOX_PROVIDERS: 'cn-e2b',
      CN_SANDBOX_API_KEY: 'e2b_synthetic_key_123',
    });
    expect(sandboxProviderConfigured(readyEnv)).toBe(true);
    expect(missingRequiredSecrets(readyEnv)).toEqual([]);
  });

  test('defaultCnSandboxEndpoints derives domestic preset URLs and domains', () => {
    expect(CN_SANDBOX_PRESETS).toContain('aliyun-acs');
    expect(defaultCnSandboxEndpoints('aliyun-acs', 'cn-hangzhou')).toEqual({
      domain: 'cn-hangzhou.sandbox.aliyuncs.com',
      apiUrl: 'https://api.cn-hangzhou.sandbox.aliyuncs.com',
    });
    expect(defaultCnSandboxEndpoints('aliyun-acs', 'cn-shanghai')).toEqual({
      domain: 'cn-shanghai.sandbox.aliyuncs.com',
      apiUrl: 'https://api.cn-shanghai.sandbox.aliyuncs.com',
    });
    expect(defaultCnSandboxEndpoints('tencent-ags')).toEqual({
      domain: 'tencentags.com',
      apiUrl: 'https://api.tencentags.com',
    });
    expect(defaultCnSandboxEndpoints('custom')).toEqual({
      domain: '',
      apiUrl: '',
    });
  });

  test('configureCnE2bRuntimeAndDrives sets cn-e2b, OSS/COS/MinIO Drives, and emits TLS guidance', async () => {
    const env: Record<string, string> = {};
    const prompts: string[] = [];
    const output: string[] = [];
    const answers = [
      'e2b_synthetic_token', // CN_SANDBOX_API_KEY
      'cn-beijing', // CN_SANDBOX_ALIYUN_REGION
      '', // CN_SANDBOX_API_URL (accept derived)
      '', // CN_SANDBOX_DOMAIN (accept derived)
      'tpl-custom-1', // CN_SANDBOX_TEMPLATE
      'kortix-drives-cn', // KORTIX_DRIVE_S3_BUCKET
      '', // KORTIX_DRIVE_S3_ENDPOINT (accept derived OSS)
      '', // KORTIX_DRIVE_S3_REGION (accept region)
      'ak_synthetic', // KORTIX_DRIVE_S3_ACCESS_KEY_ID
      'sk_synthetic', // KORTIX_DRIVE_S3_SECRET_ACCESS_KEY
    ];
    let idx = 0;
    const nextAnswer = (label: string, defaultValue = '') => {
      prompts.push(label);
      const ans = answers[idx++] ?? '';
      return ans || defaultValue;
    };

    await configureCnE2bRuntimeAndDrives(env, {
      selectFrom: async <T extends string>(label: string, _options: readonly T[], def: T) => {
        prompts.push(label);
        return def;
      },
      prompt: async (label, def) => nextAnswer(label, def),
      promptSecret: async (label, cur) => nextAnswer(label, cur),
      write: (text) => output.push(text),
    });

    expect(env.ALLOWED_SANDBOX_PROVIDERS).toBe('cn-e2b');
    expect(env.CN_SANDBOX_PRESET).toBe('aliyun-acs');
    expect(env.CN_SANDBOX_API_KEY).toBe('e2b_synthetic_token');
    expect(env.CN_SANDBOX_ALIYUN_REGION).toBe('cn-beijing');
    expect(env.CN_SANDBOX_API_URL).toBe('https://api.cn-beijing.sandbox.aliyuncs.com');
    expect(env.CN_SANDBOX_DOMAIN).toBe('cn-beijing.sandbox.aliyuncs.com');
    expect(env.CN_SANDBOX_TEMPLATE).toBe('tpl-custom-1');
    expect(env.KORTIX_DRIVE_STORAGE_BACKEND).toBe('object');
    expect(env.KORTIX_DRIVE_S3_BUCKET).toBe('kortix-drives-cn');
    expect(env.KORTIX_DRIVE_S3_ENDPOINT).toBe('https://oss-cn-beijing.aliyuncs.com');
    expect(env.KORTIX_DRIVE_S3_REGION).toBe('cn-beijing');
    expect(env.KORTIX_DRIVE_S3_ACCESS_KEY_ID).toBe('ak_synthetic');
    expect(env.KORTIX_DRIVE_S3_SECRET_ACCESS_KEY).toBe('sk_synthetic');

    const printed = output.join('');
    expect(printed).toContain('OSS');
    expect(printed).toContain('MinIO');
    expect(printed).toContain('KORTIX_PREVIEW_BASE_DOMAIN');
    expect(printed).toContain('AliDNS/DNSPod');
    expect(prompts.length).toBe(11);
  });

  test('evaluateCnE2bAndDriveDoctorChecks validates cn-e2b and object drive readiness without affecting platinum', () => {
    expect(evaluateCnE2bAndDriveDoctorChecks({ ALLOWED_SANDBOX_PROVIDERS: 'platinum' })).toEqual([]);

    const missingBoth = evaluateCnE2bAndDriveDoctorChecks({
      ALLOWED_SANDBOX_PROVIDERS: 'cn-e2b',
      KORTIX_DRIVE_STORAGE_BACKEND: 'object',
    });
    expect(missingBoth).toEqual([
      {
        name: 'cn-e2b-runtime',
        ok: false,
        detail: 'CN_SANDBOX_API_KEY is missing — run: kortix self-host env set CN_SANDBOX_API_KEY=<key>',
      },
      {
        name: 'drives-object-storage',
        ok: false,
        detail:
          'KORTIX_DRIVE_STORAGE_BACKEND=object but KORTIX_DRIVE_S3_BUCKET is unset — run: kortix self-host env set KORTIX_DRIVE_S3_BUCKET=<bucket>',
      },
    ]);

    const ready = evaluateCnE2bAndDriveDoctorChecks({
      ALLOWED_SANDBOX_PROVIDERS: 'cn-e2b',
      CN_SANDBOX_PRESET: 'aliyun-acs',
      CN_SANDBOX_API_KEY: 'e2b_ok',
      KORTIX_DRIVE_STORAGE_BACKEND: 'object',
      KORTIX_DRIVE_S3_BUCKET: 'cn-drives',
      KORTIX_DRIVE_S3_ENDPOINT: 'https://oss-cn-hangzhou.aliyuncs.com',
    });
    expect(ready).toEqual([
      {
        name: 'cn-e2b-runtime',
        ok: true,
        detail: 'CN_SANDBOX_API_KEY configured (preset: aliyun-acs)',
      },
      {
        name: 'drives-object-storage',
        ok: true,
        detail: 'bucket cn-drives (https://oss-cn-hangzhou.aliyuncs.com)',
      },
    ]);
  });
});

describe('kortix self-host CLI cn-e2b + doctor integration', () => {
  let tmp: string;
  let configRoot: string;
  let instance: string;

  let bin: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'kortix-self-host-cne2b-'));
    configRoot = join(tmp, 'self-host');
    instance = `kortixcn${randomUUID().replaceAll('-', '')}`;
    bin = join(tmp, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, 'docker'),
      '#!/bin/sh\necho "Docker version 27.0.0"\nexit 0\n',
      { mode: 0o755 },
    );
  });

  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  async function run(args: string[]) {
    const proc = Bun.spawn({
      cmd: [process.execPath, CLI_ENTRY, 'self-host', ...args, '--instance', instance],
      cwd: tmp,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        KORTIX_SELF_HOST_CONFIG_DIR: configRoot,
        KORTIX_CONFIG_FILE: join(tmp, 'cli-config.json'),
        KORTIX_NO_UPDATE_CHECK: '1',
        NO_COLOR: '1',
        FORCE_COLOR: '0',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code, stdout, stderr };
  }

  function patchEnv(overrides: Record<string, string>) {
    const file = join(configRoot, instance, '.env');
    const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    const map = new Map<string, string>();
    for (const line of lines) {
      const idx = line.indexOf('=');
      if (idx > 0) map.set(line.slice(0, idx), line.slice(idx + 1));
    }
    for (const [k, v] of Object.entries(overrides)) {
      map.set(k, v);
    }
    const next = [...map.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    writeFileSync(file, `${next}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  test('configure --yes preserves cn-e2b runtime selection', async () => {
    expect((await run(['init', '--yes'])).code).toBe(0);
    patchEnv({
      ALLOWED_SANDBOX_PROVIDERS: 'cn-e2b',
      CN_SANDBOX_API_KEY: 'e2b_synthetic',
    });

    const configured = await run(['configure', '--yes']);
    expect(configured.code).toBe(0);
    expect(configured.stdout).toContain('Agent sandbox runtime (cn-e2b): configured');
    const envText = readFileSync(join(configRoot, instance, '.env'), 'utf8');
    expect(envText).toContain('ALLOWED_SANDBOX_PROVIDERS=cn-e2b');
  });

  test('doctor --json passes when cn-e2b and object drives bucket are configured', async () => {
    expect((await run(['init', '--yes'])).code).toBe(0);
    patchEnv({
      ALLOWED_SANDBOX_PROVIDERS: 'cn-e2b',
      CN_SANDBOX_API_KEY: 'e2b_synthetic',
      KORTIX_DRIVE_STORAGE_BACKEND: 'object',
      KORTIX_DRIVE_S3_BUCKET: 'cn-drives',
    });

    const doctorOk = await run(['doctor', '--json']);
    expect(doctorOk.code).toBe(0);
    const checksOk = JSON.parse(doctorOk.stdout).checks as Array<{ name: string; ok: boolean; detail: string }>;
    expect(checksOk.find((c) => c.name === 'cn-e2b-runtime')?.ok).toBe(true);
    expect(checksOk.find((c) => c.name === 'drives-object-storage')?.ok).toBe(true);
  });

  test('doctor --json fails when KORTIX_DRIVE_STORAGE_BACKEND=object without KORTIX_DRIVE_S3_BUCKET', async () => {
    expect((await run(['init', '--yes'])).code).toBe(0);
    patchEnv({
      ALLOWED_SANDBOX_PROVIDERS: 'cn-e2b',
      CN_SANDBOX_API_KEY: 'e2b_synthetic',
      KORTIX_DRIVE_STORAGE_BACKEND: 'object',
      KORTIX_DRIVE_S3_BUCKET: '',
    });

    const doctorMissingBucket = await run(['doctor', '--json']);
    expect(doctorMissingBucket.code).not.toBe(0);
    const checksMissing = JSON.parse(doctorMissingBucket.stdout).checks as Array<{
      name: string;
      ok: boolean;
      detail: string;
    }>;
    expect(checksMissing.find((c) => c.name === 'drives-object-storage')?.ok).toBe(false);
  });
});
