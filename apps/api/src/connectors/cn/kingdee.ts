/**
 * Kingdee Cloud (金蝶云 星空/星辰) MCP tool suite (6 tools).
 *
 * Defaults to `https://api.kingdee.com` or accepts a tenant HTTPS enterprise gateway
 * URL validated through `validateEnterpriseBaseUrl` (`validateCnInstanceUrl`) to
 * block private/loopback SSRF targets. Voucher auditing is marked `DESTRUCTIVE`.
 */

import {
  anyObj,
  arr,
  type CnTool,
  type CnToolContext,
  DESTRUCTIVE,
  enumStr,
  i,
  LIST_OUTPUT_SCHEMA,
  optInt,
  optStr,
  READ,
  reqStr,
  s,
  schema,
  strList,
  strs,
  ToolInputError,
  WRITE,
} from './tool';
import {
  enterpriseJsonCall,
  normalizeItems,
  validateEnterpriseBaseUrl,
} from './enterprise-helpers';

const DEFAULT_KINGDEE_BASE_URL = 'https://api.kingdee.com';
const KINGDEE_AUTH_ERROR_CODES = new Set([401, 1000200001, 1000200002, 1000200003]);

/** Resolve and SSRF-validate the Kingdee Cloud API gateway URL. */
export function resolveKingdeeBaseUrl(
  args: Record<string, unknown>,
  headers: Headers,
): { baseUrl: string; host: string } {
  const raw =
    optStr(args, 'base_url') ??
    headers.get('x-kingdee-base-url')?.trim() ??
    headers.get('x-kortix-kingdee-base-url')?.trim();
  return validateEnterpriseBaseUrl(raw, {
    label: 'Kingdee Cloud',
    defaultBaseUrl: DEFAULT_KINGDEE_BASE_URL,
  });
}

interface KingdeeEnvelope {
  errcode?: number;
  description?: string;
  message?: string;
  data?: Record<string, unknown>;
}

async function kingdeeCall(
  args: Record<string, unknown>,
  ctx: CnToolContext,
  opts: {
    method?: 'GET' | 'POST';
    path: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
  },
): Promise<Record<string, unknown>> {
  const { baseUrl, host } = resolveKingdeeBaseUrl(args, ctx.headers);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${ctx.token}`,
    'X-Api-Auth-Version': ctx.headers.get('x-api-auth-version')?.trim() || '2.0',
  };
  const clientId = ctx.headers.get('x-api-clientid')?.trim();
  if (clientId) headers['X-Api-ClientID'] = clientId;
  const routerAddr = ctx.headers.get('x-gw-router-addr')?.trim();
  if (routerAddr) headers['X-GW-Router-Addr'] = routerAddr;

  const env = await enterpriseJsonCall<KingdeeEnvelope>({
    service: 'Kingdee Cloud',
    ctx,
    baseUrl,
    allowedHosts: [host],
    path: opts.path,
    method: opts.method,
    query: opts.query,
    body: opts.body,
    headers,
    redactTokens: [ctx.token],
    checkEnvelope: (status, raw) => {
      const payload = (raw && typeof raw === 'object' ? raw : {}) as KingdeeEnvelope;
      const errcode = typeof payload.errcode === 'number' ? payload.errcode : null;
      if (status === 401 || (errcode !== null && KINGDEE_AUTH_ERROR_CODES.has(errcode))) {
        return {
          auth: true,
          code: errcode ?? status,
          message: payload.description ?? payload.message ?? 'Kingdee token invalid or expired',
        };
      }
      if (errcode !== null && errcode !== 0) {
        return {
          auth: false,
          code: errcode,
          message: payload.description ?? payload.message ?? `Kingdee error ${errcode}`,
        };
      }
      return null;
    },
  });
  return (env.data ?? env) as Record<string, unknown>;
}

export const KINGDEE_TOOLS: readonly CnTool[] = [
  {
    name: 'list_customers',
    title: 'List Kingdee customers',
    description: 'Query customer master records in Kingdee Cloud.',
    annotations: READ,
    inputSchema: schema({
      base_url: s('Optional tenant HTTPS gateway URL (defaults to https://api.kingdee.com).'),
      search: s('Optional customer name or code keyword.'),
      page: i('Page number (default 1).'),
      page_size: i('Page size (default 20).'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const data = await kingdeeCall(args, ctx, {
        path: '/jdy/v2/bd/customer',
        query: {
          search: optStr(args, 'search'),
          page: optInt(args, 'page'),
          page_size: optInt(args, 'page_size'),
        },
      });
      return { ...data, items: normalizeItems(data.rows ?? data.items, ['id', 'number']) };
    },
  },
  {
    name: 'list_materials',
    title: 'List Kingdee materials',
    description: 'Query material / SKU master data in Kingdee Cloud.',
    annotations: READ,
    inputSchema: schema({
      base_url: s('Optional tenant HTTPS gateway URL.'),
      search: s('Optional material name or SKU code keyword.'),
      page: i('Page number.'),
      page_size: i('Page size.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const data = await kingdeeCall(args, ctx, {
        path: '/jdy/v2/bd/material',
        query: {
          search: optStr(args, 'search'),
          page: optInt(args, 'page'),
          page_size: optInt(args, 'page_size'),
        },
      });
      return { ...data, items: normalizeItems(data.rows ?? data.items, ['id', 'number']) };
    },
  },
  {
    name: 'query_inventory',
    title: 'Query Kingdee inventory',
    description: 'Query real-time warehouse stock levels in Kingdee Cloud.',
    annotations: READ,
    inputSchema: schema({
      base_url: s('Optional tenant HTTPS gateway URL.'),
      material_id: s('Optional material ID filter.'),
      stock_id: s('Optional warehouse/stock ID filter.'),
      page: i('Page number.'),
      page_size: i('Page size.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const data = await kingdeeCall(args, ctx, {
        path: '/jdy/v2/scm/inv_stock',
        query: {
          material_id: optStr(args, 'material_id'),
          stock_id: optStr(args, 'stock_id'),
          page: optInt(args, 'page'),
          page_size: optInt(args, 'page_size'),
        },
      });
      return { ...data, items: normalizeItems(data.rows ?? data.items, ['id', 'material_id']) };
    },
  },
  {
    name: 'list_sales_orders',
    title: 'List Kingdee sales orders',
    description: 'List sales orders in Kingdee Cloud SCM.',
    annotations: READ,
    inputSchema: schema({
      base_url: s('Optional tenant HTTPS gateway URL.'),
      bill_no: s('Optional sales order bill number.'),
      customer_id: s('Optional customer ID filter.'),
      page: i('Page number.'),
      page_size: i('Page size.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const data = await kingdeeCall(args, ctx, {
        path: '/jdy/v2/scm/sal_order',
        query: {
          bill_no: optStr(args, 'bill_no'),
          customer_id: optStr(args, 'customer_id'),
          page: optInt(args, 'page'),
          page_size: optInt(args, 'page_size'),
        },
      });
      return { ...data, items: normalizeItems(data.rows ?? data.items, ['id', 'bill_no']) };
    },
  },
  {
    name: 'create_sales_order',
    title: 'Create Kingdee sales order',
    description: 'Create a draft sales order in Kingdee Cloud SCM.',
    annotations: WRITE,
    inputSchema: schema(
      {
        base_url: s('Optional tenant HTTPS gateway URL.'),
        customer_id: s('Kingdee customer ID.'),
        bill_date: s('Order date in YYYY-MM-DD format.'),
        material_entity: arr(anyObj('Sales order line item.'), 'Order line items (material_id, qty, price).'),
        remark: s('Optional order remark.'),
      },
      ['customer_id', 'bill_date', 'material_entity'],
    ),
    async run(args, ctx) {
      if (!Array.isArray(args.material_entity) || args.material_entity.length === 0) {
        throw new ToolInputError("'material_entity' must be a non-empty array");
      }
      const remark = optStr(args, 'remark');
      return kingdeeCall(args, ctx, {
        method: 'POST',
        path: '/jdy/v2/scm/sal_order',
        body: {
          customer_id: reqStr(args, 'customer_id'),
          bill_date: reqStr(args, 'bill_date'),
          material_entity: args.material_entity,
          ...(remark ? { remark } : {}),
        },
      });
    },
  },
  {
    name: 'audit_voucher',
    title: 'Audit Kingdee financial voucher',
    description: 'Approve or submit financial accounting vouchers in Kingdee Cloud (destructive finance action).',
    annotations: DESTRUCTIVE,
    inputSchema: schema(
      {
        base_url: s('Optional tenant HTTPS gateway URL.'),
        voucher_ids: strs('List of Kingdee accounting voucher IDs to audit.'),
        operate_type: enumStr(['audit', 'unaudit'], "Operation type: 'audit' or 'unaudit' (default 'audit')."),
        remark: s('Optional audit reason/remark.'),
      },
      ['voucher_ids'],
    ),
    async run(args, ctx) {
      const voucherIds = strList(args, 'voucher_ids');
      if (!voucherIds || voucherIds.length === 0) {
        throw new ToolInputError("'voucher_ids' must be a non-empty array of strings");
      }
      const remark = optStr(args, 'remark');
      return kingdeeCall(args, ctx, {
        method: 'POST',
        path: '/jdy/v2/fi/voucher_audit',
        body: {
          ids: voucherIds,
          operate_type: optStr(args, 'operate_type') ?? 'audit',
          ...(remark ? { remark } : {}),
        },
      });
    },
  },
];
