import { afterEach, describe, expect, test } from 'bun:test';
import {
  clearWeComTokenCache,
  resolveWeComProxyUrl,
  WeComApiError,
  wecomGetAccessToken,
  wecomGetUser,
  wecomSendMarkdownMessage,
  wecomSendTemplateCard,
  wecomSendTextMessage,
  wecomUpdateTemplateCard,
  type WeComFetchFn,
} from './api';

const ORIGINAL_PROXY_ENV = process.env.KORTIX_WECOM_EGRESS_PROXY_URL;

afterEach(() => {
  clearWeComTokenCache();
  if (ORIGINAL_PROXY_ENV === undefined) {
    delete process.env.KORTIX_WECOM_EGRESS_PROXY_URL;
  } else {
    process.env.KORTIX_WECOM_EGRESS_PROXY_URL = ORIGINAL_PROXY_ENV;
  }
});

describe('wecomGetAccessToken & proxy resolution', () => {
  test('caches per (corpId, agentId), refreshes 60s early, dedupes concurrent fetches, and passes egress proxy', async () => {
    process.env.KORTIX_WECOM_EGRESS_PROXY_URL = 'http://egress.internal:3128';
    expect(resolveWeComProxyUrl()).toBe('http://egress.internal:3128/');

    let nowMs = 2_000_000;
    let calls = 0;
    let seenProxy: string | undefined;
    let resolveFirst!: (res: Response) => void;

    const fetchFn: WeComFetchFn = async (input, init) => {
      calls += 1;
      seenProxy = init?.proxy;
      const u = new URL(String(input));
      expect(u.origin).toBe('https://qyapi.weixin.qq.com');
      expect(u.pathname).toBe('/cgi-bin/gettoken');
      expect(u.searchParams.get('corpid')).toBe('ww_corp_1');
      expect(u.searchParams.get('corpsecret')).toBe('wc_secret_abc');

      if (calls === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Response.json({ errcode: 0, errmsg: 'ok', access_token: `wc_tok_${calls}`, expires_in: 7200 });
    };

    const creds = { corpId: 'ww_corp_1', corpSecret: 'wc_secret_abc', agentId: 1000002 };
    const p1 = wecomGetAccessToken(creds, { fetchFn, nowFn: () => nowMs });
    const p2 = wecomGetAccessToken(creds, { fetchFn, nowFn: () => nowMs });
    resolveFirst(
      Response.json({ errcode: 0, errmsg: 'ok', access_token: 'wc_tok_1', expires_in: 300 }),
    );
    const [t1, t2] = await Promise.all([p1, p2]);
    expect(t1).toBe('wc_tok_1');
    expect(t2).toBe('wc_tok_1');
    expect(calls).toBe(1);
    expect(seenProxy).toBe('http://egress.internal:3128/');

    // Still cached with 61s remaining
    nowMs += 239_000;
    expect(await wecomGetAccessToken(creds, { fetchFn, nowFn: () => nowMs })).toBe('wc_tok_1');
    expect(calls).toBe(1);

    // Refreshes inside 60s margin
    nowMs += 2_000;
    expect(await wecomGetAccessToken(creds, { fetchFn, nowFn: () => nowMs })).toBe('wc_tok_2');
    expect(calls).toBe(2);

    // Different agentId under same corpId uses distinct cache slot
    const otherAgent = { ...creds, agentId: 1000003 };
    expect(await wecomGetAccessToken(otherAgent, { fetchFn, nowFn: () => nowMs })).toBe('wc_tok_3');
    expect(calls).toBe(3);
  });

  test('redacts corpSecret, access_token, and query credentials from error messages', async () => {
    const secret = 'wc_secret_very_private';
    const leakedToken = 'wc_tok_leaked_99999';
    const fetchFn: WeComFetchFn = async () =>
      new Response(
        JSON.stringify({
          errcode: 40001,
          errmsg: `invalid secret at ?corpid=ww1&corpsecret=${secret}&access_token=${leakedToken}`,
        }),
        { status: 200 },
      );

    let caught: unknown;
    try {
      await wecomGetAccessToken(
        { corpId: 'ww1', corpSecret: secret, agentId: 1000001 },
        { fetchFn, proxyUrl: null },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(WeComApiError);
    const apiErr = caught as WeComApiError;
    expect(apiErr.isAuthError).toBe(true);
    expect(apiErr.message).not.toContain(secret);
    expect(apiErr.message).not.toContain(leakedToken);
    expect(apiErr.message).not.toContain('corpid=ww1');
    expect(apiErr.message).toContain('[redacted]');
  });

  test('rejects invalid proxy protocol', () => {
    expect(() => resolveWeComProxyUrl({ proxyUrl: 'socks5://127.0.0.1:1080' })).toThrow(
      WeComApiError,
    );
  });
});

describe('WeCom messaging, template_card, update_template_card, and user/get', () => {
  test('sends text, markdown, template_card, updates template_card, fetches user, and retries once on 42001', async () => {
    let tokenCalls = 0;
    let textSendCalls = 0;
    const seenCalls: Array<{ path: string; method?: string; token: string | null; body?: unknown }> = [];

    const fetchFn: WeComFetchFn = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/cgi-bin/gettoken') {
        tokenCalls += 1;
        return Response.json({
          errcode: 0,
          errmsg: 'ok',
          access_token: `tok_wc_${tokenCalls}`,
          expires_in: 7200,
        });
      }

      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      seenCalls.push({
        path: url.pathname,
        method: init?.method,
        token: url.searchParams.get('access_token'),
        body,
      });

      if (url.pathname === '/cgi-bin/message/send') {
        if (body?.msgtype === 'text') {
          textSendCalls += 1;
          if (textSendCalls === 1) {
            return Response.json({ errcode: 42001, errmsg: 'access_token expired' });
          }
          return Response.json({ errcode: 0, errmsg: 'ok', msgid: 'msg_txt_1' });
        }
        if (body?.msgtype === 'markdown') {
          return Response.json({ errcode: 0, errmsg: 'ok', msgid: 'msg_md_1' });
        }
        if (body?.msgtype === 'template_card') {
          return Response.json({
            errcode: 0,
            errmsg: 'ok',
            msgid: 'msg_card_1',
            response_code: 'rc_123',
          });
        }
      }

      if (url.pathname === '/cgi-bin/message/update_template_card') {
        return Response.json({ errcode: 0, errmsg: 'ok' });
      }

      if (url.pathname === '/cgi-bin/user/get') {
        expect(url.searchParams.get('userid')).toBe('zhangsan');
        return Response.json({
          errcode: 0,
          errmsg: 'ok',
          userid: 'zhangsan',
          name: 'Zhang San',
          email: 'zhangsan@example.test',
          department: [1, 2],
        });
      }

      return new Response('not found', { status: 404 });
    };

    const creds = { corpId: 'ww_test', corpSecret: 'sec_test', agentId: 1000005 };
    const opts = { fetchFn, proxyUrl: null };

    const txt = await wecomSendTextMessage(creds, { toUser: 'zhangsan', content: 'hello' }, opts);
    expect(txt.msgId).toBe('msg_txt_1');
    expect(tokenCalls).toBe(2);
    expect(textSendCalls).toBe(2);

    const md = await wecomSendMarkdownMessage(
      creds,
      { toUser: 'zhangsan', content: '**bold**' },
      opts,
    );
    expect(md.msgId).toBe('msg_md_1');

    const card = await wecomSendTemplateCard(
      creds,
      {
        toUser: 'zhangsan',
        templateCard: { card_type: 'button_interaction', task_id: 'ka_1' },
      },
      opts,
    );
    expect(card.msgId).toBe('msg_card_1');
    expect(card.responseCode).toBe('rc_123');

    const upd = await wecomUpdateTemplateCard(
      creds,
      {
        userIds: ['zhangsan'],
        responseCode: 'rc_123',
        button: { replace_name: 'Approved · Alice' },
      },
      opts,
    );
    expect(upd.errcode).toBe(0);

    const user = await wecomGetUser(creds, { userId: 'zhangsan' }, opts);
    expect(user).toEqual({
      userId: 'zhangsan',
      name: 'Zhang San',
      email: 'zhangsan@example.test',
      department: [1, 2],
    });

    const updateCall = seenCalls.find((c) => c.path === '/cgi-bin/message/update_template_card');
    expect(updateCall?.token).toBe('tok_wc_2');
    expect(updateCall?.body).toEqual({
      agentid: 1000005,
      response_code: 'rc_123',
      userids: ['zhangsan'],
      button: { replace_name: 'Approved · Alice' },
    });
  });
});
