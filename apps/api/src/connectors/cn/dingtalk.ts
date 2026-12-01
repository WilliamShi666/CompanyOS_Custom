/**
 * In-process DingTalk MCP tool suite (`https://cn.mcp.kortix.com/dingtalk`).
 *
 * Calls strictly allowlisted `https://api.dingtalk.com/v1.0/` via `cnFetchJson`
 * with `x-acs-dingtalk-access-token` header injection.
 */
import {
  CnApiError,
  CnUpstreamAuthError,
  type CnTool,
  type CnToolContext,
  LIST_OUTPUT_SCHEMA,
  READ,
  WRITE,
  anyObj,
  b,
  cnFetchJson,
  i,
  optBool,
  optInt,
  optObj,
  optStr,
  reqStr,
  s,
  sanitizeErrorText,
  schema,
  strList,
  strs,
} from './tool';

const DINGTALK_ORIGIN = 'https://api.dingtalk.com/v1.0';
const DINGTALK_ALLOWED_HOSTS = ['api.dingtalk.com'] as const;

const DINGTALK_AUTH_CODES = new Set([
  'InvalidAuthentication',
  'InvalidToken',
  'InvalidAccessToken',
  'Forbidden.AccessDenied.AccessTokenExpired',
  'invalidAuthentication',
]);

interface DingTalkErrorBody {
  code?: string;
  message?: string;
  requestid?: string;
}

function toIsoTime(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  return undefined;
}

async function dingtalkRequest<T = Record<string, unknown>>(
  ctx: CnToolContext,
  path: string,
  opts: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown; query?: Record<string, string | number | boolean | undefined> } = {},
): Promise<T> {
  const url = new URL(`${DINGTALK_ORIGIN}${path}`);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
  }
  let status: number;
  let data: T & DingTalkErrorBody;
  try {
    ({ status, data } = await cnFetchJson<T & DingTalkErrorBody>({
      url: url.href,
      method: opts.method ?? 'GET',
      headers: {
        'x-acs-dingtalk-access-token': ctx.token,
      },
      body: opts.body,
      allowedHosts: DINGTALK_ALLOWED_HOSTS,
      ctx,
    }));
  } catch (err) {
    if (err instanceof CnApiError && err.status === 401) {
      throw new CnUpstreamAuthError(err.message, 401);
    }
    throw err;
  }

  const code = typeof data?.code === 'string' ? data.code : null;
  if (status === 401 || (code && DINGTALK_AUTH_CODES.has(code))) {
    throw new CnUpstreamAuthError(
      sanitizeErrorText(data?.message || 'DingTalk access token expired or invalid', [ctx.token]),
      code ?? status,
    );
  }
  if (status >= 400 || (code && status >= 200 && data?.message)) {
    throw new CnApiError(
      status,
      sanitizeErrorText(data?.message || `DingTalk HTTP ${status}`, [ctx.token]),
      code,
    );
  }
  return data;
}

function normalizeIdList(raw: unknown[]): Array<Record<string, unknown>> {
  return raw.map((entry, idx) => {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      const id = String(rec.id ?? rec.nodeId ?? rec.docKey ?? rec.taskId ?? rec.processInstanceId ?? idx);
      const createdAt = toIsoTime(rec.created_at ?? rec.createdTime ?? rec.createTime ?? rec.gmtCreate);
      const updatedAt = toIsoTime(rec.updated_at ?? rec.modifiedTime ?? rec.updateTime ?? rec.gmtModified);
      return {
        ...rec,
        id,
        ...(createdAt ? { created_at: createdAt } : {}),
        ...(updatedAt ? { updated_at: updatedAt } : {}),
      };
    }
    return { id: String(entry) };
  });
}

export const DINGTALK_TOOLS: readonly CnTool[] = [
  {
    name: 'doc_list_nodes',
    title: 'List DingTalk Docs or Workspaces',
    description: 'List documents in a DingTalk workspace (or list workspaces when workspaceId is omitted).',
    inputSchema: schema({
      workspaceId: s('Workspace ID. Omit to list accessible workspaces.'),
      parentNodeId: s('Optional parent node ID within the workspace.'),
      maxResults: i('Maximum items to return (default 50).'),
      nextToken: s('Pagination token from a previous response.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    annotations: READ,
    async run(args, ctx) {
      const workspaceId = optStr(args, 'workspaceId');
      const maxResults = optInt(args, 'maxResults') ?? 50;
      const nextToken = optStr(args, 'nextToken');
      if (!workspaceId) {
        const res = await dingtalkRequest<{ workspaces?: unknown[]; nextToken?: string }>(ctx, '/doc/workspaces', {
          query: { maxResults, nextToken },
        });
        return {
          items: normalizeIdList(Array.isArray(res.workspaces) ? res.workspaces : []),
          nextToken: res.nextToken ?? null,
        };
      }
      const parentNodeId = optStr(args, 'parentNodeId');
      const res = await dingtalkRequest<{ nodes?: unknown[]; nextToken?: string }>(
        ctx,
        `/doc/workspaces/${encodeURIComponent(workspaceId)}/docs`,
        { query: { parentNodeId, maxResults, nextToken } },
      );
      return {
        items: normalizeIdList(Array.isArray(res.nodes) ? res.nodes : []),
        nextToken: res.nextToken ?? null,
      };
    },
  },
  {
    name: 'doc_read_content',
    title: 'Read DingTalk Doc Content',
    description: 'Read the content of a DingTalk document.',
    inputSchema: schema(
      {
        workspaceId: s('Workspace ID containing the document.'),
        docId: s('Document or node ID.'),
        targetFormat: s('Optional output format, e.g. markdown or html.'),
      },
      ['workspaceId', 'docId'],
    ),
    annotations: READ,
    async run(args, ctx) {
      const workspaceId = reqStr(args, 'workspaceId');
      const docId = reqStr(args, 'docId');
      const targetFormat = optStr(args, 'targetFormat');
      return dingtalkRequest(
        ctx,
        `/doc/workspaces/${encodeURIComponent(workspaceId)}/docs/${encodeURIComponent(docId)}/content`,
        { query: { targetFormat } },
      );
    },
  },
  {
    name: 'doc_create_document',
    title: 'Create DingTalk Document',
    description: 'Create a new DingTalk document or spreadsheet in a workspace.',
    inputSchema: schema(
      {
        workspaceId: s('Target workspace ID.'),
        name: s('Document title.'),
        docType: s('Document type: DOC, SHEET, MIND, or SLIDE (default DOC).'),
        parentNodeId: s('Optional parent folder node ID.'),
      },
      ['workspaceId', 'name'],
    ),
    annotations: WRITE,
    async run(args, ctx) {
      const workspaceId = reqStr(args, 'workspaceId');
      const name = reqStr(args, 'name');
      const docType = optStr(args, 'docType') ?? 'DOC';
      const parentNodeId = optStr(args, 'parentNodeId');
      return dingtalkRequest(ctx, `/doc/workspaces/${encodeURIComponent(workspaceId)}/docs`, {
        method: 'POST',
        body: { name, docType, ...(parentNodeId ? { parentNodeId } : {}) },
      });
    },
  },
  {
    name: 'todo_list_tasks',
    title: 'List DingTalk Todo Tasks',
    description: 'List DingTalk todo tasks for a user (defaults to current user). Supports polling for new tasks.',
    inputSchema: schema({
      unionId: s('DingTalk user unionId (default "me").'),
      isDone: b('Filter by completion status.'),
      nextToken: s('Pagination token.'),
      maxResults: i('Maximum tasks per page (default 50).'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    annotations: READ,
    async run(args, ctx) {
      const unionId = optStr(args, 'unionId') ?? 'me';
      const isDone = optBool(args, 'isDone');
      const nextToken = optStr(args, 'nextToken');
      const maxResults = optInt(args, 'maxResults') ?? 50;
      const res = await dingtalkRequest<{ todoCards?: unknown[]; nextToken?: string }>(
        ctx,
        `/todo/users/${encodeURIComponent(unionId)}/org/tasks/query`,
        {
          method: 'POST',
          body: {
            ...(isDone !== undefined ? { isDone } : {}),
            ...(nextToken ? { nextToken } : {}),
            maxResults,
          },
        },
      );
      return {
        items: normalizeIdList(Array.isArray(res.todoCards) ? res.todoCards : []),
        nextToken: res.nextToken ?? null,
      };
    },
  },
  {
    name: 'todo_create_task',
    title: 'Create DingTalk Todo Task',
    description: 'Create a new DingTalk todo task.',
    inputSchema: schema(
      {
        subject: s('Task title / subject.'),
        unionId: s('Creator user unionId (default "me").'),
        description: s('Optional task description.'),
        dueTime: i('Optional due timestamp in epoch milliseconds.'),
        executorIds: strs('Optional list of executor unionIds.'),
        priority: i('Priority level (10 low, 20 normal, 30 high, 40 urgent).'),
      },
      ['subject'],
    ),
    annotations: WRITE,
    async run(args, ctx) {
      const unionId = optStr(args, 'unionId') ?? 'me';
      const subject = reqStr(args, 'subject');
      const description = optStr(args, 'description');
      const dueTime = optInt(args, 'dueTime');
      const executorIds = strList(args, 'executorIds');
      const priority = optInt(args, 'priority');
      return dingtalkRequest(ctx, `/todo/users/${encodeURIComponent(unionId)}/tasks`, {
        method: 'POST',
        body: {
          subject,
          ...(description ? { description } : {}),
          ...(dueTime !== undefined ? { dueTime } : {}),
          ...(executorIds?.length ? { executorIds } : {}),
          ...(priority !== undefined ? { priority } : {}),
        },
      });
    },
  },
  {
    name: 'calendar_list_events',
    title: 'List DingTalk Calendar Events',
    description: 'List events on a DingTalk calendar.',
    inputSchema: schema({
      userId: s('User unionId (default "me").'),
      calendarId: s('Calendar ID (default "primary").'),
      timeMin: s('ISO-8601 start time filter.'),
      timeMax: s('ISO-8601 end time filter.'),
      maxResults: i('Maximum events to return (default 50).'),
      nextToken: s('Pagination token.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    annotations: READ,
    async run(args, ctx) {
      const userId = optStr(args, 'userId') ?? 'me';
      const calendarId = optStr(args, 'calendarId') ?? 'primary';
      const res = await dingtalkRequest<{ events?: unknown[]; nextToken?: string }>(
        ctx,
        `/calendar/users/${encodeURIComponent(userId)}/calendars/${encodeURIComponent(calendarId)}/events`,
        {
          query: {
            timeMin: optStr(args, 'timeMin'),
            timeMax: optStr(args, 'timeMax'),
            maxResults: optInt(args, 'maxResults') ?? 50,
            nextToken: optStr(args, 'nextToken'),
          },
        },
      );
      return {
        items: normalizeIdList(Array.isArray(res.events) ? res.events : []),
        nextToken: res.nextToken ?? null,
      };
    },
  },
  {
    name: 'calendar_create_event',
    title: 'Create DingTalk Calendar Event',
    description: 'Create an event on a DingTalk calendar.',
    inputSchema: schema(
      {
        summary: s('Event title.'),
        start: anyObj('Start time object, e.g. { dateTime: "...", timeZone: "Asia/Shanghai" }.'),
        end: anyObj('End time object, e.g. { dateTime: "...", timeZone: "Asia/Shanghai" }.'),
        userId: s('User unionId (default "me").'),
        calendarId: s('Calendar ID (default "primary").'),
        description: s('Optional event description.'),
        location: anyObj('Optional location object { displayName: "..." }.'),
      },
      ['summary', 'start', 'end'],
    ),
    annotations: WRITE,
    async run(args, ctx) {
      const userId = optStr(args, 'userId') ?? 'me';
      const calendarId = optStr(args, 'calendarId') ?? 'primary';
      const summary = reqStr(args, 'summary');
      const start = optObj(args, 'start');
      const end = optObj(args, 'end');
      const description = optStr(args, 'description');
      const location = optObj(args, 'location');
      return dingtalkRequest(
        ctx,
        `/calendar/users/${encodeURIComponent(userId)}/calendars/${encodeURIComponent(calendarId)}/events`,
        {
          method: 'POST',
          body: {
            summary,
            start,
            end,
            ...(description ? { description } : {}),
            ...(location ? { location } : {}),
          },
        },
      );
    },
  },
  {
    name: 'workflow_list_instances',
    title: 'List DingTalk Approval Instances',
    description: 'List DingTalk approval workflow instance IDs for a process code.',
    inputSchema: schema(
      {
        processCode: s('Approval template processCode.'),
        startTime: i('Start timestamp in epoch milliseconds.'),
        endTime: i('Optional end timestamp in epoch milliseconds.'),
        nextToken: i('Pagination offset cursor.'),
        maxResults: i('Maximum IDs per page (default 20).'),
      },
      ['processCode', 'startTime'],
    ),
    outputSchema: LIST_OUTPUT_SCHEMA,
    annotations: READ,
    async run(args, ctx) {
      const processCode = reqStr(args, 'processCode');
      const startTime = optInt(args, 'startTime') ?? Date.now() - 7 * 24 * 60 * 60_000;
      const endTime = optInt(args, 'endTime');
      const nextToken = optInt(args, 'nextToken');
      const maxResults = optInt(args, 'maxResults') ?? 20;
      const res = await dingtalkRequest<{ result?: { list?: unknown[]; nextToken?: string } }>(
        ctx,
        '/workflow/processes/instanceIds/query',
        {
          method: 'POST',
          body: {
            processCode,
            startTime,
            ...(endTime !== undefined ? { endTime } : {}),
            ...(nextToken !== undefined ? { nextToken } : {}),
            maxResults,
          },
        },
      );
      const list = Array.isArray(res.result?.list) ? res.result!.list! : [];
      return {
        items: normalizeIdList(list),
        nextToken: res.result?.nextToken ?? null,
      };
    },
  },
  {
    name: 'workflow_get_instance',
    title: 'Get DingTalk Approval Instance',
    description: 'Get details of a specific DingTalk approval workflow instance.',
    inputSchema: schema(
      {
        processInstanceId: s('Approval workflow instance ID.'),
      },
      ['processInstanceId'],
    ),
    annotations: READ,
    async run(args, ctx) {
      const processInstanceId = reqStr(args, 'processInstanceId');
      return dingtalkRequest(ctx, '/workflow/processInstances', {
        query: { processInstanceId },
      });
    },
  },
  {
    name: 'message_send_work_notice',
    title: 'Send DingTalk Work Notice',
    description: 'Send a DingTalk work notification message to specific users.',
    inputSchema: schema(
      {
        robotCode: s('DingTalk robot/app code.'),
        userIds: strs('Recipient userIds.'),
        msgParam: s('JSON string of message parameters (e.g. {"content":"Hello"}).'),
        msgKey: s('Message template key (default "sampleText").'),
      },
      ['robotCode', 'userIds', 'msgParam'],
    ),
    annotations: WRITE,
    async run(args, ctx) {
      const robotCode = reqStr(args, 'robotCode');
      const userIds = strList(args, 'userIds') ?? [];
      const msgParam = reqStr(args, 'msgParam');
      const msgKey = optStr(args, 'msgKey') ?? 'sampleText';
      return dingtalkRequest(ctx, '/robot/oToMessages/batchSend', {
        method: 'POST',
        body: { robotCode, userIds, msgKey, msgParam },
      });
    },
  },
  {
    name: 'message_send_group',
    title: 'Send DingTalk Group Message',
    description: 'Send a message into a DingTalk group conversation.',
    inputSchema: schema(
      {
        openConversationId: s('Target DingTalk openConversationId.'),
        robotCode: s('DingTalk robot code.'),
        msgParam: s('JSON string of message parameters.'),
        msgKey: s('Message template key (default "sampleText").'),
      },
      ['openConversationId', 'robotCode', 'msgParam'],
    ),
    annotations: WRITE,
    async run(args, ctx) {
      const openConversationId = reqStr(args, 'openConversationId');
      const robotCode = reqStr(args, 'robotCode');
      const msgParam = reqStr(args, 'msgParam');
      const msgKey = optStr(args, 'msgKey') ?? 'sampleText';
      return dingtalkRequest(ctx, '/robot/groupMessages/send', {
        method: 'POST',
        body: { openConversationId, robotCode, msgKey, msgParam },
      });
    },
  },
];
