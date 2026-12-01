import { afterEach, describe, expect, test } from 'bun:test';
import { isListTool } from '../../projects/trigger-events/mcp-events';
import { CnUpstreamAuthError, ToolInputError, type CnToolContext } from './tool';
import { WECOM_TOOLS } from './wecom';

const originalProxyEnv = process.env.KORTIX_WECOM_EGRESS_PROXY_URL;

afterEach(() => {
  if (originalProxyEnv === undefined) {
    delete process.env.KORTIX_WECOM_EGRESS_PROXY_URL;
  } else {
    process.env.KORTIX_WECOM_EGRESS_PROXY_URL = originalProxyEnv;
  }
});

function findTool(name: string) {
  const tool = WECOM_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`Missing WeCom tool: ${name}`);
  return tool;
}

function makeCtx(
  fetchImpl: NonNullable<CnToolContext['fetchImpl']>,
  token = 'wecom-secret-access-token-12345',
  wecomProxyUrl?: string | null,
): CnToolContext {
  return {
    token,
    signal: new AbortController().signal,
    fetchImpl,
    headers: new Headers(),
    ...(wecomProxyUrl !== undefined ? { wecomProxyUrl } : {}),
  };
}

describe('wecom MCP tools', () => {
  test('exposes all 11 WeCom tools with valid read/write/destructive annotations', () => {
    expect(WECOM_TOOLS).toHaveLength(11);
    const names = new Set(WECOM_TOOLS.map((t) => t.name));
    expect(names.size).toBe(11);
    expect(findTool('calendar_cancel_schedule').annotations.destructiveHint).toBe(true);
    expect(findTool('contacts_get_user').annotations.readOnlyHint).toBe(true);
    expect(findTool('message_send_group').annotations.readOnlyHint).toBe(false);
  });

  test('P2-T4: injects access_token via query on qyapi.weixin.qq.com and forwards KORTIX_WECOM_EGRESS_PROXY_URL', async () => {
    process.env.KORTIX_WECOM_EGRESS_PROXY_URL = 'http://egress-proxy.internal:3128';
    const seen: Array<{ url: string; proxy?: string }> = [];

    const ctx = makeCtx(async (url, init) => {
      seen.push({ url, proxy: init.proxy });
      return Response.json({ errcode: 0, errmsg: 'ok', department_id: [] });
    });

    await findTool('contacts_list_departments').run({}, ctx);
    expect(seen).toHaveLength(1);
    const parsed = new URL(seen[0]!.url);
    expect(parsed.origin).toBe('https://qyapi.weixin.qq.com');
    expect(parsed.pathname).toBe('/cgi-bin/department/simplelist');
    expect(parsed.searchParams.get('access_token')).toBe('wecom-secret-access-token-12345');
    expect(seen[0]!.proxy).toBe('http://egress-proxy.internal:3128/');
  });

  test('P2-T4: rejects invalid KORTIX_WECOM_EGRESS_PROXY_URL protocol before fetch', async () => {
    process.env.KORTIX_WECOM_EGRESS_PROXY_URL = 'file:///etc/passwd';
    let called = false;
    const ctx = makeCtx(async () => {
      called = true;
      return Response.json({ errcode: 0 });
    });

    await expect(findTool('contacts_list_departments').run({}, ctx)).rejects.toBeInstanceOf(ToolInputError);
    expect(called).toBe(false);
  });

  test('P2-T4: redacts access_token in all WeCom API and network error messages', async () => {
    const secret = 'wecom-super-secret-token-98765';
    const errApiCtx = makeCtx(
      async () =>
        Response.json({
          errcode: 48002,
          errmsg: `api forbidden for url https://qyapi.weixin.qq.com/cgi-bin/user/get?access_token=${secret}`,
        }),
      secret,
    );

    let thrownMessage = '';
    try {
      await findTool('contacts_get_user').run({ userid: 'zhangsan' }, errApiCtx);
    } catch (err) {
      thrownMessage = (err as Error).message;
    }
    expect(thrownMessage).not.toContain(secret);
    expect(thrownMessage).toContain('[redacted]');

    const errNetCtx = makeCtx(
      async (url) => {
        throw new Error(`connect ECONNREFUSED ${url}`);
      },
      secret,
    );

    let netMessage = '';
    try {
      await findTool('contacts_get_user').run({ userid: 'zhangsan' }, errNetCtx);
    } catch (err) {
      netMessage = (err as Error).message;
    }
    expect(netMessage).not.toContain(secret);
    expect(netMessage).toContain('[redacted]');
  });

  test('maps WeCom token errcodes 40014 / 42001 / 40001 to CnUpstreamAuthError with redacted text', async () => {
    const secret = 'expired-wecom-token-abc';
    for (const errcode of [40014, 42001, 40001]) {
      const ctx = makeCtx(
        async () =>
          Response.json({
            errcode,
            errmsg: `invalid access_token=${secret}`,
          }),
        secret,
      );
      try {
        await findTool('contacts_list_departments').run({}, ctx);
        throw new Error('Expected CnUpstreamAuthError');
      } catch (err) {
        expect(err).toBeInstanceOf(CnUpstreamAuthError);
        expect((err as Error).message).not.toContain(secret);
      }
    }
  });

  test('P2-T7: approval_list_sp_nos satisfies mcp-events isListTool contract and normalizes items', async () => {
    const tool = findTool('approval_list_sp_nos');
    expect(
      isListTool({
        path: tool.name,
        name: tool.title ?? tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema ?? null,
        risk: tool.annotations.readOnlyHint ? 'read' : 'write',
        bindingKind: 'mcp',
      }),
    ).toBe(true);

    const ctx = makeCtx(async () =>
      Response.json({
        errcode: 0,
        errmsg: 'ok',
        sp_no_list: ['202612010001', '202612010002'],
      }),
    );
    const res = (await tool.run({ starttime: 1700000000, endtime: 1700003600 }, ctx)) as {
      items: Array<{ id: string; sp_no: string; created_at: string }>;
    };
    expect(res.items).toHaveLength(2);
    expect(res.items[0]?.id).toBe('202612010001');
    expect(res.items[0]?.created_at).toBe('2023-11-14T23:13:20.000Z');
  });
});
