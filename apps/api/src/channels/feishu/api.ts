/**
 * Feishu / Lark REST API client with region routing, in-memory cached
 * `tenant_access_token` (60s early refresh + in-flight deduplication), and
 * strict secret redaction on all errors.
 */

import {
  type FeishuAuth,
  type FeishuBotInfo,
  type FeishuCredentials,
  type FeishuReactionResult,
  type FeishuReceiveIdType,
  type FeishuRegion,
  type FeishuSendMessageResult,
  type FeishuUserInfo,
  feishuApiBase,
} from './types';

export type FeishuFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface FeishuRequestOptions {
  fetchFn?: FeishuFetchFn;
  timeoutMs?: number;
  nowFn?: () => number;
  signal?: AbortSignal;
}

export class FeishuApiError extends Error {
  readonly status: number;
  readonly code: number | null;
  readonly isAuthError: boolean;

  constructor(message: string, opts: { status: number; code?: number | null; isAuthError?: boolean }) {
    super(message);
    this.name = 'FeishuApiError';
    this.status = opts.status;
    this.code = opts.code ?? null;
    this.isAuthError = opts.isAuthError ?? false;
  }
}

const TOKEN_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;

/** Feishu error codes indicating expired or invalid tenant_access_token / app credentials. */
const FEISHU_TOKEN_EXPIRED_CODES = new Set([99991663, 99991661, 99991664, 99991668]);
const FEISHU_AUTH_ERROR_CODES = new Set([
  ...FEISHU_TOKEN_EXPIRED_CODES,
  10003, // invalid app_id or app_secret
  10014, // invalid app_secret
  99991671, // invalid authorization header
]);

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

// replica-local: cached tenant_access_tokens keyed by `${region}:${appId}`
const tokenCache = new Map<string, CachedToken>();
// replica-local: deduped in-flight token refreshes keyed by `${region}:${appId}`
const inFlightRefreshes = new Map<string, Promise<CachedToken>>();

function cacheKey(region: FeishuRegion, appId: string): string {
  return `${region}:${appId}`;
}

/** Clear cached tenant_access_token entries (all, one region, or one `(region, appId)`). */
export function clearFeishuTokenCache(region?: FeishuRegion, appId?: string): void {
  if (!region) {
    tokenCache.clear();
    inFlightRefreshes.clear();
    return;
  }
  if (appId) {
    const key = cacheKey(region, appId);
    tokenCache.delete(key);
    inFlightRefreshes.delete(key);
    return;
  }
  const prefix = `${region}:`;
  for (const key of tokenCache.keys()) {
    if (key.startsWith(prefix)) tokenCache.delete(key);
  }
  for (const key of inFlightRefreshes.keys()) {
    if (key.startsWith(prefix)) inFlightRefreshes.delete(key);
  }
}

/** Strip known secrets and bearer tokens from any upstream error text. */
export function redactFeishuErrorText(text: string, secrets: readonly (string | undefined | null)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  // Mask any Feishu tenant/app token pattern (`t-...`) or Bearer credential echoed by upstream.
  out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]');
  out = out.replace(/\b(?:t|u)-[A-Za-z0-9._-]{12,}\b/g, '[redacted]');
  return out.length > 400 ? `${out.slice(0, 399)}…` : out;
}

function safeSegment(value: string, name: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[/\\?#%]|\.\./.test(trimmed)) {
    throw new FeishuApiError(`Invalid Feishu ${name} path segment`, { status: 400 });
  }
  return encodeURIComponent(trimmed);
}

function isCredentials(auth: FeishuAuth): auth is FeishuCredentials {
  return 'appId' in auth && 'appSecret' in auth;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  opts: FeishuRequestOptions,
  secrets: readonly (string | undefined | null)[],
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> }> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Feishu request timed out after ${timeoutMs}ms`)), timeoutMs);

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
    const res = await fetchFn(url, { ...init, signal: controller.signal });
    const rawText = await res.text();
    let parsed: Record<string, unknown> = {};
    if (rawText.trim()) {
      try {
        const json: unknown = JSON.parse(rawText);
        if (json && typeof json === 'object' && !Array.isArray(json)) {
          parsed = json as Record<string, unknown>;
        }
      } catch {
        throw new FeishuApiError(
          `Feishu returned non-JSON response (HTTP ${res.status}): ${redactFeishuErrorText(rawText, secrets)}`,
          { status: res.status, isAuthError: res.status === 401 || res.status === 403 },
        );
      }
    }
    return { status: res.status, ok: res.ok, body: parsed };
  } catch (error) {
    if (error instanceof FeishuApiError) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    throw new FeishuApiError(`Feishu request failed: ${redactFeishuErrorText(msg, secrets)}`, {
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
 * Obtain a valid `tenant_access_token` for `(region, appId)`, serving from the
 * in-memory cache while at least 60 seconds remain before expiry and deduping
 * concurrent refreshes for the same app.
 */
export async function feishuGetTenantAccessToken(
  creds: FeishuCredentials,
  opts: FeishuRequestOptions & { forceRefresh?: boolean } = {},
): Promise<string> {
  const region: FeishuRegion = creds.region ?? 'cn';
  const key = cacheKey(region, creds.appId);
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
    const url = `${feishuApiBase(region)}/auth/v3/tenant_access_token/internal`;
    const { status, ok, body } = await fetchJsonWithTimeout(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          app_id: creds.appId,
          app_secret: creds.appSecret,
        }),
      },
      opts,
      [creds.appSecret],
    );

    const code = typeof body.code === 'number' ? body.code : null;
    if (!ok || code !== 0) {
      const msg = redactFeishuErrorText(String(body.msg ?? `HTTP ${status}`), [
        creds.appSecret,
        typeof body.tenant_access_token === 'string' ? body.tenant_access_token : null,
      ]);
      throw new FeishuApiError(`Feishu tenant_access_token error (${code ?? status}): ${msg}`, {
        status,
        code,
        isAuthError: status === 401 || status === 403 || (code !== null && FEISHU_AUTH_ERROR_CODES.has(code)),
      });
    }

    const token = typeof body.tenant_access_token === 'string' ? body.tenant_access_token.trim() : '';
    if (!token) {
      throw new FeishuApiError('Feishu tenant_access_token response missing token', {
        status,
        code,
        isAuthError: true,
      });
    }

    const expireSec = typeof body.expire === 'number' && Number.isFinite(body.expire) && body.expire > 0
      ? body.expire
      : 7200;
    const fetchedAt = (opts.nowFn ?? Date.now)();
    const entry: CachedToken = {
      token,
      expiresAtMs: fetchedAt + expireSec * 1000,
    };

    // Only populate cache if this refresh was not invalidated by clearFeishuTokenCache.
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

async function feishuAuthedRequest(
  auth: FeishuAuth,
  req: {
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    path: string;
    query?: Record<string, string | undefined>;
    body?: unknown;
  },
  opts: FeishuRequestOptions = {},
): Promise<Record<string, unknown>> {
  const region: FeishuRegion = auth.region ?? 'cn';
  const urlObj = new URL(`${feishuApiBase(region)}${req.path}`);
  if (req.query) {
    for (const [k, v] of Object.entries(req.query)) {
      if (v !== undefined && v !== '') urlObj.searchParams.set(k, v);
    }
  }
  const url = urlObj.toString();

  const runOnce = async (forceRefresh: boolean): Promise<Record<string, unknown>> => {
    const token = isCredentials(auth)
      ? await feishuGetTenantAccessToken(auth, { ...opts, forceRefresh })
      : auth.tenantAccessToken;
    const secrets = isCredentials(auth) ? [auth.appSecret, token] : [token];

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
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

    const code = typeof body.code === 'number' ? body.code : null;
    if (!ok || code !== 0) {
      const msg = redactFeishuErrorText(String(body.msg ?? `HTTP ${status}`), secrets);
      const isAuthError = status === 401 || (code !== null && FEISHU_AUTH_ERROR_CODES.has(code));
      throw new FeishuApiError(`Feishu API error (${code ?? status}): ${msg}`, {
        status,
        code,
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
      error instanceof FeishuApiError &&
      (error.status === 401 || (error.code !== null && FEISHU_TOKEN_EXPIRED_CODES.has(error.code)))
    ) {
      clearFeishuTokenCache(region, auth.appId);
      return await runOnce(true);
    }
    throw error;
  }
}

function serializeContent(content: string | Record<string, unknown>): string {
  return typeof content === 'string' ? content : JSON.stringify(content);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** `GET /bot/v3/info` — fetch bot display name and `open_id`. */
export async function feishuGetBotInfo(
  auth: FeishuAuth,
  opts: FeishuRequestOptions = {},
): Promise<FeishuBotInfo> {
  const body = await feishuAuthedRequest(auth, { method: 'GET', path: '/bot/v3/info' }, opts);
  const bot = asRecord(body.bot ?? asRecord(body.data).bot);
  const openId = typeof bot.open_id === 'string' ? bot.open_id.trim() : '';
  const appName = typeof bot.app_name === 'string' ? bot.app_name.trim() : '';
  if (!openId) {
    throw new FeishuApiError('Feishu bot/v3/info response missing bot.open_id', { status: 200, code: 0 });
  }
  return {
    appName: appName || 'Feishu Bot',
    openId,
    ...(typeof bot.avatar_url === 'string' && bot.avatar_url ? { avatarUrl: bot.avatar_url } : {}),
    ...(typeof bot.activate_status === 'number' ? { activateStatus: bot.activate_status } : {}),
  };
}

/** `POST /im/v1/messages?receive_id_type=...` — send a message to a chat or user. */
export async function feishuSendMessage(
  auth: FeishuAuth,
  params: {
    receiveIdType: FeishuReceiveIdType;
    receiveId: string;
    msgType: string;
    content: string | Record<string, unknown>;
    uuid?: string;
  },
  opts: FeishuRequestOptions = {},
): Promise<FeishuSendMessageResult> {
  const body = await feishuAuthedRequest(
    auth,
    {
      method: 'POST',
      path: '/im/v1/messages',
      query: { receive_id_type: params.receiveIdType },
      body: {
        receive_id: params.receiveId,
        msg_type: params.msgType,
        content: serializeContent(params.content),
        ...(params.uuid ? { uuid: params.uuid } : {}),
      },
    },
    opts,
  );
  const data = asRecord(body.data);
  const messageId = typeof data.message_id === 'string' ? data.message_id : '';
  if (!messageId) {
    throw new FeishuApiError('Feishu im/v1/messages response missing data.message_id', { status: 200, code: 0 });
  }
  return {
    messageId,
    ...(typeof data.root_id === 'string' && data.root_id ? { rootId: data.root_id } : {}),
    ...(typeof data.parent_id === 'string' && data.parent_id ? { parentId: data.parent_id } : {}),
    ...(typeof data.thread_id === 'string' && data.thread_id ? { threadId: data.thread_id } : {}),
    ...(typeof data.chat_id === 'string' && data.chat_id ? { chatId: data.chat_id } : {}),
    ...(typeof data.create_time === 'string' && data.create_time ? { createTime: data.create_time } : {}),
  };
}

/** `POST /im/v1/messages/{message_id}/reply` — reply to a message or thread. */
export async function feishuReplyMessage(
  auth: FeishuAuth,
  params: {
    messageId: string;
    msgType: string;
    content: string | Record<string, unknown>;
    replyInThread?: boolean;
    uuid?: string;
  },
  opts: FeishuRequestOptions = {},
): Promise<FeishuSendMessageResult> {
  const messageIdSeg = safeSegment(params.messageId, 'message_id');
  const body = await feishuAuthedRequest(
    auth,
    {
      method: 'POST',
      path: `/im/v1/messages/${messageIdSeg}/reply`,
      body: {
        msg_type: params.msgType,
        content: serializeContent(params.content),
        ...(params.replyInThread !== undefined ? { reply_in_thread: params.replyInThread } : {}),
        ...(params.uuid ? { uuid: params.uuid } : {}),
      },
    },
    opts,
  );
  const data = asRecord(body.data);
  const messageId = typeof data.message_id === 'string' ? data.message_id : '';
  if (!messageId) {
    throw new FeishuApiError('Feishu reply response missing data.message_id', { status: 200, code: 0 });
  }
  return {
    messageId,
    ...(typeof data.root_id === 'string' && data.root_id ? { rootId: data.root_id } : {}),
    ...(typeof data.parent_id === 'string' && data.parent_id ? { parentId: data.parent_id } : {}),
    ...(typeof data.thread_id === 'string' && data.thread_id ? { threadId: data.thread_id } : {}),
    ...(typeof data.chat_id === 'string' && data.chat_id ? { chatId: data.chat_id } : {}),
    ...(typeof data.create_time === 'string' && data.create_time ? { createTime: data.create_time } : {}),
  };
}

/** `PATCH /im/v1/messages/{message_id}` — update an interactive card message in place. */
export async function feishuPatchMessage(
  auth: FeishuAuth,
  params: {
    messageId: string;
    content: string | Record<string, unknown>;
  },
  opts: FeishuRequestOptions = {},
): Promise<void> {
  const messageIdSeg = safeSegment(params.messageId, 'message_id');
  await feishuAuthedRequest(
    auth,
    {
      method: 'PATCH',
      path: `/im/v1/messages/${messageIdSeg}`,
      body: {
        content: serializeContent(params.content),
      },
    },
    opts,
  );
}

/** `GET /im/v1/messages/{message_id}` — resolve the owning `chat_id` for a message. */
export async function feishuGetMessageChatId(
  auth: FeishuAuth,
  messageId: string,
  opts: FeishuRequestOptions = {},
): Promise<string | null> {
  const messageIdSeg = safeSegment(messageId, 'message_id');
  const body = await feishuAuthedRequest(
    auth,
    {
      method: 'GET',
      path: `/im/v1/messages/${messageIdSeg}`,
    },
    opts,
  );
  const data = asRecord(body.data);
  const items = Array.isArray(data.items) ? data.items : [];
  const first = items.length > 0 ? asRecord(items[0]) : data;
  const chatId = typeof first.chat_id === 'string' ? first.chat_id.trim() : '';
  return chatId || null;
}

/** `POST /im/v1/messages/{message_id}/reactions` — add an emoji reaction to a message. */
export async function feishuAddReaction(
  auth: FeishuAuth,
  params: {
    messageId: string;
    emojiType: string;
  },
  opts: FeishuRequestOptions = {},
): Promise<FeishuReactionResult> {
  const messageIdSeg = safeSegment(params.messageId, 'message_id');
  const body = await feishuAuthedRequest(
    auth,
    {
      method: 'POST',
      path: `/im/v1/messages/${messageIdSeg}/reactions`,
      body: {
        reaction_type: { emoji_type: params.emojiType },
      },
    },
    opts,
  );
  const data = asRecord(body.data);
  const reactionId = typeof data.reaction_id === 'string' ? data.reaction_id : '';
  const reactionType = asRecord(data.reaction_type);
  const emojiType = typeof reactionType.emoji_type === 'string' ? reactionType.emoji_type : params.emojiType;
  return { reactionId, emojiType };
}

/** `DELETE /im/v1/messages/{message_id}/reactions/{reaction_id}` — remove an emoji reaction. */
export async function feishuDeleteReaction(
  auth: FeishuAuth,
  params: {
    messageId: string;
    reactionId: string;
  },
  opts: FeishuRequestOptions = {},
): Promise<void> {
  const messageIdSeg = safeSegment(params.messageId, 'message_id');
  const reactionIdSeg = safeSegment(params.reactionId, 'reaction_id');
  await feishuAuthedRequest(
    auth,
    {
      method: 'DELETE',
      path: `/im/v1/messages/${messageIdSeg}/reactions/${reactionIdSeg}`,
    },
    opts,
  );
}

/** `GET /contact/v3/users/{open_id}?user_id_type=open_id` — fetch user profile by `open_id`. */
export async function feishuGetUser(
  auth: FeishuAuth,
  params: { openId: string },
  opts: FeishuRequestOptions = {},
): Promise<FeishuUserInfo | null> {
  const openIdSeg = safeSegment(params.openId, 'open_id');
  const body = await feishuAuthedRequest(
    auth,
    {
      method: 'GET',
      path: `/contact/v3/users/${openIdSeg}`,
      query: { user_id_type: 'open_id' },
    },
    opts,
  );
  const data = asRecord(body.data);
  const user = asRecord(data.user);
  const openId = typeof user.open_id === 'string' ? user.open_id : '';
  if (!openId) return null;
  const avatar = asRecord(user.avatar);
  const avatarUrl =
    typeof avatar.avatar_240 === 'string'
      ? avatar.avatar_240
      : typeof avatar.avatar_origin === 'string'
        ? avatar.avatar_origin
        : typeof avatar.avatar_72 === 'string'
          ? avatar.avatar_72
          : undefined;
  return {
    openId,
    ...(typeof user.user_id === 'string' && user.user_id ? { userId: user.user_id } : {}),
    ...(typeof user.union_id === 'string' && user.union_id ? { unionId: user.union_id } : {}),
    ...(typeof user.name === 'string' && user.name ? { name: user.name } : {}),
    ...(typeof user.en_name === 'string' && user.en_name ? { enName: user.en_name } : {}),
    ...(typeof user.nickname === 'string' && user.nickname ? { nickname: user.nickname } : {}),
    ...(typeof user.email === 'string' && user.email ? { email: user.email } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
  };
}
