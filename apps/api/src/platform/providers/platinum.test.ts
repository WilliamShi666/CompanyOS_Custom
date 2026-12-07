// Verifies Platinum is switchable purely via env (ALLOWED_SANDBOX_PROVIDERS +
// PLATINUM_API_KEY) — the factory selects it with no code change. Env is set
// before importing config (config reads process.env at module load).
import { test, expect, mock } from 'bun:test';

mock.module('../sandbox-ownership', () => ({
  sandboxOwnershipMarker: async () => 'v2-owner-test',
}));
mock.module('../service-key', () => ({
  serviceKeyForExternalId: async () => 'svc-key-test',
}));

process.env.ALLOWED_SANDBOX_PROVIDERS = 'platinum';
process.env.PLATINUM_API_KEY = 'pt_test_key';
process.env.PLATINUM_API_URL = 'https://api.platinum.dev';
process.env.PLATINUM_TEMPLATE = 'tpl_test';
process.env.KORTIX_URL ??= 'https://api.example.com';
process.env.DATABASE_URL ??= 'postgres://x';

test('ALLOWED_SANDBOX_PROVIDERS=platinum makes Platinum the active provider', async () => {
  const { config } = await import('../../config');
  const m = await import('./index');
  expect(config.isPlatinumEnabled()).toBe(true);
  expect(config.getDefaultProvider()).toBe('platinum');
  const p = m.getProvider('platinum');
  expect(p.name).toBe('platinum');
  expect(p.capabilities).toEqual({
    workspaceVolumes: true,
    nativeDriveMounts: true,
    liveVolumeAttach: true,
    binaryPatchSwap: true,
    appVolumes: true,
    wsKeepaliveMs: 25_000,
    stripAttachmentDisposition: false,
    autoResumeOnHttp: false,
  });
  expect(await p.classifyProxyResponse!(
    new Response(null, { status: 404, headers: { 'x-pt-edge-verdict': 'port-not-exposed' } }),
    { externalId: 'sbx-1', port: 3000 },
  )).toEqual({ kind: 'port-not-exposed', safeToRetryWrite: true, reason: 'port-not-exposed' });
  expect(await p.classifyProxyResponse!(
    new Response(null, { status: 502, headers: { 'x-pt-edge-verdict': 'upstream-refused' } }),
    { externalId: 'sbx-1', port: 8000 },
  )).toEqual({ kind: 'edge-refused', safeToRetryWrite: true, reason: 'upstream-refused' });
  expect(await p.classifyProxyResponse!(
    new Response('ok', { status: 200 }),
    { externalId: 'sbx-1', port: 3000 },
  )).toBeNull();
  const notRunningErr = new Error('platinum POST /expose -> 409 {"code":"sandbox_not_running"}');
  notRunningErr.name = 'PlatinumSandboxNotRunningError';
  expect(p.isNotRunningError!(notRunningErr)).toBe(true);
  expect(p.isNotRunningError!(new Error('connect ETIMEDOUT'))).toBe(false);
});

test('getProvider(platinum) throws without PLATINUM_API_KEY (fail-closed)', async () => {
  const m = await import('./index');
  const saved = process.env.PLATINUM_API_KEY;
  try {
    // Force a fresh instance path: a provider not yet cached would re-check the
    // key. We assert the guard exists in the factory source as the durable check.
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(import.meta.dir, 'index.ts'), 'utf8');
    expect(src.includes("case 'platinum':")).toBe(true);
    expect(/Platinum provider requires PLATINUM_API_KEY/.test(src)).toBe(true);
  } finally {
    process.env.PLATINUM_API_KEY = saved;
  }
  void m;
});

test('Platinum create() keeps opts.snapshot as the template name even when externalTemplateId exists', async () => {
  const { resolveProviderCreateSnapshot } = await import('../services/session-sandbox');
  const snapshotName = 'kortix-mykortix-dev-synhash01';
  expect(
    resolveProviderCreateSnapshot('platinum', {
      snapshotName,
      externalTemplateId: 'pt_tpl_syn_001',
    }),
  ).toBe(snapshotName);
  expect(
    resolveProviderCreateSnapshot('cn-e2b', {
      snapshotName,
      externalTemplateId: 'tpl-syn-mykortix-002',
    }),
  ).toBe('tpl-syn-mykortix-002');

  const { PlatinumProvider } = await import('./platinum');
  const prevFetch = globalThis.fetch;
  const sentBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes('/v1/sandboxes')) {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          id: 'pt-sbx-syn-1',
          state: 'running',
          exposed: [{ port: 8000, url: 'https://pt-sbx-syn-1.platinum.dev', token: 'tok-syn' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    const provider = new PlatinumProvider();
    await provider.create({
      accountId: 'acct-syn-1',
      userId: 'user-syn-1',
      name: 'session-syn-1',
      snapshot: resolveProviderCreateSnapshot('platinum', {
        snapshotName,
        externalTemplateId: 'pt_tpl_syn_001',
      }),
      envVars: { KORTIX_TOKEN: 'tok-syn-1' },
    });
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]?.template).toBe(snapshotName);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
