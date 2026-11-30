import { resolvePinnedEgress, UnsafeEgressError } from '@kortix/shared/ssrf-guard';
import type {
  GatewayAttemptFailure,
  GatewayLogger,
  ModelFallbackCondition,
  ProviderKind,
  UpstreamDescriptor,
  WireDialect,
} from '../domain';
import { ClientAbortError, UpstreamHttpError, UpstreamMisconfiguredError } from '../errors';
import type { FetchImpl } from '../http';
import { parseUpstreamErrorBody } from '../http/parse-upstream-error';
import { trimTrailingSlash } from '../transports/ai-sdk/model';
import { upstreamFetch } from '../upstream-fetch';
import type { ExtractedUsage, SseErrorFrame } from '../usage';
import { type SubscriptionUsage, subscriptionUsageFromHeaders } from '../usage/subscription-usage';
import { passthroughHeaders } from './chat-shared';
import { type CircuitBreakers, breakerKey, tripsBreaker, upstreamBreakers } from './circuit-breaker';
import {
  type RequestPriority,
  type UpstreamConcurrencyGate,
  concurrencyKeyForDescriptor,
  isThrottleStatus,
  upstreamConcurrencyGate,
} from './upstream-concurrency';
import {
  UPSTREAM_HEADERS_TIMEOUT_MS,
  fallbackCandidates,
  fallbackModelsOf,
  fallbackTakesOver,
  withUpstreamHeadersTimeout,
} from './dispatch';
import {
  MAX_RELAYED_RETRY_AFTER_SECONDS,
  clampRetryAfterSeconds,
  providerFailureCode,
  requestTooLarge,
} from './error-response';
import { publicResponseHeaders, publicUpstreamError, shownModel, shownProvider } from './public-identity';
import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_STREAM_INACTIVITY_MS,
  REASONING_STREAM_INACTIVITY_MS,
  type StreamObservation,
} from './streaming';

export type DirectProtocol = 'anthropic-messages' | 'openai-responses';

const MAX_CARRY_BYTES = 1024 * 1024;
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
const HEARTBEAT = new TextEncoder().encode(': keep-alive\n\n');

/** True when the inbound wire protocol matches the upstream descriptor kind with zero translation needed. */
export function shouldDirectDispatch(
  ingressDialect: WireDialect | string,
  upstreamKind: ProviderKind | string,
): boolean {
  return (
    (ingressDialect === 'anthropic-messages' && upstreamKind === 'anthropic') ||
    (ingressDialect === 'openai-responses' && upstreamKind === 'openai-responses')
  );
}

function assertUsableBaseUrl(descriptor: UpstreamDescriptor): string {
  const baseUrl = descriptor.baseUrl?.trim();
  if (!baseUrl) {
    throw new UpstreamMisconfiguredError(descriptor.provider || 'unknown', 'missing baseUrl');
  }
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('not http(s)');
    }
  } catch {
    throw new UpstreamMisconfiguredError(
      descriptor.provider || 'unknown',
      `invalid baseUrl "${descriptor.baseUrl}"`,
    );
  }
  return trimTrailingSlash(baseUrl);
}

export function directEndpointUrl(descriptor: UpstreamDescriptor, protocol: DirectProtocol): string {
  const base = assertUsableBaseUrl(descriptor);
  if (protocol === 'anthropic-messages') {
    return base.endsWith('/messages') ? base : `${base}/messages`;
  }
  return base.endsWith('/responses') ? base : `${base}/responses`;
}

export function buildDirectUpstreamHeaders(
  protocol: DirectProtocol,
  descriptor: UpstreamDescriptor,
  opts: {
    requestId?: string;
    traceparent?: string;
    inboundHeaders?: Record<string, string>;
  } = {},
): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (descriptor.appName) headers['x-title'] = descriptor.appName;
  if (descriptor.appReferer) headers['http-referer'] = descriptor.appReferer;
  if (descriptor.headers) Object.assign(headers, descriptor.headers);

  const hasAuthHeader = Object.keys(headers).some(
    (name) => name.toLowerCase() === 'authorization' || name.toLowerCase() === 'x-api-key',
  );
  if (!descriptor.omitAuthorization && descriptor.apiKey && !hasAuthHeader) {
    if (protocol === 'anthropic-messages') {
      headers['x-api-key'] = descriptor.apiKey;
    } else {
      headers.authorization = `Bearer ${descriptor.apiKey}`;
    }
  }

  if (protocol === 'anthropic-messages') {
    const hasVersion = Object.keys(headers).some((name) => name.toLowerCase() === 'anthropic-version');
    if (!hasVersion) {
      headers['anthropic-version'] =
        opts.inboundHeaders?.['anthropic-version'] ?? DEFAULT_ANTHROPIC_VERSION;
    }
    const beta = opts.inboundHeaders?.['anthropic-beta'];
    if (beta) headers['anthropic-beta'] = beta;
  } else {
    const beta = opts.inboundHeaders?.['openai-beta'];
    if (beta) headers['openai-beta'] = beta;
  }

  if (opts.requestId) headers['x-request-id'] = opts.requestId;
  if (opts.traceparent) headers.traceparent = opts.traceparent;
  return headers;
}

/** Rewrites only `body.model` to `descriptor.resolvedModel` (or `fallbackModel`), leaving all nested blocks untouched. */
export function buildDirectPayload(
  body: Record<string, unknown>,
  descriptor: UpstreamDescriptor,
  fallbackModel?: string,
): Record<string, unknown> {
  const targetModel = descriptor.resolvedModel ?? fallbackModel;
  if (!targetModel || targetModel === body.model) return body;
  return { ...body, model: targetModel };
}

function errorStatusHint(raw: Record<string, unknown>): number {
  const numeric = Number(raw.code ?? raw.status);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const kind = typeof raw.type === 'string' ? raw.type : typeof raw.code === 'string' ? raw.code : '';
  if (/rate_limit/i.test(kind)) return 429;
  if (/invalid_request|context_length/i.test(kind)) return 400;
  return 0;
}

function maskDirectError(
  protocol: DirectProtocol,
  rawError: Record<string, unknown>,
  model: string,
): Record<string, unknown> {
  const classified = publicUpstreamError(errorStatusHint(rawError), JSON.stringify(rawError), model);
  if (protocol === 'anthropic-messages') {
    const type =
      classified.status === 429
        ? 'rate_limit_error'
        : classified.status === 400
          ? 'invalid_request_error'
          : 'api_error';
    return { type, message: classified.message };
  }
  return { message: classified.message, code: classified.code, type: classified.code };
}

/**
 * Masks upstream model ids, provider names, and in-band error payloads for
 * Kortix-managed direct-dispatch responses (`publicProvider`).
 */
export function publicDirectPayload(
  protocol: DirectProtocol,
  payload: Record<string, unknown>,
  model: string,
): Record<string, unknown> {
  const { provider: _provider, ...rest } = payload;
  if ('model' in rest && typeof rest.model === 'string') rest.model = model;

  if (protocol === 'anthropic-messages' && rest.message && typeof rest.message === 'object' && !Array.isArray(rest.message)) {
    const { provider: _msgProvider, ...msgRest } = rest.message as Record<string, unknown>;
    if ('model' in msgRest && typeof msgRest.model === 'string') msgRest.model = model;
    rest.message = msgRest;
  }

  if (protocol === 'openai-responses' && rest.response && typeof rest.response === 'object' && !Array.isArray(rest.response)) {
    const { provider: _respProvider, ...respRest } = rest.response as Record<string, unknown>;
    if ('model' in respRest && typeof respRest.model === 'string') respRest.model = model;
    if (respRest.error && typeof respRest.error === 'object') {
      const classified = publicUpstreamError(
        errorStatusHint(respRest.error as Record<string, unknown>),
        JSON.stringify(respRest.error),
        model,
      );
      respRest.error = { code: classified.code, message: classified.message };
    }
    rest.response = respRest;
  }

  if (rest.error && typeof rest.error === 'object' && !Array.isArray(rest.error)) {
    rest.error = maskDirectError(protocol, rest.error as Record<string, unknown>, model);
  } else if (protocol === 'openai-responses' && rest.type === 'error') {
    const classified = publicUpstreamError(errorStatusHint(rest), JSON.stringify(rest), model);
    return { type: 'error', code: classified.code, message: classified.message };
  }

  return rest;
}

/** Removes upstream SSE comments and rewrites complete `data: {...}` events for managed models. */
export function publicDirectSseLines(protocol: DirectProtocol, text: string, model: string): string {
  return text
    .replace(/^:[^\r\n]*(?:\r?\n|$)/gm, '')
    .replace(/^data:\s*(\{.*\})\r?$/gm, (line, json: string) => {
      try {
        return `data: ${JSON.stringify(publicDirectPayload(protocol, JSON.parse(json) as Record<string, unknown>, model))}`;
      } catch {
        return line;
      }
    });
}

function asNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function extractDirectUsageFromJson(
  protocol: DirectProtocol,
  json: unknown,
): ExtractedUsage | null {
  if (!json || typeof json !== 'object') return null;
  const root = json as Record<string, unknown>;
  const usage = root.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== 'object') return null;
  const model = typeof root.model === 'string' ? root.model : undefined;

  if (protocol === 'anthropic-messages') {
    const input = asNonNegativeInt(usage.input_tokens);
    const cached = asNonNegativeInt(usage.cache_read_input_tokens);
    const cacheWrite = asNonNegativeInt(usage.cache_creation_input_tokens);
    const output = asNonNegativeInt(usage.output_tokens);
    return {
      promptTokens: input + cached + cacheWrite,
      completionTokens: output,
      cachedTokens: cached,
      cacheWriteTokens: cacheWrite,
      ...(typeof usage.cost === 'number' ? { upstreamCostHint: usage.cost } : {}),
      ...(model ? { model } : {}),
    };
  }

  const input = asNonNegativeInt(usage.input_tokens);
  const output = asNonNegativeInt(usage.output_tokens);
  const inputDetails = usage.input_tokens_details as Record<string, unknown> | undefined;
  const cached = asNonNegativeInt(inputDetails?.cached_tokens ?? usage.cached_tokens);
  return {
    promptTokens: input,
    completionTokens: output,
    cachedTokens: cached,
    cacheWriteTokens: 0,
    ...(typeof usage.cost === 'number' ? { upstreamCostHint: usage.cost } : {}),
    ...(model ? { model } : {}),
  };
}

/**
 * Incrementally scans Anthropic Messages or OpenAI Responses SSE frames for
 * token usage, terminal markers, output character counts, and in-band errors
 * without retaining the full stream body.
 */
export class DirectSseScanner {
  private carry = '';
  private lastModel: string | undefined;
  private inputTokens = 0;
  private outputTokens = 0;
  private cachedTokens = 0;
  private cacheWriteTokens = 0;
  private upstreamCostHint: number | undefined;
  private seenUsage = false;
  private streamedOutputChars = 0;
  private terminal = false;
  private errorFrame: SseErrorFrame | null = null;

  constructor(private readonly protocol: DirectProtocol) {}

  push(text: string): void {
    if (!text) return;
    this.carry += text;
    let nl = this.carry.indexOf('\n');
    while (nl >= 0) {
      this.consumeLine(this.carry.slice(0, nl));
      this.carry = this.carry.slice(nl + 1);
      nl = this.carry.indexOf('\n');
    }
    if (this.carry.length > MAX_CARRY_BYTES) {
      this.carry = this.carry.slice(this.carry.length - MAX_CARRY_BYTES);
    }
  }

  finish(): void {
    if (this.carry) {
      this.consumeLine(this.carry);
      this.carry = '';
    }
  }

  private consumeLine(rawLine: string): void {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      this.terminal = true;
      return;
    }
    let event: Record<string, unknown>;
    try {
      const parsed = JSON.parse(payload);
      if (!parsed || typeof parsed !== 'object') return;
      event = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (this.protocol === 'anthropic-messages') {
      this.consumeAnthropicEvent(event);
    } else {
      this.consumeResponsesEvent(event);
    }
  }

  private consumeAnthropicEvent(event: Record<string, unknown>): void {
    const type = event.type;
    if (type === 'message_start') {
      const message = event.message as Record<string, unknown> | undefined;
      if (message && typeof message === 'object') {
        if (typeof message.model === 'string') this.lastModel = message.model;
        this.recordAnthropicUsage(message.usage);
      }
      return;
    }
    if (type === 'message_delta') {
      this.recordAnthropicUsage(event.usage);
      return;
    }
    if (type === 'content_block_delta') {
      const delta = event.delta as Record<string, unknown> | undefined;
      if (delta && typeof delta === 'object') {
        for (const field of ['text', 'thinking', 'partial_json']) {
          if (typeof delta[field] === 'string') {
            this.streamedOutputChars += (delta[field] as string).length;
          }
        }
      }
      return;
    }
    if (type === 'message_stop') {
      this.terminal = true;
      return;
    }
    if (type === 'error') {
      this.terminal = true;
      this.captureError(event.error ?? event);
    }
  }

  private recordAnthropicUsage(rawUsage: unknown): void {
    if (!rawUsage || typeof rawUsage !== 'object') return;
    const u = rawUsage as Record<string, unknown>;
    this.seenUsage = true;
    if (typeof u.input_tokens === 'number') this.inputTokens = Math.max(this.inputTokens, asNonNegativeInt(u.input_tokens));
    if (typeof u.output_tokens === 'number') this.outputTokens = Math.max(this.outputTokens, asNonNegativeInt(u.output_tokens));
    if (typeof u.cache_read_input_tokens === 'number') {
      this.cachedTokens = Math.max(this.cachedTokens, asNonNegativeInt(u.cache_read_input_tokens));
    }
    if (typeof u.cache_creation_input_tokens === 'number') {
      this.cacheWriteTokens = Math.max(this.cacheWriteTokens, asNonNegativeInt(u.cache_creation_input_tokens));
    }
    if (typeof u.cost === 'number') this.upstreamCostHint = u.cost;
  }

  private consumeResponsesEvent(event: Record<string, unknown>): void {
    const type = event.type;
    if (
      type === 'response.output_text.delta' ||
      type === 'response.reasoning_summary_text.delta' ||
      type === 'response.reasoning_text.delta' ||
      type === 'response.function_call_arguments.delta'
    ) {
      if (typeof event.delta === 'string') {
        this.streamedOutputChars += event.delta.length;
      }
      return;
    }
    if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
      this.terminal = true;
      const response = event.response as Record<string, unknown> | undefined;
      if (response && typeof response === 'object') {
        if (typeof response.model === 'string') this.lastModel = response.model;
        this.recordResponsesUsage(response.usage);
        if (type === 'response.failed') {
          this.captureError(response.error ?? { message: 'Responses stream failed', code: 'server_error' });
        }
      }
      return;
    }
    if (type === 'error' || event.error) {
      this.terminal = true;
      this.captureError(event.error ?? event);
    }
  }

  private recordResponsesUsage(rawUsage: unknown): void {
    if (!rawUsage || typeof rawUsage !== 'object') return;
    const u = rawUsage as Record<string, unknown>;
    this.seenUsage = true;
    if (typeof u.input_tokens === 'number') this.inputTokens = Math.max(this.inputTokens, asNonNegativeInt(u.input_tokens));
    if (typeof u.output_tokens === 'number') this.outputTokens = Math.max(this.outputTokens, asNonNegativeInt(u.output_tokens));
    const details = u.input_tokens_details as Record<string, unknown> | undefined;
    const cached = details?.cached_tokens ?? u.cached_tokens;
    if (typeof cached === 'number') this.cachedTokens = Math.max(this.cachedTokens, asNonNegativeInt(cached));
    if (typeof u.cost === 'number') this.upstreamCostHint = u.cost;
  }

  private captureError(rawError: unknown): void {
    if (this.errorFrame || !rawError || typeof rawError !== 'object') return;
    const { message, code, type, ...rest } = rawError as Record<string, unknown>;
    const msg = typeof message === 'string' && message.length > 0 ? message : 'Upstream stream error';
    const resolvedCode =
      typeof code === 'string' || typeof code === 'number'
        ? code
        : typeof type === 'string' && type.length > 0
          ? type
          : undefined;
    this.errorFrame = {
      message: msg,
      ...(resolvedCode !== undefined ? { code: resolvedCode } : {}),
      ...(Object.keys(rest).length > 0 ? { detail: rest } : {}),
    };
  }

  get usage(): ExtractedUsage | null {
    if (!this.seenUsage) return null;
    const promptTokens =
      this.protocol === 'anthropic-messages'
        ? this.inputTokens + this.cachedTokens + this.cacheWriteTokens
        : this.inputTokens;
    return {
      promptTokens,
      completionTokens: this.outputTokens,
      cachedTokens: this.cachedTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      ...(this.upstreamCostHint !== undefined ? { upstreamCostHint: this.upstreamCostHint } : {}),
      ...(this.lastModel ? { model: this.lastModel } : {}),
    };
  }

  get outputChars(): number {
    return this.streamedOutputChars;
  }

  get error(): SseErrorFrame | null {
    return this.errorFrame;
  }

  get isTerminal(): boolean {
    return this.terminal || this.errorFrame !== null;
  }
}

function nativeErrorSseFrame(
  encoder: TextEncoder,
  protocol: DirectProtocol,
  code: string,
  message: string,
): Uint8Array {
  if (protocol === 'anthropic-messages') {
    return encoder.encode(
      `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message } })}\n\n`,
    );
  }
  return encoder.encode(
    `event: error\ndata: ${JSON.stringify({ type: 'error', code, message })}\n\n`,
  );
}

export function protocolErrorResponse(
  protocol: DirectProtocol,
  status: number,
  message: string,
  retryAfterSeconds?: number,
): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (retryAfterSeconds !== undefined && (status === 429 || status === 503)) {
    headers['retry-after'] = String(
      Math.min(MAX_RELAYED_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(retryAfterSeconds))),
    );
  }
  if (protocol === 'anthropic-messages') {
    const type =
      status === 400 || status === 402 || status === 413
        ? 'invalid_request_error'
        : status === 401
          ? 'authentication_error'
          : status === 403
            ? 'permission_error'
            : status === 404
              ? 'not_found_error'
              : status === 429
                ? 'rate_limit_error'
                : status === 503 || status === 529
                  ? 'overloaded_error'
                  : 'api_error';
    return new Response(JSON.stringify({ type: 'error', error: { type, message } }), {
      status,
      headers,
    });
  }
  const type =
    status === 429
      ? 'rate_limit_error'
      : status < 500
        ? 'invalid_request_error'
        : 'server_error';
  return new Response(
    JSON.stringify({ error: { type, message, code: null, param: null } }),
    { status, headers },
  );
}

export function relayDirectStream(options: {
  upstreamBody: ReadableStream<Uint8Array>;
  protocol: DirectProtocol;
  inactivityTimeoutMs: number;
  heartbeatMs?: number;
  rewriteLines?: (text: string) => string;
  maskErrorMessage?: boolean;
  signal?: AbortSignal;
  settle: (
    usage: ExtractedUsage | null,
    streamError: SseErrorFrame | null,
    observed: StreamObservation,
  ) => Promise<void>;
}): ReadableStream<Uint8Array> {
  const heartbeatMs = Math.max(1, options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const scanner = new DirectSseScanner(options.protocol);
  const reader = options.upstreamBody.getReader();
  let lastByteAt = Date.now();
  let tail = '';
  let carry = '';
  let settled = false;
  let clientClosed = false;
  let clientStop: SseErrorFrame | null = null;
  let pendingRead: ReturnType<typeof reader.read> | null = null;

  const settleOnce = async (error: SseErrorFrame | null = null): Promise<void> => {
    if (settled) return;
    settled = true;
    await options.settle(scanner.usage, error ?? scanner.error, {
      outputChars: scanner.outputChars,
      clientStopped: clientClosed || error?.code === 'client_aborted',
    });
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          if (options.signal?.aborted) {
            clientStop ??= { message: 'client aborted', code: 'client_aborted' };
            await reader.cancel('client aborted').catch(() => undefined);
            await settleOnce(clientStop);
            controller.close();
            return;
          }
          pendingRead ??= reader.read();
          const remainingMs = Math.max(0, options.inactivityTimeoutMs - (Date.now() - lastByteAt));
          const waitMs = Math.min(heartbeatMs, remainingMs);
          const readPromise = pendingRead.then((value) => ({ kind: 'read' as const, value }));
          const beatPromise = new Promise<{ kind: 'beat' }>((resolve) => {
            timer = setTimeout(() => resolve({ kind: 'beat' }), waitMs);
          });
          const next = await Promise.race([readPromise, beatPromise]);
          if (timer) clearTimeout(timer);
          timer = undefined;

          if (next.kind === 'beat') {
            if (Date.now() - lastByteAt >= options.inactivityTimeoutMs) {
              await reader.cancel('provider inactivity timeout').catch(() => undefined);
              const inactivityError: SseErrorFrame = {
                message: `provider sent no bytes for ${options.inactivityTimeoutMs}ms`,
                code: 'upstream_inactivity_timeout',
              };
              try {
                controller.enqueue(
                  nativeErrorSseFrame(
                    encoder,
                    options.protocol,
                    'upstream_inactivity_timeout',
                    inactivityError.message,
                  ),
                );
              } catch {
                // ignore if closed
              }
              await settleOnce(inactivityError);
              try {
                controller.close();
              } catch {
                // ignore
              }
              return;
            }
            const atEventBoundary = !tail || tail.endsWith('\n\n') || tail.endsWith('\r\n\r\n');
            if (atEventBoundary) {
              controller.enqueue(HEARTBEAT);
              return;
            }
            continue;
          }

          const { done, value } = next.value;
          pendingRead = null;
          if (done) {
            const trailing = decoder.decode();
            if (trailing) scanner.push(trailing);
            if (options.rewriteLines) {
              const rest = carry + trailing;
              carry = '';
              if (rest) {
                const rewritten = options.rewriteLines(rest);
                if (rewritten) {
                  tail = (tail + rewritten).slice(-4);
                  controller.enqueue(encoder.encode(rewritten));
                }
              }
            } else if (trailing) {
              tail = (tail + trailing).slice(-4);
              controller.enqueue(encoder.encode(trailing));
            }
            scanner.finish();
            if (!clientStop && !scanner.isTerminal) {
              const incompleteError: SseErrorFrame = {
                message: 'upstream stream ended before completion event',
                code: 'upstream_incomplete_stream',
              };
              try {
                controller.enqueue(
                  nativeErrorSseFrame(
                    encoder,
                    options.protocol,
                    'upstream_incomplete_stream',
                    incompleteError.message,
                  ),
                );
              } catch {
                // ignore
              }
              await settleOnce(incompleteError);
              try {
                controller.close();
              } catch {
                // ignore
              }
              return;
            }
            await settleOnce(clientStop);
            controller.close();
            return;
          }

          if (!value) continue;
          lastByteAt = Date.now();
          const decoded = decoder.decode(value, { stream: true });
          scanner.push(decoded);
          if (options.rewriteLines) {
            const buffered = carry + decoded;
            const cut = buffered.lastIndexOf('\n') + 1;
            carry = buffered.slice(cut);
            if (carry.length > MAX_CARRY_BYTES) {
              throw new Error(`provider SSE line exceeded ${MAX_CARRY_BYTES} characters`);
            }
            if (cut === 0) continue;
            const rewritten = options.rewriteLines(buffered.slice(0, cut));
            if (!rewritten) continue;
            tail = (tail + rewritten).slice(-4);
            controller.enqueue(encoder.encode(rewritten));
            return;
          }
          tail = (tail + decoded).slice(-4);
          controller.enqueue(value);
          return;
        } catch (error) {
          if (timer) clearTimeout(timer);
          const rawMessage = error instanceof Error ? error.message : String(error);
          const streamError: SseErrorFrame = {
            message: rawMessage,
            code: 'upstream_stream_error',
          };
          const clientMessage = options.maskErrorMessage ? 'Upstream stream error' : rawMessage;
          try {
            controller.enqueue(
              nativeErrorSseFrame(
                encoder,
                options.protocol,
                'upstream_stream_error',
                clientMessage,
              ),
            );
          } catch {
            // ignore
          }
          await settleOnce(streamError);
          try {
            controller.close();
          } catch {
            // ignore
          }
          return;
        }
      }
    },
    async cancel(reason) {
      clientClosed = true;
      if (!scanner.isTerminal || scanner.error) {
        clientStop ??= { message: 'client cancelled response', code: 'client_aborted' };
      }
      await reader.cancel(reason).catch(() => undefined);
      await settleOnce(clientStop);
    },
  });
}

export interface DirectDispatchMeta {
  served: UpstreamDescriptor;
  servedModel: string;
  attempts: number;
  candidatesTried: string[];
  attemptFailures: GatewayAttemptFailure[];
  upstreamStatus: number;
  publicFailure: { status: number; code: string; message: string } | null;
}

export interface DirectFallbackHandoff {
  model: string;
  candidates: UpstreamDescriptor[];
  remainingFallbackModels: string[];
  attempts: number;
  candidatesTried: string[];
  attemptFailures: GatewayAttemptFailure[];
}

export interface DirectDispatchInput {
  protocol: DirectProtocol;
  body: Record<string, unknown>;
  descriptor: UpstreamDescriptor;
  candidates?: readonly UpstreamDescriptor[];
  fallbackModels?: readonly string[];
  fallbackOn?: ModelFallbackCondition;
  fallbackChosenByProject?: boolean;
  unavailable?: { model: string; failure: GatewayAttemptFailure };
  requestedModel: string;
  routedModel: string;
  requestId: string;
  traceparent?: string;
  inboundHeaders?: Record<string, string>;
  sentRequestBytes?: number;
  signal?: AbortSignal;
  fetchImpl?: FetchImpl;
  breakers?: CircuitBreakers;
  upstreamConcurrency?: UpstreamConcurrencyGate;
  priority?: RequestPriority;
  logger: GatewayLogger;
  inactivityTimeoutMs?: number;
  heartbeatMs?: number;
  resolveCandidates?: (model: string) => Promise<UpstreamDescriptor[]>;
  admitCharge?: () => Promise<boolean>;
  onUpstreamResponse?: () => void;
  onSuccess?: (result: {
    model: string;
    descriptor: UpstreamDescriptor;
    attemptFailures: GatewayAttemptFailure[];
  }) => void;
  onProtocolFallback?: (handoff: DirectFallbackHandoff) => Promise<Response>;
  settle: (
    usage: ExtractedUsage | null,
    streamError: SseErrorFrame | null,
    observed: StreamObservation | undefined,
    meta: DirectDispatchMeta,
  ) => Promise<void>;
  notePoolRateLimit?: (secretId: string, seconds: number) => Promise<void>;
  notePoolUsage?: (secretId: string, usage: SubscriptionUsage) => Promise<void>;
  refreshCredential?: (descriptor: UpstreamDescriptor) => Promise<UpstreamDescriptor | null>;
}

function hasReasoningConfig(protocol: DirectProtocol, body: Record<string, unknown>): boolean {
  if (protocol === 'anthropic-messages') {
    const thinking = body.thinking as { type?: unknown } | undefined;
    return thinking?.type === 'enabled' || thinking?.type === 'adaptive';
  }
  return Boolean(body.reasoning && typeof body.reasoning === 'object');
}

function withUsageReport(
  fetchImpl: FetchImpl,
  secretId: string | undefined,
  note: DirectDispatchInput['notePoolUsage'],
): FetchImpl {
  if (!secretId || !note) return fetchImpl;
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    const usage = subscriptionUsageFromHeaders(response.headers);
    if (usage) void note(secretId, usage).catch(() => undefined);
    return response;
  };
}

async function sendDirectRequest(
  protocol: DirectProtocol,
  payload: Record<string, unknown>,
  descriptor: UpstreamDescriptor,
  opts: {
    fetchImpl: FetchImpl;
    signal?: AbortSignal;
    requestId: string;
    traceparent?: string;
    inboundHeaders?: Record<string, string>;
  },
): Promise<Response> {
  if (opts.signal?.aborted) throw new ClientAbortError();
  const url = directEndpointUrl(descriptor, protocol);
  const headers = buildDirectUpstreamHeaders(protocol, descriptor, {
    requestId: opts.requestId,
    traceparent: opts.traceparent,
    inboundHeaders: opts.inboundHeaders,
  });
  const init: RequestInit = {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: opts.signal,
  };
  if (!descriptor.egress) return opts.fetchImpl(url, init);
  let pinned: Awaited<ReturnType<typeof resolvePinnedEgress>>;
  try {
    pinned = await resolvePinnedEgress(url, {
      allowHttp: true,
      allowPrivateHosts: descriptor.egress.allowPrivateHosts,
    });
  } catch (error) {
    if (!(error instanceof UnsafeEgressError)) throw error;
    throw new UpstreamMisconfiguredError(
      descriptor.provider,
      `the base URL is not reachable from the gateway (${error.message})`,
    );
  }
  if (pinned.host) headers.host = pinned.host;
  return opts.fetchImpl(pinned.url, {
    ...init,
    redirect: 'manual',
    ...(pinned.serverName ? { tls: { serverName: pinned.serverName } } : {}),
  } as RequestInit);
}

/**
 * Direct same-protocol fast-path: skips chat.completions translation and AI SDK
 * adapters when ingress protocol matches upstream kind (`anthropic-messages` ->
 * `anthropic` or `openai-responses` -> `openai-responses`).
 */
export async function executeDirectDispatch(input: DirectDispatchInput): Promise<Response> {
  const {
    protocol,
    body,
    descriptor: primary,
    requestedModel,
    routedModel,
    requestId,
    traceparent,
    inboundHeaders,
    sentRequestBytes = 0,
    signal,
    logger,
  } = input;
  const baseFetch = input.fetchImpl ?? upstreamFetch;
  const breakers = input.breakers ?? upstreamBreakers;
  const concurrencyGate = input.upstreamConcurrency ?? upstreamConcurrencyGate;
  const priority: RequestPriority =
    input.priority ??
    (inboundHeaders?.['x-kortix-priority'] === 'background' ? 'background' : 'interactive');
  const rawInitial = input.candidates?.length ? input.candidates : [primary];
  const initialCandidates = input.onProtocolFallback
    ? rawInitial
    : (() => {
        const matching = rawInitial.filter((c) => shouldDirectDispatch(protocol, c.kind));
        return matching.length ? matching : [primary];
      })();

  const streaming = body.stream === true;
  const fallbackModels = fallbackModelsOf({ model: routedModel, fallbackModels: input.fallbackModels });
  const fallbackOn = input.fallbackOn ?? 'transient';
  const primaryByok = primary.billingMode === 'none';

  const { unavailable } = input;
  const attemptFailures: GatewayAttemptFailure[] = unavailable ? [unavailable.failure] : [];
  const candidatesTried: string[] = unavailable ? [`${unavailable.model}:${unavailable.failure.code}`] : [];
  let attempts = 0;
  let refreshTried = false;
  let earliestPoolRetryAt = Infinity;

  let modelIndex = 0;
  let currentModel = routedModel;
  let candidates: readonly UpstreamDescriptor[] = initialCandidates;
  let index = 0;
  let current = candidates[0]!;

  const nameModels = (headers: Headers): Headers => {
    for (const [name, value] of [
      ['x-kortix-requested-model', requestedModel],
      ['x-kortix-model', currentModel],
    ] as const) {
      if (/^[\x20-\x7e]{1,200}$/.test(value)) headers.set(name, value);
    }
    return headers;
  };

  const label = (descriptor: UpstreamDescriptor, model: string): string =>
    [
      shownProvider(descriptor),
      model !== (unavailable?.model ?? routedModel) ? model : null,
      descriptor.poolSecretId ?? null,
    ].filter(Boolean).join(':');

  const resolveNextStep = async (
    failedStatus: number | undefined,
    allowSameModelPeer: boolean,
  ): Promise<{ model: string; candidates: readonly UpstreamDescriptor[]; index: number } | null> => {
    if (allowSameModelPeer && index + 1 < candidates.length) {
      return { model: currentModel, candidates, index: index + 1 };
    }
    while (modelIndex < fallbackModels.length && fallbackTakesOver(fallbackOn, { status: failedStatus })) {
      const nextModel = fallbackModels[modelIndex]!;
      modelIndex += 1;
      if (!input.resolveCandidates) continue;
      const nextCandidates = await fallbackCandidates(nextModel, {
        byok: primaryByok,
        chosenByProject: Boolean(input.fallbackChosenByProject),
        resolveCandidates: input.resolveCandidates,
        admitCharge: input.admitCharge,
        logger,
        requestId,
      });
      const usable = input.onProtocolFallback
        ? nextCandidates
        : nextCandidates.filter((c) => shouldDirectDispatch(protocol, c.kind));
      if (usable.length) {
        return { model: nextModel, candidates: usable, index: 0 };
      }
    }
    return null;
  };

  const retryAfterForFailure = (response: Response | null, thrown: unknown, failedStatus: number | undefined): number | undefined => {
    if (current.poolSecretId && failedStatus === 429 && Number.isFinite(earliestPoolRetryAt)) {
      return Math.min(
        MAX_RELAYED_RETRY_AFTER_SECONDS,
        Math.max(1, Math.ceil((earliestPoolRetryAt - Date.now()) / 1000)),
      );
    }
    const rawRetryAfter =
      response?.headers.get('retry-after') ??
      (thrown instanceof UpstreamHttpError ? thrown.headers?.['retry-after'] : undefined);
    return clampRetryAfterSeconds(rawRetryAfter);
  };

  for (;;) {
    if (!shouldDirectDispatch(protocol, current.kind) && input.onProtocolFallback) {
      return input.onProtocolFallback({
        model: currentModel,
        candidates: [...candidates.slice(index)],
        remainingFallbackModels: fallbackModels.slice(modelIndex),
        attempts,
        candidatesTried,
        attemptFailures,
      });
    }

    const key = breakerKey(current, currentModel, protocol);
    const admitted = breakers.allow(key);
    if (!admitted) {
      const next = await resolveNextStep(429, true);
      if (next) {
        candidatesTried.push(`${label(current, currentModel)}:circuit_open`);
        attemptFailures.push({
          attempt: attemptFailures.length + 1,
          provider: shownProvider(current),
          routeModel: currentModel,
          resolvedModel: shownModel(current, currentModel),
          stage: 'dispatch',
          code: 'circuit_open',
          message: 'Skipped: the upstream failed repeatedly and is cooling down.',
        });
        currentModel = next.model;
        candidates = next.candidates;
        index = next.index;
        current = candidates[index]!;
        continue;
      }
    }

    const concKey = concurrencyKeyForDescriptor(current, protocol);
    const concLease = concurrencyGate.tryAcquire(concKey, priority);
    if (!concLease.acquired) {
      const next = await resolveNextStep(429, true);
      if (next) {
        candidatesTried.push(`${label(current, currentModel)}:${concLease.reason}`);
        attemptFailures.push({
          attempt: attemptFailures.length + 1,
          provider: shownProvider(current),
          routeModel: currentModel,
          resolvedModel: shownModel(current, currentModel),
          stage: 'dispatch',
          status: 429,
          code: concLease.reason,
          message:
            concLease.reason === 'background_shed'
              ? 'Skipped: background request shed due to high upstream utilization.'
              : 'Skipped: upstream concurrency limit reached.',
        });
        currentModel = next.model;
        candidates = next.candidates;
        index = next.index;
        current = candidates[index]!;
        continue;
      }
      input.onUpstreamResponse?.();
      const message =
        concLease.reason === 'background_shed'
          ? 'Background request shed due to high upstream utilization.'
          : 'Upstream concurrency limit reached.';
      const publicFailure = { status: 429, code: concLease.reason, message };
      await input.settle(null, null, undefined, {
        served: current,
        servedModel: currentModel,
        attempts,
        candidatesTried,
        attemptFailures,
        upstreamStatus: 429,
        publicFailure,
      });
      return protocolErrorResponse(protocol, 429, message, 1);
    }

    attempts += 1;
    candidatesTried.push(label(current, currentModel));
    const admittedAt = breakers.now();
    let reported = false;
    let leaseTransferred = false;
    let response: Response | null = null;
    let thrown: unknown = null;

    const payload = buildDirectPayload(body, current, currentModel !== routedModel ? currentModel : undefined);
    const fetchWithTimeout = withUpstreamHeadersTimeout(
      withUsageReport(baseFetch, current.poolSecretId, input.notePoolUsage),
      UPSTREAM_HEADERS_TIMEOUT_MS,
    );

    try {
      try {
        response = await sendDirectRequest(protocol, payload, current, {
          fetchImpl: fetchWithTimeout,
          signal,
          requestId,
          traceparent,
          inboundHeaders,
        });
        if (response.ok) {
          breakers.success(key, admittedAt);
          concurrencyGate.onSuccess(concKey);
          reported = true;
        } else {
          if (isThrottleStatus(response.status)) {
            concurrencyGate.onThrottle(concKey);
          }
          if (tripsBreaker(response.status)) {
            breakers.failure(key, {
              provider: current.provider,
              model: current.resolvedModel ?? currentModel,
              protocol,
              reason: String(response.status),
              publicListing: current.billingMode !== 'none',
            });
            reported = true;
          }
        }
      } catch (error) {
        thrown = error;
        if (!(error instanceof ClientAbortError || signal?.aborted)) {
          const status = error instanceof UpstreamHttpError ? error.status : undefined;
          if (isThrottleStatus(status)) {
            concurrencyGate.onThrottle(concKey);
          }
          if (tripsBreaker(status)) {
            breakers.failure(key, {
              provider: current.provider,
              model: current.resolvedModel ?? currentModel,
              protocol,
              reason: status === undefined ? 'network_error' : String(status),
              publicListing: current.billingMode !== 'none',
            });
            reported = true;
          }
        }
      } finally {
        if (!reported && admitted) breakers.release(key);
      }

      if (response?.ok) {
        input.onUpstreamResponse?.();
        input.onSuccess?.({
          model: currentModel,
          descriptor: current,
          attemptFailures: [...attemptFailures],
        });
        const meta: DirectDispatchMeta = {
          served: current,
          servedModel: currentModel,
          attempts,
          candidatesTried,
          attemptFailures,
          upstreamStatus: response.status,
          publicFailure: null,
        };
        const responseHeaders = nameModels(
          current.publicProvider
            ? publicResponseHeaders(response.headers)
            : passthroughHeaders(response.headers),
        );
        const inactivityTimeoutMs =
          input.inactivityTimeoutMs ??
          (current.reasoning || hasReasoningConfig(protocol, body)
            ? REASONING_STREAM_INACTIVITY_MS
            : DEFAULT_STREAM_INACTIVITY_MS);
        const contentType = response.headers.get('content-type') ?? '';
        if (streaming && contentType.includes('text/event-stream') && response.body) {
          leaseTransferred = true;
          const stream = relayDirectStream({
            upstreamBody: response.body,
            protocol,
            inactivityTimeoutMs,
            heartbeatMs: input.heartbeatMs,
            maskErrorMessage: Boolean(current.publicProvider),
            ...(current.publicProvider
              ? { rewriteLines: (text: string) => publicDirectSseLines(protocol, text, currentModel) }
              : {}),
            signal,
            settle: async (usage, streamError, observed) => {
              try {
                await input.settle(usage, streamError, observed, meta);
              } finally {
                concLease.release();
              }
            },
          });
          return new Response(stream, {
            status: response.status,
            statusText: response.statusText,
            headers: responseHeaders,
          });
        }

        let responseText: string;
        try {
          responseText = await response.text();
        } catch (error) {
          await input.settle(null, null, { outputChars: 0, clientStopped: true }, meta);
          throw error;
        }
        const parsed = (() => {
          try {
            return JSON.parse(responseText) as unknown;
          } catch {
            return null;
          }
        })();
        const usage = extractDirectUsageFromJson(protocol, parsed);
        await input.settle(usage, null, { outputChars: 0, clientStopped: false }, meta);
        const bodyText =
          current.publicProvider && parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? JSON.stringify(publicDirectPayload(protocol, parsed as Record<string, unknown>, currentModel))
            : responseText;
        return new Response(bodyText, {
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders,
        });
      }
    } finally {
      if (!leaseTransferred) concLease.release();
    }

    // Handle 401 refreshable credential once
    if (
      response?.status === 401 &&
      !refreshTried &&
      current.refreshableCredential &&
      input.refreshCredential
    ) {
      refreshTried = true;
      await response.body?.cancel().catch(() => undefined);
      const fresh = await input.refreshCredential(current).catch(() => null);
      if (fresh) {
        current = fresh;
        continue;
      }
    }

    const aborted = thrown instanceof ClientAbortError || Boolean(signal?.aborted);
    const failedStatus =
      response?.status ?? (thrown instanceof UpstreamHttpError ? thrown.status : undefined);
    if (failedStatus === 429 && current.poolSecretId) {
      const retryAfter = clampRetryAfterSeconds(response?.headers.get('retry-after')) ?? 30;
      earliestPoolRetryAt = Math.min(
        earliestPoolRetryAt,
        Date.now() + Math.min(retryAfter, MAX_RELAYED_RETRY_AFTER_SECONDS) * 1000,
      );
      if (input.notePoolRateLimit) {
        await input.notePoolRateLimit(current.poolSecretId, retryAfter).catch((err) => {
          logger.error('[gateway] direct-dispatch pool cooldown failed', {
            secretId: current.poolSecretId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }

    const allowPeerRetry =
      failedStatus === 429 ||
      failedStatus === undefined ||
      failedStatus >= 500 ||
      (failedStatus === 401 && Boolean(current.refreshableCredential));
    const next = aborted ? null : await resolveNextStep(failedStatus, allowPeerRetry);
    if (next) {
      const failureText = response
        ? await response.text().catch(() => '')
        : thrown instanceof Error
          ? thrown.message
          : String(thrown);
      const shown = current.publicProvider
        ? publicUpstreamError(failedStatus ?? 0, failureText, currentModel, sentRequestBytes)
        : null;
      attemptFailures.push({
        attempt: attemptFailures.length + 1,
        provider: shownProvider(current),
        routeModel: currentModel,
        resolvedModel: shownModel(current, currentModel),
        stage: 'dispatch',
        status: failedStatus,
        code: shown ? shown.code : failedStatus ?? 'network_error',
        message: shown ? shown.message : failureText.slice(0, 500),
      });
      currentModel = next.model;
      candidates = next.candidates;
      index = next.index;
      current = candidates[index]!;
      continue;
    }

    input.onUpstreamResponse?.();
    const retryAfterSeconds = retryAfterForFailure(response, thrown, failedStatus);
    if (response) {
      const upstreamText = await response.text().catch(() => '');
      if (current.publicProvider) {
        const classified = publicUpstreamError(
          response.status,
          upstreamText,
          currentModel,
          sentRequestBytes,
        );
        await input.settle(null, null, undefined, {
          served: current,
          servedModel: currentModel,
          attempts,
          candidatesTried,
          attemptFailures,
          upstreamStatus: response.status,
          publicFailure: classified,
        });
        return protocolErrorResponse(protocol, classified.status, classified.message, retryAfterSeconds);
      }
      const clientError = response.status < 500 && response.status !== 429;
      const publicFailure = {
        status: response.status,
        ...((clientError ? requestTooLarge(response.status, upstreamText, sentRequestBytes) : null) ?? {
          code:
            providerFailureCode(response.status) ??
            (response.status === 429
              ? 'upstream_rate_limited'
              : response.status >= 500
                ? 'upstream_unavailable'
                : 'upstream_error'),
          message: parseUpstreamErrorBody(
            upstreamText,
            `upstream HTTP ${response.status}`,
          ).message.slice(0, 500),
        }),
      };
      await input.settle(null, null, undefined, {
        served: current,
        servedModel: currentModel,
        attempts,
        candidatesTried,
        attemptFailures,
        upstreamStatus: response.status,
        publicFailure,
      });
      const headers = passthroughHeaders(response.headers);
      if (retryAfterSeconds !== undefined && (response.status === 429 || response.status === 503)) {
        headers.set('retry-after', String(retryAfterSeconds));
      }
      return new Response(upstreamText, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    const timedOut = (thrown as { name?: unknown } | null)?.name === 'TimeoutError' && !aborted;
    const status = aborted ? 499 : timedOut ? 503 : thrown instanceof UpstreamHttpError ? thrown.status : 502;
    const message = aborted
      ? 'Client aborted request'
      : thrown instanceof Error
        ? thrown.message
        : 'Provider request failed';
    if (current.publicProvider && !aborted) {
      const errorText = thrown instanceof UpstreamHttpError ? `${thrown.message} ${thrown.body}` : message;
      const classified = publicUpstreamError(
        thrown instanceof UpstreamHttpError ? thrown.status : 0,
        errorText,
        currentModel,
        sentRequestBytes,
      );
      await input.settle(null, null, undefined, {
        served: current,
        servedModel: currentModel,
        attempts,
        candidatesTried,
        attemptFailures,
        upstreamStatus: classified.status,
        publicFailure: classified,
      });
      return protocolErrorResponse(protocol, classified.status, classified.message, retryAfterSeconds);
    }
    const publicFailure = {
      status,
      code: aborted ? 'client_aborted' : timedOut ? 'upstream_timeout' : 'upstream_error',
      message,
    };
    await input.settle(null, null, undefined, {
      served: current,
      servedModel: currentModel,
      attempts,
      candidatesTried,
      attemptFailures,
      upstreamStatus: status,
      publicFailure,
    });
    return protocolErrorResponse(protocol, status, message, retryAfterSeconds);
  }
}
