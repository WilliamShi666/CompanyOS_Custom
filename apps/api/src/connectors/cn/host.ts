/**
 * Kortix's in-process CN ecosystem MCP host (`https://cn.mcp.kortix.com`).
 *
 * Every CN service runs inside the API process and is intercepted by
 * `egress.ts` before any DNS lookup or external network call.
 */

export const KORTIX_CN_MCP_ORIGIN = 'https://cn.mcp.kortix.com';

export const CN_SERVICES = [
  'feishu',
  'wecom',
  'dingtalk',
  'yuque',
  'yunxiao',
  'zentao',
  'tapd',
  'kingdee',
  'yonyou',
  'fxiaoke',
  'esign',
  'moka',
  'jushuitan',
  'youzan',
] as const;

export type CnService = (typeof CN_SERVICES)[number];

const SERVICE_SET = new Set<string>(CN_SERVICES);

export function isCnService(value: string): value is CnService {
  return SERVICE_SET.has(value);
}

/** Virtual MCP endpoint URL registered in `cn-catalog.ts`. */
export function cnMcpUrl(service: CnService): string {
  return `${KORTIX_CN_MCP_ORIGIN}/${service}`;
}

/** Return the CN service named by a virtual MCP URL, or `null` for any other URL. */
export function cnServiceForUrl(rawUrl: string): CnService | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.origin !== KORTIX_CN_MCP_ORIGIN) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length !== 1) return null;
  const service = segments[0]!;
  return isCnService(service) ? service : null;
}
