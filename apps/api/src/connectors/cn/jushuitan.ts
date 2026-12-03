/**
 * Jushuitan ERP (聚水潭 ERP) MCP tool suite (6 tools).
 *
 * Calls `https://openapi.jushuitan.com/open` with MD5-signed form requests
 * (`sign = md5(app_secret + sorted key+value pairs)` lowercase hex).
 * Shipment approval is marked `DESTRUCTIVE`.
 */

import { createHash } from 'node:crypto';
import {
  b,
  type CnTool,
  type CnToolContext,
  DESTRUCTIVE,
  i,
  LIST_OUTPUT_SCHEMA,
  optBool,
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
import { enterpriseFormCall, normalizeItems } from './enterprise-helpers';

const JUSHUITAN_BASE_URL = 'https://openapi.jushuitan.com/open';
const JUSHUITAN_ALLOWED_HOSTS = ['openapi.jushuitan.com'] as const;
const JUSHUITAN_AUTH_ERROR_CODES = new Set([100, 101, 110, 401]);

/**
 * Compute the Jushuitan OpenAPI MD5 request signature:
 * `md5(appSecret + sorted(key + value for key != 'sign'))` in lowercase hex.
 */
export function signJushuitanMd5(
  appSecret: string,
  params: Record<string, string | number>,
): string {
  const keys = Object.keys(params)
    .filter((k) => k !== 'sign' && params[k] !== undefined)
    .sort();
  let raw = appSecret;
  for (const key of keys) {
    raw += `${key}${String(params[key])}`;
  }
  return createHash('md5').update(raw, 'utf8').digest('hex').toLowerCase();
}

interface JushuitanEnvelope {
  code?: number;
  msg?: string;
  data?: Record<string, unknown>;
}

async function jushuitanCall(
  args: Record<string, unknown>,
  ctx: CnToolContext,
  path: string,
  biz: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const appKey = optStr(args, 'app_key') ?? ctx.headers.get('x-jushuitan-app-key')?.trim();
  const appSecret = optStr(args, 'app_secret') ?? ctx.headers.get('x-jushuitan-app-secret')?.trim();
  if (!appKey) throw new ToolInputError("'app_key' is required (or pass X-Jushuitan-App-Key header)");
  if (!appSecret) throw new ToolInputError("'app_secret' is required (or pass X-Jushuitan-App-Secret header)");

  const timestamp = String(Math.floor(Date.now() / 1000));
  const unsigned: Record<string, string> = {
    app_key: appKey,
    access_token: ctx.token,
    timestamp,
    charset: 'utf-8',
    version: '2',
    biz: JSON.stringify(biz),
  };
  const sign = signJushuitanMd5(appSecret, unsigned);
  const env = await enterpriseFormCall<JushuitanEnvelope>({
    service: 'Jushuitan ERP',
    ctx,
    url: `${JUSHUITAN_BASE_URL}${path}`,
    allowedHosts: JUSHUITAN_ALLOWED_HOSTS,
    form: { ...unsigned, sign },
    redactTokens: [ctx.token, appSecret, sign],
    checkEnvelope: (status, raw) => {
      const payload = (raw && typeof raw === 'object' ? raw : {}) as JushuitanEnvelope;
      const code = typeof payload.code === 'number' ? payload.code : null;
      if (status === 401 || (code !== null && JUSHUITAN_AUTH_ERROR_CODES.has(code))) {
        return {
          auth: true,
          code: code ?? status,
          message: payload.msg ?? 'Jushuitan access_token or signature invalid',
        };
      }
      if (code !== null && code !== 0) {
        return {
          auth: false,
          code,
          message: payload.msg ?? `Jushuitan error ${code}`,
        };
      }
      return null;
    },
  });
  return (env.data ?? env) as Record<string, unknown>;
}

export const JUSHUITAN_TOOLS: readonly CnTool[] = [
  {
    name: 'list_skus',
    title: 'List Jushuitan SKUs',
    description: 'Query product SKUs in Jushuitan ERP.',
    annotations: READ,
    inputSchema: schema({
      app_key: s('Jushuitan App Key (optional if X-Jushuitan-App-Key header is set).'),
      app_secret: s('Jushuitan App Secret (optional if X-Jushuitan-App-Secret header is set).'),
      sku_ids: strs('Optional list of SKU IDs to filter by.'),
      modified_begin: s('Optional start timestamp (YYYY-MM-DD HH:mm:ss).'),
      modified_end: s('Optional end timestamp (YYYY-MM-DD HH:mm:ss).'),
      page_index: i('Page index (default 1).'),
      page_size: i('Page size (default 30).'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const skuIds = strList(args, 'sku_ids');
      const modifiedBegin = optStr(args, 'modified_begin');
      const modifiedEnd = optStr(args, 'modified_end');
      const data = await jushuitanCall(args, ctx, '/sku/query', {
        page_index: optInt(args, 'page_index') ?? 1,
        page_size: optInt(args, 'page_size') ?? 30,
        ...(skuIds?.length ? { sku_ids: skuIds.join(',') } : {}),
        ...(modifiedBegin ? { modified_begin: modifiedBegin } : {}),
        ...(modifiedEnd ? { modified_end: modifiedEnd } : {}),
      });
      return { ...data, items: normalizeItems(data.datas ?? data.items, ['sku_id', 'i_id']) };
    },
  },
  {
    name: 'query_inventory',
    title: 'Query Jushuitan inventory',
    description: 'Query real-time warehouse stock quantities in Jushuitan ERP.',
    annotations: READ,
    inputSchema: schema({
      app_key: s('Jushuitan App Key.'),
      app_secret: s('Jushuitan App Secret.'),
      sku_ids: strs('Optional list of SKU IDs.'),
      wms_co_id: i('Optional warehouse ID.'),
      page_index: i('Page index (default 1).'),
      page_size: i('Page size (default 30).'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const skuIds = strList(args, 'sku_ids');
      const wmsCoId = optInt(args, 'wms_co_id');
      const data = await jushuitanCall(args, ctx, '/inventory/query', {
        page_index: optInt(args, 'page_index') ?? 1,
        page_size: optInt(args, 'page_size') ?? 30,
        ...(skuIds?.length ? { sku_ids: skuIds.join(',') } : {}),
        ...(wmsCoId !== undefined ? { wms_co_id: wmsCoId } : {}),
      });
      return { ...data, items: normalizeItems(data.inventorys ?? data.datas ?? data.items, ['sku_id']) };
    },
  },
  {
    name: 'list_orders',
    title: 'List Jushuitan orders',
    description: 'Query e-commerce store orders in Jushuitan ERP.',
    annotations: READ,
    inputSchema: schema({
      app_key: s('Jushuitan App Key.'),
      app_secret: s('Jushuitan App Secret.'),
      status: s("Optional order status filter, e.g. 'WaitConfirm', 'Delivering', 'Sent'."),
      so_ids: strs('Optional list of external storefront order IDs.'),
      modified_begin: s('Optional start timestamp.'),
      modified_end: s('Optional end timestamp.'),
      page_index: i('Page index (default 1).'),
      page_size: i('Page size (default 30).'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const status = optStr(args, 'status');
      const soIds = strList(args, 'so_ids');
      const modifiedBegin = optStr(args, 'modified_begin');
      const modifiedEnd = optStr(args, 'modified_end');
      const data = await jushuitanCall(args, ctx, '/orders/single/query', {
        page_index: optInt(args, 'page_index') ?? 1,
        page_size: optInt(args, 'page_size') ?? 30,
        ...(status ? { status } : {}),
        ...(soIds?.length ? { so_ids: soIds } : {}),
        ...(modifiedBegin ? { modified_begin: modifiedBegin } : {}),
        ...(modifiedEnd ? { modified_end: modifiedEnd } : {}),
      });
      return { ...data, items: normalizeItems(data.orders ?? data.datas ?? data.items, ['o_id', 'so_id']) };
    },
  },
  {
    name: 'list_after_sales',
    title: 'List Jushuitan after-sales orders',
    description: 'Query refund and after-sales tickets in Jushuitan ERP.',
    annotations: READ,
    inputSchema: schema({
      app_key: s('Jushuitan App Key.'),
      app_secret: s('Jushuitan App Secret.'),
      as_ids: strs('Optional list of after-sales ticket IDs.'),
      modified_begin: s('Optional start timestamp.'),
      modified_end: s('Optional end timestamp.'),
      page_index: i('Page index (default 1).'),
      page_size: i('Page size (default 30).'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const asIds = strList(args, 'as_ids');
      const modifiedBegin = optStr(args, 'modified_begin');
      const modifiedEnd = optStr(args, 'modified_end');
      const data = await jushuitanCall(args, ctx, '/refund/single/query', {
        page_index: optInt(args, 'page_index') ?? 1,
        page_size: optInt(args, 'page_size') ?? 30,
        ...(asIds?.length ? { as_ids: asIds } : {}),
        ...(modifiedBegin ? { modified_begin: modifiedBegin } : {}),
        ...(modifiedEnd ? { modified_end: modifiedEnd } : {}),
      });
      return { ...data, items: normalizeItems(data.datas ?? data.items, ['as_id', 'o_id']) };
    },
  },
  {
    name: 'update_order_remark',
    title: 'Update Jushuitan order remark',
    description: 'Add or replace the seller remark on a Jushuitan ERP order.',
    annotations: WRITE,
    inputSchema: schema(
      {
        app_key: s('Jushuitan App Key.'),
        app_secret: s('Jushuitan App Secret.'),
        o_id: s('Internal Jushuitan order ID.'),
        remark: s('Remark text to save.'),
        is_append: b('Whether to append to existing remark (default true).'),
      },
      ['o_id', 'remark'],
    ),
    async run(args, ctx) {
      return jushuitanCall(args, ctx, '/orders/remark/update', {
        o_id: reqStr(args, 'o_id'),
        remark: reqStr(args, 'remark'),
        is_append: optBool(args, 'is_append') ?? true,
      });
    },
  },
  {
    name: 'approve_shipment',
    title: 'Approve Jushuitan shipment',
    description: 'Approve and upload outbound logistics shipment for an order in Jushuitan ERP (destructive fulfillment action).',
    annotations: DESTRUCTIVE,
    inputSchema: schema(
      {
        app_key: s('Jushuitan App Key.'),
        app_secret: s('Jushuitan App Secret.'),
        o_id: s('Internal Jushuitan order ID.'),
        lc_id: s('Logistics carrier code (e.g. SF, YTO, ZTO).'),
        l_id: s('Waybill / tracking number.'),
        shop_id: i('Storefront shop ID.'),
      },
      ['o_id', 'lc_id', 'l_id', 'shop_id'],
    ),
    async run(args, ctx) {
      const shopId = optInt(args, 'shop_id');
      if (shopId === undefined) throw new ToolInputError("'shop_id' is required");
      return jushuitanCall(args, ctx, '/order/sent/upload', {
        items: [
          {
            o_id: reqStr(args, 'o_id'),
            lc_id: reqStr(args, 'lc_id'),
            l_id: reqStr(args, 'l_id'),
            shop_id: shopId,
          },
        ],
      });
    },
  },
];
