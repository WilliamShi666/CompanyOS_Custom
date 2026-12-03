/**
 * ZenTao (禅道) MCP tool suite (6 tools).
 *
 * Supports self-hosted and cloud ZenTao REST API v1 (`https://<tenant>/api.php/v1`)
 * authenticated via the `Token` header. Every `base_url` is strictly validated
 * via `validateEnterpriseBaseUrl` (`validateCnInstanceUrl`) to prevent SSRF.
 */

import {
  type CnTool,
  type CnToolContext,
  i,
  LIST_OUTPUT_SCHEMA,
  n,
  optInt,
  optNum,
  optStr,
  READ,
  reqStr,
  s,
  schema,
  WRITE,
} from './tool';
import {
  enterpriseJsonCall,
  normalizeItems,
  safeSegment,
  validateEnterpriseBaseUrl,
} from './enterprise-helpers';

/** Resolve and SSRF-validate a ZenTao instance base URL. */
export function resolveZentaoBaseUrl(
  args: Record<string, unknown>,
  headers: Headers,
): { baseUrl: string; host: string } {
  const raw =
    optStr(args, 'base_url') ??
    headers.get('x-zentao-base-url')?.trim() ??
    headers.get('x-kortix-zentao-base-url')?.trim();
  const { baseUrl, host } = validateEnterpriseBaseUrl(raw, { label: 'ZenTao' });
  const apiBase = baseUrl.endsWith('/api.php/v1') ? baseUrl : `${baseUrl}/api.php/v1`;
  return { baseUrl: apiBase, host };
}

async function zentaoCall<T = Record<string, unknown>>(
  args: Record<string, unknown>,
  ctx: CnToolContext,
  opts: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
  },
): Promise<T> {
  const { baseUrl, host } = resolveZentaoBaseUrl(args, ctx.headers);
  const token = ctx.headers.get('token')?.trim() || ctx.token;
  return enterpriseJsonCall<T>({
    service: 'ZenTao',
    ctx,
    baseUrl,
    allowedHosts: [host],
    path: opts.path,
    method: opts.method,
    query: opts.query,
    body: opts.body,
    headers: { Token: token },
    redactTokens: [token],
  });
}

export const ZENTAO_TOOLS: readonly CnTool[] = [
  {
    name: 'list_products',
    title: 'List ZenTao products',
    description: 'List products from a ZenTao instance.',
    annotations: READ,
    inputSchema: schema({
      base_url: s('HTTPS ZenTao instance URL (optional if X-Zentao-Base-Url header is configured).'),
      page: i('Page number.'),
      limit: i('Page size.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const data = await zentaoCall<Record<string, unknown>>(args, ctx, {
        path: '/products',
        query: { page: optInt(args, 'page'), limit: optInt(args, 'limit') },
      });
      return { ...data, items: normalizeItems(data.products ?? data.items, ['id']) };
    },
  },
  {
    name: 'list_projects',
    title: 'List ZenTao projects',
    description: 'List projects from a ZenTao instance.',
    annotations: READ,
    inputSchema: schema({
      base_url: s('HTTPS ZenTao instance URL.'),
      page: i('Page number.'),
      limit: i('Page size.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const data = await zentaoCall<Record<string, unknown>>(args, ctx, {
        path: '/projects',
        query: { page: optInt(args, 'page'), limit: optInt(args, 'limit') },
      });
      return { ...data, items: normalizeItems(data.projects ?? data.items, ['id']) };
    },
  },
  {
    name: 'list_stories',
    title: 'List ZenTao stories',
    description: 'List product requirements/stories in ZenTao.',
    annotations: READ,
    inputSchema: schema(
      {
        base_url: s('HTTPS ZenTao instance URL.'),
        product_id: s('ZenTao product ID.'),
        status: s('Optional story status filter.'),
        page: i('Page number.'),
        limit: i('Page size.'),
      },
      ['product_id'],
    ),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const productId = safeSegment(reqStr(args, 'product_id'), 'product_id');
      const data = await zentaoCall<Record<string, unknown>>(args, ctx, {
        path: `/products/${productId}/stories`,
        query: {
          status: optStr(args, 'status'),
          page: optInt(args, 'page'),
          limit: optInt(args, 'limit'),
        },
      });
      return { ...data, items: normalizeItems(data.stories ?? data.items, ['id']) };
    },
  },
  {
    name: 'list_bugs',
    title: 'List ZenTao bugs',
    description: 'List bugs reported under a ZenTao product.',
    annotations: READ,
    inputSchema: schema(
      {
        base_url: s('HTTPS ZenTao instance URL.'),
        product_id: s('ZenTao product ID.'),
        status: s('Optional bug status filter.'),
        page: i('Page number.'),
        limit: i('Page size.'),
      },
      ['product_id'],
    ),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const productId = safeSegment(reqStr(args, 'product_id'), 'product_id');
      const data = await zentaoCall<Record<string, unknown>>(args, ctx, {
        path: `/products/${productId}/bugs`,
        query: {
          status: optStr(args, 'status'),
          page: optInt(args, 'page'),
          limit: optInt(args, 'limit'),
        },
      });
      return { ...data, items: normalizeItems(data.bugs ?? data.items, ['id']) };
    },
  },
  {
    name: 'create_bug',
    title: 'Create ZenTao bug',
    description: 'Create a new bug under a ZenTao product.',
    annotations: WRITE,
    inputSchema: schema(
      {
        base_url: s('HTTPS ZenTao instance URL.'),
        product_id: s('ZenTao product ID.'),
        title: s('Bug title.'),
        severity: i('Severity level (1-4, default 3).'),
        pri: i('Priority level (1-4, default 3).'),
        type: s("Bug type (default 'codeerror')."),
        steps: s('Reproduction steps.'),
        assigned_to: s('Optional assignee username.'),
        opened_build: s("Affected build ID (default 'trunk')."),
      },
      ['product_id', 'title'],
    ),
    async run(args, ctx) {
      const productId = safeSegment(reqStr(args, 'product_id'), 'product_id');
      const steps = optStr(args, 'steps');
      const assignedTo = optStr(args, 'assigned_to');
      return zentaoCall(args, ctx, {
        method: 'POST',
        path: `/products/${productId}/bugs`,
        body: {
          title: reqStr(args, 'title'),
          severity: optInt(args, 'severity') ?? 3,
          pri: optInt(args, 'pri') ?? 3,
          type: optStr(args, 'type') ?? 'codeerror',
          openedBuild: [optStr(args, 'opened_build') ?? 'trunk'],
          ...(steps ? { steps } : {}),
          ...(assignedTo ? { assignedTo } : {}),
        },
      });
    },
  },
  {
    name: 'update_task_status',
    title: 'Update ZenTao task status',
    description: 'Update status, hours, or assignee on an existing ZenTao task.',
    annotations: WRITE,
    inputSchema: schema(
      {
        base_url: s('HTTPS ZenTao instance URL.'),
        task_id: s('ZenTao task ID.'),
        status: s("Target status: 'wait', 'doing', 'done', 'pause', 'cancel', or 'closed'."),
        assigned_to: s('Optional assignee username.'),
        consumed: n('Optional consumed hours.'),
        left: n('Optional remaining hours.'),
        comment: s('Optional status transition note.'),
      },
      ['task_id', 'status'],
    ),
    async run(args, ctx) {
      const taskId = safeSegment(reqStr(args, 'task_id'), 'task_id');
      const assignedTo = optStr(args, 'assigned_to');
      const consumed = optNum(args, 'consumed');
      const left = optNum(args, 'left');
      const comment = optStr(args, 'comment');
      return zentaoCall(args, ctx, {
        method: 'PUT',
        path: `/tasks/${taskId}`,
        body: {
          status: reqStr(args, 'status'),
          ...(assignedTo ? { assignedTo } : {}),
          ...(consumed !== undefined ? { consumed } : {}),
          ...(left !== undefined ? { left } : {}),
          ...(comment ? { comment } : {}),
        },
      });
    },
  },
];
