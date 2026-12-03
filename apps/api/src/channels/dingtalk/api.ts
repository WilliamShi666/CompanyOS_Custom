/**
 * DingTalk Open Platform REST API client with per-`appKey` cached
 * `accessToken` (60s early refresh + in-flight deduplication), strict host
 * validation on `sessionWebhook`, and secret redaction on all errors.
 */

import {
  DINGTALK_API_ORIGIN,
  DINGTALK_TOPIC_BOT_MESSAGE,
  DINGTALK_TOPIC_CARD_CALLBACK,
  type DingTalkAuth,
  type DingTalkCredentials,
  type DingTalkSendMessageResult,
  type DingTalkStreamConnectionInfo,
  type DingTalkStreamSubscription,
} from './types';

export type DingTalkFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface DingTalkRequestOptions {
  fetchFn?: DingTalkFetchFn;
  timeoutMs?: number;
  nowFn?: () => number;
  signal?: AbortSignal;
}

export class DingTalkApiError extends Error {
  readonly status: number;
  readonly code: string | number | null;
  readonly isAuthError: boolean;

  constructor(
    message: string,
    opts: { status: number; code?: string | number | null; isAuthError?: boolean },
  ) {
    super(message);
    this.name = 'DingTalkApiError';
    this.status = opts.status;
    this.code = opts.code ?? null;
    this.isAuthError = opts.isAuthError ?? false;
  }
}

const TOKEN_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_STREAM_UA = 'kortix-dingtalk-stream/1.0';

export const DEFAULT_DINGTALK_STREAM_SUBSCRIPTIONS: readonly DingTalkStreamSubscription[] = [
  { type: 'CALLBACK', topic: DINGTALK_TOPIC_BOT_MESSAGE },
  { type: 'CALLBACK', topic: DINGTALK_TOPIC_CARD_CALLBACK },
];

const DINGTALK_TOKEN_EXPIRED_CODES = new Set<string | number>([
  'InvalidAuthentication',
  'AccessTokenExpired',
  'InvalidAccessToken',
  40014,
  42001,
]);

const DINGTALK_AUTH_ERROR_CODES = new Set<string | number>([
  ...DINGTALK_TOKEN_EXPIRED_CODES,
  'InvalidClientIdOrSecret',
  'InvalidAppKey',
  'invalid_client',
  'Forbidden.AccessDenied.AccessTokenInvalid',
  'Forbidden.AccessDenied.ClientSecretInvalid',
  40001,
  40089,
  88,
]);

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

// replica-local: cached accessTokens keyed by appKey
const tokenCache = new Map<string, CachedToken>();
// replica-local: deduped in-flight token refreshes keyed by appKey
const inFlightRefreshes = new Map<string, Promise<CachedToken>>();

/** Clear cached DingTalk `accessToken` entries (all or for one `appKey`). */
export function clearDingTalkTokenCache(appKey?: string): void {
  if (!appKey) {
    tokenCache.clear();
    inFlightRefreshes.clear();
    return;
  }
  tokenCache.delete(appKey);
  inFlightRefreshes.delete(appKey);
}

/** Strip known secrets, tokens, tickets, and query secrets from any upstream error text. */
export function redactDingTalkErrorText(
  text: string,
  secrets: readonly (string | undefined | null)[] = [],
): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  out = out.replace(/([?&](?:access_token|session|ticket|sign)=)[^&\s"']+/gi, '$1[redacted]');
  out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]');
  out = out.replace(/(x-acs-dingtalk-access-token["':\s=]+)[A-Za-z0-9._-]+/gi, '$1[redacted]');
  out = out.replace(/((?:appSecret|clientSecret|accessToken)["':\s=]+)[^\s"',}]+/gi, '$1[redacted]');
  return out.length > 400 ? `${out.slice(0, 399)}…` : out;
}

/**
 * Verify that a DingTalk `sessionWebhook` URL uses `https:` and points strictly
 * to `dingtalk.com` or `*.dingtalk.com` (rejecting userinfo, trailing dots, and
 * spoofed suffixes such as `dingtalk.com.evil.com`).
 *
 * Loopback URLs are allowed only when `allowUnsafeTestUrl` is explicitly `true`.
 */
export function isTrustedDingTalkWebhookUrl(
  url: string,
  allowUnsafeTestUrl: boolean = false,
): boolean {
  if (!url || typeof url !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.username || parsed.password) return false;

  const host = parsed.hostname.toLowerCase();
  if (!host || host.endsWith('.')) return false;

  if (allowUnsafeTestUrl) {
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
    if (isLoopback && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      return true;
    }
  }

  if (parsed.protocol !== 'https:') return false;
  return host === 'dingtalk.com' || host.endsWith('.dingtalk.com');
}

function isCredentials(auth: DingTalkAuth): auth is DingTalkCredentials {
  return 'appKey' in auth && 'appSecret' in auth;
}

function serializeParam(param: string | Record<string, unknown>): string {
  return typeof param === 'string' ? param : JSON.stringify(param);
}

function extractDingTalkCode(body: Record<string, unknown>): string | number | null {
  if (typeof body.code === 'string' && body.code.trim()) return body.code.trim();
  if (typeof body.code === 'number') return body.code;
  if (typeof body.errcode === 'number' && body.errcode !== 0) return body.errcode;
  return null;
}

function extractDingTalkErrorMessage(body: Record<string, unknown>, status: number): string {
  if (typeof body.message === 'string' && body.message.trim()) return body.message.trim();
  if (typeof body.errmsg === 'string' && body.errmsg.trim()) return body.errmsg.trim();
  return `HTTP ${status}`;
}

function isAuthErrorCode(status: number, code: string | number | null): boolean {
  if (status === 401 || status === 403) return true;
  if (code !== null && DINGTALK_AUTH_ERROR_CODES.has(code)) return true;
  if (typeof code === 'string' && /auth|secret|token|client/i.test(code)) return true;
  return false;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  opts: DingTalkRequestOptions,
  secrets: readonly (string | undefined | null)[],
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> }> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`DingTalk request timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );

  let onExternalAbort: (() => void) | undefined;
  if (opts.signal) {
    if (opts.signal.aborted) {
      clearTimeout(timer);
      controller.abort(opts.signal.reason);
    } else {
      onExternalAbort = () => controller.abort(opts.signal?.reason);
      opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    const res = await fetchFn(url, { ...init, redirect: 'manual', signal: controller.signal });
    const rawText = await res.text();
    let parsed: Record<string, unknown> = {};
    if (rawText.trim()) {
      try {
        const json: unknown = JSON.parse(rawText);
        if (json && typeof json === 'object' && !Array.isArray(json)) {
          parsed = json as Record<string, unknown>;
        }
      } catch {
        throw new DingTalkApiError(
          `DingTalk returned non-JSON response (HTTP ${res.status}): ${redactDingTalkErrorText(rawText, secrets)}`,
          { status: res.status, isAuthError: res.status === 401 || res.status === 403 },
        );
      }
    }
    return { status: res.status, ok: res.ok, body: parsed };
  } catch (error) {
    if (error instanceof DingTalkApiError) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    throw new DingTalkApiError(`DingTalk request failed: ${redactDingTalkErrorText(msg, secrets)}`, {
      status: 0,
    });
  } finally {
    clearTimeout(timer);
    if (opts.signal && onExternalAbort) {
      opts.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Obtain a valid DingTalk `accessToken` for `appKey`, serving from the
 * in-memory cache while at least 60 seconds remain before expiry and deduping
 * concurrent refreshes for the same app.
 */
export async function dingtalkGetAccessToken(
  creds: DingTalkCredentials,
  opts: DingTalkRequestOptions & { forceRefresh?: boolean } = {},
): Promise<string> {
  const key = creds.appKey;
  const now = (opts.nowFn ?? Date.now)();

  if (!opts.forceRefresh) {
    const cached = tokenCache.get(key);
    if (cached && now < cached.expiresAtMs - TOKEN_REFRESH_MARGIN_MS) {
      return cached.token;
    }
    const existing = inFlightRefreshes.get(key);
    if (existing) {
      return (await existing).token;
    }
  }

  let refreshPromise!: Promise<CachedToken>;
  refreshPromise = (async (): Promise<CachedToken> => {
    const url = `${DINGTALK_API_ORIGIN}/v1.0/oauth2/accessToken`;
    const { status, ok, body } = await fetchJsonWithTimeout(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          appKey: creds.appKey,
          appSecret: creds.appSecret,
        }),
      },
      opts,
      [creds.appSecret],
    );

    const code = extractDingTalkCode(body);
    const returnedToken = typeof body.accessToken === 'string' ? body.accessToken.trim() : '';
    if (!ok || (code !== null && code !== 0 && code !== '0')) {
      const msg = redactDingTalkErrorText(extractDingTalkErrorMessage(body, status), [
        creds.appSecret,
        returnedToken,
      ]);
      throw new DingTalkApiError(`DingTalk accessToken error (${code ?? status}): ${msg}`, {
        status,
        code,
        isAuthError: isAuthErrorCode(status, code),
      });
    }

    if (!returnedToken) {
      throw new DingTalkApiError('DingTalk accessToken response missing accessToken', {
        status,
        code,
        isAuthError: true,
      });
    }

    const expireSec =
      typeof body.expireIn === 'number' && Number.isFinite(body.expireIn) && body.expireIn > 0
        ? body.expireIn
        : 7200;
    const fetchedAt = (opts.nowFn ?? Date.now)();
    const entry: CachedToken = {
      token: returnedToken,
      expiresAtMs: fetchedAt + expireSec * 1000,
    };

    if (inFlightRefreshes.get(key) === refreshPromise) {
      tokenCache.set(key, entry);
    }
    return entry;
  })();

  inFlightRefreshes.set(key, refreshPromise);
  try {
    return (await refreshPromise).token;
  } finally {
    if (inFlightRefreshes.get(key) === refreshPromise) {
      inFlightRefreshes.delete(key);
    }
  }
}

/**
 * `POST https://api.dingtalk.com/v1.0/gateway/connections/open` — open a
 * DingTalk Stream connection and return `{ endpoint, ticket }`.
 */
export async function dingtalkOpenStreamConnection(
  creds: DingTalkCredentials,
  params: {
    subscriptions?: readonly DingTalkStreamSubscription[];
    ua?: string;
    openUrl?: string;
    allowUnsafeTestUrl?: boolean;
  } = {},
  opts: DingTalkRequestOptions = {},
): Promise<DingTalkStreamConnectionInfo> {
  const url = params.openUrl ?? `${DINGTALK_API_ORIGIN}/v1.0/gateway/connections/open`;
  if (params.openUrl && !isTrustedDingTalkWebhookUrl(params.openUrl, params.allowUnsafeTestUrl)) {
    throw new DingTalkApiError('Refused untrusted DingTalk Stream open endpoint URL', {
      status: 400,
    });
  }

  const subscriptions = params.subscriptions ?? DEFAULT_DINGTALK_STREAM_SUBSCRIPTIONS;
  const { status, ok, body } = await fetchJsonWithTimeout(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        clientId: creds.appKey,
        clientSecret: creds.appSecret,
        subscriptions,
        ua: params.ua ?? DEFAULT_STREAM_UA,
      }),
    },
    opts,
    [creds.appSecret],
  );

  const code = extractDingTalkCode(body);
  const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';

  if (!ok || (code !== null && code !== 0 && code !== '0')) {
    const msg = redactDingTalkErrorText(extractDingTalkErrorMessage(body, status), [
      creds.appSecret,
      ticket,
    ]);
    throw new DingTalkApiError(`DingTalk Stream open error (${code ?? status}): ${msg}`, {
      status,
      code,
      isAuthError: isAuthErrorCode(status, code),
    });
  }

  if (!endpoint || !ticket) {
    throw new DingTalkApiError('DingTalk Stream open response missing endpoint or ticket', {
      status,
      code,
    });
  }

  return { endpoint, ticket };
}

async function dingtalkAuthedRequest(
  auth: DingTalkAuth,
  req: {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    body?: unknown;
  },
  opts: DingTalkRequestOptions = {},
): Promise<Record<string, unknown>> {
  const url = `${DINGTALK_API_ORIGIN}${req.path}`;

  const runOnce = async (forceRefresh: boolean): Promise<Record<string, unknown>> => {
    const token = isCredentials(auth)
      ? await dingtalkGetAccessToken(auth, { ...opts, forceRefresh })
      : auth.accessToken;
    const secrets = isCredentials(auth) ? [auth.appSecret, token] : [token];

    const headers: Record<string, string> = {
      'x-acs-dingtalk-access-token': token,
    };
    let serializedBody: string | undefined;
    if (req.body !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      serializedBody = JSON.stringify(req.body);
    }

    const { status, ok, body } = await fetchJsonWithTimeout(
      url,
      {
        method: req.method,
        headers,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      },
      opts,
      secrets,
    );

    const code = extractDingTalkCode(body);
    if (!ok || (code !== null && code !== 0 && code !== '0')) {
      const msg = redactDingTalkErrorText(extractDingTalkErrorMessage(body, status), secrets);
      throw new DingTalkApiError(`DingTalk API error (${code ?? status}): ${msg}`, {
        status,
        code,
        isAuthError: isAuthErrorCode(status, code),
      });
    }
    return body;
  };

  try {
    return await runOnce(false);
  } catch (error) {
    if (
      isCredentials(auth) &&
      error instanceof DingTalkApiError &&
      (error.status === 401 || (error.code !== null && DINGTALK_TOKEN_EXPIRED_CODES.has(error.code)))
    ) {
      clearDingTalkTokenCache(auth.appKey);
      return await runOnce(true);
    }
    throw error;
  }
}

/**
 * Reply to an inbound bot message through its `sessionWebhook`.
 * Enforces `isTrustedDingTalkWebhookUrl` before making any network request.
 */
export async function dingtalkReplyViaSessionWebhook(
  params: {
    sessionWebhook: string;
    payload: Record<string, unknown>;
    allowUnsafeTestUrl?: boolean;
  },
  opts: DingTalkRequestOptions = {},
): Promise<Record<string, unknown>> {
  if (!isTrustedDingTalkWebhookUrl(params.sessionWebhook, params.allowUnsafeTestUrl)) {
    throw new DingTalkApiError('Refused untrusted DingTalk sessionWebhook URL', { status: 400 });
  }

  const { status, ok, body } = await fetchJsonWithTimeout(
    params.sessionWebhook,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(params.payload),
    },
    opts,
    [params.sessionWebhook],
  );

  const code = extractDingTalkCode(body);
  if (!ok || (code !== null && code !== 0 && code !== '0')) {
    const msg = redactDingTalkErrorText(extractDingTalkErrorMessage(body, status), [
      params.sessionWebhook,
    ]);
    throw new DingTalkApiError(`DingTalk sessionWebhook error (${code ?? status}): ${msg}`, {
      status,
      code,
      isAuthError: isAuthErrorCode(status, code),
    });
  }
  return body;
}

/** `POST /v1.0/robot/oToMessages/batchSend` — send 1:1 bot messages to staff users. */
export async function dingtalkSendBatchOtoMessage(
  auth: DingTalkAuth,
  params: {
    robotCode: string;
    userIds: readonly string[];
    msgKey: string;
    msgParam: string | Record<string, unknown>;
  },
  opts: DingTalkRequestOptions = {},
): Promise<DingTalkSendMessageResult> {
  const body = await dingtalkAuthedRequest(
    auth,
    {
      method: 'POST',
      path: '/v1.0/robot/oToMessages/batchSend',
      body: {
        robotCode: params.robotCode,
        userIds: [...params.userIds],
        msgKey: params.msgKey,
        msgParam: serializeParam(params.msgParam),
      },
    },
    opts,
  );
  return {
    ...(typeof body.processQueryKey === 'string' ? { processQueryKey: body.processQueryKey } : {}),
    ...(Array.isArray(body.invalidStaffIdList)
      ? { invalidStaffIdList: body.invalidStaffIdList.map(String) }
      : {}),
    ...(Array.isArray(body.flowControlledStaffIdList)
      ? { flowControlledStaffIdList: body.flowControlledStaffIdList.map(String) }
      : {}),
    raw: body,
  };
}

/** `POST /v1.0/robot/groupMessages/send` — send a bot message to a group conversation. */
export async function dingtalkSendGroupMessage(
  auth: DingTalkAuth,
  params: {
    robotCode: string;
    openConversationId: string;
    msgKey: string;
    msgParam: string | Record<string, unknown>;
  },
  opts: DingTalkRequestOptions = {},
): Promise<DingTalkSendMessageResult> {
  const body = await dingtalkAuthedRequest(
    auth,
    {
      method: 'POST',
      path: '/v1.0/robot/groupMessages/send',
      body: {
        robotCode: params.robotCode,
        openConversationId: params.openConversationId,
        msgKey: params.msgKey,
        msgParam: serializeParam(params.msgParam),
      },
    },
    opts,
  );
  return {
    ...(typeof body.processQueryKey === 'string' ? { processQueryKey: body.processQueryKey } : {}),
    raw: body,
  };
}

/** `PUT /v1.0/card/instances` — update an existing DingTalk interactive card instance. */
export async function dingtalkUpdateCard(
  auth: DingTalkAuth,
  params: {
    outTrackId: string;
    cardData: Record<string, unknown>;
    cardUpdateOptions?: Record<string, unknown>;
    userIdType?: number;
  },
  opts: DingTalkRequestOptions = {},
): Promise<Record<string, unknown>> {
  return dingtalkAuthedRequest(
    auth,
    {
      method: 'PUT',
      path: '/v1.0/card/instances',
      body: {
        outTrackId: params.outTrackId,
        cardData: params.cardData,
        ...(params.cardUpdateOptions ? { cardUpdateOptions: params.cardUpdateOptions } : {}),
        ...(params.userIdType !== undefined ? { userIdType: params.userIdType } : {}),
      },
    },
    opts,
  );
}
