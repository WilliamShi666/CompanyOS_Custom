import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { executeCall } from './call';
import { toGatewayConnector } from './db-deps-gateway';
import type { ConnectorRow } from './db-deps-rows';
import { handleCall, type GatewayDeps } from './gateway';
import { createConnectorRouter, type ConnectorRouterDeps } from './router';
import { encryptProjectSecret } from '../projects/secrets';

// Hermetic DNS mock for testing safeEgressFetch SSRF protections without touching real DNS.
let dnsResults: Record<string, Array<{ address: string; family: number }>> = {};
mock.module('node:dns/promises', () => ({
  lookup: async (host: string) => dnsResults[host] ?? [],
}));

// Stateful in-memory DB stub simulating pg_advisory_xact_lock serialization for P1-T3.
const TEST_PROJECT_ID = '11111111-1111-4111-a111-111111111111';
const TEST_CONNECTOR_ID = '22222222-2222-4222-a222-222222222222';
const TEST_CREDENTIAL_ID = '33333333-3333-4333-a333-333333333333';

let storedCredRow = {
  credentialId: TEST_CREDENTIAL_ID,
  kind: 'token_exchange',
  valueEnc: '',
  projectId: TEST_PROJECT_ID,
  slug: 'feishu',
};
let advisoryLocksSeen = 0;
let txMutex = Promise.resolve();

function withAdvisoryMutex<T>(fn: () => Promise<T>): Promise<T> {
  const prev = txMutex;
  let release!: () => void;
  txMutex = new Promise<void>((r) => {
    release = r;
  });
  return prev.then(fn).finally(() => release());
}

const makeQueryBuilder = (rows: (joined: boolean) => unknown[]) => {
  let joined = false;
  const builder: Record<string, unknown> = {
    from: () => builder,
    innerJoin: () => {
      joined = true;
      return builder;
    },
    where: () => builder,
    orderBy: () => builder,
    limit: () => Promise.resolve(rows(joined)),
    then: (onFulfilled: (v: unknown[]) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve(rows(joined)).then(onFulfilled, onRejected),
  };
  return builder;
};

mock.module('../shared/db', () => ({
  db: {
    select: () =>
      makeQueryBuilder((joined) => (joined ? [storedCredRow] : [])),
    transaction: (cb: (tx: unknown) => Promise<unknown>) =>
      withAdvisoryMutex(async () => {
        const tx = {
          execute: async () => {
            advisoryLocksSeen++;
            return [];
          },
          select: () =>
            makeQueryBuilder(() => [{ kind: storedCredRow.kind, valueEnc: storedCredRow.valueEnc }]),
          update: () => ({
            set: (patch: { valueEnc?: string }) => ({
              where: async () => {
                if (patch.valueEnc) storedCredRow.valueEnc = patch.valueEnc;
              },
            }),
          }),
        };
        return cb(tx);
      }),
  },
}));

const {
  acquireTokenExchangeToken,
  createStoredTokenExchangeCredential,
  readDotPath,
  resolveStoredTokenExchangeCredential,
  tokenExchangeTokenIsFresh,
} = await import('./token-exchange');
const { resolveCredentialValue } = await import('./credentials');

const realFetch = globalThis.fetch;
beforeEach(() => {
  dnsResults = {
    'open.feishu.cn': [{ address: '93.184.216.34', family: 4 }],
    'api.dingtalk.com': [{ address: '93.184.216.35', family: 4 }],
    'qyapi.weixin.qq.com': [{ address: '93.184.216.36', family: 4 }],
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('P1-T1: token_exchange across Feishu, DingTalk, and WeCom', () => {
  test('acquires Feishu tenant_access_token via POST JSON and injects X-Lark-MCP-TAT', async () => {
    let seenBody = '';
    let seenContentType = '';
    const token = await acquireTokenExchangeToken(
      {
        token_url: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
        method: 'POST',
        request_format: 'json',
        params: { app_id: 'cli_test', app_secret: 'sec_feishu_123' },
        response_mapping: {
          access_token_path: 'tenant_access_token',
          expires_in_path: 'expire',
          ok_field: 'code',
          ok_value: 0,
          error_message_path: 'msg',
        },
      },
      {
        now: () => 1_000_000,
        fetchImpl: async (_url, init) => {
          seenBody = String(init?.body ?? '');
          seenContentType = new Headers(init?.headers).get('content-type') ?? '';
          return Response.json({ code: 0, msg: 'ok', tenant_access_token: 't-feishu-tat', expire: 7200 });
        },
      },
    );

    expect(seenContentType).toContain('application/json');
    expect(JSON.parse(seenBody)).toEqual({ app_id: 'cli_test', app_secret: 'sec_feishu_123' });
    expect(token).toEqual({ access_token: 't-feishu-tat', expires_at: 8_200_000 });

    let forwardedHeader: string | undefined;
    await executeCall({
      binding: { kind: 'mcp', tool: 'search_docs' },
      baseUrl: 'https://mcp.feishu.cn/mcp',
      auth: { type: 'custom', in: 'header', name: 'X-Lark-MCP-TAT', prefix: null },
      secret: token.access_token,
      fetchImpl: async (_url, init) => {
        forwardedHeader = init.headers['X-Lark-MCP-TAT'];
        return { status: 200, ok: true, text: async () => '{"jsonrpc":"2.0","id":1,"result":{}}' };
      },
    });
    expect(forwardedHeader).toBe('t-feishu-tat');
  });

  test('acquires DingTalk accessToken via POST JSON and injects x-acs-dingtalk-access-token', async () => {
    const token = await acquireTokenExchangeToken(
      {
        token_url: 'https://api.dingtalk.com/v1.0/oauth2/accessToken',
        method: 'POST',
        request_format: 'json',
        params: { appKey: 'ding_key', appSecret: 'ding_secret' },
        response_mapping: {
          access_token_path: 'accessToken',
          expires_in_path: 'expireIn',
        },
      },
      {
        now: () => 2_000_000,
        fetchImpl: async () => Response.json({ accessToken: 't-ding-1', expireIn: 7200 }),
      },
    );
    expect(token).toEqual({ access_token: 't-ding-1', expires_at: 9_200_000 });

    let forwardedHeader: string | undefined;
    await executeCall({
      binding: { kind: 'http', method: 'GET', path: '/v1.0/calendar/events' },
      baseUrl: 'https://api.dingtalk.com',
      auth: { type: 'custom', in: 'header', name: 'x-acs-dingtalk-access-token', prefix: null },
      secret: token.access_token,
      fetchImpl: async (_url, init) => {
        forwardedHeader = init.headers['x-acs-dingtalk-access-token'];
        return { status: 200, ok: true, text: async () => '{}' };
      },
    });
    expect(forwardedHeader).toBe('t-ding-1');
  });

  test('acquires WeCom access_token via GET query and injects ?access_token=', async () => {
    let seenUrl = '';
    let seenMethod = '';
    const token = await acquireTokenExchangeToken(
      {
        token_url: 'https://qyapi.weixin.qq.com/cgi-bin/gettoken',
        method: 'GET',
        request_format: 'query',
        params: { corpid: 'ww_corp', corpsecret: 'ww_secret' },
        response_mapping: {
          access_token_path: 'access_token',
          expires_in_path: 'expires_in',
          ok_field: 'errcode',
          ok_value: 0,
          error_message_path: 'errmsg',
        },
      },
      {
        now: () => 3_000_000,
        fetchImpl: async (url, init) => {
          seenUrl = String(url);
          seenMethod = init?.method ?? 'GET';
          return Response.json({ errcode: 0, errmsg: 'ok', access_token: 't-wecom-1', expires_in: 7200 });
        },
      },
    );
    expect(seenMethod).toBe('GET');
    expect(new URL(seenUrl).searchParams.get('corpid')).toBe('ww_corp');
    expect(new URL(seenUrl).searchParams.get('corpsecret')).toBe('ww_secret');
    expect(token).toEqual({ access_token: 't-wecom-1', expires_at: 10_200_000 });

    let calledUrl = '';
    await executeCall({
      binding: { kind: 'http', method: 'POST', path: '/cgi-bin/message/send' },
      baseUrl: 'https://qyapi.weixin.qq.com',
      auth: { type: 'custom', in: 'query', name: 'access_token', prefix: null },
      secret: token.access_token,
      fetchImpl: async (url) => {
        calledUrl = url;
        return { status: 200, ok: true, text: async () => '{"errcode":0}' };
      },
    });
    expect(new URL(calledUrl).searchParams.get('access_token')).toBe('t-wecom-1');
  });

  test('supports nested dot-path extraction and defaults expires_in to 300s when omitted', async () => {
    const token = await acquireTokenExchangeToken(
      {
        token_url: 'https://open.feishu.cn/token',
        method: 'POST',
        request_format: 'form',
        params: { client_id: 'a', client_secret: 'b' },
        response_mapping: {
          access_token_path: 'data.access_token',
        },
      },
      {
        now: () => 1_000_000,
        fetchImpl: async () => Response.json({ data: { access_token: 'nested-tok' } }),
      },
    );
    expect(token).toEqual({ access_token: 'nested-tok', expires_at: 1_300_000 });
    expect(readDotPath({ __proto__: {} }, '__proto__')).toBeUndefined();
  });
});

describe('P1-T2: HTTP 200 business error interception & secret redaction', () => {
  test('rejects HTTP 200 with non-matching ok_field and redacts params secrets from error', async () => {
    const secret = 'super-secret-app-key-999';
    let caught = '';
    try {
      await acquireTokenExchangeToken(
        {
          token_url: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
          method: 'POST',
          request_format: 'json',
          params: { app_id: 'cli_1', app_secret: secret },
          response_mapping: {
            access_token_path: 'tenant_access_token',
            expires_in_path: 'expire',
            ok_field: 'code',
            ok_value: 0,
            error_message_path: 'msg',
          },
        },
        {
          fetchImpl: async () =>
            Response.json(
              { code: 99991663, msg: `invalid app_secret ${secret}`, echo: secret },
              { status: 200 },
            ),
        },
      );
    } catch (err) {
      caught = (err as Error).message;
    }
    expect(caught).toContain('Token exchange rejected (code=99991663)');
    expect(caught).toContain('invalid app_secret [REDACTED]');
    expect(caught).not.toContain(secret);
  });

  test('redacts query credentials on transport errors', async () => {
    const secret = 'wecom-secret-xyz';
    let caught = '';
    try {
      await acquireTokenExchangeToken(
        {
          token_url: 'https://qyapi.weixin.qq.com/cgi-bin/gettoken',
          method: 'GET',
          request_format: 'query',
          params: { corpid: 'ww1', corpsecret: secret },
          response_mapping: { access_token_path: 'access_token' },
        },
        {
          fetchImpl: async (url) => {
            throw new Error(`network fail ${String(url)}`);
          },
        },
      );
    } catch (err) {
      caught = (err as Error).message;
    }
    expect(caught).toBe('Token exchange request failed');
    expect(caught).not.toContain(secret);
  });
});

describe('P1-T8: SSRF protection on token_url', () => {
  test.each([
    ['http://127.0.0.1:8080/token'],
    ['https://127.0.0.1:8080/token'],
    ['https://10.0.0.1/token'],
    ['https://169.254.169.254/latest/meta-data'],
    ['https://localhost/token'],
  ])('blocks private/non-https token_url %s before any network request', async (badUrl) => {
    let called = false;
    await expect(
      acquireTokenExchangeToken(
        {
          token_url: badUrl,
          method: 'POST',
          request_format: 'json',
          params: { app_id: 'a', app_secret: 'b' },
          response_mapping: { access_token_path: 'access_token' },
        },
        {
          fetchImpl: async () => {
            called = true;
            return Response.json({ access_token: 'nope' });
          },
        },
      ),
    ).rejects.toThrow(/^connector_egress_blocked:/);
    expect(called).toBe(false);
  });

  test('blocks DNS rebinding to private IP via safeEgressFetch', async () => {
    dnsResults['rebind.example'] = [{ address: '10.0.0.5', family: 4 }];
    await expect(
      acquireTokenExchangeToken({
        token_url: 'https://rebind.example/token',
        method: 'POST',
        request_format: 'json',
        params: { app_id: 'a' },
        response_mapping: { access_token_path: 'access_token' },
      }),
    ).rejects.toThrow(/^connector_egress_blocked:/);
  });
});

describe('Token exchange freshness & stored payload codec', () => {
  test('enforces 60s early refresh margin', async () => {
    expect(tokenExchangeTokenIsFresh({ expires_at: 1_061_000 }, 1_000_000)).toBe(true);
    expect(tokenExchangeTokenIsFresh({ expires_at: 1_060_000 }, 1_000_000)).toBe(false);

    const cfg = {
      token_url: 'https://open.feishu.cn/token',
      method: 'POST' as const,
      request_format: 'json' as const,
      params: { app_id: 'a', app_secret: 'b' },
      response_mapping: { access_token_path: 'tenant_access_token', expires_in_path: 'expire' },
    };
    const freshStored = createStoredTokenExchangeCredential(cfg, {
      access_token: 'cached',
      expires_at: 1_061_000,
    });
    const r1 = await resolveStoredTokenExchangeCredential(freshStored, {
      now: () => 1_000_000,
      acquire: async () => {
        throw new Error('should not refresh');
      },
    });
    expect(r1).toEqual({ accessToken: 'cached', updatedValue: null });

    const staleStored = createStoredTokenExchangeCredential(cfg, {
      access_token: 'stale',
      expires_at: 1_060_000,
    });
    const r2 = await resolveStoredTokenExchangeCredential(staleStored, {
      now: () => 1_000_000,
      acquire: async () => ({ access_token: 'fresh', expires_at: 8_200_000 }),
    });
    expect(r2.accessToken).toBe('fresh');
    expect(r2.updatedValue).toContain('"kind":"token_exchange"');
  });
});

describe('P1-T3: advisory lock prevents concurrent refresh stampede', () => {
  test('20 concurrent resolveCredentialValue calls trigger only 1 token fetch and cache encrypted result', async () => {
    const expiredPayload = createStoredTokenExchangeCredential(
      {
        token_url: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
        method: 'POST',
        request_format: 'json',
        params: { app_id: 'cli_1', app_secret: 'sec_1' },
        response_mapping: {
          access_token_path: 'tenant_access_token',
          expires_in_path: 'expire',
          ok_field: 'code',
          ok_value: 0,
        },
      },
      { access_token: 'expired-tat', expires_at: Date.now() - 10_000 },
    );
    storedCredRow = {
      credentialId: TEST_CREDENTIAL_ID,
      kind: 'token_exchange',
      valueEnc: encryptProjectSecret(TEST_PROJECT_ID, expiredPayload),
      projectId: TEST_PROJECT_ID,
      slug: 'feishu',
    };
    advisoryLocksSeen = 0;

    let fetchCount = 0;
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        resolveCredentialValue(TEST_CONNECTOR_ID, null, {
          tokenExchange: {
            acquire: async () => {
              fetchCount++;
              await new Promise((r) => setTimeout(r, 15));
              return { access_token: `fresh-tat-${fetchCount}`, expires_at: Date.now() + 7_200_000 };
            },
          },
        }),
      ),
    );

    expect(advisoryLocksSeen).toBe(20);
    expect(fetchCount).toBe(1);
    expect(new Set(results)).toEqual(new Set(['fresh-tat-1']));

    // 21st call reads the encrypted cached token with 0 extra fetches.
    const next = await resolveCredentialValue(TEST_CONNECTOR_ID, null, {
      tokenExchange: {
        acquire: async () => {
          fetchCount++;
          return { access_token: 'unexpected', expires_at: Date.now() + 7_200_000 };
        },
      },
    });
    expect(next).toBe('fresh-tat-1');
    expect(fetchCount).toBe(1);
  });
});

describe('P1-T5 & P1-T6: plaza dual-mode key resolution and allowManagedPlazaConnectors gate', () => {
  test('P1-T5: shared workspace key vs member BYO key and credential_required fallback', async () => {
    let sharedKey: string | null = 'K_SHARED';
    const memberKeys = new Map<string, string>([['member-b', 'K_B']]);
    const sentAuths: Array<{ userId: string; slug: string; authHeader: string | undefined }> = [];

    const makeDeps = (plazaGroup: string | undefined): GatewayDeps => ({
      loadConnectorBySlug: async (_projectId, slug) => ({
        connectorId: `conn-${slug}`,
        slug,
        provider: 'mcp',
        baseUrl: `https://dashscope.aliyuncs.com/api/v1/mcps/${slug}/mcp`,
        sourceTrust: 'managed_plaza',
        plazaGroup,
        auth: { type: 'bearer', in: 'header', name: 'Authorization', prefix: 'Bearer' },
        hasAuth: true,
        credentialMode: 'shared',
        enabled: true,
      }),
      loadAction: async (_cid, relPath) => ({
        path: relPath,
        relPath,
        inputSchema: { type: 'object' },
        risk: 'read',
        binding: { kind: 'mcp', tool: relPath },
      }),
      resolveCredential: async () => null,
      loadPolicies: async () => [],
      loadProjectPolicies: async () => [],
      loadDefaultMode: async () => 'allow_all',
      recordExecution: async () => 'exec-1',
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        text: async () => '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"ok"}]}}',
      }),
    });

    const callFor = async (userId: string, slug: string) => {
      const deps = makeDeps('aliyun-bailian');
      deps.resolveCredential = async () => memberKeys.get(userId) ?? sharedKey;
      deps.fetchImpl = async (_url, init) => {
        sentAuths.push({ userId, slug, authHeader: init.headers.Authorization });
        return {
          status: 200,
          ok: true,
          text: async () => '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"ok"}]}}',
        };
      };
      return handleCall(deps, {
        accountId: 'acc-1',
        projectId: 'proj-1',
        connectorSlug: slug,
        actionPath: 'search',
        args: {},
        subject: { userId, groupIds: [] },
      });
    };

    expect((await callFor('member-a', 'bailian_amap')).status).toBe('ok');
    expect((await callFor('member-a', 'bailian_tianyancha')).status).toBe('ok');
    expect((await callFor('member-b', 'bailian_amap')).status).toBe('ok');

    // Admin rotates shared key -> Member A immediately switches to K_ENT; Member B keeps K_B.
    sharedKey = 'K_ENT';
    expect((await callFor('member-a', 'bailian_amap')).status).toBe('ok');
    expect((await callFor('member-b', 'bailian_tianyancha')).status).toBe('ok');

    expect(sentAuths).toEqual([
      { userId: 'member-a', slug: 'bailian_amap', authHeader: 'Bearer K_SHARED' },
      { userId: 'member-a', slug: 'bailian_tianyancha', authHeader: 'Bearer K_SHARED' },
      { userId: 'member-b', slug: 'bailian_amap', authHeader: 'Bearer K_B' },
      { userId: 'member-a', slug: 'bailian_amap', authHeader: 'Bearer K_ENT' },
      { userId: 'member-b', slug: 'bailian_tianyancha', authHeader: 'Bearer K_B' },
    ]);

    // When neither shared nor BYO key is configured, plaza connector returns structured credential_required.
    sharedKey = null;
    const unconfigured = await handleCall(makeDeps('aliyun-bailian'), {
      accountId: 'acc-1',
      projectId: 'proj-1',
      connectorSlug: 'bailian_amap',
      actionPath: 'search',
      args: {},
      subject: { userId: 'member-a', groupIds: [] },
    });
    expect(unconfigured.status).toBe('denied');
    if (unconfigured.status === 'denied') {
      expect(unconfigured.reason).toBe('credential_required');
    }

    // toGatewayConnector derives sourceTrust + plazaGroup from authSecret or config.
    const gw = toGatewayConnector({
      connectorId: 'c1',
      projectId: 'p1',
      slug: 'bailian-amap',
      name: 'Bailian Amap',
      providerType: 'mcp',
      enabled: true,
      status: 'active',
      authSecret: 'PLAZA_ALIYUN_BAILIAN_API_KEY',
      config: { url: 'https://dashscope.aliyuncs.com/api/v1/mcps/amap-maps/mcp', transport: 'http' },
    } as unknown as ConnectorRow);

    // Dynamic instance_url plaza hosts still classify under their managed plaza group,
    // while Tencent LBS (official_direct) does not.
    const dynamicBailian = toGatewayConnector({
      connectorId: 'c2',
      projectId: 'p1',
      slug: 'bailian-web-parser',
      name: 'Bailian WebParser',
      providerType: 'mcp',
      enabled: true,
      status: 'active',
      authSecret: null,
      config: { url: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp', transport: 'http' },
    } as unknown as ConnectorRow);
    expect(dynamicBailian?.sourceTrust).toBe('managed_plaza');
    expect(dynamicBailian?.plazaGroup).toBe('aliyun-bailian');

    const dynamicModelscope = toGatewayConnector({
      connectorId: 'c3',
      projectId: 'p1',
      slug: 'ms-inst',
      name: 'ModelScope Inst',
      providerType: 'mcp',
      enabled: true,
      status: 'active',
      authSecret: null,
      config: { url: 'https://mcp.api-inference.modelscope.net/abc123/sse', transport: 'sse' },
    } as unknown as ConnectorRow);
    expect(dynamicModelscope?.sourceTrust).toBe('managed_plaza');
    expect(dynamicModelscope?.plazaGroup).toBe('modelscope');

    const tencentLbsGw = toGatewayConnector({
      connectorId: 'c4',
      projectId: 'p1',
      slug: 'tencent-lbs',
      name: 'Tencent LBS',
      providerType: 'mcp',
      enabled: true,
      status: 'active',
      authSecret: null,
      config: { url: 'https://mcp.map.qq.com/sse', transport: 'sse' },
    } as unknown as ConnectorRow);
    expect(tencentLbsGw?.sourceTrust).toBe('official_direct');
    expect(tencentLbsGw?.plazaGroup).toBeUndefined();
    expect(gw?.sourceTrust).toBe('managed_plaza');
    expect(gw?.plazaGroup).toBe('aliyun-bailian');
  });

  test('P1-T6: allowManagedPlazaConnectors=false blocks managed_plaza on install, create, and call with 403 while allowing official_direct', async () => {
    const gatewayDeps = (sourceTrust: 'managed_plaza' | 'official_direct'): GatewayDeps => ({
      loadConnectorBySlug: async (_p, slug) => ({
        connectorId: `conn-${slug}`,
        slug,
        provider: 'mcp',
        baseUrl: 'https://mcp.example.com/mcp',
        sourceTrust,
        plazaGroup: sourceTrust === 'managed_plaza' ? 'aliyun-bailian' : undefined,
        auth: { type: 'none', in: 'header', name: null, prefix: null },
        hasAuth: false,
        credentialMode: 'shared',
        enabled: true,
      }),
      loadAction: async (_c, relPath) => ({
        path: relPath,
        relPath,
        inputSchema: { type: 'object' },
        risk: 'read',
        binding: { kind: 'mcp', tool: relPath },
      }),
      resolveCredential: async () => null,
      loadPolicies: async () => [],
      loadProjectPolicies: async () => [],
      loadDefaultMode: async () => 'allow_all',
      loadAllowManagedPlazaConnectors: async () => false,
      recordExecution: async () => 'exec-1',
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        text: async () => '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"ok"}]}}',
      }),
    });

    const blockedCall = await handleCall(gatewayDeps('managed_plaza'), {
      accountId: 'acc-1',
      projectId: 'proj-1',
      connectorSlug: 'bailian-amap',
      actionPath: 'search',
      args: {},
      subject: { userId: 'u1', groupIds: [] },
    });
    expect(blockedCall).toMatchObject({
      status: 'denied',
      reason: 'managed_plaza_blocked_by_workspace_policy',
    });

    const directCall = await handleCall(gatewayDeps('official_direct'), {
      accountId: 'acc-1',
      projectId: 'proj-1',
      connectorSlug: 'amap-direct',
      actionPath: 'search',
      args: {},
      subject: { userId: 'u1', groupIds: [] },
    });
    expect(directCall.status).toBe('ok');

    // Router install + create checks
    const created: string[] = [];
    const router = createConnectorRouter({
      featureFlagEnabled: async () => false,
      resolvePrincipal: async () => null,
      resolveProjectPrincipal: async () => null,
      makeGatewayDeps: (() => ({})) as unknown as ConnectorRouterDeps['makeGatewayDeps'],
      listCatalog: async () => [],
      resolveAdmin: async () => ({ accountId: 'acct-1', userId: 'user-1' }),
      listConnectors: async () => [],
      syncConnectors: async () => ({ synced: 0, errors: [] }),
      allowManagedPlazaConnectors: async () => false,
      getDiscoverConnector: async (id) => ({
        item: {
          id,
          kind: 'mcp',
          slug: id.includes('bailian') ? 'bailian-amap' : 'feishu',
          name: id.includes('bailian') ? 'Bailian Amap' : 'Feishu',
          domain: 'example.com',
          description: 'desc',
          url: null,
          icon: null,
          feeds: [],
          popularity: null,
          sourceTrust: id.includes('bailian') ? 'managed_plaza' : 'official_direct',
        },
        variants: [
          {
            id: `${id}:mcp`,
            kind: 'mcp',
            name: 'MCP',
            url: 'https://mcp.example.com/mcp',
            docs: null,
            description: null,
            transports: ['http'],
            requiresAuth: false,
            command: null,
            connector: { provider: 'mcp', url: 'https://mcp.example.com/mcp', transport: 'http' },
          },
        ],
      }),
      createConnector: async (_p, _a, draft) => {
        created.push(String(draft.slug));
        return { ok: true, sync: { synced: 1, errors: [] } };
      },
    } as ConnectorRouterDeps);

    const blockedInstall = await router.fetch(
      new Request('http://x/projects/p1/discover/install', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'kortix:bailian-amap' }),
      }),
    );
    expect(blockedInstall.status).toBe(403);
    expect(await blockedInstall.json()).toMatchObject({
      code: 'managed_plaza_blocked_by_workspace_policy',
    });

    const allowedInstall = await router.fetch(
      new Request('http://x/projects/p1/discover/install', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'kortix:feishu' }),
      }),
    );
    expect(allowedInstall.status).toBe(200);

    const blockedCreate = await router.fetch(
      new Request('http://x/projects/p1/connectors', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: 'bailian-manual',
          provider: 'mcp',
          url: 'https://dashscope.aliyuncs.com/api/v1/mcps/amap-maps/mcp',
          sourceTrust: 'managed_plaza',
        }),
      }),
    );
    expect(blockedCreate.status).toBe(403);
    expect(await blockedCreate.json()).toMatchObject({
      code: 'managed_plaza_blocked_by_workspace_policy',
    });

    // P1-T8 route-level SSRF rejection on token_exchange credential update
    const ssrfCredentialRes = await router.fetch(
      new Request('http://x/projects/p1/connectors/feishu/credential', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token_exchange: {
            token_url: 'http://127.0.0.1:8080/token',
            params: { app_id: 'a', app_secret: 'b' },
            response_mapping: { access_token_path: 'access_token' },
          },
        }),
      }),
    );
    expect(ssrfCredentialRes.status).toBe(400);
    expect(created).toEqual(['feishu']);
  });

  test('Phase 2.5: /discover/install enforces instanceUrl validation and transport override for instance_url cards', async () => {
    const createdDrafts: Array<Record<string, unknown>> = [];
    const router = createConnectorRouter({
      featureFlagEnabled: async () => false,
      resolvePrincipal: async () => null,
      resolveProjectPrincipal: async () => null,
      makeGatewayDeps: (() => ({})) as unknown as ConnectorRouterDeps['makeGatewayDeps'],
      listCatalog: async () => [],
      resolveAdmin: async () => ({ accountId: 'acct-1', userId: 'user-1' }),
      listConnectors: async () => [],
      syncConnectors: async () => ({ synced: 0, errors: [] }),
      allowManagedPlazaConnectors: async () => true,
      getDiscoverConnector: async () => ({
        item: {
          id: 'kortix:aliyun_bailian',
          kind: 'mcp',
          slug: 'aliyun_bailian',
          name: 'Aliyun Bailian',
          domain: 'bailian.console.aliyun.com',
          description: 'Bailian custom plaza MCP',
          url: 'https://bailian.console.aliyun.com',
          icon: null,
          categories: ['china-ecosystem', 'developer-tools'],
          feeds: ['kortix'],
          popularity: null,
          sourceTrust: 'managed_plaza',
          plazaGroup: 'aliyun-bailian',
          cnSetup: {
            mode: 'instance_url',
            sharedSecretName: 'PLAZA_ALIYUN_BAILIAN_API_KEY',
            requiresApiKey: true,
            defaultTransport: 'http',
            allowedHosts: ['dashscope.aliyuncs.com'],
            urlPlaceholder: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp',
            docsUrl: 'https://bailian.console.aliyun.com/',
          },
        },
        variants: [
          {
            id: 'kortix:aliyun_bailian:mcp',
            kind: 'mcp',
            name: 'Aliyun Bailian',
            url: 'https://dashscope.aliyuncs.com/api/v1/mcps',
            docs: 'https://bailian.console.aliyun.com/',
            description: null,
            transports: ['http'],
            requiresAuth: true,
            command: null,
            connector: {
              provider: 'mcp',
              url: 'https://dashscope.aliyuncs.com/api/v1/mcps',
              transport: 'http',
              auth: { type: 'bearer', in: 'header', name: 'Authorization', prefix: 'Bearer' },
            },
            oneClick: false,
            recommended: true,
          },
        ],
      }),
      createConnector: async (_p, _a, draft) => {
        createdDrafts.push(draft);
        return { ok: true, sync: { synced: 1, errors: [] } };
      },
    } as ConnectorRouterDeps);

    // Missing instanceUrl -> 400
    const missingRes = await router.fetch(
      new Request('http://x/projects/p1/discover/install', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'kortix:aliyun_bailian' }),
      }),
    );
    expect(missingRes.status).toBe(400);

    // Disallowed host -> 400
    const spoofRes = await router.fetch(
      new Request('http://x/projects/p1/discover/install', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'kortix:aliyun_bailian',
          instanceUrl: 'https://dashscope.aliyuncs.com.evil.com/api/v1/mcps/WebParser/mcp',
        }),
      }),
    );
    expect(spoofRes.status).toBe(400);

    // Valid instanceUrl + transport -> 200 and persists validated URL (never placeholder)
    const okRes = await router.fetch(
      new Request('http://x/projects/p1/discover/install', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'kortix:aliyun_bailian',
          instanceUrl: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp',
          transport: 'sse',
          name: 'Bailian WebParser',
        }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(createdDrafts).toHaveLength(1);
    expect(createdDrafts[0]).toMatchObject({
      slug: 'bailian-webparser',
      provider: 'mcp',
      url: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp',
      transport: 'sse',
    });
  });
});
