import { beforeEach, describe, expect, test } from 'bun:test';
import { UnsafeEgressError } from '../../shared/ssrf-guard';
import {
  fetchFeishuAvatarPhoto,
  isTrustedFeishuAvatarUrl,
  serializeFeishuInstallation,
} from './access';
import {
  clearFeishuTokenCache,
  FeishuApiError,
  feishuAddReaction,
  feishuDeleteReaction,
  feishuGetBotInfo,
  feishuGetMessageChatId,
  feishuGetTenantAccessToken,
  feishuGetUser,
  feishuPatchMessage,
  feishuReplyMessage,
  feishuSendMessage,
  type FeishuFetchFn,
} from './api';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('feishu REST api & tenant_access_token cache', () => {
  beforeEach(() => {
    clearFeishuTokenCache();
  });

  test('caches tenant_access_token per (region, appId), dedupes in-flight refreshes, and refreshes 60s early', async () => {
    let now = 1_000_000;
    let calls = 0;
    let resolveFirst!: (res: Response) => void;

    const fetchFn: FeishuFetchFn = async (input) => {
      calls += 1;
      const url = String(input);
      if (calls === 1) {
        expect(url).toBe('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal');
        return await new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      if (url.includes('open.larksuite.com')) {
        return jsonResponse({ code: 0, msg: 'ok', tenant_access_token: 't-intl-token-001', expire: 3600 });
      }
      return jsonResponse({ code: 0, msg: 'ok', tenant_access_token: `t-cn-token-00${calls}`, expire: 120 });
    };

    const creds = { region: 'cn' as const, appId: 'cli_app_1', appSecret: 'sec_test_123456' };

    // Concurrent calls share one in-flight fetch.
    const p1 = feishuGetTenantAccessToken(creds, { fetchFn, nowFn: () => now });
    const p2 = feishuGetTenantAccessToken(creds, { fetchFn, nowFn: () => now });
    resolveFirst(jsonResponse({ code: 0, msg: 'ok', tenant_access_token: 't-cn-token-001', expire: 120 }));

    expect(await p1).toBe('t-cn-token-001');
    expect(await p2).toBe('t-cn-token-001');
    expect(calls).toBe(1);

    // 59s elapsed (61s left > 60s margin): served from cache.
    now += 59_000;
    expect(await feishuGetTenantAccessToken(creds, { fetchFn, nowFn: () => now })).toBe('t-cn-token-001');
    expect(calls).toBe(1);

    // Different region has an independent cache slot.
    const intlToken = await feishuGetTenantAccessToken(
      { region: 'intl', appId: 'cli_app_1', appSecret: 'sec_test_123456' },
      { fetchFn, nowFn: () => now },
    );
    expect(intlToken).toBe('t-intl-token-001');
    expect(calls).toBe(2);

    // 61s elapsed (59s left < 60s margin): refreshes CN token automatically.
    now += 2_000;
    expect(await feishuGetTenantAccessToken(creds, { fetchFn, nowFn: () => now })).toBe('t-cn-token-003');
    expect(calls).toBe(3);

    // Clearing only CN leaves intl cached.
    clearFeishuTokenCache('cn', 'cli_app_1');
    expect(
      await feishuGetTenantAccessToken(
        { region: 'intl', appId: 'cli_app_1', appSecret: 'sec_test_123456' },
        { fetchFn, nowFn: () => now },
      ),
    ).toBe('t-intl-token-001');
    expect(calls).toBe(3);
  });

  test('redacts app_secret and tenant_access_token from upstream error messages', async () => {
    const secret = 'sec_super_secret_value_999';
    const token = 't-sensitive_token_value_999';

    const fetchFn: FeishuFetchFn = async (input) => {
      const url = String(input);
      if (url.includes('tenant_access_token')) {
        return jsonResponse({ code: 10014, msg: `bad secret ${secret} and Bearer ${token}` }, 400);
      }
      return jsonResponse({ code: 99991400, msg: `failed with ${token} and ${secret}` }, 400);
    };

    try {
      await feishuGetTenantAccessToken(
        { region: 'cn', appId: 'cli_bad', appSecret: secret },
        { fetchFn },
      );
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(FeishuApiError);
      const apiErr = err as FeishuApiError;
      expect(apiErr.isAuthError).toBe(true);
      expect(apiErr.code).toBe(10014);
      expect(apiErr.message).not.toContain(secret);
      expect(apiErr.message).not.toContain(token);
      expect(apiErr.message).toContain('[redacted]');
    }

    try {
      await feishuGetBotInfo({ region: 'cn', tenantAccessToken: token }, { fetchFn });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(FeishuApiError);
      expect((err as Error).message).not.toContain(token);
      expect((err as Error).message).toContain('[redacted]');
    }

    // Credentials-based REST call redacts BOTH appSecret and tenantAccessToken.
    const credsFetch: FeishuFetchFn = async (input) => {
      if (String(input).includes('tenant_access_token')) {
        return jsonResponse({ code: 0, msg: 'ok', tenant_access_token: token, expire: 7200 });
      }
      return jsonResponse({ code: 99991400, msg: `failed with ${token} and ${secret}` }, 400);
    };
    try {
      await feishuGetBotInfo({ region: 'cn', appId: 'cli_red', appSecret: secret }, { fetchFn: credsFetch });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(FeishuApiError);
      expect((err as Error).message).not.toContain(token);
      expect((err as Error).message).not.toContain(secret);
    }
  });

  test('executes bot info, send/reply/patch message, add/delete reaction, and get user endpoints', async () => {
    const seen: Array<{ method: string; url: string; auth: string | null; body?: unknown }> = [];

    const fetchFn: FeishuFetchFn = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      seen.push({ method, url, auth: headers.get('authorization'), body });

      if (url.endsWith('/auth/v3/tenant_access_token/internal')) {
        return jsonResponse({ code: 0, msg: 'ok', tenant_access_token: 't-valid-token-123456', expire: 7200 });
      }
      if (url.endsWith('/bot/v3/info')) {
        return jsonResponse({
          code: 0,
          msg: 'ok',
          bot: { app_name: 'Kortix Bot', open_id: 'ou_bot_12345678', activate_status: 2 },
        });
      }
      if (url.includes('/im/v1/messages?receive_id_type=chat_id')) {
        return jsonResponse({
          code: 0,
          msg: 'ok',
          data: { message_id: 'om_sent_1', chat_id: 'oc_chat_1', root_id: 'om_root_1' },
        });
      }
      if (url.endsWith('/im/v1/messages/om_sent_1/reply')) {
        return jsonResponse({
          code: 0,
          msg: 'ok',
          data: { message_id: 'om_reply_2', parent_id: 'om_sent_1', thread_id: 'omt_1' },
        });
      }
      if (url.endsWith('/im/v1/messages/om_sent_1') && method === 'PATCH') {
        return jsonResponse({ code: 0, msg: 'ok' });
      }
      if (url.endsWith('/im/v1/messages/om_sent_1/reactions') && method === 'POST') {
        return jsonResponse({
          code: 0,
          msg: 'ok',
          data: { reaction_id: 'rx_1', reaction_type: { emoji_type: 'THUMBSUP' } },
        });
      }
      if (url.endsWith('/im/v1/messages/om_sent_1/reactions/rx_1') && method === 'DELETE') {
        return jsonResponse({ code: 0, msg: 'ok' });
      }
      if (url.includes('/contact/v3/users/ou_user_12345678?user_id_type=open_id')) {
        return jsonResponse({
          code: 0,
          msg: 'ok',
          data: {
            user: {
              open_id: 'ou_user_12345678',
              user_id: 'u_1',
              name: 'Test User',
              en_name: 'Test User',
              avatar: { avatar_240: 'https://example.com/a.png' },
            },
          },
        });
      }
      return jsonResponse({ code: 404, msg: 'unexpected' }, 404);
    };

    const auth = { region: 'cn' as const, appId: 'cli_demo', appSecret: 'sec_demo_1234' };

    const bot = await feishuGetBotInfo(auth, { fetchFn });
    expect(bot).toEqual({ appName: 'Kortix Bot', openId: 'ou_bot_12345678', activateStatus: 2 });

    const sent = await feishuSendMessage(
      auth,
      {
        receiveIdType: 'chat_id',
        receiveId: 'oc_chat_1',
        msgType: 'text',
        content: { text: 'hello' },
        uuid: 'req_1',
      },
      { fetchFn },
    );
    expect(sent.messageId).toBe('om_sent_1');
    expect(sent.chatId).toBe('oc_chat_1');

    const reply = await feishuReplyMessage(
      auth,
      {
        messageId: 'om_sent_1',
        msgType: 'interactive',
        content: { header: { title: { tag: 'plain_text', content: 'Card' } } },
        replyInThread: true,
      },
      { fetchFn },
    );
    expect(reply.messageId).toBe('om_reply_2');
    expect(reply.threadId).toBe('omt_1');

    await feishuPatchMessage(auth, { messageId: 'om_sent_1', content: { elements: [] } }, { fetchFn });

    const reaction = await feishuAddReaction(
      auth,
      { messageId: 'om_sent_1', emojiType: 'THUMBSUP' },
      { fetchFn },
    );
    expect(reaction).toEqual({ reactionId: 'rx_1', emojiType: 'THUMBSUP' });

    await feishuDeleteReaction(auth, { messageId: 'om_sent_1', reactionId: 'rx_1' }, { fetchFn });

    const user = await feishuGetUser(auth, { openId: 'ou_user_12345678' }, { fetchFn });
    expect(user).toEqual({
      openId: 'ou_user_12345678',
      userId: 'u_1',
      name: 'Test User',
      enName: 'Test User',
      avatarUrl: 'https://example.com/a.png',
    });

    // Only one token fetch occurred across all 7 REST calls.
    expect(seen.filter((s) => s.url.includes('tenant_access_token')).length).toBe(1);
    expect(seen.find((s) => s.url.endsWith('/bot/v3/info'))?.auth).toBe('Bearer t-valid-token-123456');
  });

  test('retries once with a fresh token when Feishu returns expired-token code 99991663', async () => {
    let tokenCounter = 0;
    let botCalls = 0;

    const fetchFn: FeishuFetchFn = async (input, init) => {
      const url = String(input);
      if (url.includes('tenant_access_token')) {
        tokenCounter += 1;
        return jsonResponse({ code: 0, msg: 'ok', tenant_access_token: `t-tok-${tokenCounter}`, expire: 7200 });
      }
      botCalls += 1;
      const authHeader = new Headers(init?.headers).get('authorization');
      if (authHeader === 'Bearer t-tok-1') {
        return jsonResponse({ code: 99991663, msg: 'token expired' }, 200);
      }
      return jsonResponse({ code: 0, msg: 'ok', bot: { app_name: 'RetryBot', open_id: 'ou_bot_retry123' } });
    };

    const bot = await feishuGetBotInfo(
      { region: 'cn', appId: 'cli_retry', appSecret: 'sec_retry_1234' },
      { fetchFn },
    );
    expect(bot.openId).toBe('ou_bot_retry123');
    expect(tokenCounter).toBe(2);
    expect(botCalls).toBe(2);
  });

  test('rejects invalid path segments containing traversal characters', async () => {
    const fetchFn: FeishuFetchFn = async () => jsonResponse({ code: 0 });
    await expect(
      feishuPatchMessage(
        { region: 'cn', tenantAccessToken: 't-tok-12345678901234' },
        { messageId: '../evil', content: '{}' },
        { fetchFn },
      ),
    ).rejects.toThrow(FeishuApiError);
  });

  test('feishuGetMessageChatId resolves owning chat_id from GET /im/v1/messages/{message_id}', async () => {
    const fetchFn: FeishuFetchFn = async (input, init) => {
      const url = String(input);
      expect(init?.method ?? 'GET').toBe('GET');
      if (url.endsWith('/im/v1/messages/om_msg_in_chat_a')) {
        return jsonResponse({
          code: 0,
          msg: 'ok',
          data: { items: [{ message_id: 'om_msg_in_chat_a', chat_id: 'oc_chat_a1234' }] },
        });
      }
      if (url.endsWith('/im/v1/messages/om_msg_empty')) {
        return jsonResponse({ code: 0, msg: 'ok', data: { items: [] } });
      }
      return jsonResponse({ code: 404, msg: 'not found' }, 404);
    };

    const auth = { region: 'cn' as const, tenantAccessToken: 't-tok-12345678901234' };
    expect(await feishuGetMessageChatId(auth, 'om_msg_in_chat_a', { fetchFn })).toBe('oc_chat_a1234');
    expect(await feishuGetMessageChatId(auth, 'om_msg_empty', { fetchFn })).toBeNull();
    await expect(feishuGetMessageChatId(auth, '../evil', { fetchFn })).rejects.toThrow(FeishuApiError);
  });
});

describe('Feishu avatar egress guard and installation serialization', () => {
  test('isTrustedFeishuAvatarUrl enforces https, default/443 port, no creds, and trusted CDN suffix', () => {
    expect(isTrustedFeishuAvatarUrl('https://s1-imfile.feishucdn.com/static-resource/v1/a.png')).toBe(true);
    expect(isTrustedFeishuAvatarUrl('https://s1-imfile.feishucdn.com:443/static-resource/v1/a.png')).toBe(true);
    expect(isTrustedFeishuAvatarUrl('https://p1.byteimg.com/avatar.webp')).toBe(true);

    // Non-443 ports must be rejected.
    expect(isTrustedFeishuAvatarUrl('https://s1-imfile.feishucdn.com:8443/a.png')).toBe(false);
    expect(isTrustedFeishuAvatarUrl('https://s1-imfile.feishucdn.com:80/a.png')).toBe(false);
    expect(isTrustedFeishuAvatarUrl('https://s1-imfile.feishucdn.com:8080/a.png')).toBe(false);

    // Non-https, credentials, and untrusted hosts must be rejected.
    expect(isTrustedFeishuAvatarUrl('http://s1-imfile.feishucdn.com/a.png')).toBe(false);
    expect(isTrustedFeishuAvatarUrl('https://user:pass@s1-imfile.feishucdn.com/a.png')).toBe(false);
    expect(isTrustedFeishuAvatarUrl('https://evil.example/a.png')).toBe(false);
    expect(isTrustedFeishuAvatarUrl('https://feishucdn.com.evil.example/a.png')).toBe(false);
  });

  test('fetchFeishuAvatarPhoto rejects non-443 port and untrusted redirect targets via safeEgressFetch checkUrl', async () => {
    let called = false;
    const neverFetch = (async () => {
      called = true;
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }) as Parameters<typeof fetchFeishuAvatarPhoto>[2];

    // Non-443 port rejected before fetch runs.
    expect(await fetchFeishuAvatarPhoto('https://s1.feishucdn.com:8443/a.png', 1024, neverFetch)).toBeNull();
    expect(called).toBe(false);

    // Simulated redirect to untrusted host triggers checkUrl -> UnsafeEgressError -> returns null fail-closed.
    let capturedMaxRedirects: number | undefined;
    let capturedAllowHttp: boolean | undefined;
    const redirectToEvil = (async (rawUrl: string, init?: { allowHttp?: boolean; maxRedirects?: number; checkUrl?: (u: URL, from: URL | null) => void }) => {
      capturedMaxRedirects = init?.maxRedirects;
      capturedAllowHttp = init?.allowHttp;
      init?.checkUrl?.(new URL(rawUrl), null);
      // Simulate 302 redirect to an untrusted host or non-443 port.
      init?.checkUrl?.(new URL('https://attacker.example/steal.png'), new URL(rawUrl));
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }) as Parameters<typeof fetchFeishuAvatarPhoto>[2];

    expect(await fetchFeishuAvatarPhoto('https://s1.feishucdn.com/a.png', 1024, redirectToEvil)).toBeNull();
    expect(capturedAllowHttp).toBe(false);
    expect(capturedMaxRedirects).toBe(2);

    // Simulated redirect to trusted host on non-443 port is also rejected.
    const redirectToNon443 = (async (rawUrl: string, init?: { checkUrl?: (u: URL, from: URL | null) => void }) => {
      init?.checkUrl?.(new URL(rawUrl), null);
      init?.checkUrl?.(new URL('https://s1.feishucdn.com:9443/a.png'), new URL(rawUrl));
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }) as Parameters<typeof fetchFeishuAvatarPhoto>[2];

    expect(await fetchFeishuAvatarPhoto('https://s1.feishucdn.com/a.png', 1024, redirectToNon443)).toBeNull();

    // Direct UnsafeEgressError (e.g. private IP DNS resolution) also returns null fail-closed.
    const privateIpFetch = (async () => {
      throw new UnsafeEgressError('blocked private ip', 'https://s1.feishucdn.com/a.png');
    }) as Parameters<typeof fetchFeishuAvatarPhoto>[2];
    expect(await fetchFeishuAvatarPhoto('https://s1.feishucdn.com/a.png', 1024, privateIpFetch)).toBeNull();

    // Trusted URL returning bytes succeeds.
    const okFetch = (async (rawUrl: string, init?: { checkUrl?: (u: URL, from: URL | null) => void }) => {
      init?.checkUrl?.(new URL(rawUrl), null);
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200 });
    }) as Parameters<typeof fetchFeishuAvatarPhoto>[2];
    const bytes = await fetchFeishuAvatarPhoto('https://s1.feishucdn.com/a.png', 1024, okFetch);
    expect(bytes).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  });

  test('serializeFeishuInstallation exposes access_request_count and omits raw access_requests PII', () => {
    const serialized = serializeFeishuInstallation({
      projectId: 'proj-1',
      appId: 'cli_demo',
      region: 'cn',
      botOpenId: 'ou_bot12345678',
      botName: 'Demo Bot',
      allowedUserIds: ['ou_allowed123456'],
      accessRequests: [
        { id: 'ou_pending123456', username: null, first_name: 'Synthetic User', last_name: null, last_seen: '2026-01-01T00:00:00.000Z' },
        { id: 'ou_pending789012', username: null, first_name: 'Second User', last_name: null, last_seen: '2026-01-02T00:00:00.000Z' },
      ],
    });
    expect(serialized).toEqual({
      installed: true,
      app_id: 'cli_demo',
      bot_open_id: 'ou_bot12345678',
      bot_name: 'Demo Bot',
      region: 'cn',
      allowed_user_ids: ['ou_allowed123456'],
      access_request_count: 2,
    });
    expect('access_requests' in serialized).toBe(false);
  });
});
