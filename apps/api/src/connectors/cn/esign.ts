/**
 * eSign (e签宝) MCP tool suite (6 tools).
 *
 * Calls `https://openapi.esign.cn` using `X-Tsign-Open-App-Id` and
 * `X-Tsign-Open-Token`. Starting or revoking a legally binding sign flow is
 * marked `DESTRUCTIVE`.
 */

import {
  anyObj,
  arr,
  type CnTool,
  type CnToolContext,
  DESTRUCTIVE,
  i,
  LIST_OUTPUT_SCHEMA,
  optInt,
  optStr,
  READ,
  reqStr,
  s,
  schema,
  ToolInputError,
  WRITE,
} from './tool';
import { enterpriseJsonCall, normalizeItems, safeSegment } from './enterprise-helpers';

const ESIGN_BASE_URL = 'https://openapi.esign.cn';
const ESIGN_ALLOWED_HOSTS = ['openapi.esign.cn'] as const;
const ESIGN_AUTH_ERROR_CODES = new Set([401, 1435001, 1435002, 1435003]);

interface EsignEnvelope {
  code?: number;
  message?: string;
  data?: Record<string, unknown>;
}

async function esignCall(
  args: Record<string, unknown>,
  ctx: CnToolContext,
  opts: {
    method?: 'GET' | 'POST';
    path: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
  },
): Promise<Record<string, unknown>> {
  const appId = optStr(args, 'app_id') ?? ctx.headers.get('x-tsign-open-app-id')?.trim();
  if (!appId) {
    throw new ToolInputError("'app_id' is required (or pass X-Tsign-Open-App-Id header)");
  }
  const token = ctx.headers.get('x-tsign-open-token')?.trim() || ctx.token;
  const env = await enterpriseJsonCall<EsignEnvelope>({
    service: 'eSign',
    ctx,
    baseUrl: ESIGN_BASE_URL,
    allowedHosts: ESIGN_ALLOWED_HOSTS,
    path: opts.path,
    method: opts.method,
    query: opts.query,
    body: opts.body,
    headers: {
      'X-Tsign-Open-App-Id': appId,
      'X-Tsign-Open-Token': token,
    },
    redactTokens: [token],
    checkEnvelope: (status, raw) => {
      const payload = (raw && typeof raw === 'object' ? raw : {}) as EsignEnvelope;
      const code = typeof payload.code === 'number' ? payload.code : null;
      if (status === 401 || (code !== null && ESIGN_AUTH_ERROR_CODES.has(code))) {
        return {
          auth: true,
          code: code ?? status,
          message: payload.message ?? 'eSign token invalid or expired',
        };
      }
      if (code !== null && code !== 0) {
        return {
          auth: false,
          code,
          message: payload.message ?? `eSign error ${code}`,
        };
      }
      return null;
    },
  });
  return (env.data ?? env) as Record<string, unknown>;
}

export const ESIGN_TOOLS: readonly CnTool[] = [
  {
    name: 'list_templates',
    title: 'List eSign contract templates',
    description: 'List contract document templates registered in eSign.',
    annotations: READ,
    inputSchema: schema({
      app_id: s('eSign App ID (optional if X-Tsign-Open-App-Id header is configured).'),
      page_num: i('Page number (default 1).'),
      page_size: i('Items per page (default 20).'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const data = await esignCall(args, ctx, {
        path: '/v3/doc-templates',
        query: {
          pageNum: optInt(args, 'page_num') ?? 1,
          pageSize: optInt(args, 'page_size') ?? 20,
        },
      });
      return {
        ...data,
        items: normalizeItems(data.docTemplates ?? data.items, ['docTemplateId', 'id']),
      };
    },
  },
  {
    name: 'get_sign_flow',
    title: 'Get eSign sign flow details',
    description: 'Fetch the status, signers, and metadata of an eSign signing flow.',
    annotations: READ,
    inputSchema: schema(
      {
        app_id: s('eSign App ID.'),
        sign_flow_id: s('eSign signing flow ID.'),
      },
      ['sign_flow_id'],
    ),
    async run(args, ctx) {
      const signFlowId = safeSegment(reqStr(args, 'sign_flow_id'), 'sign_flow_id');
      return esignCall(args, ctx, { path: `/v3/sign-flow/${signFlowId}/detail` });
    },
  },
  {
    name: 'download_signed_documents',
    title: 'Get eSign signed document download URLs',
    description: 'Retrieve temporary download URLs for completed eSign contract files.',
    annotations: READ,
    inputSchema: schema(
      {
        app_id: s('eSign App ID.'),
        sign_flow_id: s('Completed eSign signing flow ID.'),
      },
      ['sign_flow_id'],
    ),
    async run(args, ctx) {
      const signFlowId = safeSegment(reqStr(args, 'sign_flow_id'), 'sign_flow_id');
      return esignCall(args, ctx, { path: `/v3/sign-flow/${signFlowId}/file-download-url` });
    },
  },
  {
    name: 'create_sign_flow_draft',
    title: 'Create eSign sign flow draft',
    description: 'Create a non-binding draft eSign signing flow (autoStart forced to false).',
    annotations: WRITE,
    inputSchema: schema(
      {
        app_id: s('eSign App ID.'),
        sign_flow_title: s('Contract/signing flow title.'),
        docs: arr(anyObj('Document reference ({ fileId, fileName }).'), 'Documents included in the draft.'),
        signers: arr(anyObj('Signer descriptor.'), 'List of signers.'),
      },
      ['sign_flow_title', 'docs', 'signers'],
    ),
    async run(args, ctx) {
      if (!Array.isArray(args.docs) || args.docs.length === 0) {
        throw new ToolInputError("'docs' must be a non-empty array");
      }
      if (!Array.isArray(args.signers) || args.signers.length === 0) {
        throw new ToolInputError("'signers' must be a non-empty array");
      }
      return esignCall(args, ctx, {
        method: 'POST',
        path: '/v3/sign-flow/create-by-file',
        body: {
          docs: args.docs,
          signers: args.signers,
          signFlowConfig: {
            signFlowTitle: reqStr(args, 'sign_flow_title'),
            autoStart: false,
          },
        },
      });
    },
  },
  {
    name: 'start_sign_flow',
    title: 'Start eSign signing flow',
    description: 'Officially initiate a legally binding eSign contract signing flow (destructive contract action).',
    annotations: DESTRUCTIVE,
    inputSchema: schema(
      {
        app_id: s('eSign App ID.'),
        sign_flow_id: s('Draft eSign signing flow ID to initiate.'),
      },
      ['sign_flow_id'],
    ),
    async run(args, ctx) {
      const signFlowId = safeSegment(reqStr(args, 'sign_flow_id'), 'sign_flow_id');
      return esignCall(args, ctx, {
        method: 'POST',
        path: `/v3/sign-flow/${signFlowId}/start`,
        body: {},
      });
    },
  },
  {
    name: 'revoke_sign_flow',
    title: 'Revoke eSign signing flow',
    description: 'Revoke and invalidate an active eSign contract signing flow (destructive contract action).',
    annotations: DESTRUCTIVE,
    inputSchema: schema(
      {
        app_id: s('eSign App ID.'),
        sign_flow_id: s('eSign signing flow ID to revoke.'),
        revoke_reason: s('Reason for revoking the signing flow.'),
      },
      ['sign_flow_id'],
    ),
    async run(args, ctx) {
      const signFlowId = safeSegment(reqStr(args, 'sign_flow_id'), 'sign_flow_id');
      const reason = optStr(args, 'revoke_reason');
      return esignCall(args, ctx, {
        method: 'POST',
        path: `/v3/sign-flow/${signFlowId}/revoke`,
        body: reason ? { revokeReason: reason } : {},
      });
    },
  },
];
