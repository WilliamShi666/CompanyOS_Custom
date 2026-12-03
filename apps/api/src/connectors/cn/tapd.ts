/**
 * Tencent TAPD (腾讯 TAPD) MCP tool suite (6 tools).
 *
 * Calls `https://api.tapd.cn` using HTTP Basic Auth (`api_user:api_password`).
 */

import {
  type CnTool,
  type CnToolContext,
  enumStr,
  i,
  LIST_OUTPUT_SCHEMA,
  optInt,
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
  resolveBasicAuthHeader,
} from './enterprise-helpers';

const TAPD_BASE_URL = 'https://api.tapd.cn';
const TAPD_ALLOWED_HOSTS = ['api.tapd.cn'] as const;

interface TapdEnvelope {
  status?: number;
  data?: unknown;
  info?: string;
}

function unwrapTapdList(data: unknown, wrapperKey: string): Array<Record<string, unknown>> {
  if (!Array.isArray(data)) return [];
  const unwrapped = data.map((entry) => {
    if (entry && typeof entry === 'object' && wrapperKey in (entry as Record<string, unknown>)) {
      return (entry as Record<string, unknown>)[wrapperKey];
    }
    return entry;
  });
  return normalizeItems(unwrapped, ['id']);
}

async function tapdCall(
  ctx: CnToolContext,
  opts: {
    method?: 'GET' | 'POST';
    path: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
  },
): Promise<TapdEnvelope> {
  const { headerValue, redact } = resolveBasicAuthHeader(ctx);
  return enterpriseJsonCall<TapdEnvelope>({
    service: 'TAPD',
    ctx,
    baseUrl: TAPD_BASE_URL,
    allowedHosts: TAPD_ALLOWED_HOSTS,
    path: opts.path,
    method: opts.method,
    query: opts.query,
    body: opts.body,
    headers: { Authorization: headerValue },
    redactTokens: redact,
    checkEnvelope: (status, raw) => {
      const env = (raw && typeof raw === 'object' ? raw : {}) as TapdEnvelope;
      if (status === 401 || (typeof env.info === 'string' && /auth|unauthorized|invalid/i.test(env.info) && env.status === 0)) {
        return { auth: true, code: env.status ?? status, message: env.info ?? 'TAPD authentication failed' };
      }
      if (typeof env.status === 'number' && env.status !== 1) {
        return { auth: false, code: env.status, message: env.info ?? 'TAPD request failed' };
      }
      return null;
    },
  });
}

export const TAPD_TOOLS: readonly CnTool[] = [
  {
    name: 'list_stories',
    title: 'List TAPD stories',
    description: 'List requirements/stories in a Tencent TAPD workspace.',
    annotations: READ,
    inputSchema: schema(
      {
        workspace_id: s('TAPD project/workspace ID.'),
        status: s('Optional story status filter.'),
        iteration_id: s('Optional iteration ID filter.'),
        limit: i('Maximum rows per page (default 30).'),
        page: i('Page number (default 1).'),
      },
      ['workspace_id'],
    ),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const res = await tapdCall(ctx, {
        path: '/stories',
        query: {
          workspace_id: reqStr(args, 'workspace_id'),
          status: optStr(args, 'status'),
          iteration_id: optStr(args, 'iteration_id'),
          limit: optInt(args, 'limit'),
          page: optInt(args, 'page'),
        },
      });
      return { items: unwrapTapdList(res.data, 'Story') };
    },
  },
  {
    name: 'list_bugs',
    title: 'List TAPD bugs',
    description: 'List defects/bugs in a Tencent TAPD workspace.',
    annotations: READ,
    inputSchema: schema(
      {
        workspace_id: s('TAPD project/workspace ID.'),
        status: s('Optional bug status filter.'),
        severity: s('Optional severity filter.'),
        limit: i('Maximum rows per page.'),
        page: i('Page number.'),
      },
      ['workspace_id'],
    ),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const res = await tapdCall(ctx, {
        path: '/bugs',
        query: {
          workspace_id: reqStr(args, 'workspace_id'),
          status: optStr(args, 'status'),
          severity: optStr(args, 'severity'),
          limit: optInt(args, 'limit'),
          page: optInt(args, 'page'),
        },
      });
      return { items: unwrapTapdList(res.data, 'Bug') };
    },
  },
  {
    name: 'list_iterations',
    title: 'List TAPD iterations',
    description: 'List sprint iterations in a Tencent TAPD workspace.',
    annotations: READ,
    inputSchema: schema(
      {
        workspace_id: s('TAPD project/workspace ID.'),
        status: s('Optional iteration status filter.'),
        limit: i('Maximum rows per page.'),
        page: i('Page number.'),
      },
      ['workspace_id'],
    ),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const res = await tapdCall(ctx, {
        path: '/iterations',
        query: {
          workspace_id: reqStr(args, 'workspace_id'),
          status: optStr(args, 'status'),
          limit: optInt(args, 'limit'),
          page: optInt(args, 'page'),
        },
      });
      return { items: unwrapTapdList(res.data, 'Iteration') };
    },
  },
  {
    name: 'create_story',
    title: 'Create TAPD story',
    description: 'Create a new requirement/story in a Tencent TAPD workspace.',
    annotations: WRITE,
    inputSchema: schema(
      {
        workspace_id: s('TAPD project/workspace ID.'),
        name: s('Story title.'),
        description: s('Optional detailed description.'),
        priority: s('Optional priority value.'),
        owner: s('Optional owner username.'),
        iteration_id: s('Optional iteration ID.'),
      },
      ['workspace_id', 'name'],
    ),
    async run(args, ctx) {
      const description = optStr(args, 'description');
      const priority = optStr(args, 'priority');
      const owner = optStr(args, 'owner');
      const iterationId = optStr(args, 'iteration_id');
      return tapdCall(ctx, {
        method: 'POST',
        path: '/stories',
        body: {
          workspace_id: reqStr(args, 'workspace_id'),
          name: reqStr(args, 'name'),
          ...(description ? { description } : {}),
          ...(priority ? { priority } : {}),
          ...(owner ? { owner } : {}),
          ...(iterationId ? { iteration_id: iterationId } : {}),
        },
      });
    },
  },
  {
    name: 'create_bug',
    title: 'Create TAPD bug',
    description: 'Create a new bug in a Tencent TAPD workspace.',
    annotations: WRITE,
    inputSchema: schema(
      {
        workspace_id: s('TAPD project/workspace ID.'),
        title: s('Bug title.'),
        description: s('Optional bug description / reproduction steps.'),
        severity: s('Optional severity level.'),
        priority: s('Optional priority level.'),
        current_owner: s('Optional assignee username.'),
      },
      ['workspace_id', 'title'],
    ),
    async run(args, ctx) {
      const description = optStr(args, 'description');
      const severity = optStr(args, 'severity');
      const priority = optStr(args, 'priority');
      const currentOwner = optStr(args, 'current_owner');
      return tapdCall(ctx, {
        method: 'POST',
        path: '/bugs',
        body: {
          workspace_id: reqStr(args, 'workspace_id'),
          title: reqStr(args, 'title'),
          ...(description ? { description } : {}),
          ...(severity ? { severity } : {}),
          ...(priority ? { priority } : {}),
          ...(currentOwner ? { current_owner: currentOwner } : {}),
        },
      });
    },
  },
  {
    name: 'add_comment',
    title: 'Add TAPD comment',
    description: 'Add a comment to a TAPD story, bug, or task.',
    annotations: WRITE,
    inputSchema: schema(
      {
        workspace_id: s('TAPD project/workspace ID.'),
        entry_id: s('Target story, bug, or task ID.'),
        entry_type: enumStr(['stories', 'bug', 'task'], "Target entry type ('stories', 'bug', or 'task')."),
        description: s('Comment text.'),
        author: s('Comment author username.'),
      },
      ['workspace_id', 'entry_id', 'entry_type', 'description'],
    ),
    async run(args, ctx) {
      const author = optStr(args, 'author');
      return tapdCall(ctx, {
        method: 'POST',
        path: '/comments',
        body: {
          workspace_id: reqStr(args, 'workspace_id'),
          entry_id: reqStr(args, 'entry_id'),
          entry_type: reqStr(args, 'entry_type'),
          description: reqStr(args, 'description'),
          ...(author ? { author } : {}),
        },
      });
    },
  },
];
