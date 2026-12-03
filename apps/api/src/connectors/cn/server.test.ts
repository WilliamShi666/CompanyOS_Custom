import { describe, expect, test } from 'bun:test';
import { CN_SERVICES, cnMcpUrl, cnServiceForUrl, KORTIX_CN_MCP_ORIGIN } from './host';
import { dispatchCnMcp } from './server';

function rpcReq(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('cn/host + cn/server dispatchCnMcp', () => {
  test('cnServiceForUrl parses all 14 virtual CN endpoints strictly', () => {
    expect(CN_SERVICES).toHaveLength(14);
    for (const service of CN_SERVICES) {
      expect(cnMcpUrl(service)).toBe(`${KORTIX_CN_MCP_ORIGIN}/${service}`);
      expect(cnServiceForUrl(`${KORTIX_CN_MCP_ORIGIN}/${service}`)).toBe(service);
    }
    expect(cnServiceForUrl('https://cn.mcp.kortix.com/unknown')).toBeNull();
    expect(cnServiceForUrl('https://cn.mcp.kortix.com/feishu/extra')).toBeNull();
    expect(cnServiceForUrl('https://google.mcp.kortix.com/feishu')).toBeNull();
  });

  test('P2-T1: unauthenticated request returns 401 with WWW-Authenticate Bearer challenge', async () => {
    const res = await dispatchCnMcp(
      rpcReq('https://cn.mcp.kortix.com/feishu', { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('Bearer error="invalid_token"');
  });

  test('returns 404 for unknown service path and 405 for non-POST requests', async () => {
    const res404 = await dispatchCnMcp(
      rpcReq('https://cn.mcp.kortix.com/nope', { jsonrpc: '2.0', id: 1, method: 'ping' }),
    );
    expect(res404.status).toBe(404);

    const res405 = await dispatchCnMcp(
      new Request('https://cn.mcp.kortix.com/feishu', { method: 'GET' }),
    );
    expect(res405.status).toBe(405);
    expect(res405.headers.get('allow')).toBe('POST');
  });

  test('handles initialize, ping, notifications/initialized, and tools/list for feishu & wecom', async () => {
    const initRes = await dispatchCnMcp(
      rpcReq(
        'https://cn.mcp.kortix.com/feishu',
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
        { Authorization: 'Bearer tok-1' },
      ),
    );
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    expect(initBody.result.protocolVersion).toBe('2025-11-25');
    expect(initBody.result.serverInfo.name).toBe('kortix-cn-feishu');

    const notifRes = await dispatchCnMcp(
      rpcReq(
        'https://cn.mcp.kortix.com/feishu',
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { Authorization: 'Bearer tok-1' },
      ),
    );
    expect(notifRes.status).toBe(202);

    const feishuList = (await (
      await dispatchCnMcp(
        rpcReq(
          'https://cn.mcp.kortix.com/feishu',
          { jsonrpc: '2.0', id: 2, method: 'tools/list' },
          { Authorization: 'Bearer tok-1' },
        ),
      )
    ).json()) as { result: { tools: Array<{ name: string }> } };
    expect(feishuList.result.tools).toHaveLength(15);

    const wecomList = (await (
      await dispatchCnMcp(
        rpcReq(
          'https://cn.mcp.kortix.com/wecom',
          { jsonrpc: '2.0', id: 3, method: 'tools/list' },
          { Authorization: 'Bearer tok-2' },
        ),
      )
    ).json()) as { result: { tools: Array<{ name: string }> } };
    expect(wecomList.result.tools).toHaveLength(11);

    const dingtalkList = (await (
      await dispatchCnMcp(
        rpcReq(
          'https://cn.mcp.kortix.com/dingtalk',
          { jsonrpc: '2.0', id: 4, method: 'tools/list' },
          { Authorization: 'Bearer tok-3' },
        ),
      )
    ).json()) as { result: { tools: Array<{ name: string }> } };
    expect(dingtalkList.result.tools.length).toBeGreaterThanOrEqual(8);

    const yuqueList = (await (
      await dispatchCnMcp(
        rpcReq(
          'https://cn.mcp.kortix.com/yuque',
          { jsonrpc: '2.0', id: 5, method: 'tools/list' },
          { 'X-Auth-Token': 'yuque-pat-tok' },
        ),
      )
    ).json()) as { result: { tools: Array<{ name: string }> } };
    expect(yuqueList.result.tools.length).toBeGreaterThanOrEqual(8);

    const enterpriseAuthChecks: Array<[string, Record<string, string>]> = [
      ['yunxiao', { 'x-yunxiao-token': 'pt-test' }],
      ['zentao', { Token: 'zt-test' }],
      ['tapd', { Authorization: `Basic ${Buffer.from('u:p').toString('base64')}` }],
      ['kingdee', { Authorization: 'Bearer kd-test' }],
      ['yonyou', { Authorization: 'Bearer yy-test' }],
      ['fxiaoke', { Authorization: 'Bearer fx-test' }],
      ['esign', { 'X-Tsign-Open-Token': 'es-test' }],
      ['moka', { Authorization: `Basic ${Buffer.from('k:').toString('base64')}` }],
      ['jushuitan', { Authorization: 'Bearer jst-test' }],
      ['youzan', { Authorization: 'Bearer yz-test' }],
    ];
    for (const [svc, authHeader] of enterpriseAuthChecks) {
      const listRes = await dispatchCnMcp(
        rpcReq(
          `https://cn.mcp.kortix.com/${svc}`,
          { jsonrpc: '2.0', id: 6, method: 'tools/list' },
          authHeader,
        ),
      );
      expect(listRes.status).toBe(200);
      const parsed = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      expect(parsed.result.tools).toHaveLength(6);
    }
  });

  test('P2-T2: maps Feishu 99991663 upstream auth failure through dispatchCnMcp to HTTP 401 WWW-Authenticate', async () => {
    const res = await dispatchCnMcp(
      rpcReq(
        'https://cn.mcp.kortix.com/feishu',
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'im_list_chats', arguments: {} },
        },
        { Authorization: 'Bearer expired-token' },
      ),
      {
        fetchImpl: async () =>
          Response.json({ code: 99991663, msg: 'token expired for user' }),
      },
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('Bearer error="invalid_token"');
  });

  test('P2-T4: WeCom error surfaced via tools/call redacts access_token completely', async () => {
    const secret = 'wecom-server-secret-token-xyz';
    const res = await dispatchCnMcp(
      rpcReq(
        'https://cn.mcp.kortix.com/wecom',
        {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'contacts_get_user', arguments: { userid: 'alice' } },
        },
        { Authorization: `Bearer ${secret}` },
      ),
      {
        fetchImpl: async () =>
          Response.json({
            errcode: 48002,
            errmsg: `forbidden on https://qyapi.weixin.qq.com/cgi-bin/user/get?access_token=${secret}`,
          }),
      },
    );
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).not.toContain(secret);
    expect(bodyText).toContain('[redacted]');
    const parsed = JSON.parse(bodyText) as { result: { isError: boolean } };
    expect(parsed.result.isError).toBe(true);
  });
});
