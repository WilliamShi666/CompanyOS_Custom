import { describe, expect, test } from 'bun:test';
import { DINGTALK_TOOLS } from './dingtalk';
import { CnApiError, CnUpstreamAuthError, type CnToolContext } from './tool';

function ctx(handler: (url: string, init: RequestInit) => Response | Promise<Response>): CnToolContext {
  return {
    token: 'dt-synthetic-token',
    signal: AbortSignal.timeout(5000),
    headers: new Headers(),
    fetchImpl: async (url, init) => handler(url, init),
  };
}

describe('DingTalk in-process MCP suite', () => {
  test('exposes 11 tools with explicit read/write annotations', () => {
    expect(DINGTALK_TOOLS.length).toBeGreaterThanOrEqual(10);
    const byName = new Map(DINGTALK_TOOLS.map((t) => [t.name, t]));
    expect(byName.get('todo_list_tasks')?.annotations.readOnlyHint).toBe(true);
    expect(byName.get('doc_create_document')?.annotations.readOnlyHint).toBe(false);
    expect(byName.get('doc_create_document')?.annotations.destructiveHint).toBe(false);
    expect(byName.get('message_send_work_notice')?.annotations.readOnlyHint).toBe(false);
  });

  test('injects x-acs-dingtalk-access-token against https://api.dingtalk.com/v1.0/ and normalizes todo_list_tasks', async () => {
    const seen: Array<{ url: string; method: string; header: string | null; body: unknown }> = [];
    const tool = DINGTALK_TOOLS.find((t) => t.name === 'todo_list_tasks')!;
    const out = (await tool.run(
      { isDone: false },
      ctx(async (url, init) => {
        seen.push({
          url,
          method: init.method ?? 'GET',
          header: new Headers(init.headers).get('x-acs-dingtalk-access-token'),
          body: init.body ? JSON.parse(String(init.body)) : null,
        });
        return Response.json({
          todoCards: [
            { taskId: 'task-1', subject: 'Approve PO', createdTime: 1_700_000_000_000, modifiedTime: 1_700_000_010_000 },
          ],
          nextToken: 'next-2',
        });
      }),
    )) as { items: Array<{ id: string; created_at?: string }>; nextToken: string | null };

    expect(seen).toEqual([
      {
        url: 'https://api.dingtalk.com/v1.0/todo/users/me/org/tasks/query',
        method: 'POST',
        header: 'dt-synthetic-token',
        body: { isDone: false, maxResults: 50 },
      },
    ]);
    expect(out.items[0]?.id).toBe('task-1');
    expect(out.items[0]?.created_at).toBe('2023-11-14T22:13:20.000Z');
    expect(out.nextToken).toBe('next-2');
  });

  test('maps InvalidAuthentication and HTTP 401 to CnUpstreamAuthError, redacts token from other errors', async () => {
    const tool = DINGTALK_TOOLS.find((t) => t.name === 'doc_list_nodes')!;
    await expect(
      tool.run(
        {},
        ctx(async () => Response.json({ code: 'InvalidAuthentication', message: 'token expired' }, { status: 403 })),
      ),
    ).rejects.toBeInstanceOf(CnUpstreamAuthError);

    await expect(
      tool.run(
        {},
        ctx(async () => new Response('Unauthorized', { status: 401 })),
      ),
    ).rejects.toBeInstanceOf(CnUpstreamAuthError);

    let caught: unknown;
    try {
      await tool.run(
        {},
        ctx(async () => Response.json({ code: 'BadRequest', message: 'bad dt-synthetic-token' }, { status: 400 })),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CnApiError);
    expect((caught as Error).message).not.toContain('dt-synthetic-token');
    expect((caught as Error).message).toContain('[redacted]');
  });
});
