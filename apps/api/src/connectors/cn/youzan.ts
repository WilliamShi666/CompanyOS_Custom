/**
 * Youzan (有赞商城) MCP tool suite (6 tools).
 *
 * Calls `https://open.youzanyun.com/api` with Bearer `access_token` obtained
 * via `token_exchange` (`silent` grant against `https://open.youzanyun.com/auth/token`).
 * Agreeing to a buyer refund is marked `DESTRUCTIVE`.
 */

import {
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
import { enterpriseJsonCall, normalizeItems } from './enterprise-helpers';

const YOUZAN_BASE_URL = 'https://open.youzanyun.com/api';
const YOUZAN_ALLOWED_HOSTS = ['open.youzanyun.com'] as const;
const YOUZAN_AUTH_ERROR_CODES = new Set([401, 4203, 40010, 40011]);

interface YouzanEnvelope {
  code?: number;
  success?: boolean;
  message?: string;
  data?: Record<string, unknown>;
  gw_err_resp?: { err_code?: number; err_msg?: string };
}

async function youzanCall(
  ctx: CnToolContext,
  apiMethodPath: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const env = await enterpriseJsonCall<YouzanEnvelope>({
    service: 'Youzan',
    ctx,
    baseUrl: YOUZAN_BASE_URL,
    allowedHosts: YOUZAN_ALLOWED_HOSTS,
    path: apiMethodPath,
    method: 'POST',
    headers: { Authorization: `Bearer ${ctx.token}` },
    body,
    redactTokens: [ctx.token],
    checkEnvelope: (status, raw) => {
      const payload = (raw && typeof raw === 'object' ? raw : {}) as YouzanEnvelope;
      const gwCode = payload.gw_err_resp?.err_code;
      const code = typeof gwCode === 'number' ? gwCode : typeof payload.code === 'number' ? payload.code : null;
      if (status === 401 || (code !== null && YOUZAN_AUTH_ERROR_CODES.has(code))) {
        return {
          auth: true,
          code: code ?? status,
          message: payload.gw_err_resp?.err_msg ?? payload.message ?? 'Youzan access_token invalid or expired',
        };
      }
      if (payload.gw_err_resp || payload.success === false || (code !== null && code !== 200 && code !== 0)) {
        return {
          auth: false,
          code: code ?? status,
          message: payload.gw_err_resp?.err_msg ?? payload.message ?? `Youzan error ${code ?? status}`,
        };
      }
      return null;
    },
  });
  return (env.data ?? env) as Record<string, unknown>;
}

export const YOUZAN_TOOLS: readonly CnTool[] = [
  {
    name: 'list_items',
    title: 'List Youzan storefront items',
    description: 'List on-sale products in a Youzan store.',
    annotations: READ,
    inputSchema: schema({
      q: s('Optional item title keyword.'),
      page_no: i('Page number (default 1).'),
      page_size: i('Items per page (default 20).'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const q = optStr(args, 'q');
      const data = await youzanCall(ctx, '/youzan.items.onsale.get/3.0.0', {
        page_no: optInt(args, 'page_no') ?? 1,
        page_size: optInt(args, 'page_size') ?? 20,
        ...(q ? { q } : {}),
      });
      return { ...data, items: normalizeItems(data.items, ['item_id', 'id']) };
    },
  },
  {
    name: 'list_trades',
    title: 'List Youzan trades',
    description: 'List sold orders/trades in a Youzan store.',
    annotations: READ,
    inputSchema: schema({
      status: s("Optional trade status filter, e.g. 'WAIT_SELLER_SEND_GOODS', 'TRADE_SUCCESS'."),
      start_created: s('Optional start created timestamp (YYYY-MM-DD HH:mm:ss).'),
      end_created: s('Optional end created timestamp (YYYY-MM-DD HH:mm:ss).'),
      page_no: i('Page number (default 1).'),
      page_size: i('Items per page (default 20).'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const status = optStr(args, 'status');
      const startCreated = optStr(args, 'start_created');
      const endCreated = optStr(args, 'end_created');
      const data = await youzanCall(ctx, '/youzan.trades.sold.get/4.0.1', {
        page_no: optInt(args, 'page_no') ?? 1,
        page_size: optInt(args, 'page_size') ?? 20,
        ...(status ? { status } : {}),
        ...(startCreated ? { start_created: startCreated } : {}),
        ...(endCreated ? { end_created: endCreated } : {}),
      });
      return { ...data, items: normalizeItems(data.full_order_info_list ?? data.items, ['tid', 'id']) };
    },
  },
  {
    name: 'get_customer',
    title: 'Get Youzan customer profile',
    description: 'Look up a Youzan SCRM customer profile by account type and ID.',
    annotations: READ,
    inputSchema: schema(
      {
        account_type: s("Account identifier type, e.g. 'Mobile', 'YzOpenId', or 'FansID'."),
        account_id: s('Account identifier value.'),
      },
      ['account_type', 'account_id'],
    ),
    async run(args, ctx) {
      return youzanCall(ctx, '/youzan.scrm.customer.get/3.1.0', {
        account: {
          account_type: reqStr(args, 'account_type'),
          account_id: reqStr(args, 'account_id'),
        },
      });
    },
  },
  {
    name: 'update_item_stock',
    title: 'Update Youzan item stock',
    description: 'Update inventory quantity for a Youzan item or SKU.',
    annotations: WRITE,
    inputSchema: schema(
      {
        item_id: s('Youzan item ID.'),
        sku_id: s('Optional SKU ID.'),
        quantity: i('Target quantity or delta.'),
        type: i('Update mode: 0 = absolute overwrite, 1 = incremental delta (default 0).'),
      },
      ['item_id', 'quantity'],
    ),
    async run(args, ctx) {
      const quantity = optInt(args, 'quantity');
      if (quantity === undefined) throw new ToolInputError("'quantity' is required");
      const skuId = optStr(args, 'sku_id');
      return youzanCall(ctx, '/youzan.item.quantity.update/3.0.0', {
        item_id: reqStr(args, 'item_id'),
        quantity,
        type: optInt(args, 'type') ?? 0,
        ...(skuId ? { sku_id: skuId } : {}),
      });
    },
  },
  {
    name: 'add_trade_memo',
    title: 'Add Youzan trade memo',
    description: 'Add or update the seller memo on a Youzan trade order.',
    annotations: WRITE,
    inputSchema: schema(
      {
        tid: s('Youzan trade order ID (tid).'),
        memo: s('Seller memo content.'),
        flag: i('Optional star/flag color code (1-5).'),
      },
      ['tid', 'memo'],
    ),
    async run(args, ctx) {
      const flag = optInt(args, 'flag');
      return youzanCall(ctx, '/youzan.trade.memo.update/3.0.0', {
        tid: reqStr(args, 'tid'),
        memo: reqStr(args, 'memo'),
        ...(flag !== undefined ? { flag } : {}),
      });
    },
  },
  {
    name: 'agree_refund',
    title: 'Agree to Youzan buyer refund',
    description: 'Approve a buyer refund request in Youzan (destructive financial/commerce action).',
    annotations: DESTRUCTIVE,
    inputSchema: schema(
      {
        refund_id: s('Youzan refund ticket ID.'),
        version: s('Refund record optimistic-lock version timestamp.'),
        remark: s('Optional merchant approval remark.'),
      },
      ['refund_id', 'version'],
    ),
    async run(args, ctx) {
      const remark = optStr(args, 'remark');
      return youzanCall(ctx, '/youzan.trade.refund.agree/3.0.0', {
        refund_id: reqStr(args, 'refund_id'),
        version: reqStr(args, 'version'),
        ...(remark ? { remark } : {}),
      });
    },
  },
];
