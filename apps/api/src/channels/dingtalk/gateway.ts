/**
 * DingTalk Stream WebSocket Long Connection client (`DingTalkStreamClient`) and
 * multi-app lifecycle reconciler (`DingTalkGatewayManager`).
 *
 * Protocol flow:
 *   1. `POST https://api.dingtalk.com/v1.0/gateway/connections/open`
 *   2. Validate returned `endpoint` against trusted `wss://*.dingtalk.com`
 *   3. Dial native Bun `WebSocket` at `${endpoint}?ticket=${encodeURIComponent(ticket)}`
 *   4. Handle `SYSTEM` frames (`ping` -> immediate `200 OK` preserving `opaque`; `disconnect` -> clean reconnect)
 *   5. Handle `CALLBACK` / `EVENT` frames with bounded 2,000-entry `messageId` LRU dedup
 *   6. Send JSON ACK `{ code: 200, headers: { contentType: 'application/json', messageId }, message: 'OK', data }`
 *   7. Exponential backoff reconnect; permanent stop on fatal auth errors
 */

import { createHash } from 'node:crypto';
import {
  DEFAULT_DINGTALK_STREAM_SUBSCRIPTIONS,
  DingTalkApiError,
  dingtalkOpenStreamConnection,
  redactDingTalkErrorText,
  type DingTalkFetchFn,
} from './api';
import {
  DINGTALK_TOPIC_BOT_MESSAGE,
  DINGTALK_TOPIC_CARD_CALLBACK,
  type DingTalkBotMessagePayload,
  type DingTalkCardCallbackPayload,
  type DingTalkCardCallbackResponse,
  type DingTalkStreamAck,
  type DingTalkStreamFrame,
  type DingTalkStreamSubscription,
} from './types';

const DEFAULT_MAX_MESSAGE_DEDUP_SIZE = 2_000;
const DEFAULT_ACK_TIMEOUT_MS = 2_500;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 60_000;
const DEFAULT_STOP_WAIT_MS = 10_000;
const DEFAULT_OPEN_TIMEOUT_MS = 15_000;

/** WebSocket close codes indicating fatal auth refusal. */
const FATAL_WS_CLOSE_CODES = new Set([4001, 4003, 4004]);

/**
 * Verify that a DingTalk Stream WebSocket URL returned by `/connections/open`
 * uses `wss:` and points strictly to `dingtalk.com` or `*.dingtalk.com`.
 *
 * Rejects `ws://`, embedded userinfo, trailing dots, and spoofed suffixes such
 * as `dingtalk.com.evil.com`. Loopback `ws://` / `wss://` is allowed ONLY when
 * `allowUnsafeTestUrl` is explicitly `true`.
 */
export function isTrustedDingTalkStreamUrl(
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
    if (isLoopback && (parsed.protocol === 'ws:' || parsed.protocol === 'wss:')) {
      return true;
    }
  }

  if (parsed.protocol !== 'wss:') return false;
  return host === 'dingtalk.com' || host.endsWith('.dingtalk.com');
}

export type DingTalkStreamClientState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'stopped'
  | 'fatal';

export interface DingTalkFrameMeta {
  appKey: string;
  messageId: string;
  topic: string;
  type: DingTalkStreamFrame['type'];
  connectionId?: string;
  time?: string;
}

export interface DingTalkStreamClientOptions {
  appKey: string;
  appSecret: string;
  subscriptions?: readonly DingTalkStreamSubscription[];
  ua?: string;
  onMessage?: (
    payload: DingTalkBotMessagePayload,
    meta: DingTalkFrameMeta,
  ) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  onCardAction?: (
    payload: DingTalkCardCallbackPayload,
    meta: DingTalkFrameMeta,
  ) => Promise<DingTalkCardCallbackResponse | Record<string, unknown> | void> | DingTalkCardCallbackResponse | Record<string, unknown> | void;
  onEvent?: (
    payload: Record<string, unknown>,
    meta: DingTalkFrameMeta,
  ) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  onStateChange?: (state: DingTalkStreamClientState) => void;
  onError?: (error: Error) => void;
  /** Optional open endpoint override for local mock tests (requires `allowUnsafeTestUrl: true` for loopback). */
  openEndpointUrl?: string;
  allowUnsafeTestUrl?: boolean;
  fetchFn?: DingTalkFetchFn;
  ackTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  stopWaitMs?: number;
  maxMessageDedupSize?: number;
}

function buildStreamDialUrl(endpoint: string, ticket: string): string {
  const sep = endpoint.includes('?') ? '&' : '?';
  return `${endpoint}${sep}ticket=${encodeURIComponent(ticket)}`;
}

async function rawFrameToText(data: unknown): Promise<string | null> {
  if (typeof data === 'string') return data;
  if (data instanceof Uint8Array) return new TextDecoder('utf-8').decode(data);
  if (data instanceof ArrayBuffer) return new TextDecoder('utf-8').decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder('utf-8').decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return await data.text();
  }
  return null;
}

export class DingTalkStreamClient {
  readonly appKey: string;

  private readonly appSecret: string;
  private readonly subscriptions: readonly DingTalkStreamSubscription[];
  private readonly ua?: string;
  private readonly onMessage?: DingTalkStreamClientOptions['onMessage'];
  private readonly onCardAction?: DingTalkStreamClientOptions['onCardAction'];
  private readonly onEvent?: DingTalkStreamClientOptions['onEvent'];
  private readonly onStateChange?: DingTalkStreamClientOptions['onStateChange'];
  private readonly onError?: DingTalkStreamClientOptions['onError'];
  private readonly openEndpointUrl?: string;
  private readonly allowUnsafeTestUrl: boolean;
  private readonly fetchFn?: DingTalkFetchFn;
  private readonly ackTimeoutMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly stopWaitMs: number;
  private readonly maxMessageDedupSize: number;

  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private openAbort: AbortController | null = null;
  private currentTicket: string | null = null;
  private attempts = 0;
  private stopped = true;
  private _fatal = false;
  private _state: DingTalkStreamClientState = 'idle';
  private _lastPingAt = 0;

  private readonly seenMessageIds = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(opts: DingTalkStreamClientOptions) {
    this.appKey = opts.appKey;
    this.appSecret = opts.appSecret;
    this.subscriptions = opts.subscriptions ?? DEFAULT_DINGTALK_STREAM_SUBSCRIPTIONS;
    this.ua = opts.ua;
    this.onMessage = opts.onMessage;
    this.onCardAction = opts.onCardAction;
    this.onEvent = opts.onEvent;
    this.onStateChange = opts.onStateChange;
    this.onError = opts.onError;
    this.openEndpointUrl = opts.openEndpointUrl;
    this.allowUnsafeTestUrl = opts.allowUnsafeTestUrl ?? false;
    this.fetchFn = opts.fetchFn;
    this.ackTimeoutMs = opts.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
    this.reconnectBaseDelayMs = opts.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxDelayMs = opts.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.stopWaitMs = opts.stopWaitMs ?? DEFAULT_STOP_WAIT_MS;
    this.maxMessageDedupSize = opts.maxMessageDedupSize ?? DEFAULT_MAX_MESSAGE_DEDUP_SIZE;
  }

  get state(): DingTalkStreamClientState {
    return this._state;
  }

  get fatal(): boolean {
    return this._fatal;
  }

  get lastPingAt(): number {
    return this._lastPingAt;
  }

  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  private setState(next: DingTalkStreamClientState): void {
    if (this._state === next) return;
    this._state = next;
    try {
      this.onStateChange?.(next);
    } catch {
      // Never let observer callback destabilize gateway state machine.
    }
  }

  private reportError(error: unknown): void {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const safeMsg = redactDingTalkErrorText(rawMsg, [this.appSecret, this.currentTicket]);
    const safeErr = new Error(safeMsg);
    try {
      this.onError?.(safeErr);
    } catch {
      // Never throw from error reporting.
    }
  }

  /** Start connecting (idempotent). Does not restart after a fatal auth error. */
  start(): void {
    if (!this.stopped || this._fatal) return;
    this.stopped = false;
    this.attempts = 0;
    void this.connect();
  }

  /**
   * Stop accepting new frames, wait for in-flight handlers (up to `stopWaitMs`)
   * so pending ACKs can complete, then close the socket cleanly with no reconnect.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.clearReconnectTimer();
    this.openAbort?.abort();
    this.openAbort = null;

    if (this.inFlight.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.inFlight]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.stopWaitMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
    }

    const ws = this.ws;
    this.ws = null;
    this.currentTicket = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try {
        ws.close(1000, 'stopping');
      } catch {
        // Ignore close errors during shutdown.
      }
    }

    if (!this._fatal) {
      this.setState('stopped');
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private markFatal(message: string): void {
    this._fatal = true;
    this.stopped = true;
    this.clearReconnectTimer();
    this.setState('fatal');
    this.reportError(new Error(message));
  }

  private scheduleReconnect(immediate: boolean = false): void {
    if (this.stopped || this._fatal) return;
    this.clearReconnectTimer();
    const delayMs = immediate
      ? 10
      : Math.max(
          10,
          Math.round(
            Math.min(this.reconnectMaxDelayMs, this.reconnectBaseDelayMs * 2 ** Math.min(this.attempts, 8)) *
              (0.75 + Math.random() * 0.25),
          ),
        );
    this.attempts += 1;
    this.setState('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
  }

  private async connect(): Promise<void> {
    if (this.stopped || this._fatal) return;
    this.setState(this.attempts > 0 ? 'reconnecting' : 'connecting');

    const controller = new AbortController();
    this.openAbort = controller;

    let connInfo: { endpoint: string; ticket: string };
    try {
      connInfo = await dingtalkOpenStreamConnection(
        { appKey: this.appKey, appSecret: this.appSecret },
        {
          subscriptions: this.subscriptions,
          ua: this.ua,
          openUrl: this.openEndpointUrl,
          allowUnsafeTestUrl: this.allowUnsafeTestUrl,
        },
        {
          fetchFn: this.fetchFn,
          timeoutMs: DEFAULT_OPEN_TIMEOUT_MS,
          signal: controller.signal,
        },
      );
    } catch (error) {
      if (this.stopped || this._fatal) return;
      if (error instanceof DingTalkApiError && error.isAuthError) {
        this.markFatal(error.message);
        return;
      }
      this.reportError(error);
      this.scheduleReconnect();
      return;
    } finally {
      if (this.openAbort === controller) {
        this.openAbort = null;
      }
    }

    if (this.stopped || this._fatal) return;

    if (!isTrustedDingTalkStreamUrl(connInfo.endpoint, this.allowUnsafeTestUrl)) {
      this.markFatal('Refused untrusted DingTalk Stream WebSocket URL');
      return;
    }

    this.currentTicket = connInfo.ticket;
    const dialUrl = buildStreamDialUrl(connInfo.endpoint, connInfo.ticket);

    let ws: WebSocket;
    try {
      ws = new WebSocket(dialUrl);
    } catch (error) {
      this.reportError(error);
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws || this.stopped) {
        try {
          ws.close(1000, 'stale');
        } catch {
          // ignore
        }
        return;
      }
      this.attempts = 0;
      this.setState('connected');
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws || this.stopped) return;
      const task = this.handleRawMessage(ws, event.data).finally(() => {
        this.inFlight.delete(task);
      });
      this.inFlight.add(task);
    });

    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.stopped || this._fatal) return;
      if (FATAL_WS_CLOSE_CODES.has(event.code)) {
        this.markFatal(`DingTalk Stream WebSocket closed with fatal auth code ${event.code}`);
        return;
      }
      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // Close event handles reconnect scheduling.
    });
  }

  private isDuplicateMessage(messageId: string): boolean {
    if (!messageId) return false;
    if (this.seenMessageIds.has(messageId)) {
      this.seenMessageIds.delete(messageId);
      this.seenMessageIds.add(messageId);
      return true;
    }
    this.seenMessageIds.add(messageId);
    if (this.seenMessageIds.size > this.maxMessageDedupSize) {
      const oldest = this.seenMessageIds.values().next().value;
      if (oldest !== undefined) {
        this.seenMessageIds.delete(oldest);
      }
    }
    return false;
  }

  private sendAck(ws: WebSocket, ack: DingTalkStreamAck): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(ack));
    } catch (error) {
      this.reportError(error);
    }
  }

  private async handleRawMessage(ws: WebSocket, rawData: unknown): Promise<void> {
    const text = await rawFrameToText(rawData);
    if (!text || !text.trim()) return;

    let frame: DingTalkStreamFrame;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('DingTalk Stream frame is not a JSON object');
      }
      const obj = parsed as Record<string, unknown>;
      const headers =
        obj.headers && typeof obj.headers === 'object' && !Array.isArray(obj.headers)
          ? (obj.headers as DingTalkStreamFrame['headers'])
          : null;
      if (!headers || typeof headers.messageId !== 'string' || typeof headers.topic !== 'string') {
        throw new Error('DingTalk Stream frame missing required headers.messageId or headers.topic');
      }
      frame = {
        specVersion: typeof obj.specVersion === 'string' ? obj.specVersion : '1.0',
        type: obj.type as DingTalkStreamFrame['type'],
        headers,
        data: typeof obj.data === 'string' ? obj.data : JSON.stringify(obj.data ?? {}),
      };
    } catch (error) {
      this.reportError(error);
      return;
    }

    if (frame.type === 'SYSTEM') {
      this.handleSystemFrame(ws, frame);
      return;
    }

    if (frame.type === 'CALLBACK' || frame.type === 'EVENT') {
      await this.handleCallbackFrame(ws, frame);
    }
  }

  private handleSystemFrame(ws: WebSocket, frame: DingTalkStreamFrame): void {
    const { topic, messageId } = frame.headers;
    if (topic === 'ping') {
      this._lastPingAt = Date.now();
      this.sendAck(ws, {
        code: 200,
        headers: {
          contentType: 'application/json',
          messageId,
        },
        message: 'OK',
        data: frame.data,
      });
      return;
    }

    if (topic === 'disconnect') {
      // Server requests graceful reconnect on a fresh connection/ticket.
      if (this.ws === ws) {
        this.ws = null;
      }
      try {
        ws.close(1000, 'server-disconnect');
      } catch {
        // ignore
      }
      if (!this.stopped && !this._fatal) {
        this.attempts = 0;
        this.scheduleReconnect(true);
      }
    }
  }

  private async handleCallbackFrame(ws: WebSocket, frame: DingTalkStreamFrame): Promise<void> {
    const { messageId, topic, connectionId, time } = frame.headers;

    if (this.isDuplicateMessage(messageId)) {
      this.sendAck(ws, {
        code: 200,
        headers: { contentType: 'application/json', messageId },
        message: 'OK',
        data: '{}',
      });
      return;
    }

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(frame.data || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('DingTalk Stream frame data is not a JSON object');
      }
      payload = parsed as Record<string, unknown>;
    } catch (error) {
      this.reportError(error);
      this.sendAck(ws, {
        code: 400,
        headers: { contentType: 'application/json', messageId },
        message: 'BAD_REQUEST',
        data: '{}',
      });
      return;
    }

    const meta: DingTalkFrameMeta = {
      appKey: this.appKey,
      messageId,
      topic,
      type: frame.type,
      connectionId,
      time,
    };

    let ackSent = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const handlerPromise = (async (): Promise<Record<string, unknown> | void> => {
      if (topic === DINGTALK_TOPIC_BOT_MESSAGE) {
        return this.onMessage
          ? await this.onMessage(payload as unknown as DingTalkBotMessagePayload, meta)
          : undefined;
      }
      if (topic === DINGTALK_TOPIC_CARD_CALLBACK) {
        return this.onCardAction
          ? ((await this.onCardAction(
              payload as unknown as DingTalkCardCallbackPayload,
              meta,
            )) as Record<string, unknown> | void)
          : undefined;
      }
      if (this.onEvent) {
        return await this.onEvent(payload, meta);
      }
      return undefined;
    })();

    const deadlinePromise = new Promise<'timeout'>((resolve) => {
      deadlineTimer = setTimeout(() => resolve('timeout'), this.ackTimeoutMs);
    });

    try {
      const raced = await Promise.race([
        handlerPromise.then((value) => ({ status: 'done' as const, value })),
        deadlinePromise.then(() => ({ status: 'timeout' as const })),
      ]);

      if (deadlineTimer) clearTimeout(deadlineTimer);

      if (raced.status === 'done') {
        ackSent = true;
        this.sendAck(ws, {
          code: 200,
          headers: { contentType: 'application/json', messageId },
          message: 'OK',
          data: JSON.stringify(raced.value ?? {}),
        });
      } else {
        ackSent = true;
        this.sendAck(ws, {
          code: 200,
          headers: { contentType: 'application/json', messageId },
          message: 'OK',
          data: '{}',
        });
        await handlerPromise.catch((error) => {
          this.reportError(error);
        });
      }
    } catch (error) {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      this.reportError(error);
      if (!ackSent) {
        this.sendAck(ws, {
          code: 500,
          headers: { contentType: 'application/json', messageId },
          message: 'INTERNAL_ERROR',
          data: '{}',
        });
      }
    }
  }
}

// ─── Multi-App Gateway Manager ──────────────────────────────────────────────

export interface DingTalkGatewayInstall {
  appKey: string;
  appSecret: string;
  openEndpointUrl?: string;
}

export interface DingTalkGatewayManagerOptions {
  onMessage?: DingTalkStreamClientOptions['onMessage'];
  onCardAction?: DingTalkStreamClientOptions['onCardAction'];
  onEvent?: DingTalkStreamClientOptions['onEvent'];
  onError?: (appKey: string, error: Error) => void;
  onStateChange?: (appKey: string, state: DingTalkStreamClientState) => void;
  clientDefaults?: Omit<
    DingTalkStreamClientOptions,
    'appKey' | 'appSecret' | 'openEndpointUrl' | 'onMessage' | 'onCardAction' | 'onEvent' | 'onError' | 'onStateChange'
  >;
}

interface ManagedClientEntry {
  client: DingTalkStreamClient;
  fingerprint: string;
}

function installFingerprint(install: DingTalkGatewayInstall): string {
  return createHash('sha256')
    .update(`${install.appKey}\0${install.appSecret}\0${install.openEndpointUrl ?? ''}`)
    .digest('hex');
}

/**
 * Reconciles a `Map<appKey, DingTalkStreamClient>` against the active set of
 * DingTalk installs: starts new or updated apps, stops removed apps, and shuts
 * down cleanly on `stopAll()`.
 */
export class DingTalkGatewayManager {
  private readonly clients = new Map<string, ManagedClientEntry>();
  private readonly opts: DingTalkGatewayManagerOptions;

  constructor(opts: DingTalkGatewayManagerOptions = {}) {
    this.opts = opts;
  }

  activeAppKeys(): string[] {
    return [...this.clients.keys()];
  }

  getClient(appKey: string): DingTalkStreamClient | undefined {
    return this.clients.get(appKey)?.client;
  }

  async syncInstalls(installs: readonly DingTalkGatewayInstall[]): Promise<void> {
    const desired = new Map<string, { install: DingTalkGatewayInstall; fingerprint: string }>();
    for (const install of installs) {
      if (!install.appKey || !install.appSecret) continue;
      desired.set(install.appKey, { install, fingerprint: installFingerprint(install) });
    }

    const toStop: DingTalkStreamClient[] = [];

    for (const [appKey, existing] of this.clients) {
      const next = desired.get(appKey);
      if (!next || next.fingerprint !== existing.fingerprint) {
        toStop.push(existing.client);
        this.clients.delete(appKey);
      }
    }

    if (toStop.length > 0) {
      await Promise.allSettled(toStop.map((client) => client.stop()));
    }

    for (const [appKey, { install, fingerprint }] of desired) {
      if (this.clients.has(appKey)) continue;
      const client = new DingTalkStreamClient({
        ...this.opts.clientDefaults,
        appKey: install.appKey,
        appSecret: install.appSecret,
        ...(install.openEndpointUrl ? { openEndpointUrl: install.openEndpointUrl } : {}),
        onMessage: this.opts.onMessage,
        onCardAction: this.opts.onCardAction,
        onEvent: this.opts.onEvent,
        onError: this.opts.onError ? (err) => this.opts.onError?.(appKey, err) : undefined,
        onStateChange: this.opts.onStateChange
          ? (state) => this.opts.onStateChange?.(appKey, state)
          : undefined,
      });
      this.clients.set(appKey, { client, fingerprint });
      client.start();
    }
  }

  async stopAll(): Promise<void> {
    const all = [...this.clients.values()].map((entry) => entry.client);
    this.clients.clear();
    await Promise.allSettled(all.map((client) => client.stop()));
  }
}
