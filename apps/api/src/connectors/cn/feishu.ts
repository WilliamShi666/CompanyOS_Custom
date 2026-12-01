/**
 * Feishu / Lark Open Platform MCP tool suite (15 tools).
 *
 * Region is selected exclusively from the `X-Kortix-Cn-Region` header (`cn` ->
 * `open.feishu.cn`, `intl` -> `open.larksuite.com`); arbitrary URLs or unknown
 * regions are rejected before any outbound request.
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

const FEISHU_REGION_ORIGINS = {
  cn: 'https://open.feishu.cn/open-apis',
  intl: 'https://open.larksuite.com/open-apis',
} as const;

const FEISHU_ALLOWED_HOSTS = ['open.feishu.cn', 'open.larksuite.com'] as const;
const FEISHU_AUTH_EXPIRED_CODES = new Set([99991663, 99991661]);

export type FeishuRegion = keyof typeof FEISHU_REGION_ORIGINS;

export function resolveFeishuBaseUrl(headers: Headers): string {
  const raw = headers.get('x-kortix-cn-region');
  if (raw === null || raw.trim() === '') {
    return FEISHU_REGION_ORIGINS.cn;
  }
  const region = raw.trim().toLowerCase();
  if (region === 'cn') return FEISHU_REGION_ORIGINS.cn;
  if (region === 'intl') return FEISHU_REGION_ORIGINS.intl;
  throw new ToolInputError(`Invalid X-Kortix-Cn-Region '${raw}': expected 'cn' or 'intl'`);
}

function safeSegment(value: string, key: string): string {
  if (/[/\\?#%]|\.\./.test(value)) {
    throw new ToolInputError(`'${key}' contains invalid path characters`);
  }
  return encodeURIComponent(value);
}

function buildUrl(
  baseUrl: string,
  path: string,
  query: Record<string, string | number | undefined> = {},
): string {
  const url = new URL(`${baseUrl}${path}`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }
  return url.href;
}

function toIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      const ms = num > 1e12 ? num : num * 1000;
      return new Date(ms).toISOString();
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return undefined;
}

interface FeishuEnvelope {
  code?: number;
  msg?: string;
  data?: Record<string, unknown>;
}

async function feishuCall(
  ctx: CnToolContext,
  opts: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
  },
): Promise<Record<string, unknown>> {
  const baseUrl = resolveFeishuBaseUrl(ctx.headers);
  const url = buildUrl(baseUrl, opts.path, opts.query);
  const { status, data } = await cnFetchJson<FeishuEnvelope>({
    url,
    method: opts.method ?? 'GET',
    headers: { Authorization: `Bearer ${ctx.token}` },
    body: opts.body,
    allowedHosts: FEISHU_ALLOWED_HOSTS,
    ctx,
  });

  const code = typeof data?.code === 'number' ? data.code : null;
  if (status === 401 || (code !== null && FEISHU_AUTH_EXPIRED_CODES.has(code))) {
    const msg = sanitizeErrorText(String(data?.msg ?? 'Token invalid or expired'), [ctx.token]);
    throw new CnUpstreamAuthError(`Feishu auth rejected (${code ?? status}): ${msg}`, code ?? status);
  }
  if (status >= 400 || (code !== null && code !== 0)) {
    const msg = sanitizeErrorText(String(data?.msg ?? `HTTP ${status}`), [ctx.token]);
    throw new CnApiError(status, `Feishu error (${code ?? status}): ${msg}`, code ?? status);
  }
  return (data?.data ?? {}) as Record<string, unknown>;
}

function normalizeBitableRecord(raw: unknown): Record<string, unknown> {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const id = typeof rec.record_id === 'string' ? rec.record_id : String(rec.id ?? '');
  const created_at = toIsoTimestamp(rec.created_time);
  const updated_at = toIsoTimestamp(rec.last_modified_time) ?? created_at;
  return {
    ...rec,
    id,
    ...(created_at ? { created_at } : {}),
    ...(updated_at ? { updated_at } : {}),
  };
}

function normalizeImMessage(raw: unknown): Record<string, unknown> {
  const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const id = typeof msg.message_id === 'string' ? msg.message_id : String(msg.id ?? '');
  const created_at = toIsoTimestamp(msg.create_time);
  const updated_at = toIsoTimestamp(msg.update_time) ?? created_at;
  return {
    ...msg,
    id,
    ...(created_at ? { created_at } : {}),
    ...(updated_at ? { updated_at } : {}),
  };
}

export const FEISHU_TOOLS: readonly CnTool[] = [
  // ── Bitable (5) ──
  {
    name: 'bitable_list_tables',
    title: 'List Bitable tables',
    description: 'List tables in a Feishu Bitable base.',
    annotations: READ,
    inputSchema: schema(
      {
        app_token: s('Bitable app token.'),
        page_size: i('Maximum tables per page (1-100).'),
        page_token: s('Pagination token from a previous call.'),
      },
      ['app_token'],
    ),
    async run(args, ctx) {
      const appToken = safeSegment(reqStr(args, 'app_token'), 'app_token');
      return feishuCall(ctx, {
        path: `/bitable/v1/apps/${appToken}/tables`,
        query: {
          page_size: optInt(args, 'page_size'),
          page_token: optStr(args, 'page_token'),
        },
      });
    },
  },
  {
    name: 'bitable_list_records',
    title: 'List Bitable records',
    description: 'List records from a Feishu Bitable table.',
    annotations: READ,
    inputSchema: schema(
      {
        app_token: s('Bitable app token.'),
        table_id: s('Bitable table ID.'),
        view_id: s('Optional Bitable view ID.'),
        filter: s('Optional Feishu Bitable filter expression.'),
        sort: s('Optional JSON-encoded sort specification.'),
        page_size: i('Maximum records per page (1-500).'),
        page_token: s('Pagination token from a previous call.'),
      },
      ['app_token'],
    ),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const appToken = safeSegment(reqStr(args, 'app_token'), 'app_token');
      const tableId = safeSegment(reqStr(args, 'table_id'), 'table_id');
      const data = await feishuCall(ctx, {
        path: `/bitable/v1/apps/${appToken}/tables/${tableId}/records`,
        query: {
          view_id: optStr(args, 'view_id'),
          filter: optStr(args, 'filter'),
          sort: optStr(args, 'sort'),
          page_size: optInt(args, 'page_size'),
          page_token: optStr(args, 'page_token'),
        },
      });
      const rawItems = Array.isArray(data.items) ? data.items : [];
      return {
        ...data,
        items: rawItems.map(normalizeBitableRecord),
      };
    },
  },
  {
    name: 'bitable_create_record',
    title: 'Create Bitable record',
    description: 'Create a record in a Feishu Bitable table.',
    annotations: WRITE,
    inputSchema: schema(
      {
        app_token: s('Bitable app token.'),
        table_id: s('Bitable table ID.'),
        fields: anyObj('Map of field names to values.'),
      },
      ['app_token', 'table_id', 'fields'],
    ),
    async run(args, ctx) {
      const appToken = safeSegment(reqStr(args, 'app_token'), 'app_token');
      const tableId = safeSegment(reqStr(args, 'table_id'), 'table_id');
      const fields = reqObj(args, 'fields');
      return feishuCall(ctx, {
        method: 'POST',
        path: `/bitable/v1/apps/${appToken}/tables/${tableId}/records`,
        body: { fields },
      });
    },
  },
  {
    name: 'bitable_update_record',
    title: 'Update Bitable record',
    description: 'Update fields on an existing Feishu Bitable record.',
    annotations: WRITE,
    inputSchema: schema(
      {
        app_token: s('Bitable app token.'),
        table_id: s('Bitable table ID.'),
        record_id: s('Record ID to update.'),
        fields: anyObj('Map of field names to updated values.'),
      },
      ['app_token', 'table_id', 'record_id', 'fields'],
    ),
    async run(args, ctx) {
      const appToken = safeSegment(reqStr(args, 'app_token'), 'app_token');
      const tableId = safeSegment(reqStr(args, 'table_id'), 'table_id');
      const recordId = safeSegment(reqStr(args, 'record_id'), 'record_id');
      const fields = reqObj(args, 'fields');
      return feishuCall(ctx, {
        method: 'PUT',
        path: `/bitable/v1/apps/${appToken}/tables/${tableId}/records/${recordId}`,
        body: { fields },
      });
    },
  },
  {
    name: 'bitable_delete_record',
    title: 'Delete Bitable record',
    description: 'Delete a record from a Feishu Bitable table.',
    annotations: DESTRUCTIVE,
    inputSchema: schema(
      {
        app_token: s('Bitable app token.'),
        table_id: s('Bitable table ID.'),
        record_id: s('Record ID to delete.'),
      },
      ['app_token', 'table_id', 'record_id'],
    ),
    async run(args, ctx) {
      const appToken = safeSegment(reqStr(args, 'app_token'), 'app_token');
      const tableId = safeSegment(reqStr(args, 'table_id'), 'table_id');
      const recordId = safeSegment(reqStr(args, 'record_id'), 'record_id');
      return feishuCall(ctx, {
        method: 'DELETE',
        path: `/bitable/v1/apps/${appToken}/tables/${tableId}/records/${recordId}`,
      });
    },
  },

  // ── IM (3) ──
  {
    name: 'im_list_chats',
    title: 'List IM chats',
    description: 'List Feishu group chats visible to the authenticated token.',
    annotations: READ,
    inputSchema: schema({
      sort_type: enumStr(['ByCreateTimeAsc', 'ByActiveTimeDesc'], 'Chat sort order.'),
      page_size: i('Maximum chats per page (1-100).'),
      page_token: s('Pagination token from a previous call.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const data = await feishuCall(ctx, {
        path: '/im/v1/chats',
        query: {
          sort_type: optStr(args, 'sort_type'),
          page_size: optInt(args, 'page_size'),
          page_token: optStr(args, 'page_token'),
        },
      });
      const rawItems = Array.isArray(data.items) ? data.items : [];
      return {
        ...data,
        items: rawItems.map((c) => {
          const chat = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>;
          return { ...chat, id: typeof chat.chat_id === 'string' ? chat.chat_id : String(chat.id ?? '') };
        }),
      };
    },
  },
  {
    name: 'im_list_messages',
    title: 'List IM messages',
    description: 'List messages in a Feishu chat or thread.',
    annotations: READ,
    inputSchema: schema({
      container_id_type: enumStr(['chat', 'thread'], "Container type (default 'chat')."),
      container_id: s('Chat ID or thread ID to list messages from.'),
      start_time: s('Start Unix timestamp in seconds.'),
      end_time: s('End Unix timestamp in seconds.'),
      sort_type: enumStr(['ByCreateTimeAsc', 'ByCreateTimeDesc'], 'Message sort order.'),
      page_size: i('Maximum messages per page (1-50).'),
      page_token: s('Pagination token from a previous call.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const data = await feishuCall(ctx, {
        path: '/im/v1/messages',
        query: {
          container_id_type: optStr(args, 'container_id_type') ?? 'chat',
          container_id: reqStr(args, 'container_id'),
          start_time: optStr(args, 'start_time'),
          end_time: optStr(args, 'end_time'),
          sort_type: optStr(args, 'sort_type'),
          page_size: optInt(args, 'page_size'),
          page_token: optStr(args, 'page_token'),
        },
      });
      const rawItems = Array.isArray(data.items) ? data.items : [];
      return {
        ...data,
        items: rawItems.map(normalizeImMessage),
      };
    },
  },
  {
    name: 'im_send_message',
    title: 'Send IM message',
    description: 'Send a Feishu message to a chat, user, or email.',
    annotations: WRITE,
    inputSchema: schema(
      {
        receive_id_type: enumStr(
          ['open_id', 'user_id', 'union_id', 'email', 'chat_id'],
          'Target identifier type.',
        ),
        receive_id: s('Target chat or user ID.'),
        msg_type: s("Message type, e.g. 'text', 'post', 'interactive' (default 'text')."),
        content: s('JSON string matching msg_type (or plain text if msg_type is text and not JSON).'),
        uuid: s('Optional idempotency UUID.'),
      },
      ['receive_id_type', 'receive_id', 'content'],
    ),
    async run(args, ctx) {
      const receiveIdType = reqStr(args, 'receive_id_type');
      const receiveId = reqStr(args, 'receive_id');
      const msgType = optStr(args, 'msg_type') ?? 'text';
      const rawContent = reqStr(args, 'content');
      const content =
        msgType === 'text' && !rawContent.startsWith('{')
          ? JSON.stringify({ text: rawContent })
          : rawContent;
      const uuid = optStr(args, 'uuid');
      return feishuCall(ctx, {
        method: 'POST',
        path: '/im/v1/messages',
        query: { receive_id_type: receiveIdType },
        body: {
          receive_id: receiveId,
          msg_type: msgType,
          content,
          ...(uuid ? { uuid } : {}),
        },
      });
    },
  },

  // ── Drive & Docx (4) ──
  {
    name: 'drive_list_files',
    title: 'List Drive files',
    description: 'List files and folders in Feishu Drive.',
    annotations: READ,
    inputSchema: schema({
      folder_token: s('Parent folder token (omit for root folder).'),
      order_by: enumStr(['EditedTime', 'CreatedTime'], 'Sort field.'),
      direction: enumStr(['ASC', 'DESC'], 'Sort direction.'),
      page_size: i('Maximum files per page (1-200).'),
      page_token: s('Pagination token from a previous call.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const data = await feishuCall(ctx, {
        path: '/drive/v1/files',
        query: {
          folder_token: optStr(args, 'folder_token'),
          order_by: optStr(args, 'order_by'),
          direction: optStr(args, 'direction'),
          page_size: optInt(args, 'page_size'),
          page_token: optStr(args, 'page_token'),
        },
      });
      const rawFiles = Array.isArray(data.files) ? data.files : [];
      return {
        ...data,
        items: rawFiles.map((f) => {
          const file = (f && typeof f === 'object' ? f : {}) as Record<string, unknown>;
          return {
            ...file,
            id: typeof file.token === 'string' ? file.token : String(file.id ?? ''),
            ...(toIsoTimestamp(file.created_time) ? { created_at: toIsoTimestamp(file.created_time) } : {}),
            ...(toIsoTimestamp(file.modified_time) ? { updated_at: toIsoTimestamp(file.modified_time) } : {}),
          };
        }),
      };
    },
  },
  {
    name: 'docx_read_document',
    title: 'Read Docx document',
    description: 'Read plain-text raw content of a Feishu Docx document.',
    annotations: READ,
    inputSchema: schema(
      {
        document_id: s('Feishu Docx document ID.'),
      },
      ['document_id'],
    ),
    async run(args, ctx) {
      const docId = safeSegment(reqStr(args, 'document_id'), 'document_id');
      return feishuCall(ctx, {
        path: `/docx/v1/documents/${docId}/raw_content`,
      });
    },
  },
  {
    name: 'docx_create_document',
    title: 'Create Docx document',
    description: 'Create a new Feishu Docx document.',
    annotations: WRITE,
    inputSchema: schema(
      {
        title: s('Document title.'),
        folder_token: s('Optional parent Drive folder token.'),
      },
      ['title'],
    ),
    async run(args, ctx) {
      const title = reqStr(args, 'title');
      const folderToken = optStr(args, 'folder_token');
      return feishuCall(ctx, {
        method: 'POST',
        path: '/docx/v1/documents',
        body: {
          title,
          ...(folderToken ? { folder_token: folderToken } : {}),
        },
      });
    },
  },
  {
    name: 'docx_append_blocks',
    title: 'Append Docx blocks',
    description: 'Append child blocks to a Feishu Docx document or block.',
    annotations: WRITE,
    inputSchema: schema(
      {
        document_id: s('Feishu Docx document ID.'),
        block_id: s('Parent block ID (defaults to document_id root block).'),
        children: arr(anyObj('Docx block object.'), 'Array of Feishu Docx block objects.'),
        index: i('Optional insertion index (-1 appends to end).'),
      },
      ['document_id', 'children'],
    ),
    async run(args, ctx) {
      const docId = safeSegment(reqStr(args, 'document_id'), 'document_id');
      const blockId = safeSegment(optStr(args, 'block_id') ?? reqStr(args, 'document_id'), 'block_id');
      if (!Array.isArray(args.children) || args.children.length === 0) {
        throw new ToolInputError("'children' must be a non-empty array of blocks");
      }
      const index = optInt(args, 'index');
      return feishuCall(ctx, {
        method: 'POST',
        path: `/docx/v1/documents/${docId}/blocks/${blockId}/children`,
        body: {
          children: args.children,
          ...(index !== undefined ? { index } : {}),
        },
      });
    },
  },

  // ── Calendar & Approval (3) ──
  {
    name: 'calendar_list_events',
    title: 'List Calendar events',
    description: 'List events on a Feishu calendar.',
    annotations: READ,
    inputSchema: schema({
      calendar_id: s("Calendar ID (defaults to 'primary')."),
      start_time: s('Start Unix timestamp in seconds.'),
      end_time: s('End Unix timestamp in seconds.'),
      page_size: i('Maximum events per page (50-1000).'),
      page_token: s('Pagination token from a previous call.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const calendarId = safeSegment(optStr(args, 'calendar_id') ?? 'primary', 'calendar_id');
      const data = await feishuCall(ctx, {
        path: `/calendar/v4/calendars/${calendarId}/events`,
        query: {
          start_time: optStr(args, 'start_time'),
          end_time: optStr(args, 'end_time'),
          page_size: optInt(args, 'page_size'),
          page_token: optStr(args, 'page_token'),
        },
      });
      const rawItems = Array.isArray(data.items) ? data.items : [];
      return {
        ...data,
        items: rawItems.map((e) => {
          const ev = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>;
          return { ...ev, id: typeof ev.event_id === 'string' ? ev.event_id : String(ev.id ?? '') };
        }),
      };
    },
  },
  {
    name: 'calendar_create_event',
    title: 'Create Calendar event',
    description: 'Create an event on a Feishu calendar.',
    annotations: WRITE,
    inputSchema: schema(
      {
        calendar_id: s("Calendar ID (defaults to 'primary')."),
        summary: s('Event title.'),
        description: s('Event description.'),
        start_time: anyObj("Start time object ({ timestamp: '1700000000' } or { date: '2026-01-01' })."),
        end_time: anyObj("End time object ({ timestamp: '1700003600' } or { date: '2026-01-01' })."),
      },
      ['summary', 'start_time', 'end_time'],
    ),
    async run(args, ctx) {
      const calendarId = safeSegment(optStr(args, 'calendar_id') ?? 'primary', 'calendar_id');
      const summary = reqStr(args, 'summary');
      const description = optStr(args, 'description');
      const startTime = reqObj(args, 'start_time');
      const endTime = reqObj(args, 'end_time');
      return feishuCall(ctx, {
        method: 'POST',
        path: `/calendar/v4/calendars/${calendarId}/events`,
        body: {
          summary,
          ...(description ? { description } : {}),
          start_time: startTime,
          end_time: endTime,
        },
      });
    },
  },
  {
    name: 'approval_get_instance',
    title: 'Get Approval instance',
    description: 'Fetch a Feishu Approval instance by instance code.',
    annotations: READ,
    inputSchema: schema(
      {
        instance_code: s('Feishu approval instance UUID/code.'),
        locale: s("Optional locale, e.g. 'zh-CN' or 'en-US'."),
      },
      ['instance_code'],
    ),
    async run(args, ctx) {
      const instanceCode = safeSegment(reqStr(args, 'instance_code'), 'instance_code');
      return feishuCall(ctx, {
        path: `/approval/v4/instances/${instanceCode}`,
        query: {
          locale: optStr(args, 'locale'),
        },
      });
    },
  },
];
