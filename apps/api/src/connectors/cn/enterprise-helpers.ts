/**
 * Shared helpers for the China Enterprise Core Systems MCP suites.
 *
 * Centralizes path-segment sanitization, SSRF-safe custom base URL validation
 * (delegating to `validateCnInstanceUrl`), HTTP Basic Auth normalization,
 * secret redaction, bounded JSON/form upstream calls, and list normalization.
 */

import { safeEgressFetch, UnsafeEgressError } from '@kortix/shared/ssrf-guard';
import { validateCnInstanceUrl } from '../catalog-install';
import {
  CnApiError,
  cnFetchJson,
  type CnToolContext,
  CnUpstreamAuthError,
  readBoundedText,
  sanitizeErrorText,
  ToolInputError,
  validateHttpsAllowlistedUrl,
} from './tool';

/** Reject path-traversal or URL-injection characters before interpolating a path segment. */
export function safeSegment(value: string, key: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[/\\?#%\s\x00-\x1f]|\.\./.test(trimmed)) {
    throw new ToolInputError(`'${key}' contains invalid path characters`);
  }
  return encodeURIComponent(trimmed);
}

/** Join `baseUrl` and `path` and attach non-empty query parameters. */
export function buildQueryUrl(
  baseUrl: string,
  path: string,
  query: Record<string, string | number | boolean | undefined> = {},
): string {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const url = new URL(`${normalizedBase}${normalizedPath}`);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== '') {
      url.searchParams.set(k, String(v));
    }
  }
  return url.href;
}

/**
 * Validate a tenant/self-hosted HTTPS base URL via `validateCnInstanceUrl`
 * (blocks non-HTTPS, embedded credentials, localhost, private/link-local IPs,
 * and hosts outside `allowedHosts` when provided).
 */
export function validateEnterpriseBaseUrl(
  rawUrl: string | undefined,
  opts: {
    label: string;
    defaultBaseUrl?: string;
    allowedHosts?: readonly string[];
  },
): { baseUrl: string; host: string } {
  const candidate = rawUrl?.trim() || opts.defaultBaseUrl;
  if (!candidate) {
    throw new ToolInputError(`${opts.label} base_url is required`);
  }
  const checked = validateCnInstanceUrl(candidate, opts.allowedHosts);
  if (!checked.ok) {
    throw new UnsafeEgressError(`${opts.label}: ${checked.error}`, candidate);
  }
  const parsed = new URL(checked.url);
  if (parsed.search || parsed.hash) {
    throw new UnsafeEgressError(`${opts.label}: base_url must not contain query or fragment`, candidate);
  }
  const baseUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  return { baseUrl, host: parsed.hostname.toLowerCase() };
}

/** Redact tokens, query secrets, signatures, and auth headers from error strings. */
export function redactSecrets(
  text: string,
  secrets: readonly (string | undefined | null)[] = [],
): string {
  const scrubbed = text
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/([?&](?:access_token|app_secret|sign|token)=)[^&\s"']+/gi, '$1[redacted]');
  return sanitizeErrorText(scrubbed, secrets);
}

/**
 * Build an HTTP Basic Authorization header value and collect all raw/encoded
 * secret forms for redaction.
 */
export function resolveBasicAuthHeader(ctx: CnToolContext): {
  headerValue: string;
  redact: string[];
} {
  const incoming = ctx.headers.get('authorization')?.trim();
  const redact: string[] = [ctx.token];
  if (incoming && /^Basic\s+\S+$/i.test(incoming)) {
    const encoded = incoming.replace(/^Basic\s+/i, '').trim();
    redact.push(incoming, encoded);
    try {
      const decoded = Buffer.from(encoded, 'base64').toString('utf8');
      if (decoded.length >= 4) redact.push(decoded);
      const colonIdx = decoded.indexOf(':');
      if (colonIdx > 0) {
        const user = decoded.slice(0, colonIdx);
        const pass = decoded.slice(colonIdx + 1);
        if (pass.length >= 4) redact.push(pass);
        if (user.length >= 4) redact.push(user);
      }
    } catch {
      // Ignore malformed base64 during redaction collection.
    }
    return { headerValue: `Basic ${encoded}`, redact };
  }

  const raw = ctx.token.trim();
  const rawPair = raw.includes(':') ? raw : `${raw}:`;
  const encoded = Buffer.from(rawPair, 'utf8').toString('base64');
  const headerValue = `Basic ${encoded}`;
  redact.push(rawPair, encoded, headerValue);
  return { headerValue, redact };
}

/** Normalize raw vendor array items into `LIST_OUTPUT_SCHEMA`-compatible rows with string `id`. */
export function normalizeItems(
  raw: unknown,
  idFields: readonly string[] = ['id'],
): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry, index) => {
    const rec: Record<string, unknown> =
      entry && typeof entry === 'object' && !Array.isArray(entry)
        ? (entry as Record<string, unknown>)
        : { value: entry };
    let id: string | undefined;
    for (const field of idFields) {
      const val = rec[field];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        id = String(val);
        break;
      }
    }
    return {
      ...rec,
      id: id ?? String(index),
    };
  });
}

export interface EnterpriseJsonCallOptions {
  service: string;
  ctx: CnToolContext;
  baseUrl: string;
  path: string;
  allowedHosts: readonly string[];
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  redactTokens?: readonly (string | undefined | null)[];
  /** Optional vendor envelope error inspection. Return `{ auth: true, code, message }` or `{ auth: false, code, message }` on error, or `null` when OK. */
  checkEnvelope?: (
    status: number,
    data: unknown,
  ) => { auth: boolean; code: number | string | null; message: string } | null;
}

/**
 * Execute an enterprise upstream JSON call with strict HTTPS allowlist,
 * zero redirects, secret redaction, and standardized auth/API error mapping.
 */
export async function enterpriseJsonCall<T = Record<string, unknown>>(
  opts: EnterpriseJsonCallOptions,
): Promise<T> {
  const url = buildQueryUrl(opts.baseUrl, opts.path, opts.query);
  const redact = [opts.ctx.token, ...(opts.redactTokens ?? [])];
  let status: number;
  let data: unknown;
  try {
    ({ status, data } = await cnFetchJson<unknown>({
      url,
      method: opts.method ?? 'GET',
      headers: opts.headers,
      body: opts.body,
      allowedHosts: opts.allowedHosts,
      ctx: opts.ctx,
      redactTokens: redact,
    }));
  } catch (err) {
    if (err instanceof UnsafeEgressError) throw err;
    if (err instanceof CnApiError && err.status === 401) {
      throw new CnUpstreamAuthError(
        `${opts.service} auth rejected (401): ${redactSecrets(err.message, redact)}`,
        401,
      );
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new CnApiError(
      err instanceof CnApiError ? err.status : 502,
      redactSecrets(rawMsg, redact),
      err instanceof CnApiError ? err.code : null,
    );
  }

  const envelopeErr = opts.checkEnvelope?.(status, data) ?? null;
  if (envelopeErr) {
    const safeMsg = redactSecrets(envelopeErr.message, redact);
    if (envelopeErr.auth) {
      throw new CnUpstreamAuthError(
        `${opts.service} auth rejected (${envelopeErr.code ?? status}): ${safeMsg}`,
        envelopeErr.code ?? status,
      );
    }
    throw new CnApiError(
      status >= 400 ? status : 502,
      `${opts.service} error (${envelopeErr.code ?? status}): ${safeMsg}`,
      envelopeErr.code ?? status,
    );
  }

  if (status === 401) {
    const rec = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    const msg = String(rec.message ?? rec.msg ?? rec.error ?? 'Unauthorized');
    throw new CnUpstreamAuthError(
      `${opts.service} auth rejected (401): ${redactSecrets(msg, redact)}`,
      401,
    );
  }
  if (status >= 400) {
    const rec = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    const msg = String(rec.message ?? rec.msg ?? rec.error ?? `HTTP ${status}`);
    throw new CnApiError(
      status,
      `${opts.service} error (${status}): ${redactSecrets(msg, redact)}`,
      status,
    );
  }
  return (data ?? {}) as T;
}

/**
 * Execute an `application/x-www-form-urlencoded` POST against an allowlisted
 * HTTPS endpoint (used by Jushuitan ERP signed form APIs).
 */
export async function enterpriseFormCall<T = Record<string, unknown>>(opts: {
  service: string;
  ctx: CnToolContext;
  url: string;
  allowedHosts: readonly string[];
  form: Record<string, string>;
  headers?: Record<string, string>;
  redactTokens?: readonly (string | undefined | null)[];
  checkEnvelope?: EnterpriseJsonCallOptions['checkEnvelope'];
}): Promise<T> {
  const parsed = validateHttpsAllowlistedUrl(opts.url, opts.allowedHosts);
  const redact = [opts.ctx.token, ...(opts.redactTokens ?? [])];
  const body = new URLSearchParams(opts.form).toString();
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    ...(opts.headers ?? {}),
  };
  const init: RequestInit = {
    method: 'POST',
    headers,
    body,
    redirect: 'manual',
    signal: opts.ctx.signal,
  };

  let res: Response;
  try {
    if (opts.ctx.fetchImpl) {
      res = await opts.ctx.fetchImpl(parsed.href, init);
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
    if (err instanceof UnsafeEgressError) throw err;
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new CnApiError(502, `${opts.service} network error: ${redactSecrets(rawMsg, redact)}`);
  }

  const text = await readBoundedText(res);
  let data: unknown = {};
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new CnApiError(
        res.status || 502,
        `${opts.service} returned non-JSON (${res.status}): ${redactSecrets(text, redact)}`,
      );
    }
  }

  const envelopeErr = opts.checkEnvelope?.(res.status, data) ?? null;
  if (envelopeErr) {
    const safeMsg = redactSecrets(envelopeErr.message, redact);
    if (envelopeErr.auth) {
      throw new CnUpstreamAuthError(
        `${opts.service} auth rejected (${envelopeErr.code ?? res.status}): ${safeMsg}`,
        envelopeErr.code ?? res.status,
      );
    }
    throw new CnApiError(
      res.status >= 400 ? res.status : 502,
      `${opts.service} error (${envelopeErr.code ?? res.status}): ${safeMsg}`,
      envelopeErr.code ?? res.status,
    );
  }

  if (res.status === 401) {
    throw new CnUpstreamAuthError(`${opts.service} auth rejected (401)`, 401);
  }
  if (res.status >= 400) {
    throw new CnApiError(
      res.status,
      `${opts.service} error (${res.status}): ${redactSecrets(text, redact)}`,
      res.status,
    );
  }
  return data as T;
}
