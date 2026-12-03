import { afterEach, describe, expect, test } from 'bun:test';
import {
  clearDingTalkTokenCache,
  DingTalkApiError,
  dingtalkGetAccessToken,
  dingtalkOpenStreamConnection,
  dingtalkReplyViaSessionWebhook,
  dingtalkSendBatchOtoMessage,
  dingtalkSendGroupMessage,
  dingtalkUpdateCard,
  isTrustedDingTalkWebhookUrl,
  type DingTalkFetchFn,
} from './api';

afterEach(() => {
  clearDingTalkTokenCache();
});

describe('isTrustedDingTalkWebhookUrl', () => {
  test('allows only https://*.dingtalk.com and blocks http, userinfo, trailing dot, and spoofed domains', () => {
    expect(isTrustedDingTalkWebhookUrl('https://oapi.dingtalk.com/robot/sendBySession?session=abc')).toBe(true);
    expect(isTrustedDingTalkWebhookUrl('https://dingtalk.com/webhook')).toBe(true);
    expect(isTrustedDingTalkWebhookUrl('https://api.dingtalk.com/v1.0/gateway/connections/open')).toBe(true);

    // Non-HTTPS, userinfo, trailing dot, spoofed hosts
    expect(isTrustedDingTalkWebhookUrl('http://oapi.dingtalk.com/robot/sendBySession')).toBe(false);
    expect(isTrustedDingTalkWebhookUrl('https://user:pass@oapi.dingtalk.com/robot/send')).toBe(false);
    expect(isTrustedDingTalkWebhookUrl('https://oapi.dingtalk.com./robot/send')).toBe(false);
    expect(isTrustedDingTalkWebhookUrl('https://dingtalk.com.evil.com/robot/send')).toBe(false);
    expect(isTrustedDingTalkWebhookUrl('https://evildingtalk.com/robot/send')).toBe(false);
    expect(isTrustedDingTalkWebhookUrl('not-a-url')).toBe(false);

    // Loopback allowed ONLY with allowUnsafeTestUrl: true
    expect(isTrustedDingTalkWebhookUrl('http://127.0.0.1:8080/session')).toBe(false);
    expect(isTrustedDingTalkWebhookUrl('http://127.0.0.1:8080/session', true)).toBe(true);
    expect(isTrustedDingTalkWebhookUrl('http://localhost:8080/session', true)).toBe(true);
    expect(isTrustedDingTalkWebhookUrl('https://dingtalk.com.evil.com/session', true)).toBe(false);
  });
});

describe('dingtalkGetAccessToken', () => {
  test('caches per appKey, refreshes 60s before expiry, and dedupes concurrent refreshes', async () => {
    let nowMs = 1_000_000;
    let calls = 0;
    let resolveFirst!: (res: Response) => void;

    const fetchFn: DingTalkFetchFn = async (input, init) => {
      calls += 1;
      expect(String(input)).toBe('https://api.dingtalk.com/v1.0/oauth2/accessToken');
      expect(init?.method).toBe('POST');
      const body = JSON.parse(String(init?.body ?? '{}'));
      expect(body).toEqual({ appKey: 'ding_key_1', appSecret: 'dt_secret_xyz987' });

      if (calls === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Response.json({ accessToken: `tok_${calls}`, expireIn: 7200 });
    };

    const creds = { appKey: 'ding_key_1', appSecret: 'dt_secret_xyz987' };
    const p1 = dingtalkGetAccessToken(creds, { fetchFn, nowFn: () => nowMs });
    const p2 = dingtalkGetAccessToken(creds, { fetchFn, nowFn: () => nowMs });

    resolveFirst(Response.json({ accessToken: 'tok_1', expireIn: 300 }));
    const [t1, t2] = await Promise.all([p1, p2]);
    expect(t1).toBe('tok_1');
    expect(t2).toBe('tok_1');
    expect(calls).toBe(1);

    // Within margin (239s elapsed of 300s -> 61s remaining): served from cache
    nowMs += 239_000;
    expect(await dingtalkGetAccessToken(creds, { fetchFn, nowFn: () => nowMs })).toBe('tok_1');
    expect(calls).toBe(1);

    // Within 60s margin (241s elapsed -> 59s remaining): refreshes
    nowMs += 2_000;
    expect(await dingtalkGetAccessToken(creds, { fetchFn, nowFn: () => nowMs })).toBe('tok_2');
    expect(calls).toBe(2);
  });

  test('redacts appSecret and accessToken from upstream error messages', async () => {
    const secret = 'dt_super_secret_999';
    const leakedToken = 'dt_tok_leaked_12345';
    const fetchFn: DingTalkFetchFn = async () =>
      new Response(
        JSON.stringify({
          code: 'InvalidClientIdOrSecret',
          message: `bad secret ${secret} and token ${leakedToken}`,
          accessToken: leakedToken,
        }),
        { status: 400 },
      );

    let caught: unknown;
    try {
      await dingtalkGetAccessToken({ appKey: 'k1', appSecret: secret }, { fetchFn });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DingTalkApiError);
    const apiErr = caught as DingTalkApiError;
    expect(apiErr.isAuthError).toBe(true);
    expect(apiErr.message).not.toContain(secret);
    expect(apiErr.message).not.toContain(leakedToken);
    expect(apiErr.message).toContain('[redacted]');
  });
});

describe('DingTalk REST & Stream open methods', () => {
  test('dingtalkOpenStreamConnection sends clientId, clientSecret, default subscriptions, and ua', async () => {
    let seenBody: unknown;
    const fetchFn: DingTalkFetchFn = async (input, init) => {
      expect(String(input)).toBe('https://api.dingtalk.com/v1.0/gateway/connections/open');
      seenBody = JSON.parse(String(init?.body ?? '{}'));
      return Response.json({
        endpoint: 'wss://wss-open-connection.dingtalk.com:443/connect',
        ticket: 'ticket_abc_123',
      });
    };

    const res = await dingtalkOpenStreamConnection(
      { appKey: 'ding_app', appSecret: 'ding_sec_1234' },
      {},
      { fetchFn },
    );

    expect(res).toEqual({
      endpoint: 'wss://wss-open-connection.dingtalk.com:443/connect',
      ticket: 'ticket_abc_123',
    });
    expect(seenBody).toEqual({
      clientId: 'ding_app',
      clientSecret: 'ding_sec_1234',
      subscriptions: [
        { type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' },
        { type: 'CALLBACK', topic: '/v1.0/card/instances/callback' },
      ],
      ua: 'kortix-dingtalk-stream/1.0',
    });
  });

  test('dingtalkReplyViaSessionWebhook rejects untrusted URLs before calling fetch and sends to trusted URL', async () => {
    let called = false;
    const fetchFn: DingTalkFetchFn = async (input, init) => {
      called = true;
      expect(String(input)).toBe('https://oapi.dingtalk.com/robot/sendBySession?session=s1');
      expect(JSON.parse(String(init?.body ?? '{}'))).toEqual({ msgtype: 'text', text: { content: 'hi' } });
      return Response.json({ errcode: 0, errmsg: 'ok' });
    };

    await expect(
      dingtalkReplyViaSessionWebhook(
        {
          sessionWebhook: 'https://dingtalk.com.evil.com/robot/sendBySession?session=s1',
          payload: { msgtype: 'text', text: { content: 'hi' } },
        },
        { fetchFn },
      ),
    ).rejects.toThrow(DingTalkApiError);
    expect(called).toBe(false);

    const okRes = await dingtalkReplyViaSessionWebhook(
      {
        sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=s1',
        payload: { msgtype: 'text', text: { content: 'hi' } },
      },
      { fetchFn },
    );
    expect(called).toBe(true);
    expect(okRes).toEqual({ errcode: 0, errmsg: 'ok' });
  });

  test('batchSend OTO, groupMessages/send, card update, and single auto-retry on expired token', async () => {
    let tokenCalls = 0;
    let otoCalls = 0;
    const seenRequests: Array<{ url: string; method?: string; token: string | null; body: unknown }> = [];

    const fetchFn: DingTalkFetchFn = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        tokenCalls += 1;
        return Response.json({ accessToken: `dt_tok_${tokenCalls}`, expireIn: 7200 });
      }
      const parsedBody = JSON.parse(String(init?.body ?? '{}'));
      seenRequests.push({
        url,
        method: init?.method,
        token: headers.get('x-acs-dingtalk-access-token'),
        body: parsedBody,
      });

      if (url.endsWith('/v1.0/robot/oToMessages/batchSend')) {
        otoCalls += 1;
        if (otoCalls === 1) {
          return new Response(JSON.stringify({ code: 'InvalidAuthentication', message: 'expired' }), {
            status: 401,
          });
        }
        return Response.json({ processQueryKey: 'pqk_oto_1', invalidStaffIdList: [] });
      }
      if (url.endsWith('/v1.0/robot/groupMessages/send')) {
        return Response.json({ processQueryKey: 'pqk_grp_1' });
      }
      if (url.endsWith('/v1.0/card/instances')) {
        return Response.json({ result: true });
      }
      return new Response('unexpected', { status: 404 });
    };

    const creds = { appKey: 'ding_k', appSecret: 'ding_secret_val' };

    const oto = await dingtalkSendBatchOtoMessage(
      creds,
      {
        robotCode: 'rb_1',
        userIds: ['staff_1'],
        msgKey: 'sampleText',
        msgParam: { content: 'hello' },
      },
      { fetchFn },
    );
    expect(oto.processQueryKey).toBe('pqk_oto_1');
    expect(tokenCalls).toBe(2);
    expect(otoCalls).toBe(2);

    const grp = await dingtalkSendGroupMessage(
      creds,
      {
        robotCode: 'rb_1',
        openConversationId: 'cid_1',
        msgKey: 'sampleMarkdown',
        msgParam: { title: 'Hi', text: 'world' },
      },
      { fetchFn },
    );
    expect(grp.processQueryKey).toBe('pqk_grp_1');

    const upd = await dingtalkUpdateCard(
      creds,
      {
        outTrackId: 'track_1',
        cardData: { cardParamMap: { status: 'approved' } },
        cardUpdateOptions: { updateCardDataByKey: true },
      },
      { fetchFn },
    );
    expect(upd).toEqual({ result: true });

    const lastReq = seenRequests[seenRequests.length - 1]!;
    expect(lastReq.method).toBe('PUT');
    expect(lastReq.token).toBe('dt_tok_2');
    expect(lastReq.body).toEqual({
      outTrackId: 'track_1',
      cardData: { cardParamMap: { status: 'approved' } },
      cardUpdateOptions: { updateCardDataByKey: true },
    });
  });
});
