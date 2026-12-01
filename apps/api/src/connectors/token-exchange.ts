/**
 * Declarative `token_exchange` credential engine.
 *
 * Acquires short-lived access tokens from non-RFC-6749 endpoints (e.g. Feishu/Lark
 * tenant_access_token, DingTalk accessToken, WeCom gettoken) using a declarative
 * TokenExchangeConfig, encrypts the config + cached token into `value_enc`, and
 * refreshes inside `credentials.ts`'s advisory transaction lock when missing or
 * within 60 seconds of expiry.
 */
import { type TokenExchangeConfig, TokenExchangeConfigSchema } from '@kortix/api-contract';
import { safeEgressFetch, UnsafeEgressError } from '../shared/ssrf-guard';
import { assertConnectorEndpointUrl, CONNECTOR_EGRESS_BLOCKED } from './egress';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_EXPIRES_IN_SECONDS = 300;

export interface TokenExchangeToken {
  access_token: string;
  expires_at: number;
}

export interface StoredTokenExchangeCredential {
  kind: 'token_exchange';
  version: 1;
  config: TokenExchangeConfig;
  token: TokenExchangeToken | null;
}

export interface TokenExchangeRuntime {
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  allowPrivateHosts?: readonly string[];
  acquire?: (config: TokenExchangeConfig) => Promise<TokenExchangeToken>;
}

/** Read a dot-separated property path safely (ignoring prototype keys). */
export function readDotPath(root: unknown, dotPath: string): unknown {
  if (!root || typeof root !== 'object') return undefined;
  let curr: unknown = root;
  for (const segment of dotPath.split('.')) {
    if (!segment || !curr || typeof curr !== 'object' || Array.isArray(curr)) {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(curr, segment)) {
      return undefined;
    }
    curr = (curr as Record<string, unknown>)[segment];
  }
  return curr;
}

function redactSecretStrings(
  raw: string,
  config: Pick<TokenExchangeConfig, 'params' | 'headers'>,
): string {
  const candidates = new Set<string>();
  for (const val of Object.values(config.params)) {
    if (!val) continue;
    candidates.add(val);
    candidates.add(encodeURIComponent(val));
    candidates.add(Buffer.from(val).toString('base64'));
  }
  for (const val of Object.values(config.headers ?? {})) {
    if (!val) continue;
    candidates.add(val);
  }
  let sanitized = raw.replace(/[\r\n\t\0-\x1f\x7f]/g, ' ').trim();
  for (const secret of candidates) {
    if (secret) sanitized = sanitized.split(secret).join('[REDACTED]');
  }
  return sanitized.slice(0, 160);
}

async function boundedJsonObject(response: Response): Promise<Record<string, unknown>> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Token exchange response is too large');
  }
  if (!response.body) {
    const text = await response.text().catch(() => '');
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) {
      throw new Error('Token exchange response is too large');
    }
    if (!text) return {};
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error('Token exchange response is too large');
    }
    chunks.push(value);
  }
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.concat(chunks));
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function assertSafeTokenExchangeUrl(
  rawUrl: string,
  allowPrivateHosts?: readonly string[],
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`${CONNECTOR_EGRESS_BLOCKED}: token_url must be a valid https URL`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${CONNECTOR_EGRESS_BLOCKED}: token_url must use https`);
  }
  try {
    assertConnectorEndpointUrl(parsed.href, {
      what: 'token_url',
      allowPrivateHosts,
    });
  } catch (err) {
    throw new Error(`${CONNECTOR_EGRESS_BLOCKED}: ${(err as Error).message}`);
  }
  return parsed;
}

function safeUpstreamErrorDetail(
  payload: Record<string, unknown>,
  config: TokenExchangeConfig,
): string {
  const candidates = [
    config.response_mapping.error_message_path,
    'msg',
    'errmsg',
    'error_description',
    'error',
    'message',
  ].filter((p): p is string => typeof p === 'string' && p.length > 0);
  for (const path of candidates) {
    const value = readDotPath(payload, path);
    if (typeof value === 'string' && value.trim()) {
      return redactSecretStrings(value, config);
    }
  }
  return '';
}

export async function acquireTokenExchangeToken(
  config: TokenExchangeConfig,
  runtime: TokenExchangeRuntime = {},
): Promise<TokenExchangeToken> {
  const now = runtime.now?.() ?? Date.now();
  const targetUrl = assertSafeTokenExchangeUrl(config.token_url, runtime.allowPrivateHosts);
  const method = config.method ?? 'POST';
  const format = config.request_format ?? 'json';

  const headers = new Headers();
  for (const [k, v] of Object.entries(config.headers ?? {})) {
    headers.set(k, v);
  }
  if (!headers.has('accept')) {
    headers.set('accept', 'application/json');
  }

  let body: string | undefined;
  if (method === 'GET' || format === 'query') {
    for (const [key, value] of Object.entries(config.params)) {
      targetUrl.searchParams.set(key, value);
    }
  } else if (format === 'form') {
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/x-www-form-urlencoded; charset=utf-8');
    }
    body = new URLSearchParams(config.params).toString();
  } else {
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/json; charset=utf-8');
    }
    body = JSON.stringify(config.params);
  }

  let response: Response;
  try {
    if (runtime.fetchImpl) {
      response = await runtime.fetchImpl(targetUrl.href, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(10_000),
      });
    } else {
      response = await safeEgressFetch(targetUrl.href, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        allowHttp: false,
        allowPrivateHosts: runtime.allowPrivateHosts,
        signal: AbortSignal.timeout(10_000),
      });
    }
  } catch (err) {
    if (err instanceof UnsafeEgressError) {
      throw new Error(`${CONNECTOR_EGRESS_BLOCKED}: ${err.message}`);
    }
    throw new Error('Token exchange request failed');
  }

  const payload = await boundedJsonObject(response);
  if (!response.ok) {
    const detail = safeUpstreamErrorDetail(payload, config);
    throw new Error(
      `Token exchange failed (HTTP ${response.status})${detail ? `: ${detail}` : ''}`,
    );
  }

  const mapping = config.response_mapping;
  if (mapping.ok_field !== undefined) {
    const actualOk = readDotPath(payload, mapping.ok_field);
    const expectedOk = mapping.ok_value ?? 0;
    if (actualOk !== expectedOk) {
      const detail = safeUpstreamErrorDetail(payload, config);
      throw new Error(
        `Token exchange rejected (${mapping.ok_field}=${String(actualOk ?? 'missing')})${detail ? `: ${detail}` : ''}`,
      );
    }
  }

  const tokenRaw = readDotPath(payload, mapping.access_token_path);
  if (typeof tokenRaw !== 'string' || !tokenRaw) {
    throw new Error('Token exchange response has no access_token');
  }

  let expiresIn = DEFAULT_EXPIRES_IN_SECONDS;
  if (mapping.expires_in_path) {
    const rawExp = readDotPath(payload, mapping.expires_in_path);
    const parsedExp =
      typeof rawExp === 'number'
        ? rawExp
        : typeof rawExp === 'string' && /^\d+$/.test(rawExp.trim())
          ? Number(rawExp.trim())
          : Number.NaN;
    if (Number.isFinite(parsedExp)) {
      expiresIn = Math.max(0, parsedExp);
    }
  }

  return {
    access_token: tokenRaw,
    expires_at: now + expiresIn * 1000,
  };
}

export function tokenExchangeTokenIsFresh(
  token: Pick<TokenExchangeToken, 'expires_at'> | null | undefined,
  now = Date.now(),
): boolean {
  return !!token && token.expires_at - now > TOKEN_REFRESH_MARGIN_MS;
}

export function createStoredTokenExchangeCredential(
  config: TokenExchangeConfig,
  token: TokenExchangeToken | null = null,
): string {
  return JSON.stringify({
    kind: 'token_exchange',
    version: 1,
    config,
    token,
  } satisfies StoredTokenExchangeCredential);
}

export function parseStoredTokenExchangeCredential(
  value: string,
): StoredTokenExchangeCredential | null {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (parsed.kind !== 'token_exchange' || parsed.version !== 1) return null;
    const config = TokenExchangeConfigSchema.safeParse(parsed.config);
    if (!config.success) return null;
    const rawToken = parsed.token;
    const token =
      rawToken &&
      typeof rawToken === 'object' &&
      typeof (rawToken as Record<string, unknown>).access_token === 'string' &&
      typeof (rawToken as Record<string, unknown>).expires_at === 'number'
        ? {
            access_token: (rawToken as Record<string, unknown>).access_token as string,
            expires_at: (rawToken as Record<string, unknown>).expires_at as number,
          }
        : null;
    return {
      kind: 'token_exchange',
      version: 1,
      config: config.data,
      token,
    };
  } catch {
    return null;
  }
}

export async function resolveStoredTokenExchangeCredential(
  value: string,
  runtime: TokenExchangeRuntime = {},
): Promise<{ accessToken: string; updatedValue: string | null }> {
  const stored = parseStoredTokenExchangeCredential(value);
  if (!stored) throw new Error('Invalid stored token_exchange credential');
  const now = runtime.now?.() ?? Date.now();
  if (tokenExchangeTokenIsFresh(stored.token, now)) {
    return { accessToken: stored.token!.access_token, updatedValue: null };
  }
  const token = runtime.acquire
    ? await runtime.acquire(stored.config)
    : await acquireTokenExchangeToken(stored.config, runtime);
  return {
    accessToken: token.access_token,
    updatedValue: createStoredTokenExchangeCredential(stored.config, token),
  };
}
