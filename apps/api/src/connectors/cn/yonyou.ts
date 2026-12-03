/**
 * Yonyou YonSuite / YonBIP (用友 YonSuite / BIP) MCP tool suite (6 tools).
 *
 * Calls `https://c2.yonyoucloud.com/iuap-api-gateway` (or `https://api.diwork.com/yonbip`
 * via `X-Yonyou-Gateway: diwork`) with `access_token` (redacted on all error paths).
 * Also exports `signYonyouHmacSha256` for YonBIP self-app token-exchange signing.
 */

import { createHmac } from 'node:crypto';
import {
  anyObj,
  type CnTool,
  type CnToolContext,
  DESTRUCTIVE,
  i,
  LIST_OUTPUT_SCHEMA,
  optInt,
  optStr,
  READ,
  reqObj,
  s,
  schema,
  strList,
  strs,
  ToolInputError,
  WRITE,
} from './tool';
import { enterpriseJsonCall, normalizeItems } from './enterprise-helpers';

const YONYOU_GATEWAYS = {
  yonyoucloud: 'https://c2.yonyoucloud.com/iuap-api-gateway',
  diwork: 'https://api.diwork.com/yonbip',
} as const;

const YONYOU_ALLOWED_HOSTS = ['c2.yonyoucloud.com', 'api.diwork.com'] as const;
const YONYOU_AUTH_ERROR_CODES = new Set(['401', '10002', '10003', '90001']);

/**
 * Compute standard YonBIP / YonSuite HMAC-SHA256 Base64 signature over
 * sorted parameter pairs (`appKey<appKey>timestamp<timestamp>`).
 */
export function signYonyouHmacSha256(
  appKey: string,
  timestamp: string | number,
  appSecret: string,
): string {
  const canonical = `appKey${appKey}timestamp${String(timestamp)}`;
  return createHmac('sha256', appSecret).update(canonical, 'utf8').digest('base64');
}

function resolveYonyouBaseUrl(headers: Headers): string {
  const raw = headers.get('x-yonyou-gateway')?.trim().toLowerCase();
  if (!raw || raw === 'yonyoucloud') return YONYOU_GATEWAYS.yonyoucloud;
  if (raw === 'diwork') return YONYOU_GATEWAYS.diwork;
  throw new ToolInputError(`Invalid X-Yonyou-Gateway '${raw}': expected 'yonyoucloud' or 'diwork'`);
}

interface YonyouEnvelope {
  code?: string | number;
  message?: string;
  data?: Record<string, unknown>;
}

async function yonyouCall(
  ctx: CnToolContext,
  opts: {
    method?: 'GET' | 'POST';
    path: string;
    body?: unknown;
  },
): Promise<Record<string, unknown>> {
  const baseUrl = resolveYonyouBaseUrl(ctx.headers);
  const env = await enterpriseJsonCall<YonyouEnvelope>({
    service: 'Yonyou YonBIP',
    ctx,
    baseUrl,
    allowedHosts: YONYOU_ALLOWED_HOSTS,
    path: opts.path,
    method: opts.method ?? 'POST',
    query: { access_token: ctx.token },
    headers: { Authorization: `Bearer ${ctx.token}` },
    body: opts.body,
    redactTokens: [ctx.token],
    checkEnvelope: (status, raw) => {
      const payload = (raw && typeof raw === 'object' ? raw : {}) as YonyouEnvelope;
      const codeStr = payload.code !== undefined ? String(payload.code) : null;
      if (status === 401 || (codeStr !== null && YONYOU_AUTH_ERROR_CODES.has(codeStr))) {
        return {
          auth: true,
          code: codeStr ?? status,
          message: payload.message ?? 'Yonyou access_token invalid or expired',
        };
      }
      if (codeStr !== null && codeStr !== '200' && codeStr !== '0') {
        return {
          auth: false,
          code: codeStr,
          message: payload.message ?? `Yonyou error ${codeStr}`,
        };
      }
      return null;
    },
  });
  return (env.data ?? env) as Record<string, unknown>;
}

export const YONYOU_TOOLS: readonly CnTool[] = [
  {
    name: 'list_employees',
    title: 'List Yonyou employees',
    description: 'List organization staff/employees in Yonyou YonSuite / BIP.',
    annotations: READ,
    inputSchema: schema({
      page_index: i('Page index (default 1).'),
      page_size: i('Page size (default 20).'),
      keyword: s('Optional employee name or code filter.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const keyword = optStr(args, 'keyword');
      const data = await yonyouCall(ctx, {
        path: '/yonbip/digitalModel/staff/list',
        body: {
          pageIndex: optInt(args, 'page_index') ?? 1,
          pageSize: optInt(args, 'page_size') ?? 20,
          ...(keyword ? { name: keyword } : {}),
        },
      });
      return { ...data, items: normalizeItems(data.recordList ?? data.items, ['id', 'code']) };
    },
  },
  {
    name: 'list_customers',
    title: 'List Yonyou customers',
    description: 'List merchant/customer archives in Yonyou YonSuite / BIP.',
    annotations: READ,
    inputSchema: schema({
      page_index: i('Page index (default 1).'),
      page_size: i('Page size (default 20).'),
      keyword: s('Optional customer name or code filter.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const keyword = optStr(args, 'keyword');
      const data = await yonyouCall(ctx, {
        path: '/yonbip/digitalModel/merchant/list',
        body: {
          pageIndex: optInt(args, 'page_index') ?? 1,
          pageSize: optInt(args, 'page_size') ?? 20,
          ...(keyword ? { name: keyword } : {}),
        },
      });
      return { ...data, items: normalizeItems(data.recordList ?? data.items, ['id', 'code']) };
    },
  },
  {
    name: 'query_stock',
    title: 'Query Yonyou stock',
    description: 'Query current warehouse inventory levels in Yonyou YonBIP SCM.',
    annotations: READ,
    inputSchema: schema({
      warehouse: s('Optional warehouse code or ID.'),
      product: s('Optional product/SKU code or ID.'),
      page_index: i('Page index (default 1).'),
      page_size: i('Page size (default 20).'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const warehouse = optStr(args, 'warehouse');
      const product = optStr(args, 'product');
      const data = await yonyouCall(ctx, {
        path: '/yonbip/scm/stock/QueryCurrentStockByCondition',
        body: {
          pageIndex: optInt(args, 'page_index') ?? 1,
          pageSize: optInt(args, 'page_size') ?? 20,
          ...(warehouse ? { warehouse } : {}),
          ...(product ? { product } : {}),
        },
      });
      return { ...data, items: normalizeItems(data.recordList ?? data.items, ['id', 'product']) };
    },
  },
  {
    name: 'list_sales_orders',
    title: 'List Yonyou sales orders',
    description: 'List sales orders in Yonyou YonBIP Sales & Distribution.',
    annotations: READ,
    inputSchema: schema({
      page_index: i('Page index (default 1).'),
      page_size: i('Page size (default 20).'),
      code: s('Optional order code filter.'),
      agent_id: s('Optional customer/agent ID filter.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const code = optStr(args, 'code');
      const agentId = optStr(args, 'agent_id');
      const data = await yonyouCall(ctx, {
        path: '/yonbip/sd/voucherorder/list',
        body: {
          pageIndex: optInt(args, 'page_index') ?? 1,
          pageSize: optInt(args, 'page_size') ?? 20,
          ...(code ? { code } : {}),
          ...(agentId ? { agentId } : {}),
        },
      });
      return { ...data, items: normalizeItems(data.recordList ?? data.items, ['id', 'code']) };
    },
  },
  {
    name: 'create_sales_order',
    title: 'Create Yonyou sales order',
    description: 'Create a single draft sales order in Yonyou YonBIP.',
    annotations: WRITE,
    inputSchema: schema(
      {
        data: anyObj('YonBIP voucherorder payload (salesOrgId, agentId, vouchdate, orderDetails).'),
      },
      ['data'],
    ),
    async run(args, ctx) {
      return yonyouCall(ctx, {
        path: '/yonbip/sd/voucherorder/singleSave',
        body: { data: reqObj(args, 'data') },
      });
    },
  },
  {
    name: 'post_voucher',
    title: 'Post Yonyou financial voucher',
    description: 'Post/tally general-ledger vouchers in Yonyou YonBIP Finance (destructive finance action).',
    annotations: DESTRUCTIVE,
    inputSchema: schema(
      {
        voucher_ids: strs('List of YonBIP voucher IDs to post/tally.'),
        period: s('Accounting period, e.g. "2026-12".'),
        accbook_code: s('Optional accounting book code.'),
      },
      ['voucher_ids'],
    ),
    async run(args, ctx) {
      const voucherIds = strList(args, 'voucher_ids');
      if (!voucherIds || voucherIds.length === 0) {
        throw new ToolInputError("'voucher_ids' must be a non-empty array of strings");
      }
      const period = optStr(args, 'period');
      const accbookCode = optStr(args, 'accbook_code');
      return yonyouCall(ctx, {
        path: '/yonbip/fi/ficloud/openapi/voucher/tally',
        body: {
          ids: voucherIds,
          ...(period ? { period } : {}),
          ...(accbookCode ? { accbookCode } : {}),
        },
      });
    },
  },
];
