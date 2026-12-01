/**
 * WeCom (Enterprise WeChat / 企业微信) MCP tool suite (11 tools).
 *
 * Calls strictly `https://qyapi.weixin.qq.com/cgi-bin/...` with `?access_token=`,
 * optional controlled egress proxy from `KORTIX_WECOM_EGRESS_PROXY_URL` only
 * (never from tool arguments), and redacts `access_token` in every error path.
 */

import {
  anyObj,
  arr,
  CnApiError,
  cnFetchJson,
  type CnTool,
  type CnToolContext,
  CnUpstreamAuthError,
  DESTRUCTIVE,
  enumStr,
  i,
  LIST_OUTPUT_SCHEMA,
  optInt,
  optObj,
  optStr,
  READ,
  reqObj,
  reqStr,
  s,
  sanitizeErrorText,
  schema,
  ToolInputError,
  WRITE,
} from './tool';

const WECOM_BASE_URL = 'https://qyapi.weixin.qq.com/cgi-bin';
const WECOM_ALLOWED_HOSTS = ['qyapi.weixin.qq.com'] as const;
const WECOM_AUTH_EXPIRED_CODES = new Set([40014, 42001, 40001]);

export function resolveWecomProxyUrl(ctx: CnToolContext): string | undefined {
  const raw =
    ctx.wecomProxyUrl !== undefined
      ? ctx.wecomProxyUrl
      : process.env.KORTIX_WECOM_EGRESS_PROXY_URL;
  if (!raw || !raw.trim()) return undefined;
  return raw.trim();
}

function buildWecomUrl(
  path: string,
  token: string,
  query: Record<string, string | number | undefined> = {},
): string {
  const url = new URL(`${WECOM_BASE_URL}${path}`);
  url.searchParams.set('access_token', token);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }
  return url.href;
}

interface WecomEnvelope extends Record<string, unknown> {
  errcode?: number;
  errmsg?: string;
}

async function wecomCall(
  ctx: CnToolContext,
  opts: {
    method?: 'GET' | 'POST';
    path: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
  },
): Promise<Record<string, unknown>> {
  const url = buildWecomUrl(opts.path, ctx.token, opts.query);
  const proxyUrl = resolveWecomProxyUrl(ctx);
  const { status, data } = await cnFetchJson<WecomEnvelope>({
    url,
    method: opts.method ?? 'GET',
    body: opts.body,
    allowedHosts: WECOM_ALLOWED_HOSTS,
    ctx,
    proxyUrl,
    redactTokens: [ctx.token],
  });

  const errcode = typeof data?.errcode === 'number' ? data.errcode : null;
  if (status === 401 || (errcode !== null && WECOM_AUTH_EXPIRED_CODES.has(errcode))) {
    const msg = sanitizeErrorText(String(data?.errmsg ?? 'Invalid or expired access_token'), [ctx.token]);
    throw new CnUpstreamAuthError(`WeCom auth rejected (${errcode ?? status}): ${msg}`, errcode ?? status);
  }
  if (status >= 400 || (errcode !== null && errcode !== 0)) {
    const msg = sanitizeErrorText(String(data?.errmsg ?? `HTTP ${status}`), [ctx.token]);
    throw new CnApiError(status, `WeCom error (${errcode ?? status}): ${msg}`, errcode ?? status);
  }
  return (data ?? {}) as Record<string, unknown>;
}

export const WECOM_TOOLS: readonly CnTool[] = [
  // ── Contacts (3) ──
  {
    name: 'contacts_list_departments',
    title: 'List WeCom departments',
    description: 'List WeCom department IDs and hierarchy metadata.',
    annotations: READ,
    inputSchema: schema({
      id: i('Optional parent department ID to scope listing.'),
    }),
    async run(args, ctx) {
      return wecomCall(ctx, {
        path: '/department/simplelist',
        query: { id: optInt(args, 'id') },
      });
    },
  },
  {
    name: 'contacts_list_users',
    title: 'List WeCom department members',
    description: 'List simple user profiles inside a WeCom department.',
    annotations: READ,
    inputSchema: schema({
      department_id: i('Department ID (defaults to 1).'),
    }),
    async run(args, ctx) {
      return wecomCall(ctx, {
        path: '/user/simplelist',
        query: { department_id: optInt(args, 'department_id') ?? 1 },
      });
    },
  },
  {
    name: 'contacts_get_user',
    title: 'Get WeCom user',
    description: 'Read a WeCom user profile by userid.',
    annotations: READ,
    inputSchema: schema(
      {
        userid: s('WeCom member userid.'),
      },
      ['userid'],
    ),
    async run(args, ctx) {
      return wecomCall(ctx, {
        path: '/user/get',
        query: { userid: reqStr(args, 'userid') },
      });
    },
  },

  // ── Messages (2) ──
  {
    name: 'message_send_app',
    title: 'Send WeCom application message',
    description: 'Send a WeCom application message to users, departments, or tags.',
    annotations: WRITE,
    inputSchema: schema(
      {
        agentid: i('WeCom application agentid.'),
        msgtype: enumStr(['text', 'markdown', 'textcard'], "Message type (default 'text')."),
        touser: s("Pipe-separated userids, or '@all'."),
        toparty: s('Pipe-separated department IDs.'),
        totag: s('Pipe-separated tag IDs.'),
        content: s('Message text/markdown content when sending text or markdown.'),
        payload: anyObj('Explicit WeCom message body fields (merged when msgtype is textcard).'),
      },
      ['agentid'],
    ),
    async run(args, ctx) {
      const agentid = optInt(args, 'agentid');
      if (agentid === undefined) throw new ToolInputError("'agentid' must be an integer");
      const touser = optStr(args, 'touser');
      const toparty = optStr(args, 'toparty');
      const totag = optStr(args, 'totag');
      if (!touser && !toparty && !totag) {
        throw new ToolInputError("At least one of 'touser', 'toparty', or 'totag' is required");
      }
      const msgtype = optStr(args, 'msgtype') ?? 'text';
      const content = optStr(args, 'content');
      const extra = optObj(args, 'payload') ?? {};
      const messageBody: Record<string, unknown> = {
        agentid,
        msgtype,
        ...(touser ? { touser } : {}),
        ...(toparty ? { toparty } : {}),
        ...(totag ? { totag } : {}),
        ...extra,
      };
      if ((msgtype === 'text' || msgtype === 'markdown') && content !== undefined && !(msgtype in extra)) {
        messageBody[msgtype] = { content };
      }
      return wecomCall(ctx, {
        method: 'POST',
        path: '/message/send',
        body: messageBody,
      });
    },
  },
  {
    name: 'message_send_group',
    title: 'Send WeCom group chat message',
    description: 'Send a message to a WeCom app group chat (`chatid`).',
    annotations: WRITE,
    inputSchema: schema(
      {
        chatid: s('WeCom appchat ID.'),
        msgtype: enumStr(['text', 'markdown'], "Message type (default 'text')."),
        content: s('Message text or markdown content.'),
      },
      ['chatid', 'content'],
    ),
    async run(args, ctx) {
      const chatid = reqStr(args, 'chatid');
      const msgtype = optStr(args, 'msgtype') ?? 'text';
      const content = reqStr(args, 'content');
      return wecomCall(ctx, {
        method: 'POST',
        path: '/appchat/send',
        body: {
          chatid,
          msgtype,
          [msgtype]: { content },
        },
      });
    },
  },

  // ── Calendar (3) ──
  {
    name: 'calendar_list_schedules',
    title: 'List WeCom calendar schedules',
    description: 'List schedules belonging to a WeCom calendar.',
    annotations: READ,
    inputSchema: schema(
      {
        cal_id: s('WeCom calendar ID.'),
        offset: i('Pagination offset (default 0).'),
        limit: i('Maximum schedules to return (1-1000, default 100).'),
      },
      ['cal_id'],
    ),
    async run(args, ctx) {
      return wecomCall(ctx, {
        method: 'POST',
        path: '/oa/schedule/get_by_calendar',
        body: {
          cal_id: reqStr(args, 'cal_id'),
          offset: optInt(args, 'offset') ?? 0,
          limit: optInt(args, 'limit') ?? 100,
        },
      });
    },
  },
  {
    name: 'calendar_create_schedule',
    title: 'Create WeCom schedule',
    description: 'Create a WeCom calendar schedule event.',
    annotations: WRITE,
    inputSchema: schema(
      {
        schedule: anyObj('WeCom schedule object (organizer, start_time, end_time, summary, attendees).'),
        agentid: i('Optional application agentid.'),
      },
      ['schedule'],
    ),
    async run(args, ctx) {
      const schedule = reqObj(args, 'schedule');
      const agentid = optInt(args, 'agentid');
      return wecomCall(ctx, {
        method: 'POST',
        path: '/oa/schedule/add',
        body: {
          schedule,
          ...(agentid !== undefined ? { agentid } : {}),
        },
      });
    },
  },
  {
    name: 'calendar_cancel_schedule',
    title: 'Cancel WeCom schedule',
    description: 'Cancel and delete a WeCom calendar schedule.',
    annotations: DESTRUCTIVE,
    inputSchema: schema(
      {
        schedule_id: s('WeCom schedule ID to cancel.'),
      },
      ['schedule_id'],
    ),
    async run(args, ctx) {
      return wecomCall(ctx, {
        method: 'POST',
        path: '/oa/schedule/del',
        body: { schedule_id: reqStr(args, 'schedule_id') },
      });
    },
  },

  // ── Wedrive (1) ──
  {
    name: 'wedrive_list_files',
    title: 'List WeDrive files',
    description: 'List files inside a WeCom WeDrive space or folder.',
    annotations: READ,
    inputSchema: schema(
      {
        spaceid: s('WeDrive space ID.'),
        fatherid: s('Parent folder fileid (defaults to spaceid root).'),
        sort_type: i('WeDrive sort type integer.'),
        start: i('Pagination offset (default 0).'),
        limit: i('Maximum files per page (default 50).'),
      },
      ['spaceid'],
    ),
    async run(args, ctx) {
      const spaceid = reqStr(args, 'spaceid');
      const fatherid = optStr(args, 'fatherid') ?? spaceid;
      return wecomCall(ctx, {
        method: 'POST',
        path: '/wedrive/file_list',
        body: {
          spaceid,
          fatherid,
          sort_type: optInt(args, 'sort_type') ?? 1,
          start: optInt(args, 'start') ?? 0,
          limit: optInt(args, 'limit') ?? 50,
        },
      });
    },
  },

  // ── Approval (2) ──
  {
    name: 'approval_list_sp_nos',
    title: 'List WeCom approval numbers',
    description: 'List WeCom approval request numbers (`sp_no`) in a time window.',
    annotations: READ,
    inputSchema: schema({
      starttime: i('Start Unix timestamp in seconds (defaults to 24h ago).'),
      endtime: i('End Unix timestamp in seconds (defaults to now).'),
      new_cursor: s('Pagination cursor from previous response.'),
      size: i('Batch size (1-100, default 20).'),
      filters: arr(anyObj('WeCom approval filter { key, value }.'), 'Optional approval filter criteria.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const nowSec = Math.floor(Date.now() / 1000);
      const endtime = optInt(args, 'endtime') ?? nowSec;
      const starttime = optInt(args, 'starttime') ?? endtime - 86_400;
      const newCursor = optStr(args, 'new_cursor');
      const filters = Array.isArray(args.filters) ? args.filters : undefined;
      const data = await wecomCall(ctx, {
        method: 'POST',
        path: '/oa/getapprovalinfo',
        body: {
          starttime: String(starttime),
          endtime: String(endtime),
          size: optInt(args, 'size') ?? 20,
          ...(newCursor ? { new_cursor: newCursor } : {}),
          ...(filters ? { filters } : {}),
        },
      });
      const list = Array.isArray(data.sp_no_list) ? data.sp_no_list : [];
      const fallbackIso = new Date(endtime * 1000).toISOString();
      return {
        ...data,
        items: list.map((spNo) => ({
          id: String(spNo),
          sp_no: String(spNo),
          created_at: fallbackIso,
        })),
      };
    },
  },
  {
    name: 'approval_get_detail',
    title: 'Get WeCom approval detail',
    description: 'Fetch full details for a single WeCom approval instance (`sp_no`).',
    annotations: READ,
    inputSchema: schema(
      {
        sp_no: s('WeCom approval instance number.'),
      },
      ['sp_no'],
    ),
    async run(args, ctx) {
      return wecomCall(ctx, {
        method: 'POST',
        path: '/oa/getapprovaldetail',
        body: { sp_no: reqStr(args, 'sp_no') },
      });
    },
  },
];
