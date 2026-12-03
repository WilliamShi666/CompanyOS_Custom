/**
 * Fxiaoke CRM (纷享销客) MCP tool suite (6 tools).
 *
 * Calls `https://open.fxiaoke.com/cgi` using `corpAccessToken` (`ctx.token`)
 * and `corpId` (from `args.corp_id` or `X-Fxiaoke-Corp-Id`).
 */

import {
  anyObj,
  arr,
  type CnTool,
  type CnToolContext,
  i,
  LIST_OUTPUT_SCHEMA,
  optInt,
  optObj,
  optStr,
  READ,
  reqObj,
  reqStr,
  s,
  schema,
  ToolInputError,
  WRITE,
} from './tool';
import { enterpriseJsonCall, normalizeItems } from './enterprise-helpers';

const FXIAOKE_BASE_URL = 'https://open.fxiaoke.com/cgi';
const FXIAOKE_ALLOWED_HOSTS = ['open.fxiaoke.com'] as const;
const FXIAOKE_AUTH_ERROR_CODES = new Set([20016, 20003, 20017]);

interface FxiaokeEnvelope {
  errorCode?: number;
  errorMessage?: string;
  data?: Record<string, unknown>;
}

function resolveCorpId(args: Record<string, unknown>, ctx: CnToolContext): string {
  const corpId = optStr(args, 'corp_id') ?? ctx.headers.get('x-fxiaoke-corp-id')?.trim();
  if (!corpId) throw new ToolInputError("'corp_id' is required (or pass X-Fxiaoke-Corp-Id header)");
  return corpId;
}

function resolveOpenUserId(args: Record<string, unknown>, ctx: CnToolContext): string | undefined {
  return optStr(args, 'current_open_user_id') ?? ctx.headers.get('x-fxiaoke-open-user-id')?.trim();
}

async function fxiaokeCall(
  args: Record<string, unknown>,
  ctx: CnToolContext,
  path: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const corpId = resolveCorpId(args, ctx);
  const currentOpenUserId = resolveOpenUserId(args, ctx);
  const env = await enterpriseJsonCall<FxiaokeEnvelope>({
    service: 'Fxiaoke CRM',
    ctx,
    baseUrl: FXIAOKE_BASE_URL,
    allowedHosts: FXIAOKE_ALLOWED_HOSTS,
    path,
    method: 'POST',
    body: {
      corpAccessToken: ctx.token,
      corpId,
      ...(currentOpenUserId ? { currentOpenUserId } : {}),
      data: payload,
    },
    redactTokens: [ctx.token],
    checkEnvelope: (status, raw) => {
      const rec = (raw && typeof raw === 'object' ? raw : {}) as FxiaokeEnvelope;
      const code = typeof rec.errorCode === 'number' ? rec.errorCode : null;
      if (status === 401 || (code !== null && FXIAOKE_AUTH_ERROR_CODES.has(code))) {
        return {
          auth: true,
          code: code ?? status,
          message: rec.errorMessage ?? 'Fxiaoke corpAccessToken invalid or expired',
        };
      }
      if (code !== null && code !== 0) {
        return {
          auth: false,
          code,
          message: rec.errorMessage ?? `Fxiaoke error ${code}`,
        };
      }
      return null;
    },
  });
  return (env.data ?? env) as Record<string, unknown>;
}

function makeQueryTool(opts: {
  name: string;
  title: string;
  description: string;
  apiName: string;
}): CnTool {
  return {
    name: opts.name,
    title: opts.title,
    description: opts.description,
    annotations: READ,
    inputSchema: schema({
      corp_id: s('Fxiaoke Corp ID (optional if X-Fxiaoke-Corp-Id header is configured).'),
      current_open_user_id: s('Optional Fxiaoke openUserId acting on behalf of a CRM user.'),
      filters: arr(anyObj('Fxiaoke filter condition.'), 'Optional CRM query filter clauses.'),
      limit: i('Maximum records to return (default 20).'),
      offset: i('Pagination offset (default 0).'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const filters = Array.isArray(args.filters) ? args.filters : [];
      const data = await fxiaokeCall(args, ctx, '/crm/v2/data/query', {
        dataObjectApiName: opts.apiName,
        search_query_info: {
          limit: optInt(args, 'limit') ?? 20,
          offset: optInt(args, 'offset') ?? 0,
          filters,
        },
      });
      return { ...data, items: normalizeItems(data.dataList ?? data.items, ['_id', 'id']) };
    },
  };
}

export const FXIAOKE_TOOLS: readonly CnTool[] = [
  makeQueryTool({
    name: 'query_accounts',
    title: 'Query Fxiaoke accounts',
    description: 'Query customer accounts (AccountObj) in Fxiaoke CRM.',
    apiName: 'AccountObj',
  }),
  makeQueryTool({
    name: 'query_leads',
    title: 'Query Fxiaoke leads',
    description: 'Query sales leads (LeadsObj) in Fxiaoke CRM.',
    apiName: 'LeadsObj',
  }),
  makeQueryTool({
    name: 'query_opportunities',
    title: 'Query Fxiaoke opportunities',
    description: 'Query sales opportunities (NewOpportunityObj) in Fxiaoke CRM.',
    apiName: 'NewOpportunityObj',
  }),
  makeQueryTool({
    name: 'query_contacts',
    title: 'Query Fxiaoke contacts',
    description: 'Query CRM contacts (ContactObj) in Fxiaoke CRM.',
    apiName: 'ContactObj',
  }),
  {
    name: 'create_lead',
    title: 'Create Fxiaoke lead',
    description: 'Create a new sales lead (LeadsObj) in Fxiaoke CRM.',
    annotations: WRITE,
    inputSchema: schema(
      {
        corp_id: s('Fxiaoke Corp ID.'),
        current_open_user_id: s('Fxiaoke openUserId creating the lead.'),
        name: s('Lead / prospect name.'),
        company: s('Company name.'),
        mobile: s('Optional contact phone number.'),
        fields: anyObj('Optional extra LeadsObj fields.'),
      },
      ['name'],
    ),
    async run(args, ctx) {
      const company = optStr(args, 'company');
      const mobile = optStr(args, 'mobile');
      const extra = optObj(args, 'fields') ?? {};
      return fxiaokeCall(args, ctx, '/crm/v2/data/create', {
        object_data: {
          ...extra,
          dataObjectApiName: 'LeadsObj',
          name: reqStr(args, 'name'),
          ...(company ? { company } : {}),
          ...(mobile ? { mobile } : {}),
        },
      });
    },
  },
  {
    name: 'add_followup_record',
    title: 'Add Fxiaoke follow-up record',
    description: 'Log a sales follow-up / activity record (ActiveRecordObj) in Fxiaoke CRM.',
    annotations: WRITE,
    inputSchema: schema(
      {
        corp_id: s('Fxiaoke Corp ID.'),
        current_open_user_id: s('Fxiaoke openUserId logging the activity.'),
        related_object_api_name: s("Target CRM object API name, e.g. 'AccountObj' or 'NewOpportunityObj'."),
        related_object_id: s('Target CRM record _id.'),
        content: s('Follow-up notes content.'),
      },
      ['related_object_api_name', 'related_object_id', 'content'],
    ),
    async run(args, ctx) {
      return fxiaokeCall(args, ctx, '/crm/v2/data/create', {
        object_data: {
          dataObjectApiName: 'ActiveRecordObj',
          active_record_content: reqStr(args, 'content'),
          object_describe_api_name: reqStr(args, 'related_object_api_name'),
          object_id: reqStr(args, 'related_object_id'),
        },
      });
    },
  },
];
