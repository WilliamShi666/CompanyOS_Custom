/**
 * Feishu / Lark WebSocket Long Connection client (`FeishuWsClient`) and
 * multi-app lifecycle reconciler (`FeishuGatewayManager`).
 *
 * Protocol flow:
 *   1. `POST ${origin}/callback/ws/endpoint` with `{ AppID, AppSecret }`
 *   2. Validate returned `data.URL` against trusted `*.feishu.cn` / `*.larksuite.com`
 *   3. Dial native Bun `WebSocket` and exchange binary `pbbp2.Frame` packets
 *   4. Periodic `ping` / `pong` heartbeat with dynamic `PingInterval` updates
 *   5. Multi-chunk (`sum > 1`) reassembly with 30s TTL eviction
 *   6. Bounded LRU `event_id` deduplication (max 2,000 entries)
 *   7. Mandatory `pbbp2` ACK frame with `biz_rt` within deadline
 *   8. Exponential backoff reconnect; permanent stop on fatal auth errors
 */

import { createHash } from 'node:crypto';
import { redactFeishuErrorText } from './api';
import {
  buildAckFrame,
  buildControlFrame,
  decodePbbp2Frame,
  encodePbbp2Frame,
  getHeader,
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  PBBP2_TYPE_CARD,
  PBBP2_TYPE_PING,
  PBBP2_TYPE_PONG,
  type Pbbp2Frame,
} from './pbbp2';
import {
  type FeishuCardActionPayload,
  type FeishuCardCallbackResponse,
  type FeishuMessageEventPayload,
  type FeishuRegion,
  type FeishuWsClientConfig,
  type FeishuWsEndpointResponse,
  feishuOrigin,
} from './types';

const DEFAULT_MIN_PING_INTERVAL_MS = 10_000;
const DEFAULT_MAX_PING_INTERVAL_MS = 120_000;
const DEFAULT_PING_INTERVAL_MS = 120_000;
const DEFAULT_CHUNK_TTL_MS = 30_000;
const DEFAULT_MAX_CHUNKS = 1024;
const DEFAULT_MAX_EVENT_DEDUP_SIZE = 2_000;
const DEFAULT_ACK_TIMEOUT_MS = 2_500;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 60_000;
const DEFAULT_STOP_WAIT_MS = 10_000;
const DEFAULT_ENDPOINT_TIMEOUT_MS = 15_000;

/** Feishu WS endpoint error codes that indicate permanent auth/credential failure. */
const FATAL_ENDPOINT_CODES = new Set([
  514,
  10003,
  10014,
  99991661,
  99991663,
  1000040343,
  1000040345,
  1000040350,
  1000040351,
  1000040352,
]);

/** WebSocket close codes indicating fatal auth refusal. */
const FATAL_WS_CLOSE_CODES = new Set([4001, 4003, 4004]);

const textDecoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Verify that a WebSocket URL returned by `/callback/ws/endpoint` is a trusted
 * Feishu (`*.feishu.cn`) or Lark (`*.larksuite.com`) `wss:` endpoint.
 *
 * Only allows loopback `ws://127.0.0.1` / `ws://localhost` when the explicit
 * `allowUnsafeTestUrl` test flag is set.
 */
export function isTrustedFeishuWsUrl(
  url: string,
  region: FeishuRegion,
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

  if (region === 'cn') {
    return host === 'feishu.cn' || host.endsWith('.feishu.cn');
  }
  return host === 'larksuite.com' || host.endsWith('.larksuite.com');
}

export type FeishuWsClientState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'stopped'
  | 'fatal';

export interface FeishuFrameMeta {
  appId: string;
  region: FeishuRegion;
  frameType: string;
  messageId?: string;
  traceId?: string;
  eventId?: string;
  seqId: bigint;
  logId: bigint;
}

export interface FeishuWsClientOptions {
  appId: string;
  appSecret: string;
  region?: FeishuRegion;
  onEvent?: (
    payload: FeishuMessageEventPayload | Record<string, unknown>,
    meta: FeishuFrameMeta,
  ) => Promise<void> | void;
  onCardAction?: (
    payload: FeishuCardActionPayload | Record<string, unknown>,
    meta: FeishuFrameMeta,
  ) => Promise<FeishuCardCallbackResponse | void> | FeishuCardCallbackResponse | void;
  onStateChange?: (state: FeishuWsClientState) => void;
  onError?: (error: Error) => void;
  /** Optional endpoint override for local mock tests (requires `allowUnsafeTestUrl: true` for non-Feishu hosts). */
  endpointUrl?: string;
  allowUnsafeTestUrl?: boolean;
  fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  pingIntervalMs?: number;
  minPingIntervalMs?: number;
  maxPingIntervalMs?: number;
  chunkTtlMs?: number;
  ackTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  stopWaitMs?: number;
  maxEventDedupSize?: number;
}

interface ChunkAssemblyEntry {
  sum: number;
  parts: Array<Uint8Array | undefined>;
  received: number;
  createdAt: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function concatChunks(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function toUint8Array(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }
  return null;
}

export class FeishuWsClient {
  readonly appId: string;
  readonly region: FeishuRegion;

  private readonly appSecret: string;
  private readonly onEvent?: FeishuWsClientOptions['onEvent'];
  private readonly onCardAction?: FeishuWsClientOptions['onCardAction'];
  private readonly onStateChange?: FeishuWsClientOptions['onStateChange'];
  private readonly onError?: FeishuWsClientOptions['onError'];
  private readonly endpointUrl?: string;
  private readonly allowUnsafeTestUrl: boolean;
  private readonly fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  private readonly minPingIntervalMs: number;
  private readonly maxPingIntervalMs: number;
  private readonly chunkTtlMs: number;
  private readonly ackTimeoutMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly stopWaitMs: number;
  private readonly maxEventDedupSize: number;

  private ws: WebSocket | null = null;
  private serviceId = 0;
  private pingIntervalMs: number;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private discoveryAbort: AbortController | null = null;
  private attempts = 0;
  private stopped = true;
  private _fatal = false;
  private _state: FeishuWsClientState = 'idle';
  private _lastPongAt = 0;

  private readonly chunkBuffers = new Map<string, ChunkAssemblyEntry>();
  private readonly seenEventIds = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(opts: FeishuWsClientOptions) {
    this.appId = opts.appId;
    this.appSecret = opts.appSecret;
    this.region = opts.region ?? 'cn';
    this.onEvent = opts.onEvent;
    this.onCardAction = opts.onCardAction;
    this.onStateChange = opts.onStateChange;
    this.onError = opts.onError;
    this.endpointUrl = opts.endpointUrl;
    this.allowUnsafeTestUrl = opts.allowUnsafeTestUrl ?? false;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.minPingIntervalMs = opts.minPingIntervalMs ?? DEFAULT_MIN_PING_INTERVAL_MS;
    this.maxPingIntervalMs = opts.maxPingIntervalMs ?? DEFAULT_MAX_PING_INTERVAL_MS;
    this.pingIntervalMs = clamp(
      opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS,
      this.minPingIntervalMs,
      this.maxPingIntervalMs,
    );
    this.chunkTtlMs = opts.chunkTtlMs ?? DEFAULT_CHUNK_TTL_MS;
    this.ackTimeoutMs = opts.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
    this.reconnectBaseDelayMs = opts.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxDelayMs = opts.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.stopWaitMs = opts.stopWaitMs ?? DEFAULT_STOP_WAIT_MS;
    this.maxEventDedupSize = opts.maxEventDedupSize ?? DEFAULT_MAX_EVENT_DEDUP_SIZE;
  }

  get state(): FeishuWsClientState {
    return this._state;
  }

  get fatal(): boolean {
    return this._fatal;
  }

  get currentPingIntervalMs(): number {
    return this.pingIntervalMs;
  }

  get lastPongAt(): number {
    return this._lastPongAt;
  }

  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  private setState(next: FeishuWsClientState): void {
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
    const safeMsg = redactFeishuErrorText(rawMsg, [this.appSecret]);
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
    this.clearPingTimer();
    this.discoveryAbort?.abort();
    this.discoveryAbort = null;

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
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try {
        ws.close(1000, 'stopping');
      } catch {
        // Ignore close errors during shutdown.
      }
    }

    this.chunkBuffers.clear();
    if (!this._fatal) {
      this.setState('stopped');
    }
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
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
    this.clearPingTimer();
    this.setState('fatal');
    this.reportError(new Error(message));
  }

  private scheduleReconnect(): void {
    if (this.stopped || this._fatal) return;
    this.clearReconnectTimer();
    const exp = Math.min(this.reconnectMaxDelayMs, this.reconnectBaseDelayMs * 2 ** Math.min(this.attempts, 8));
    const delayMs = Math.max(10, Math.round(exp * (0.75 + Math.random() * 0.25)));
    this.attempts += 1;
    this.setState('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
  }

  private async discoverEndpoint(): Promise<{ wsUrl: string; clientConfig?: FeishuWsClientConfig } | null> {
    const url = this.endpointUrl ?? `${feishuOrigin(this.region)}/callback/ws/endpoint`;
    const controller = new AbortController();
    this.discoveryAbort = controller;
    const timeout = setTimeout(() => controller.abort(new Error('Feishu WS endpoint discovery timed out')), DEFAULT_ENDPOINT_TIMEOUT_MS);

    try {
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          locale: 'zh',
        },
        body: JSON.stringify({
          AppID: this.appId,
          AppSecret: this.appSecret,
        }),
        signal: controller.signal,
      });

      if (this.stopped) return null;

      const text = await res.text();
      let parsed: FeishuWsEndpointResponse | null = null;
      try {
        parsed = JSON.parse(text) as FeishuWsEndpointResponse;
      } catch {
        parsed = null;
      }

      if (res.status === 401 || res.status === 403) {
        this.markFatal(`Feishu WS endpoint auth rejected (HTTP ${res.status}): ${parsed?.msg ?? text}`);
        return null;
      }

      if (!parsed || typeof parsed.code !== 'number') {
        throw new Error(`Feishu WS endpoint returned invalid JSON (HTTP ${res.status})`);
      }

      if (parsed.code !== 0) {
        if (FATAL_ENDPOINT_CODES.has(parsed.code)) {
          this.markFatal(`Feishu WS endpoint fatal error (${parsed.code}): ${parsed.msg ?? 'auth rejected'}`);
          return null;
        }
        throw new Error(`Feishu WS endpoint error (${parsed.code}): ${parsed.msg ?? 'unavailable'}`);
      }

      const wsUrl = parsed.data?.URL;
      if (!wsUrl || typeof wsUrl !== 'string') {
        throw new Error('Feishu WS endpoint response missing data.URL');
      }

      if (!isTrustedFeishuWsUrl(wsUrl, this.region, this.allowUnsafeTestUrl)) {
        this.markFatal(`Refused untrusted Feishu WebSocket URL for region '${this.region}'`);
        return null;
      }

      return { wsUrl, clientConfig: parsed.data?.ClientConfig };
    } finally {
      clearTimeout(timeout);
      if (this.discoveryAbort === controller) {
        this.discoveryAbort = null;
      }
    }
  }

  private applyClientConfig(cfg: FeishuWsClientConfig | undefined, activeWs?: WebSocket): void {
    if (!cfg) return;
    if (typeof cfg.PingInterval === 'number' && Number.isFinite(cfg.PingInterval) && cfg.PingInterval > 0) {
      const nextMs = clamp(Math.round(cfg.PingInterval * 1000), this.minPingIntervalMs, this.maxPingIntervalMs);
      if (nextMs !== this.pingIntervalMs) {
        this.pingIntervalMs = nextMs;
        if (activeWs && this.ws === activeWs && activeWs.readyState === WebSocket.OPEN) {
          this.startPingLoop(activeWs);
        }
      }
    }
  }

  private startPingLoop(ws: WebSocket): void {
    this.clearPingTimer();
    const sendPing = () => {
      if (this.stopped || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      const frame = buildControlFrame({
        service: this.serviceId,
        type: PBBP2_TYPE_PING,
      });
      try {
        ws.send(encodePbbp2Frame(frame) as Uint8Array<ArrayBuffer>);
      } catch (error) {
        this.reportError(error);
      }
    };
    this.pingTimer = setInterval(sendPing, this.pingIntervalMs);
  }

  private async connect(): Promise<void> {
    if (this.stopped || this._fatal) return;
    this.setState(this.attempts > 0 ? 'reconnecting' : 'connecting');

    let discovered: { wsUrl: string; clientConfig?: FeishuWsClientConfig } | null;
    try {
      discovered = await this.discoverEndpoint();
    } catch (error) {
      if (this.stopped || this._fatal) return;
      this.reportError(error);
      this.scheduleReconnect();
      return;
    }

    if (!discovered || this.stopped || this._fatal) return;

    try {
      const parsedUrl = new URL(discovered.wsUrl);
      const rawServiceId = parsedUrl.searchParams.get('service_id');
      const parsedServiceId = rawServiceId ? Number.parseInt(rawServiceId, 10) : 0;
      this.serviceId = Number.isFinite(parsedServiceId) ? parsedServiceId : 0;
    } catch {
      this.serviceId = 0;
    }

    this.applyClientConfig(discovered.clientConfig);

    let ws: WebSocket;
    try {
      ws = new WebSocket(discovered.wsUrl);
      ws.binaryType = 'arraybuffer';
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
      this.startPingLoop(ws);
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
      this.clearPingTimer();
      if (this.stopped || this._fatal) return;
      if (FATAL_WS_CLOSE_CODES.has(event.code)) {
        this.markFatal(`Feishu WebSocket closed with fatal auth code ${event.code}`);
        return;
      }
      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // Close event handles reconnect scheduling.
    });
  }

  private async handleRawMessage(ws: WebSocket, rawData: unknown): Promise<void> {
    const bytes = await toUint8Array(rawData);
    if (!bytes || bytes.byteLength === 0) return;

    let frame: Pbbp2Frame;
    try {
      frame = decodePbbp2Frame(bytes);
    } catch (error) {
      this.reportError(error);
      return;
    }

    if (frame.method === PBBP2_METHOD_CONTROL) {
      this.handleControlFrame(ws, frame);
      return;
    }

    if (frame.method === PBBP2_METHOD_DATA) {
      await this.handleDataFrame(ws, frame);
    }
  }

  private handleControlFrame(ws: WebSocket, frame: Pbbp2Frame): void {
    const type = getHeader(frame.headers, 'type');
    if (type !== PBBP2_TYPE_PONG) return;

    this._lastPongAt = Date.now();
    if (frame.payload && frame.payload.byteLength > 0) {
      try {
        const cfg = JSON.parse(textDecoder.decode(frame.payload)) as FeishuWsClientConfig;
        this.applyClientConfig(cfg, ws);
      } catch {
        // Ignore malformed pong payload.
      }
    }
  }

  private evictExpiredChunks(now: number): void {
    for (const [key, entry] of this.chunkBuffers) {
      if (now - entry.createdAt > this.chunkTtlMs) {
        this.chunkBuffers.delete(key);
      }
    }
  }

  private reassemblePayload(frame: Pbbp2Frame): Uint8Array | null {
    const rawSum = getHeader(frame.headers, 'sum');
    const sum = rawSum ? Number.parseInt(rawSum, 10) : 1;
    if (!Number.isFinite(sum) || sum <= 1) {
      return frame.payload ?? new Uint8Array(0);
    }
    if (sum > DEFAULT_MAX_CHUNKS) {
      this.reportError(new Error(`Rejected Feishu frame with excessive chunk count: ${sum}`));
      return null;
    }

    const messageId = getHeader(frame.headers, 'message_id');
    const rawSeq = getHeader(frame.headers, 'seq');
    const seq = rawSeq !== undefined ? Number.parseInt(rawSeq, 10) : -1;
    if (!messageId || !Number.isInteger(seq) || seq < 0 || seq >= sum) {
      this.reportError(new Error(`Malformed Feishu multi-chunk headers (sum=${sum}, seq=${seq})`));
      return null;
    }

    const now = Date.now();
    this.evictExpiredChunks(now);

    let entry = this.chunkBuffers.get(messageId);
    if (!entry || entry.sum !== sum) {
      entry = {
        sum,
        parts: new Array<Uint8Array | undefined>(sum),
        received: 0,
        createdAt: now,
      };
      this.chunkBuffers.set(messageId, entry);
    }

    if (entry.parts[seq] === undefined) {
      entry.parts[seq] = frame.payload ?? new Uint8Array(0);
      entry.received += 1;
    }

    if (entry.received < entry.sum) {
      return null;
    }

    this.chunkBuffers.delete(messageId);
    return concatChunks(entry.parts as Uint8Array[]);
  }

  private isDuplicateEvent(eventId: string | undefined): boolean {
    if (!eventId) return false;
    if (this.seenEventIds.has(eventId)) {
      // Refresh LRU recency.
      this.seenEventIds.delete(eventId);
      this.seenEventIds.add(eventId);
      return true;
    }
    this.seenEventIds.add(eventId);
    if (this.seenEventIds.size > this.maxEventDedupSize) {
      const oldest = this.seenEventIds.values().next().value;
      if (oldest !== undefined) {
        this.seenEventIds.delete(oldest);
      }
    }
    return false;
  }

  private sendAck(
    ws: WebSocket,
    request: Pbbp2Frame,
    opts: { code: number; bizRtMs: number; data?: FeishuCardCallbackResponse | Record<string, unknown> },
  ): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const ack = buildAckFrame(request, {
      code: opts.code,
      bizRtMs: opts.bizRtMs,
      headers: {},
      ...(opts.data !== undefined ? { data: opts.data as Record<string, unknown> } : {}),
    });
    try {
      ws.send(encodePbbp2Frame(ack) as Uint8Array<ArrayBuffer>);
    } catch (error) {
      this.reportError(error);
    }
  }

  private async handleDataFrame(ws: WebSocket, frame: Pbbp2Frame): Promise<void> {
    const startedAt = Date.now();
    const assembled = this.reassemblePayload(frame);
    if (assembled === null) return;

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(textDecoder.decode(assembled));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Feishu frame payload is not a JSON object');
      }
      payload = parsed as Record<string, unknown>;
    } catch (error) {
      this.reportError(error);
      this.sendAck(ws, frame, { code: 400, bizRtMs: Date.now() - startedAt });
      return;
    }

    const header = (payload.header && typeof payload.header === 'object'
      ? payload.header
      : {}) as Record<string, unknown>;
    const eventId = typeof header.event_id === 'string' && header.event_id ? header.event_id : undefined;
    const eventType = typeof header.event_type === 'string' ? header.event_type : '';
    const frameType = getHeader(frame.headers, 'type') ?? 'event';

    if (this.isDuplicateEvent(eventId)) {
      this.sendAck(ws, frame, { code: 200, bizRtMs: Date.now() - startedAt });
      return;
    }

    const meta: FeishuFrameMeta = {
      appId: this.appId,
      region: this.region,
      frameType,
      messageId: getHeader(frame.headers, 'message_id'),
      traceId: getHeader(frame.headers, 'trace_id'),
      eventId,
      seqId: frame.seqId,
      logId: frame.logId,
    };

    const isCardAction = frameType === PBBP2_TYPE_CARD || eventType === 'card.action.trigger';

    let ackSent = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const handlerPromise = (async () => {
      if (isCardAction) {
        return this.onCardAction ? await this.onCardAction(payload as unknown as FeishuCardActionPayload, meta) : undefined;
      }
      if (this.onEvent) {
        await this.onEvent(payload as unknown as FeishuMessageEventPayload, meta);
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
        this.sendAck(ws, frame, {
          code: 200,
          bizRtMs: Date.now() - startedAt,
          ...(raced.value ? { data: raced.value as Record<string, unknown> } : {}),
        });
      } else {
        // Guarantee Feishu receives an ACK before its 3s deadline while handler finishes.
        ackSent = true;
        this.sendAck(ws, frame, { code: 200, bizRtMs: Date.now() - startedAt });
        await handlerPromise.catch((error) => {
          this.reportError(error);
        });
      }
    } catch (error) {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      this.reportError(error);
      if (!ackSent) {
        this.sendAck(ws, frame, { code: 500, bizRtMs: Date.now() - startedAt });
      }
    }
  }
}

// ─── Multi-App Gateway Manager ──────────────────────────────────────────────

export interface FeishuGatewayInstall {
  appId: string;
  appSecret: string;
  region?: FeishuRegion;
  endpointUrl?: string;
}

export interface FeishuGatewayManagerOptions {
  onEvent?: FeishuWsClientOptions['onEvent'];
  onCardAction?: FeishuWsClientOptions['onCardAction'];
  onError?: (appId: string, error: Error) => void;
  onStateChange?: (appId: string, state: FeishuWsClientState) => void;
  clientDefaults?: Omit<
    FeishuWsClientOptions,
    'appId' | 'appSecret' | 'region' | 'endpointUrl' | 'onEvent' | 'onCardAction' | 'onError' | 'onStateChange'
  >;
}

interface ManagedClientEntry {
  client: FeishuWsClient;
  fingerprint: string;
}

function installFingerprint(install: FeishuGatewayInstall): string {
  return createHash('sha256')
    .update(`${install.region ?? 'cn'}\0${install.appId}\0${install.appSecret}\0${install.endpointUrl ?? ''}`)
    .digest('hex');
}

/**
 * Reconciles a `Map<appId, FeishuWsClient>` against the current set of active
 * Feishu installs: starts new or updated apps, stops removed apps, and shuts
 * down cleanly on `stopAll()`.
 */
export class FeishuGatewayManager {
  private readonly clients = new Map<string, ManagedClientEntry>();
  private readonly opts: FeishuGatewayManagerOptions;

  constructor(opts: FeishuGatewayManagerOptions = {}) {
    this.opts = opts;
  }

  activeAppIds(): string[] {
    return [...this.clients.keys()];
  }

  getClient(appId: string): FeishuWsClient | undefined {
    return this.clients.get(appId)?.client;
  }

  async syncInstalls(installs: readonly FeishuGatewayInstall[]): Promise<void> {
    const desired = new Map<string, { install: FeishuGatewayInstall; fingerprint: string }>();
    for (const install of installs) {
      if (!install.appId || !install.appSecret) continue;
      desired.set(install.appId, { install, fingerprint: installFingerprint(install) });
    }

    const toStop: FeishuWsClient[] = [];

    for (const [appId, existing] of this.clients) {
      const next = desired.get(appId);
      if (!next || next.fingerprint !== existing.fingerprint) {
        toStop.push(existing.client);
        this.clients.delete(appId);
      }
    }

    if (toStop.length > 0) {
      await Promise.allSettled(toStop.map((client) => client.stop()));
    }

    for (const [appId, { install, fingerprint }] of desired) {
      if (this.clients.has(appId)) continue;
      const client = new FeishuWsClient({
        ...this.opts.clientDefaults,
        appId: install.appId,
        appSecret: install.appSecret,
        region: install.region ?? 'cn',
        ...(install.endpointUrl ? { endpointUrl: install.endpointUrl } : {}),
        onEvent: this.opts.onEvent,
        onCardAction: this.opts.onCardAction,
        onError: this.opts.onError ? (err) => this.opts.onError?.(appId, err) : undefined,
        onStateChange: this.opts.onStateChange
          ? (state) => this.opts.onStateChange?.(appId, state)
          : undefined,
      });
      this.clients.set(appId, { client, fingerprint });
      client.start();
    }
  }

  async stopAll(): Promise<void> {
    const all = [...this.clients.values()].map((entry) => entry.client);
    this.clients.clear();
    await Promise.allSettled(all.map((client) => client.stop()));
  }
}
