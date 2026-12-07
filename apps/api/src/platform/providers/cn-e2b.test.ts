import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { resolveCnE2bConfig, type CnE2bPresetEnvOverrides } from './cn-e2b-presets';
import { CnE2bProvider, parseConnectProcessFrames } from './cn-e2b';
import { SandboxTemplateNotFoundError, SnapshotStillBuildingError } from './contract';

function makeConfig(overrides: CnE2bPresetEnvOverrides = {}) {
  return resolveCnE2bConfig({
    preset: 'aliyun-acs',
    apiKey: 'e2b_test_secret_key_123456',
    apiUrl: 'https://api.cn-hangzhou.sandbox.aliyuncs.com',
    domain: 'cn-hangzhou.sandbox.aliyuncs.com',
    region: 'cn-hangzhou',
    defaultTemplate: 'tpl-default-1',
    myKortixTemplate: 'tpl-mykortix-1',
    privateTraffic: true,
    autoResume: true,
    wsProactiveRotateMs: 48_000,
    ...overrides,
  });
}

function encodeFrame(msg: unknown): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(msg));
  const out = new Uint8Array(5 + payload.length);
  out[0] = 0;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

describe('CnE2bProvider', () => {
  afterEach(() => {
    setSystemTime();
  });
  test('declares ACS Express capabilities (48s rotate, 58s max, strip attachment, autoResume)', () => {
    const provider = new CnE2bProvider({ resolveConfig: () => makeConfig() });
    expect(provider.name).toBe('cn-e2b');
    expect(provider.ingressCacheTtlMs).toBe(4 * 60_000);
    expect(provider.capabilities).toEqual({
      workspaceVolumes: false,
      nativeDriveMounts: false,
      liveVolumeAttach: false,
      binaryPatchSwap: false,
      appVolumes: false,
      wsKeepaliveMs: 25_000,
      wsMaxLifetimeMs: 58_000,
      wsProactiveRotateMs: 48_000,
      stripAttachmentDisposition: true,
      autoResumeOnHttp: true,
    });
  });

  test('create() sends allowPublicTraffic:false, lifecycle autoResume, desktop allowed hosts, and caches tokens', async () => {
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      serviceKeyForExternalId: async () => 'svc_key_1',
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        requests.push({ url: String(url), method: init?.method ?? 'GET', body: parsed });
        return new Response(
          JSON.stringify({
            sandboxID: 'sbx-cn-1',
            templateID: 'tpl-default-1',
            domain: 'cn-hangzhou.sandbox.aliyuncs.com',
            envdAccessToken: 'envd_tok_secret_value',
            trafficAccessToken: 'traffic_tok_secret_value',
          }),
          { status: 201 },
        );
      }) as typeof fetch,
    });

    const result = await provider.create({
      accountId: 'acct-1',
      userId: 'user-1',
      name: 'session-1',
      sandboxId: 'sbx-uuid-1',
      envVars: { KORTIX_TOKEN: 'kortix_session_tok' },
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('https://api.cn-hangzhou.sandbox.aliyuncs.com/sandboxes');
    expect(requests[0]?.body.network).toEqual({ allowPublicTraffic: false });
    expect(requests[0]?.body.autoPause).toBe(true);
    expect(requests[0]?.body.autoResume).toEqual({ enabled: true });
    expect(requests[0]?.body.lifecycle).toBeUndefined();
    const sentEnv = requests[0]?.body.envVars as Record<string, string>;
    expect(sentEnv.KORTIX_SANDBOX_PROVIDER).toBe('cn-e2b');
    expect(sentEnv.KORTIX_DESKTOP_ALLOWED_HOSTS).toContain('.cn-hangzhou.sandbox.aliyuncs.com');
    expect(sentEnv.KORTIX_DESKTOP_ALLOWED_HOSTS).toContain('.aec.local');

    expect(result.externalId).toBe('sbx-cn-1');
    expect(result.baseUrl).toContain('/v1/p/sbx-cn-1/8000');
    expect(result.metadata.cnE2bTrafficAccessToken).toBe('traffic_tok_secret_value');

    const ingress = await provider.resolveIngress('sbx-cn-1', { port: 6901, transport: 'websocket' });
    expect(ingress.url).toBe('https://6901-sbx-cn-1.cn-hangzhou.sandbox.aliyuncs.com');
    expect(ingress.headers).toEqual({ 'e2b-traffic-access-token': 'traffic_tok_secret_value' });
    expect(ingress.websocket?.proactiveRotateMs).toBe(48_000);

    const ptyIngress = await provider.resolveIngress('sbx-cn-1', {
      port: 3000,
      path: '/kortix/pty/p1/connect',
      transport: 'websocket',
    });
    expect(ptyIngress.effectivePort).toBe(8000);
    expect(ptyIngress.websocket?.userContextQueryParam).toBe('__kortix_user_context');
    expect(ptyIngress.websocket?.queryDefaults).toEqual({ cursor: '0' });

    const endpoint = await provider.resolveEndpoint('sbx-cn-1');
    expect(endpoint.headers['e2b-traffic-access-token']).toBe('traffic_tok_secret_value');
    expect(endpoint.headers.Authorization).toBe('Bearer svc_key_1');
  });

  test('create() respects privateTraffic:false and maps 404/409 building errors while redacting secrets', async () => {
    const providerPublic = new CnE2bProvider({
      resolveConfig: () => makeConfig({ privateTraffic: false, autoResume: false }),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.network).toBeUndefined();
        expect(body.autoPause).toBe(true);
        expect(body.autoResume).toEqual({ enabled: false });
        return new Response(
          JSON.stringify({
            sandboxID: 'sbx-pub-1',
            templateID: 'tpl-default-1',
            envdAccessToken: 'envd_pub_tok',
          }),
          { status: 201 },
        );
      }) as typeof fetch,
    });
    await providerPublic.create({
      accountId: 'a',
      userId: 'u',
      name: 's',
      envVars: { KORTIX_TOKEN: 'tok' },
    });
    const pubIngress = await providerPublic.resolveIngress('sbx-pub-1', { port: 3211, transport: 'http' });
    expect(pubIngress.headers).toEqual({});

    const missingTplProvider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async () => new Response('template missing', { status: 404 })) as unknown as typeof fetch,
    });
    await expect(
      missingTplProvider.create({
        accountId: 'a',
        userId: 'u',
        name: 's',
        envVars: { KORTIX_TOKEN: 'tok' },
      }),
    ).rejects.toBeInstanceOf(SandboxTemplateNotFoundError);

    const buildingProvider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async () =>
        new Response('template is building e2b_test_secret_key_123456', { status: 409 })) as unknown as typeof fetch,
    });
    let thrown: unknown;
    try {
      await buildingProvider.create({
        accountId: 'a',
        userId: 'u',
        name: 's',
        envVars: { KORTIX_TOKEN: 'tok' },
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(SnapshotStillBuildingError);
    expect((thrown as Error).message).not.toContain('e2b_test_secret_key_123456');
  });

  test('resolveIngress fails closed when privateTraffic is true and trafficAccessToken is missing', async () => {
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig({ privateTraffic: true }),
      loadSandboxMetadata: async () => null,
      fetch: (async () => new Response(JSON.stringify({ state: 'running' }), { status: 200 })) as unknown as typeof fetch,
    });
    await expect(
      provider.resolveIngress('sbx-no-token', { port: 8000, transport: 'http' }),
    ).rejects.toThrow('Missing trafficAccessToken');
  });

  test('isNotRunningResponse() and classifyProxyResponse() query GET /sandboxes/{id} instead of guessing on 500', async () => {
    let remoteStatus = 200;
    let remoteState = 'paused';
    let getCalls = 0;

    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      fetch: (async (url: string | URL | Request) => {
        if (String(url).endsWith('/sandboxes/sbx-1')) {
          getCalls += 1;
          if (remoteStatus === 404) return new Response('not found', { status: 404 });
          return new Response(JSON.stringify({ sandboxID: 'sbx-1', state: remoteState }), {
            status: remoteStatus,
          });
        }
        return new Response('unexpected', { status: 500 });
      }) as typeof fetch,
    });

    const pausedRes = new Response(
      JSON.stringify({ Code: 'InternalServerError', Message: 'an internal error has occurred' }),
      { status: 500, headers: { 'x-fc-error-type': 'FCCommonError' } },
    );
    expect(await provider.classifyProxyResponse(pausedRes, { externalId: 'sbx-1', port: 8000 })).toEqual({
      kind: 'not-running',
      safeToRetryWrite: true,
      reason: 'cn_e2b_sandbox_paused',
    });
    expect(getCalls).toBe(1);

    remoteStatus = 404;
    const killedRes = new Response(
      JSON.stringify({ Code: 'InternalServerError', Message: 'an internal error has occurred' }),
      { status: 500, headers: { 'x-fc-error-type': 'InvocationError' } },
    );
    expect(await provider.classifyProxyResponse(killedRes, { externalId: 'sbx-1', port: 8000 })).toEqual({
      kind: 'dead',
      safeToRetryWrite: false,
      reason: 'cn_e2b_sandbox_removed',
    });
    expect(getCalls).toBe(2);

    remoteStatus = 200;
    remoteState = 'running';
    const appErrWithHeader = new Response('err', {
      status: 500,
      headers: { 'x-fc-error-type': 'FCCommonError' },
    });
    expect(await provider.classifyProxyResponse(appErrWithHeader, { externalId: 'sbx-1', port: 3000 })).toBeNull();
    expect(getCalls).toBe(3);

    // Genuine app 500 without gateway error header does NOT trigger control-plane lookup
    const bareApp500 = new Response('app crash', { status: 500 });
    expect(await provider.classifyProxyResponse(bareApp500, { externalId: 'sbx-1', port: 3000 })).toBeNull();
    expect(getCalls).toBe(3);

    // 404 SandboxNotFound returns dead directly without extra GET
    const notFoundRes = new Response(JSON.stringify({ Code: 'SandboxNotFound' }), { status: 404 });
    expect(await provider.classifyProxyResponse(notFoundRes, { externalId: 'sbx-1', port: 8000 })).toEqual({
      kind: 'dead',
      safeToRetryWrite: false,
      reason: 'cn_e2b_sandbox_removed',
    });
    expect(getCalls).toBe(3);

    // 403 token rejection returns auth-failed
    const forbiddenRes = new Response('session ingress denied: missing e2b-traffic-access-token header', {
      status: 403,
    });
    expect(await provider.classifyProxyResponse(forbiddenRes, { externalId: 'sbx-1', port: 8000 })).toEqual({
      kind: 'auth-failed',
      safeToRetryWrite: true,
      reason: 'cn_e2b_traffic_token_rejected',
    });
  });

  test('stop(), start(), renewLifecycle(), and remove() obey deep sleep and never wake paused box', async () => {
    let state = 'running';
    const calls: string[] = [];
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      pollIntervalMs: 1,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${u.replace('https://api.cn-hangzhou.sandbox.aliyuncs.com', '')}`);
        if (u.endsWith('/pause') && method === 'POST') {
          state = 'paused';
          return new Response(null, { status: 204 });
        }
        if (u.endsWith('/resume') && method === 'POST') {
          state = 'running';
          return new Response(JSON.stringify({ sandboxID: 'sbx-lc', state: 'running' }), { status: 200 });
        }
        if (u.endsWith('/timeout') && method === 'POST') {
          return new Response(null, { status: 204 });
        }
        if (u.endsWith('/sandboxes/sbx-lc') && method === 'GET') {
          return new Response(JSON.stringify({ sandboxID: 'sbx-lc', state }), { status: 200 });
        }
        if (u.endsWith('/sandboxes/sbx-lc') && method === 'DELETE') {
          state = 'deleted';
          return new Response(null, { status: 204 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    await provider.stop('sbx-lc');
    expect(state).toBe('paused');

    // renewLifecycle MUST NOT call /timeout or wake a paused sandbox
    await provider.renewLifecycle('sbx-lc');
    expect(calls.some((c) => c.includes('/timeout'))).toBe(false);

    await provider.start('sbx-lc');
    expect(state).toBe('running');

    await provider.renewLifecycle('sbx-lc');
    expect(calls.some((c) => c === 'POST /sandboxes/sbx-lc/timeout')).toBe(true);

    await provider.remove('sbx-lc');
    expect(calls.some((c) => c === 'DELETE /sandboxes/sbx-lc')).toBe(true);
  });

  test('exec() and execBackground() talk ConnectRPC to envd :49983 with sudo -n and X-Access-Token', async () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const frames = new Uint8Array([
      ...encodeFrame({ event: { start: { pid: 4242 } } }),
      ...encodeFrame({
        event: {
          data: {
            stdout: Buffer.from('hello-envd\n').toString('base64'),
            stderr: '',
          },
        },
      }),
      ...encodeFrame({ event: { end: { exitCode: 0, exited: true } } }),
    ]);

    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      loadSandboxMetadata: async () => ({
        cnE2bDomain: 'cn-hangzhou.sandbox.aliyuncs.com',
        cnE2bTrafficAccessToken: 'traffic_tok',
        cnE2bEnvdAccessToken: 'envd_tok',
      }),
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
        });
        return new Response(frames, {
          status: 200,
          headers: { 'content-type': 'application/connect+json' },
        });
      }) as typeof fetch,
    });

    const res = await provider.exec('sbx-exec', ['echo', 'hi'], { timeoutMs: 5_000 });
    expect(res).toEqual({ exitCode: 0, stdout: 'hello-envd\n', stderr: '' });
    expect(requests[0]?.url).toBe('https://49983-sbx-exec.cn-hangzhou.sandbox.aliyuncs.com/process.Process/Start');
    expect(requests[0]?.headers['X-Access-Token']).toBe('envd_tok');
    expect(requests[0]?.headers['e2b-traffic-access-token']).toBe('traffic_tok');

    // Background execution returns immediately on StartEvent even if stream stays open
    const parsed = parseConnectProcessFrames(frames);
    expect(parsed.pid).toBe(4242);
    await provider.execBackground('sbx-exec', ['/kortix/bin/kortix-appd', '--daemon']);
  });

  test('listManagedRunningSandboxes() scopes strictly to managed marker + env + instance', async () => {
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-our-db',
      fetch: (async () =>
        new Response(
          JSON.stringify([
            {
              sandboxID: 'sbx-ours',
              state: 'running',
              startedAt: '2026-12-06T00:00:00Z',
              metadata: { 'kortix.managed': 'v2-our-db', 'kortix.env': 'test' },
            },
            {
              sandboxID: 'sbx-foreign-env',
              state: 'running',
              startedAt: '2026-12-06T00:00:00Z',
              metadata: { 'kortix.managed': 'v2-our-db', 'kortix.env': 'prod' },
            },
            {
              sandboxID: 'sbx-paused',
              state: 'paused',
              metadata: { 'kortix.managed': 'v2-our-db', 'kortix.env': 'test' },
            },
          ]),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    // Temporarily align INTERNAL_KORTIX_ENV with fixture via config
    const { config } = await import('../../config');
    const prevEnv = config.INTERNAL_KORTIX_ENV;
    (config as { INTERNAL_KORTIX_ENV: string }).INTERNAL_KORTIX_ENV = 'test';
    try {
      const list = await provider.listManagedRunningSandboxes();
      expect(list.map((s) => s.externalId)).toEqual(['sbx-ours']);
    } finally {
      (config as { INTERNAL_KORTIX_ENV: string }).INTERNAL_KORTIX_ENV = prevEnv;
    }
  });

  test('stop() waits past 15s (up to 120s) when pause takes 35s and tolerates pause timeout', async () => {
    setSystemTime(new Date('2026-12-07T00:00:00Z'));
    const startMs = Date.now();
    let polls = 0;

    const providerSlowPause = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      pollIntervalMs: 1,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.endsWith('/pause') && method === 'POST') {
          setSystemTime(new Date(startMs + 35_000));
          return new Response(null, { status: 204 });
        }
        if (u.endsWith('/sandboxes/sbx-slow-stop') && method === 'GET') {
          polls += 1;
          setSystemTime(new Date(Date.now() + 5_000));
          const state = Date.now() - startMs >= 45_000 ? 'paused' : 'pausing';
          return new Response(JSON.stringify({ sandboxID: 'sbx-slow-stop', state }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    await providerSlowPause.stop('sbx-slow-stop');
    expect(polls).toBeGreaterThanOrEqual(2);

    setSystemTime(new Date('2026-12-07T01:00:00Z'));
    const timeoutStartMs = Date.now();
    let timeoutPolls = 0;
    const providerPauseTimeout = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      pollIntervalMs: 1,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.endsWith('/pause') && method === 'POST') {
          setSystemTime(new Date(timeoutStartMs + 35_000));
          throw new DOMException('The operation timed out.', 'TimeoutError');
        }
        if (u.endsWith('/sandboxes/sbx-timeout-stop') && method === 'GET') {
          timeoutPolls += 1;
          setSystemTime(new Date(Date.now() + 5_000));
          const state = timeoutPolls >= 2 ? 'paused' : 'pausing';
          return new Response(JSON.stringify({ sandboxID: 'sbx-timeout-stop', state }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    await providerPauseTimeout.stop('sbx-timeout-stop');
    expect(timeoutPolls).toBe(2);
  });

  test('start() treats resume TimeoutError/AbortError as submitted and polls to running', async () => {
    setSystemTime(new Date('2026-12-07T02:00:00Z'));
    let polls = 0;
    const providerTimeout = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      pollIntervalMs: 1,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.endsWith('/resume') && method === 'POST') {
          setSystemTime(new Date(Date.now() + 5_000));
          throw new DOMException('The operation timed out.', 'TimeoutError');
        }
        if (u.endsWith('/sandboxes/sbx-resume-timeout') && method === 'GET') {
          polls += 1;
          setSystemTime(new Date(Date.now() + 2_000));
          const state = polls >= 2 ? 'running' : 'starting';
          return new Response(JSON.stringify({ sandboxID: 'sbx-resume-timeout', state }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    await providerTimeout.start('sbx-resume-timeout');
    expect(polls).toBe(2);

    let abortPolls = 0;
    const providerAbort = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      pollIntervalMs: 1,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.endsWith('/resume') && method === 'POST') {
          throw new DOMException('The operation was aborted.', 'AbortError');
        }
        if (u.endsWith('/sandboxes/sbx-resume-abort') && method === 'GET') {
          abortPolls += 1;
          return new Response(JSON.stringify({ sandboxID: 'sbx-resume-abort', state: 'running' }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    await providerAbort.start('sbx-resume-abort');
    expect(abortPolls).toBe(1);
  });

  test('create() wire-serializes cpuCount, memoryMB, and diskSizeMB when resourceSpec is set and omits them otherwise (Aliyun ignores them on 201)', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const provider = new CnE2bProvider({
      resolveConfig: () => makeConfig(),
      ownershipMarker: async () => 'v2-owner-hash',
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            sandboxID: 'sbx-spec-1',
            templateID: 'tpl-default-1',
            envdAccessToken: 'envd_tok_spec',
          }),
          { status: 201 },
        );
      }) as typeof fetch,
    });

    await provider.create({
      accountId: 'acct-1',
      userId: 'user-1',
      name: 'app-1',
      envVars: { KORTIX_TOKEN: 'tok' },
      resourceSpec: { cpuCores: 4, memoryGb: 8, diskGb: 20 },
    });

    await provider.create({
      accountId: 'acct-1',
      userId: 'user-1',
      name: 'session-default',
      envVars: { KORTIX_TOKEN: 'tok' },
    });

    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.cpuCount).toBe(4);
    expect(bodies[0]?.memoryMB).toBe(8192);
    expect(bodies[0]?.diskSizeMB).toBe(20480);

    expect(bodies[1]?.cpuCount).toBeUndefined();
    expect(bodies[1]?.memoryMB).toBeUndefined();
    expect(bodies[1]?.diskSizeMB).toBeUndefined();
    expect('cpuCount' in (bodies[1] ?? {})).toBe(false);
    expect('memoryMB' in (bodies[1] ?? {})).toBe(false);
    expect('diskSizeMB' in (bodies[1] ?? {})).toBe(false);
  });
});
