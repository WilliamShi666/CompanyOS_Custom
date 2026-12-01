import { describe, expect, test } from 'bun:test';
import { isListTool } from '../../projects/trigger-events/mcp-events';
import { FEISHU_TOOLS } from './feishu';
import { CnUpstreamAuthError, ToolInputError, type CnToolContext } from './tool';

function findTool(name: string) {
  const tool = FEISHU_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`Missing Feishu tool: ${name}`);
  return tool;
}

function makeCtx(
  fetchImpl: NonNullable<CnToolContext['fetchImpl']>,
  headers: Record<string, string> = {},
): CnToolContext {
  return {
    token: 'fs-user-access-token',
    signal: new AbortController().signal,
    fetchImpl,
    headers: new Headers(headers),
  };
}

describe('feishu MCP tools', () => {
  test('exposes all 15 Feishu tools with valid read/write/destructive annotations', () => {
    expect(FEISHU_TOOLS).toHaveLength(15);
    const names = new Set(FEISHU_TOOLS.map((t) => t.name));
    expect(names.size).toBe(15);
    expect(findTool('bitable_delete_record').annotations.destructiveHint).toBe(true);
    expect(findTool('bitable_list_records').annotations.readOnlyHint).toBe(true);
    expect(findTool('im_send_message').annotations.readOnlyHint).toBe(false);
  });

  test('P2-T3: defaults X-Kortix-Cn-Region to open.feishu.cn and switches intl to open.larksuite.com', async () => {
    const requestedUrls: string[] = [];
    const fetchImpl: NonNullable<CnToolContext['fetchImpl']> = async (url, init) => {
      requestedUrls.push(url);
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer fs-user-access-token');
      return Response.json({
        code: 0,
        msg: 'success',
        data: {
          items: [
            {
              record_id: 'rec_1',
              created_time: 1700000000000,
              last_modified_time: 1700000100000,
              fields: { Title: 'Row 1' },
            },
          ],
          has_more: false,
        },
      });
    };

    const resCn = (await findTool('bitable_list_records').run(
      { app_token: 'app_1', table_id: 'tbl_1' },
      makeCtx(fetchImpl),
    )) as { items: Array<{ id: string; created_at: string; updated_at: string }> };

    expect(requestedUrls[0]).toStartWith('https://open.feishu.cn/open-apis/bitable/v1/apps/app_1/tables/tbl_1/records');
    expect(resCn.items[0]?.id).toBe('rec_1');
    expect(resCn.items[0]?.created_at).toBe('2023-11-14T22:13:20.000Z');
    expect(resCn.items[0]?.updated_at).toBe('2023-11-14T22:15:00.000Z');

    await findTool('bitable_list_records').run(
      { app_token: 'app_1', table_id: 'tbl_1' },
      makeCtx(fetchImpl, { 'x-kortix-cn-region': 'intl' }),
    );
    expect(requestedUrls[1]).toStartWith('https://open.larksuite.com/open-apis/bitable/v1/apps/app_1/tables/tbl_1/records');
  });

  test('P2-T3: rejects invalid X-Kortix-Cn-Region without making any outbound request', async () => {
    let called = false;
    const ctx = makeCtx(
      async () => {
        called = true;
        return Response.json({ code: 0, data: {} });
      },
      { 'x-kortix-cn-region': 'https://evil.example.com' },
    );

    await expect(
      findTool('drive_list_files').run({}, ctx),
    ).rejects.toBeInstanceOf(ToolInputError);
    expect(called).toBe(false);
  });

  test('P2-T2: maps Feishu token error codes 99991663 / 99991661 and HTTP 401 to CnUpstreamAuthError', async () => {
    for (const code of [99991663, 99991661]) {
      const ctx = makeCtx(async () =>
        Response.json({ code, msg: 'Invalid access token for authorization' }),
      );
      await expect(findTool('im_list_chats').run({}, ctx)).rejects.toBeInstanceOf(CnUpstreamAuthError);
    }

    const http401Ctx = makeCtx(async () =>
      new Response(JSON.stringify({ msg: 'Unauthorized' }), { status: 401 }),
    );
    await expect(findTool('im_list_chats').run({}, http401Ctx)).rejects.toBeInstanceOf(CnUpstreamAuthError);
  });

  test('P2-T7: bitable_list_records and im_list_messages satisfy mcp-events isListTool contract', () => {
    for (const toolName of ['bitable_list_records', 'im_list_messages']) {
      const tool = findTool(toolName);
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
    }
  });
});
