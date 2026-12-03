/**
 * Aliyun Yunxiao (阿里云云效) MCP tool suite (6 tools).
 *
 * Calls `https://openapi-rdc.aliyuncs.com/oapi/v1` with the `x-yunxiao-token` header.
 */

import {
  anyObj,
  type CnTool,
  type CnToolContext,
  i,
  LIST_OUTPUT_SCHEMA,
  optInt,
  optObj,
  optStr,
  READ,
  reqStr,
  s,
  schema,
  ToolInputError,
  WRITE,
} from './tool';
import { enterpriseJsonCall, normalizeItems, safeSegment } from './enterprise-helpers';

const YUNXIAO_BASE_URL = 'https://openapi-rdc.aliyuncs.com/oapi/v1';
const YUNXIAO_ALLOWED_HOSTS = ['openapi-rdc.aliyuncs.com'] as const;

function resolveOrgId(args: Record<string, unknown>, ctx: CnToolContext): string {
  const raw = optStr(args, 'organization_id') ?? ctx.headers.get('x-yunxiao-organization-id')?.trim();
  if (!raw) throw new ToolInputError("'organization_id' is required (or pass X-Yunxiao-Organization-Id header)");
  return safeSegment(raw, 'organization_id');
}

async function yunxiaoCall<T = unknown>(
  ctx: CnToolContext,
  opts: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
  },
): Promise<T> {
  const token = ctx.headers.get('x-yunxiao-token')?.trim() || ctx.token;
  return enterpriseJsonCall<T>({
    service: 'Yunxiao',
    ctx,
    baseUrl: YUNXIAO_BASE_URL,
    allowedHosts: YUNXIAO_ALLOWED_HOSTS,
    path: opts.path,
    method: opts.method,
    query: opts.query,
    body: opts.body,
    headers: { 'x-yunxiao-token': token },
    redactTokens: [token],
  });
}

export const YUNXIAO_TOOLS: readonly CnTool[] = [
  {
    name: 'list_repositories',
    title: 'List Yunxiao repositories',
    description: 'List Codeup Git repositories in an Aliyun Yunxiao organization.',
    annotations: READ,
    inputSchema: schema({
      organization_id: s('Yunxiao organization ID (optional if X-Yunxiao-Organization-Id header is set).'),
      search: s('Optional keyword filter for repository name or path.'),
      page: i('Page number (default 1).'),
      per_page: i('Items per page (default 20).'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const orgId = resolveOrgId(args, ctx);
      const data = await yunxiaoCall<unknown>(ctx, {
        path: `/codeup/organizations/${orgId}/repositories`,
        query: {
          search: optStr(args, 'search'),
          page: optInt(args, 'page'),
          perPage: optInt(args, 'per_page'),
        },
      });
      const raw = Array.isArray(data) ? data : (data as Record<string, unknown>)?.items;
      return { items: normalizeItems(raw, ['id', 'pathWithNamespace']) };
    },
  },
  {
    name: 'list_merge_requests',
    title: 'List Yunxiao merge requests',
    description: 'List Codeup merge/change requests in an Aliyun Yunxiao organization.',
    annotations: READ,
    inputSchema: schema({
      organization_id: s('Yunxiao organization ID.'),
      project_ids: s('Comma-separated repository/project IDs to filter by.'),
      state: s("Optional state filter, e.g. 'opened', 'merged', 'closed'."),
      page: i('Page number.'),
      per_page: i('Items per page.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const orgId = resolveOrgId(args, ctx);
      const data = await yunxiaoCall<unknown>(ctx, {
        path: `/codeup/organizations/${orgId}/changeRequests`,
        query: {
          projectIds: optStr(args, 'project_ids'),
          state: optStr(args, 'state'),
          page: optInt(args, 'page'),
          perPage: optInt(args, 'per_page'),
        },
      });
      const raw = Array.isArray(data) ? data : (data as Record<string, unknown>)?.items;
      return { items: normalizeItems(raw, ['localId', 'id']) };
    },
  },
  {
    name: 'list_work_items',
    title: 'List Yunxiao work items',
    description: 'Search requirements, tasks, or bugs in a Yunxiao Projex space.',
    annotations: READ,
    inputSchema: schema(
      {
        organization_id: s('Yunxiao organization ID.'),
        space_id: s('Projex project/space ID.'),
        category: s("Work item category: 'Req', 'Task', or 'Bug' (default 'Req')."),
        page: i('Page number (default 1).'),
        per_page: i('Items per page (default 20).'),
      },
      ['space_id'],
    ),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const orgId = resolveOrgId(args, ctx);
      const data = await yunxiaoCall<unknown>(ctx, {
        method: 'POST',
        path: `/projex/organizations/${orgId}/workitems:search`,
        body: {
          spaceId: reqStr(args, 'space_id'),
          category: optStr(args, 'category') ?? 'Req',
          page: optInt(args, 'page') ?? 1,
          perPage: optInt(args, 'per_page') ?? 20,
        },
      });
      const raw = Array.isArray(data) ? data : (data as Record<string, unknown>)?.items;
      return { items: normalizeItems(raw, ['id', 'serialNumber']) };
    },
  },
  {
    name: 'list_pipelines',
    title: 'List Yunxiao pipelines',
    description: 'List CI/CD Flow pipelines in an Aliyun Yunxiao organization.',
    annotations: READ,
    inputSchema: schema({
      organization_id: s('Yunxiao organization ID.'),
      pipeline_name: s('Optional pipeline name filter.'),
      page: i('Page number.'),
      per_page: i('Items per page.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const orgId = resolveOrgId(args, ctx);
      const data = await yunxiaoCall<unknown>(ctx, {
        path: `/flow/organizations/${orgId}/pipelines`,
        query: {
          pipelineName: optStr(args, 'pipeline_name'),
          page: optInt(args, 'page'),
          perPage: optInt(args, 'per_page'),
        },
      });
      const raw = Array.isArray(data) ? data : (data as Record<string, unknown>)?.items;
      return { items: normalizeItems(raw, ['id', 'name']) };
    },
  },
  {
    name: 'create_work_item',
    title: 'Create Yunxiao work item',
    description: 'Create a requirement, task, or bug in Yunxiao Projex.',
    annotations: WRITE,
    inputSchema: schema(
      {
        organization_id: s('Yunxiao organization ID.'),
        space_id: s('Projex project/space ID.'),
        subject: s('Work item title.'),
        workitem_type_id: s('Work item type identifier.'),
        assigned_to: s('Optional assignee user ID.'),
        description: s('Optional Markdown/text description.'),
      },
      ['space_id', 'subject', 'workitem_type_id'],
    ),
    async run(args, ctx) {
      const orgId = resolveOrgId(args, ctx);
      const assignedTo = optStr(args, 'assigned_to');
      const description = optStr(args, 'description');
      return yunxiaoCall(ctx, {
        method: 'POST',
        path: `/projex/organizations/${orgId}/workitems`,
        body: {
          spaceId: reqStr(args, 'space_id'),
          subject: reqStr(args, 'subject'),
          workitemTypeId: reqStr(args, 'workitem_type_id'),
          ...(assignedTo ? { assignedTo } : {}),
          ...(description ? { description } : {}),
        },
      });
    },
  },
  {
    name: 'trigger_pipeline',
    title: 'Trigger Yunxiao pipeline',
    description: 'Start a new run of an Aliyun Yunxiao Flow pipeline.',
    annotations: WRITE,
    inputSchema: schema(
      {
        organization_id: s('Yunxiao organization ID.'),
        pipeline_id: s('Flow pipeline ID to trigger.'),
        params: anyObj('Optional pipeline runtime parameters (branch, env vars).'),
        description: s('Optional run description.'),
      },
      ['pipeline_id'],
    ),
    async run(args, ctx) {
      const orgId = resolveOrgId(args, ctx);
      const pipelineId = safeSegment(reqStr(args, 'pipeline_id'), 'pipeline_id');
      const params = optObj(args, 'params');
      const description = optStr(args, 'description');
      return yunxiaoCall(ctx, {
        method: 'POST',
        path: `/flow/organizations/${orgId}/pipelines/${pipelineId}/runs`,
        body: {
          ...(params ? { params } : {}),
          ...(description ? { description } : {}),
        },
      });
    },
  },
];
