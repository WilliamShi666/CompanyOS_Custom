/**
 * WeCom (Enterprise WeChat) REST API client with per-`(corpId, agentId)`
 * in-memory `access_token` cache (60s early refresh + in-flight deduplication),
 * optional static egress proxy via `KORTIX_WECOM_EGRESS_PROXY_URL`, and strict
 * secret redaction on all errors.
 */

import {
  WECOM_API_ORIGIN,
  type WeComAuth,
  type WeComCredentials,
  type WeComSendMessageResult,
  type WeComUserInfo,
} from './types';

export type WeComFetchInit = RequestInit & { proxy?: string };
export type WeComFetchFn = (input: string | URL | Request, init?: WeComFetchInit) => Promise<Response>;

export interface WeComRequestOptions {
  fetchFn?: WeComFetchFn;
  timeoutMs?: number;
  nowFn?: () => number;
  signal?: AbortSignal;
  /** Optional proxy override for tests; defaults to `process.env.KORTIX_WECOM_EGRESS_PROXY_URL`. */
  proxyUrl?: string | null;
}

export class WeComApiError extends Error {
  readonly status: number;
  readonly errcode: number | null;
  readonly isAuthError: boolean;

  constructor(
    message: string,
    opts: { status: number; errcode?: number | null; isAuthError?: boolean },
  ) {
    super(message);
    this.name = 'WeComApiError';
    this.status = opts.status;
    this.errcode = opts.errcode ?? null;
    this.isAuthError = opts.isAuthError ?? false;
  }
}

const TOKEN_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;

/** WeCom errcodes indicating expired or invalid access_token that warrant a single refresh retry. */
const WECOM_TOKEN_EXPIRED_CODES = new Set([40014, 42001, 40001]);
const WECOM_AUTH_ERROR_CODES = new Set([
  ...WECOM_TOKEN_EXPIRED_CODES,
  40013, // invalid corpid
  41001, // access_token missing
  40056, // invalid agentid
]);

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

// replica-local: cached access_tokens keyed by `${corpId}:${agentId}`
const tokenCache = new Map<string, CachedToken>();
// replica-local: deduped in-flight token refreshes keyed by `${corpId}:${agentId}`
const inFlightRefreshes = new Map<string, Promise<CachedToken>>();

function cacheKey(corpId: string, agentId: number | string): string {
  return `${corpId}:${String(agentId)}`;
}

/** Clear cached WeCom `access_token` entries (all, one `corpId`, or one `(corpId, agentId)`). */
export function clearWeComTokenCache(corpId?: string, agentId?: number | string): void {
  if (!corpId) {
    tokenCache.clear();
    inFlightRefreshes.clear();
    return;
  }
  if (agentId !== undefined) {
    const key = cacheKey(corpId, agentId);
    tokenCache.delete(key);
    inFlightRefreshes.delete(key);
    return;
  }
  const prefix = `${corpId}:`;
  for (const key of tokenCache.keys()) {
    if (key.startsWith(prefix)) tokenCache.delete(key);
  }
  for (const key of inFlightRefreshes.keys()) {
    if (key.startsWith(prefix)) inFlightRefreshes.delete(key);
  }
}

/** Resolve and validate the optional WeCom static egress proxy URL. */
export function resolveWeComProxyUrl(opts: Pick<WeComRequestOptions, 'proxyUrl'> = {}): string | undefined {
  const raw = opts.proxyUrl !== undefined ? opts.proxyUrl : process.env.KORTIX_WECOM_EGRESS_PROXY_URL;
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WeComApiError('Invalid WeCom egress proxy URL', { status: 400 });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WeComApiError(
      `WeCom egress proxy protocol must be http: or https:, got ${parsed.protocol}`,
      { status: 400 },
    );
  }
  return parsed.href;
}

/** Strip known secrets, `access_token`, `corpsecret`, and `corpid` query params from error text. */
export function redactWeComErrorText(
  text: string,
  secrets: readonly (string | undefined | null)[] = [],
): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  out = out.replace(/([?&](?:access_token|corpsecret|corpid)=)[^&\s"']+/gi, '$1[redacted]');
  out = out.replace(/((?:access_token|corpsecret)["':\s=]+)[^\s"',}]+/gi, '$1[redacted]');
  return out.length > 400 ? `${out.slice(0, 399)}…` : out;
}

function isCredentials(auth: WeComAuth): auth is WeComCredentials {
  return 'corpId' in auth && 'corpSecret' in auth && typeof auth.corpSecret === 'string';
}

function parseAgentId(agentId: number | string): number {
  const parsed = typeof agentId === 'number' ? agentId : Number.parseInt(String(agentId).trim(), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new WeComApiError('Invalid WeCom agentId', { status: 400 });
  }
  return parsed;
}

async function fetchJsonWithTimeout(
  url: string,
  init: WeComFetchInit,
  opts: WeComRequestOptions,
  secrets: readonly (string | undefined | null)[],
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> }> {
  const fetchFn = opts.fetchFn ?? (fetch as unknown as WeComFetchFn);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const proxy = resolveWeComProxyUrl(opts);

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`WeCom request timed out after ${timeoutMs}ms`)),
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
    const res = await fetchFn(url, {
      ...init,
      redirect: 'manual',
      signal: controller.signal,
      ...(proxy ? { proxy } : {}),
    });
    const rawText = await res.text();
    let parsed: Record<string, unknown> = {};
    if (rawText.trim()) {
      try {
        const json: unknown = JSON.parse(rawText);
        if (json && typeof json === 'object' && !Array.isArray(json)) {
          parsed = json as Record<string, unknown>;
        }
      } catch {
        throw new WeComApiError(
          `WeCom returned non-JSON response (HTTP ${res.status}): ${redactWeComErrorText(rawText, secrets)}`,
          { status: res.status, isAuthError: res.status === 401 || res.status === 403 },
        );
      }
    }
    return { status: res.status, ok: res.ok, body: parsed };
  } catch (error) {
    if (error instanceof WeComApiError) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    throw new WeComApiError(`WeCom request failed: ${redactWeComErrorText(msg, secrets)}`, {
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
 * Obtain a valid WeCom `access_token` for `(corpId, agentId)`, serving from the
 * in-memory cache while at least 60 seconds remain before expiry and deduping
 * concurrent refreshes for the same app.
 */
export async function wecomGetAccessToken(
  creds: WeComCredentials,
  opts: WeComRequestOptions & { forceRefresh?: boolean } = {},
): Promise<string> {
  const key = cacheKey(creds.corpId, creds.agentId);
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
    const urlObj = new URL(`${WECOM_API_ORIGIN}/cgi-bin/gettoken`);
    urlObj.searchParams.set('corpid', creds.corpId);
    urlObj.searchParams.set('corpsecret', creds.corpSecret);

    const { status, ok, body } = await fetchJsonWithTimeout(
      urlObj.toString(),
      { method: 'GET' },
      opts,
      [creds.corpSecret],
    );

    const errcode = typeof body.errcode === 'number' ? body.errcode : null;
    const token = typeof body.access_token === 'string' ? body.access_token.trim() : '';
    if (!ok || (errcode !== null && errcode !== 0)) {
      const msg = redactWeComErrorText(String(body.errmsg ?? `HTTP ${status}`), [
        creds.corpSecret,
        token,
      ]);
      throw new WeComApiError(`WeCom gettoken error (${errcode ?? status}): ${msg}`, {
        status,
        errcode,
        isAuthError:
          status === 401 || status === 403 || (errcode !== null && WECOM_AUTH_ERROR_CODES.has(errcode)),
      });
    }

    if (!token) {
      throw new WeComApiError('WeCom gettoken response missing access_token', {
        status,
        errcode,
        isAuthError: true,
      });
    }

    const expireSec =
      typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) && body.expires_in > 0
        ? body.expires_in
        : 7200;
    const fetchedAt = (opts.nowFn ?? Date.now)();
    const entry: CachedToken = {
      token,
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

async function wecomAuthedRequest(
  auth: WeComAuth,
  req: {
    method: 'GET' | 'POST';
    path: string;
    query?: Record<string, string | undefined>;
    body?: unknown;
  },
  opts: WeComRequestOptions = {},
): Promise<Record<string, unknown>> {
  const runOnce = async (forceRefresh: boolean): Promise<Record<string, unknown>> => {
    const token = isCredentials(auth)
      ? await wecomGetAccessToken(auth, { ...opts, forceRefresh })
      : auth.accessToken;
    const secrets = isCredentials(auth) ? [auth.corpSecret, token] : [token];

    const urlObj = new URL(`${WECOM_API_ORIGIN}${req.path}`);
    urlObj.searchParams.set('access_token', token);
    if (req.query) {
      for (const [k, v] of Object.entries(req.query)) {
        if (v !== undefined && v !== '') urlObj.searchParams.set(k, v);
      }
    }

    const headers: Record<string, string> = {};
    let serializedBody: string | undefined;
    if (req.body !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      serializedBody = JSON.stringify(req.body);
    }

    const { status, ok, body } = await fetchJsonWithTimeout(
      urlObj.toString(),
      {
        method: req.method,
        headers,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      },
      opts,
      secrets,
    );

    const errcode = typeof body.errcode === 'number' ? body.errcode : null;
    if (!ok || (errcode !== null && errcode !== 0)) {
      const msg = redactWeComErrorText(String(body.errmsg ?? `HTTP ${status}`), secrets);
      const isAuthError =
        status === 401 || (errcode !== null && WECOM_AUTH_ERROR_CODES.has(errcode));
      throw new WeComApiError(`WeCom API error (${errcode ?? status}): ${msg}`, {
        status,
        errcode,
        isAuthError,
      });
    }
    return body;
  };

  try {
    return await runOnce(false);
  } catch (error) {
    if (
      isCredentials(auth) &&
      error instanceof WeComApiError &&
      (error.status === 401 ||
        (error.errcode !== null && WECOM_TOKEN_EXPIRED_CODES.has(error.errcode)))
    ) {
      clearWeComTokenCache(auth.corpId, auth.agentId);
      return await runOnce(true);
    }
    throw error;
  }
}

function buildSendResult(body: Record<string, unknown>): WeComSendMessageResult {
  return {
    ...(typeof body.msgid === 'string' && body.msgid ? { msgId: body.msgid } : {}),
    ...(typeof body.response_code === 'string' && body.response_code
      ? { responseCode: body.response_code }
      : {}),
    ...(typeof body.invaliduser === 'string' && body.invaliduser
      ? { invalidUser: body.invaliduser }
      : {}),
    ...(typeof body.invalidparty === 'string' && body.invalidparty
      ? { invalidParty: body.invalidparty }
      : {}),
    ...(typeof body.invalidtag === 'string' && body.invalidtag ? { invalidTag: body.invalidtag } : {}),
    raw: body,
  };
}

function assertRecipient(params: { toUser?: string; toParty?: string; toTag?: string }): void {
  if (!params.toUser && !params.toParty && !params.toTag) {
    throw new WeComApiError('At least one of toUser, toParty, or toTag is required', {
      status: 400,
    });
  }
}

/** `POST /cgi-bin/message/send` — send a plain text application message. */
export async function wecomSendTextMessage(
  auth: WeComAuth,
  params: {
    toUser?: string;
    toParty?: string;
    toTag?: string;
    content: string;
    safe?: 0 | 1;
  },
  opts: WeComRequestOptions = {},
): Promise<WeComSendMessageResult> {
  assertRecipient(params);
  const body = await wecomAuthedRequest(
    auth,
    {
      method: 'POST',
      path: '/cgi-bin/message/send',
      body: {
        agentid: parseAgentId(auth.agentId),
        msgtype: 'text',
        ...(params.toUser ? { touser: params.toUser } : {}),
        ...(params.toParty ? { toparty: params.toParty } : {}),
        ...(params.toTag ? { totag: params.toTag } : {}),
        text: { content: params.content },
        ...(params.safe !== undefined ? { safe: params.safe } : {}),
      },
    },
    opts,
  );
  return buildSendResult(body);
}

/** `POST /cgi-bin/message/send` — send a markdown application message. */
export async function wecomSendMarkdownMessage(
  auth: WeComAuth,
  params: {
    toUser?: string;
    toParty?: string;
    toTag?: string;
    content: string;
  },
  opts: WeComRequestOptions = {},
): Promise<WeComSendMessageResult> {
  assertRecipient(params);
  const body = await wecomAuthedRequest(
    auth,
    {
      method: 'POST',
      path: '/cgi-bin/message/send',
      body: {
        agentid: parseAgentId(auth.agentId),
        msgtype: 'markdown',
        ...(params.toUser ? { touser: params.toUser } : {}),
        ...(params.toParty ? { toparty: params.toParty } : {}),
        ...(params.toTag ? { totag: params.toTag } : {}),
        markdown: { content: params.content },
      },
    },
    opts,
  );
  return buildSendResult(body);
}

/** `POST /cgi-bin/message/send` — send an interactive `template_card` application message. */
export async function wecomSendTemplateCard(
  auth: WeComAuth,
  params: {
    toUser?: string;
    toParty?: string;
    toTag?: string;
    templateCard: Record<string, unknown>;
  },
  opts: WeComRequestOptions = {},
): Promise<WeComSendMessageResult> {
  assertRecipient(params);
  const body = await wecomAuthedRequest(
    auth,
    {
      method: 'POST',
      path: '/cgi-bin/message/send',
      body: {
        agentid: parseAgentId(auth.agentId),
        msgtype: 'template_card',
        ...(params.toUser ? { touser: params.toUser } : {}),
        ...(params.toParty ? { toparty: params.toParty } : {}),
        ...(params.toTag ? { totag: params.toTag } : {}),
        template_card: params.templateCard,
      },
    },
    opts,
  );
  return buildSendResult(body);
}

/** `POST /cgi-bin/message/update_template_card` — update a previously sent template card. */
export async function wecomUpdateTemplateCard(
  auth: WeComAuth,
  params: {
    responseCode: string;
    userIds?: readonly string[];
    partyIds?: readonly number[];
    tagIds?: readonly number[];
    atAll?: 0 | 1;
    button?: { replace_name: string };
    templateCard?: Record<string, unknown>;
  },
  opts: WeComRequestOptions = {},
): Promise<Record<string, unknown>> {
  return wecomAuthedRequest(
    auth,
    {
      method: 'POST',
      path: '/cgi-bin/message/update_template_card',
      body: {
        agentid: parseAgentId(auth.agentId),
        response_code: params.responseCode,
        ...(params.userIds && params.userIds.length > 0 ? { userids: [...params.userIds] } : {}),
        ...(params.partyIds && params.partyIds.length > 0 ? { partyids: [...params.partyIds] } : {}),
        ...(params.tagIds && params.tagIds.length > 0 ? { tagids: [...params.tagIds] } : {}),
        ...(params.atAll !== undefined ? { atall: params.atAll } : {}),
        ...(params.button ? { button: params.button } : {}),
        ...(params.templateCard ? { template_card: params.templateCard } : {}),
      },
    },
    opts,
  );
}

/** `GET /cgi-bin/user/get?userid=...` — fetch a WeCom member profile by `userid`. */
export async function wecomGetUser(
  auth: WeComAuth,
  params: { userId: string },
  opts: WeComRequestOptions = {},
): Promise<WeComUserInfo | null> {
  const userId = params.userId.trim();
  if (!userId) {
    throw new WeComApiError('WeCom userId is required', { status: 400 });
  }
  const body = await wecomAuthedRequest(
    auth,
    {
      method: 'GET',
      path: '/cgi-bin/user/get',
      query: { userid: userId },
    },
    opts,
  );
  const resolvedId = typeof body.userid === 'string' ? body.userid.trim() : '';
  if (!resolvedId) return null;
  return {
    userId: resolvedId,
    ...(typeof body.name === 'string' && body.name ? { name: body.name } : {}),
    ...(typeof body.alias === 'string' && body.alias ? { alias: body.alias } : {}),
    ...(typeof body.email === 'string' && body.email ? { email: body.email } : {}),
    ...(typeof body.biz_mail === 'string' && body.biz_mail ? { bizMail: body.biz_mail } : {}),
    ...(typeof body.avatar === 'string' && body.avatar ? { avatar: body.avatar } : {}),
    ...(Array.isArray(body.department)
      ? { department: body.department.filter((d): d is number => typeof d === 'number') }
      : {}),
    ...(typeof body.position === 'string' && body.position ? { position: body.position } : {}),
    ...(typeof body.status === 'number' ? { status: body.status } : {}),
  };
}
