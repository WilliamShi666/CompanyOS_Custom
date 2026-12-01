/**
 * Shared tool contract, schema builders, input readers, and bounded upstream
 * HTTP helpers for the in-process CN ecosystem MCP servers.
 */

import { safeEgressFetch, UnsafeEgressError } from '@kortix/shared/ssrf-guard';

export type CnFetch = (input: string, init: RequestInit & { proxy?: string }) => Promise<Response>;

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export const READ: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

export const DESTRUCTIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export interface CnToolContext {
  token: string;
  signal: AbortSignal;
  fetchImpl?: CnFetch;
  /** Incoming MCP HTTP headers (e.g. `x-kortix-cn-region`, `x-kortix-yuque-namespace`). */
  headers: Headers;
  /** Optional WeCom egress proxy URL override for tests; prod reads `KORTIX_WECOM_EGRESS_PROXY_URL`. */
  wecomProxyUrl?: string | null;
}

export interface CnTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations: ToolAnnotations;
  run(args: Record<string, unknown>, ctx: CnToolContext): Promise<unknown>;
}

/** Validation error caused by caller arguments: surfaced as MCP tool error, not protocol error. */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

/** Upstream rejected the OAuth/API token: `server.ts` maps this to HTTP 401 Bearer challenge. */
export class CnUpstreamAuthError extends Error {
  readonly code: number | string | null;
  constructor(message: string, code: number | string | null = null) {
    super(message);
    this.name = 'CnUpstreamAuthError';
    this.code = code;
  }
}

/** Non-auth upstream API error with redacted message and optional vendor error code. */
export class CnApiError extends Error {
  readonly status: number;
  readonly code: number | string | null;
  constructor(status: number, message: string, code: number | string | null = null) {
    super(message);
    this.name = 'CnApiError';
    this.status = status;
    this.code = code;
  }
}

// ─── JSON Schema builders ───────────────────────────────────────────────────

export type SchemaProp = Record<string, unknown>;

export const s = (description: string): SchemaProp => ({ type: 'string', description });
export const enumStr = (values: readonly string[], description: string): SchemaProp => ({
  type: 'string',
  enum: [...values],
  description,
});
export const i = (description: string): SchemaProp => ({ type: 'integer', description });
export const n = (description: string): SchemaProp => ({ type: 'number', description });
export const b = (description: string): SchemaProp => ({ type: 'boolean', description });
export const strs = (description: string): SchemaProp => ({
  type: 'array',
  items: { type: 'string' },
  description,
});
export const anyObj = (description: string): SchemaProp => ({ type: 'object', description });
export const arr = (items: SchemaProp, description: string): SchemaProp => ({
  type: 'array',
  items,
  description,
});

export function schema(
  properties: Record<string, SchemaProp>,
  required: string[] = [],
): Record<string, unknown> {
  return required.length
    ? { type: 'object', properties, required }
    : { type: 'object', properties };
}

/** Standard list output schema compatible with `mcp-events.ts` `isListTool`. */
export const LIST_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          created_at: { type: 'string' },
          updated_at: { type: 'string' },
        },
      },
    },
  },
};

// ─── Input readers ──────────────────────────────────────────────────────────

export function optStr(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ToolInputError(`'${key}' must be a string`);
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}

export function reqStr(args: Record<string, unknown>, key: string): string {
  const value = optStr(args, key);
  if (value === undefined) throw new ToolInputError(`'${key}' is required`);
  return value;
}

export function optInt(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ToolInputError(`'${key}' must be an integer`);
  }
  return value;
}

export function optNum(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ToolInputError(`'${key}' must be a number`);
  }
  return value;
}

export function optBool(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new ToolInputError(`'${key}' must be a boolean`);
  return value;
}

export function strList(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new ToolInputError(`'${key}' must be an array of strings`);
  }
  return value;
}

export function optObj(
  args: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ToolInputError(`'${key}' must be an object`);
  }
  return value as Record<string, unknown>;
}

export function reqObj(args: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = optObj(args, key);
  if (value === undefined) throw new ToolInputError(`'${key}' is required`);
  return value;
}

export function pick<T extends Record<string, unknown>>(
  source: T,
  keys: readonly (keyof T)[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key as string] = source[key];
  }
  return out;
}

// ─── Outbound HTTP & secret sanitization ────────────────────────────────────

const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const ERROR_TEXT_MAX_CHARS = 600;

/** Replace sensitive tokens and `access_token` query params with `[redacted]` before surfacing text. */
export function sanitizeErrorText(
  text: string,
  tokens: readonly (string | undefined | null)[] = [],
): string {
  let out = text.replace(/([?&]access_token=)[^&\s"']+/gi, '$1[redacted]');
  for (const token of tokens) {
    if (token && token.length >= 4) {
      out = out.split(token).join('[redacted]');
    }
  }
  const trimmed = out.trim();
  return trimmed.length > ERROR_TEXT_MAX_CHARS
    ? `${trimmed.slice(0, ERROR_TEXT_MAX_CHARS)}…`
    : trimmed;
}

export function validateHttpsAllowlistedUrl(
  rawUrl: string,
  allowedHosts: readonly string[],
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ToolInputError(`Invalid upstream URL`);
  }
  if (parsed.protocol !== 'https:' || !allowedHosts.includes(parsed.hostname.toLowerCase())) {
    throw new UnsafeEgressError(
      `Upstream host not allowlisted: ${parsed.hostname}`,
      parsed.origin,
    );
  }
  return parsed;
}

export function validateProxyUrl(rawProxy: string): string {
  const trimmed = rawProxy.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ToolInputError('Invalid egress proxy URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ToolInputError(`Egress proxy protocol must be http: or https:, got ${parsed.protocol}`);
  }
  return parsed.href;
}

export async function readBoundedText(
  response: Response,
  maxBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new CnApiError(502, `Upstream response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Send an outbound CN upstream request through `fetchImpl` (in tests) or
 * `safeEgressFetch` (in production), enforcing strict host allowlisting,
 * zero redirects (to protect tokens), optional controlled proxy, and secret redaction.
 */
export async function cnFetchJson<T = Record<string, unknown>>(opts: {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: unknown;
  allowedHosts: readonly string[];
  ctx: CnToolContext;
  proxyUrl?: string | null;
  redactTokens?: readonly (string | undefined | null)[];
  maxResponseBytes?: number;
}): Promise<{ status: number; data: T }> {
  const parsed = validateHttpsAllowlistedUrl(opts.url, opts.allowedHosts);
  const redact = [opts.ctx.token, ...(opts.redactTokens ?? [])];
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  let serializedBody: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] ??= 'application/json';
    serializedBody = JSON.stringify(opts.body);
  }
  const proxy = opts.proxyUrl ? validateProxyUrl(opts.proxyUrl) : undefined;
  const init: RequestInit & { proxy?: string } = {
    method: opts.method ?? 'GET',
    headers,
    body: serializedBody,
    redirect: 'manual',
    signal: opts.ctx.signal,
    ...(proxy ? { proxy } : {}),
  };

  let res: Response;
  try {
    if (opts.ctx.fetchImpl) {
      res = await opts.ctx.fetchImpl(parsed.href, init);
    } else if (proxy) {
      res = await fetch(parsed.href, init as RequestInit);
    } else {
      res = await safeEgressFetch(parsed.href, {
        ...init,
        allowHttp: false,
        maxRedirects: 0,
        checkUrl: (target) => {
          validateHttpsAllowlistedUrl(target.href, opts.allowedHosts);
        },
      });
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new CnApiError(502, `Upstream network error: ${sanitizeErrorText(rawMsg, redact)}`);
  }

  const text = await readBoundedText(res, opts.maxResponseBytes);
  let data: unknown = null;
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new CnApiError(
        res.status || 502,
        `Upstream returned non-JSON (${res.status}): ${sanitizeErrorText(text, redact)}`,
      );
    }
  }
  return { status: res.status, data: data as T };
}
