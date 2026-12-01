/**
 * MCP Legacy SSE transport (2024-11-05 specification).
 *
 * Protocol flow:
 *   1. Open a `GET` SSE stream (`Accept: text/event-stream`) with connector auth/headers.
 *   2. Wait for `event: endpoint` (or a compatibility first `data:` URL/path frame).
 *   3. Enforce strict same-origin + http(s) validation against the initial MCP URL.
 *   4. Send JSON-RPC `initialize` → `notifications/initialized` → target request
 *      to the resolved endpoint via `POST`, matching responses by JSON-RPC `id`
 *      from the SSE stream (or synchronous `200 application/json` POST fast-path).
 *   5. Always abort the request controller and cancel the SSE reader in `finally`.
 */
import type { ConnectorAuth, ExecResult, FetchImpl } from './call';

const DEFAULT_SSE_TIMEOUT_MS = 30_000;
const MAX_SSE_FRAME_BYTES = 4 * 1024 * 1024;
const MCP_LEGACY_PROTOCOL_VERSION = '2024-11-05';

export type PrepareMcpSseRequest = (opts: {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}) => {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  tls?: { cert: string; key: string; ca?: string };
};

export interface McpSseExchange {
  url: string;
  auth?: ConnectorAuth;
  headers?: Record<string, string> | null;
  secret?: string | null;
  method: string;
  params: Record<string, unknown>;
  fetchImpl: FetchImpl;
  now?: () => Date;
  signal?: AbortSignal;
  timeoutMs?: number;
  prepareRequest?: PrepareMcpSseRequest;
  parseRetryAfter?: (value: string | null | undefined, now?: number) => number | undefined;
  parseResponseBody?: (text: string) => unknown;
}

interface SseFrame {
  event: string;
  data: string;
}

function timeoutError(message: string): Error {
  const err = new Error(message);
  err.name = 'TimeoutError';
  return err;
}

function abortReasonError(signal: AbortSignal): Error {
  const reason = signal.reason as { name?: unknown; message?: unknown } | null | undefined;
  if (reason && typeof reason === 'object' && reason.name === 'TimeoutError') {
    const msg =
      typeof reason.message === 'string' && reason.message
        ? reason.message
        : 'MCP SSE request timed out';
    return timeoutError(msg);
  }
  if (reason instanceof Error) {
    return new Error(reason.message || 'MCP SSE request aborted');
  }
  return new Error('MCP SSE request aborted');
}

function sanitizeTransportError(err: unknown, secret: string | null | undefined): Error {
  if (err instanceof Error) {
    if (
      err.name === 'TimeoutError' ||
      err.message.startsWith('connector_egress_blocked:') ||
      err.message.startsWith('upstream_response_too_large:')
    ) {
      return err;
    }
    let msg = err.message.replace(/\?[^\s'"`]+/g, '?[redacted]');
    if (secret) {
      msg = msg.split(secret).join('[REDACTED]');
      const encoded = encodeURIComponent(secret);
      if (encoded) msg = msg.split(encoded).join('[REDACTED]');
    }
    const sanitized = new Error(msg);
    sanitized.name = err.name;
    return sanitized;
  }
  return new Error('MCP SSE transport error');
}

function resolveSameOriginEndpoint(endpointRaw: string, mcpUrl: string): URL {
  const trimmed = endpointRaw.trim();
  if (!trimmed) {
    throw new Error('connector_egress_blocked: sse_endpoint_origin_mismatch');
  }
  let initial: URL;
  let resolved: URL;
  try {
    initial = new URL(mcpUrl);
    resolved = new URL(trimmed, initial);
  } catch {
    throw new Error('connector_egress_blocked: sse_endpoint_origin_mismatch');
  }
  if (
    (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') ||
    resolved.origin !== initial.origin ||
    resolved.username !== '' ||
    resolved.password !== ''
  ) {
    throw new Error('connector_egress_blocked: sse_endpoint_origin_mismatch');
  }
  return resolved;
}

function extractEndpointFromFrame(frame: SseFrame): string | null {
  const trimmed = frame.data.trim();
  if (!trimmed) return null;
  if (frame.event === 'endpoint') return trimmed;
  // Compatibility: some servers omit `event: endpoint` and emit the endpoint URL/path as the first `data:` frame.
  if (frame.event === 'message' && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return trimmed;
  }
  return null;
}

function defaultParseBody(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function fetchWithAbort(
  fetchImpl: FetchImpl,
  url: string,
  init: Parameters<FetchImpl>[1],
  signal: AbortSignal,
): Promise<Awaited<ReturnType<FetchImpl>>> {
  if (signal.aborted) throw abortReasonError(signal);
  return await new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReasonError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    fetchImpl(url, { ...init, signal }).then(
      (res) => {
        signal.removeEventListener('abort', onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(signal.aborted ? abortReasonError(signal) : err);
      },
    );
  });
}

async function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>> {
  if (signal.aborted) throw abortReasonError(signal);
  return await new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReasonError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (res) => {
        signal.removeEventListener('abort', onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(signal.aborted ? abortReasonError(signal) : err);
      },
    );
  });
}

function createSseFrameReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
) {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let textBuf = '';
  let pendingCr = false;
  let eventType = '';
  let dataLines: string[] = [];
  let eventBytes = 0;
  let eof = false;
  const queuedFrames: SseFrame[] = [];

  const feedLine = (line: string): SseFrame | null => {
    if (line === '') {
      if (dataLines.length === 0 && eventType === '') return null;
      const frame: SseFrame = {
        event: eventType || 'message',
        data: dataLines.join('\n'),
      };
      eventType = '';
      dataLines = [];
      eventBytes = 0;
      return frame;
    }
    eventBytes += line.length + 1;
    if (eventBytes > MAX_SSE_FRAME_BYTES) {
      throw new Error(
        `upstream_response_too_large: MCP SSE frame exceeds ${MAX_SSE_FRAME_BYTES} bytes`,
      );
    }
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventType = value;
    else if (field === 'data') dataLines.push(value);
    return null;
  };

  const pushText = (chunkText: string) => {
    let text = chunkText;
    if (pendingCr) {
      pendingCr = false;
      if (text.startsWith('\n')) text = text.slice(1);
    }
    textBuf += text;
    let start = 0;
    for (let i = 0; i < textBuf.length; i++) {
      const code = textBuf.charCodeAt(i);
      if (code === 10 || code === 13) {
        const line = textBuf.slice(start, i);
        if (code === 13) {
          if (i + 1 < textBuf.length) {
            if (textBuf.charCodeAt(i + 1) === 10) i++;
          } else {
            pendingCr = true;
          }
        }
        start = i + 1;
        const frame = feedLine(line);
        if (frame) queuedFrames.push(frame);
      }
    }
    textBuf = textBuf.slice(start);
    if (textBuf.length + eventBytes > MAX_SSE_FRAME_BYTES) {
      throw new Error(
        `upstream_response_too_large: MCP SSE frame exceeds ${MAX_SSE_FRAME_BYTES} bytes`,
      );
    }
  };

  return async function nextFrame(): Promise<SseFrame | null> {
    while (queuedFrames.length === 0) {
      if (eof) return null;
      const { done, value } = await readChunkWithAbort(reader, signal);
      if (done) {
        eof = true;
        const tail = decoder.decode();
        if (tail) pushText(tail);
        if (textBuf.length > 0) {
          const frame = feedLine(textBuf);
          textBuf = '';
          if (frame) queuedFrames.push(frame);
        }
        break;
      }
      if (value && value.byteLength > 0) {
        if (textBuf.length + eventBytes + value.byteLength > MAX_SSE_FRAME_BYTES) {
          throw new Error(
            `upstream_response_too_large: MCP SSE frame exceeds ${MAX_SSE_FRAME_BYTES} bytes`,
          );
        }
        pushText(decoder.decode(value, { stream: true }));
      }
    }
    return queuedFrames.shift() ?? null;
  };
}

/**
 * Execute one MCP JSON-RPC exchange (`tools/list` or `tools/call`) over
 * MCP Legacy SSE (2024-11-05).
 */
export async function performMcpSseExchange(exchange: McpSseExchange): Promise<ExecResult> {
  const timeoutMs = exchange.timeoutMs ?? DEFAULT_SSE_TIMEOUT_MS;
  const controller = new AbortController();
  const parseBody = exchange.parseResponseBody ?? defaultParseBody;
  const prepare: PrepareMcpSseRequest =
    exchange.prepareRequest ?? ((opts) => opts);

  let onCallerAbort: (() => void) | null = null;
  if (exchange.signal) {
    if (exchange.signal.aborted) {
      controller.abort(exchange.signal.reason);
    } else {
      onCallerAbort = () => controller.abort(exchange.signal!.reason);
      exchange.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    controller.abort(timeoutError(`MCP SSE exchange timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  try {
    const getReq = prepare({
      url: exchange.url,
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
    });

    const sseRes = await fetchWithAbort(
      exchange.fetchImpl,
      getReq.url,
      {
        method: 'GET',
        headers: getReq.headers,
        tls: getReq.tls,
      },
      controller.signal,
    );

    if (!sseRes.ok) {
      const text = await sseRes.text().catch(() => '');
      const retryAfterSeconds = exchange.parseRetryAfter?.(sseRes.headers?.get('retry-after'));
      return {
        status: sseRes.status,
        ok: false,
        data: parseBody(text),
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
      };
    }

    if (!sseRes.body) {
      throw new Error('MCP SSE response has no readable body');
    }

    reader = sseRes.body.getReader();
    const nextFrame = createSseFrameReader(reader, controller.signal);

    // Wait for `event: endpoint` (or compatibility first data URL/path).
    let endpointRaw: string | null = null;
    for (;;) {
      const frame = await nextFrame();
      if (!frame) {
        throw new Error('MCP SSE stream closed before receiving endpoint event');
      }
      endpointRaw = extractEndpointFromFrame(frame);
      if (endpointRaw !== null) break;
    }

    const endpointUrl = resolveSameOriginEndpoint(endpointRaw, exchange.url);

    // Correlate JSON-RPC responses pushed over the SSE stream by id.
    const pending = new Map<
      string | number,
      { resolve: (value: unknown) => void; reject: (err: Error) => void }
    >();
    const buffered = new Map<string | number, unknown>();
    let streamError: Error | null = null;

    const failPending = (err: Error) => {
      streamError = err;
      for (const entry of pending.values()) {
        entry.reject(err);
      }
      pending.clear();
    };

    const pumpPromise = (async () => {
      try {
        for (;;) {
          const frame = await nextFrame();
          if (!frame) {
            failPending(new Error('MCP SSE stream closed before response arrived'));
            return;
          }
          if (frame.event !== 'message') continue;
          const trimmed = frame.data.trim();
          if (!trimmed) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            continue;
          }
          if (!parsed || typeof parsed !== 'object') continue;
          const id = (parsed as { id?: unknown }).id;
          if (typeof id !== 'string' && typeof id !== 'number') continue;
          const waiter = pending.get(id);
          if (waiter) {
            pending.delete(id);
            waiter.resolve(parsed);
          } else {
            buffered.set(id, parsed);
          }
        }
      } catch (err) {
        failPending(sanitizeTransportError(err, exchange.secret));
      }
    })();
    void pumpPromise;

    const waitForJsonRpcResponse = (id: string | number): Promise<unknown> => {
      if (buffered.has(id)) {
        const val = buffered.get(id);
        buffered.delete(id);
        return Promise.resolve(val);
      }
      if (streamError) return Promise.reject(streamError);
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
      });
    };

    const postJsonRpc = async (
      payload: Record<string, unknown>,
      expectedId?: string | number,
    ): Promise<
      | { kind: 'accepted' }
      | { kind: 'inline_json'; data: unknown }
      | { kind: 'http_error'; result: ExecResult }
    > => {
      const postReq = prepare({
        url: endpointUrl.href,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(payload),
      });

      const res = await fetchWithAbort(
        exchange.fetchImpl,
        postReq.url,
        {
          method: 'POST',
          headers: postReq.headers,
          body: postReq.body,
          tls: postReq.tls,
        },
        controller.signal,
      );

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const retryAfterSeconds = exchange.parseRetryAfter?.(res.headers?.get('retry-after'));
        return {
          kind: 'http_error',
          result: {
            status: res.status,
            ok: false,
            data: parseBody(text),
            ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
          },
        };
      }

      if (res.status === 202 || res.status === 204 || expectedId === undefined) {
        await res.body?.cancel().catch(() => {});
        return { kind: 'accepted' };
      }

      const contentType = (res.headers?.get('content-type') ?? '').toLowerCase();
      if (!contentType || contentType.includes('json')) {
        const text = await res.text().catch(() => '');
        if (text.trim()) {
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            if (
              parsed &&
              typeof parsed === 'object' &&
              parsed.id === expectedId &&
              ('result' in parsed || 'error' in parsed)
            ) {
              return { kind: 'inline_json', data: parsed };
            }
          } catch {
            /* not JSON, wait on SSE stream */
          }
        }
      } else {
        await res.body?.cancel().catch(() => {});
      }
      return { kind: 'accepted' };
    };

    // 1. initialize (id = 1)
    const initId = 1;
    const initWaiter = waitForJsonRpcResponse(initId);
    const initPost = await postJsonRpc(
      {
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: {
          protocolVersion: MCP_LEGACY_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'kortix', version: '1' },
        },
      },
      initId,
    );

    if (initPost.kind === 'http_error') {
      pending.delete(initId);
      void initWaiter.catch(() => {});
      return initPost.result;
    }

    let initData: unknown;
    if (initPost.kind === 'inline_json') {
      pending.delete(initId);
      void initWaiter.catch(() => {});
      initData = initPost.data;
    } else {
      initData = await initWaiter;
    }

    if (
      initData &&
      typeof initData === 'object' &&
      'error' in initData &&
      (initData as { error?: unknown }).error != null
    ) {
      return { status: 200, ok: true, data: initData };
    }

    // 2. notifications/initialized (notification, no id)
    try {
      await postJsonRpc({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      });
    } catch (err) {
      if (controller.signal.aborted) throw err;
    }

    // 3. Target request (`tools/list` or `tools/call`, id = 2)
    const targetId = 2;
    const targetWaiter = waitForJsonRpcResponse(targetId);
    const targetPost = await postJsonRpc(
      {
        jsonrpc: '2.0',
        id: targetId,
        method: exchange.method,
        params: exchange.params,
      },
      targetId,
    );

    if (targetPost.kind === 'http_error') {
      pending.delete(targetId);
      void targetWaiter.catch(() => {});
      return targetPost.result;
    }

    let targetData: unknown;
    if (targetPost.kind === 'inline_json') {
      pending.delete(targetId);
      void targetWaiter.catch(() => {});
      targetData = targetPost.data;
    } else {
      targetData = await targetWaiter;
    }

    return { status: 200, ok: true, data: targetData };
  } catch (err) {
    throw sanitizeTransportError(err, exchange.secret);
  } finally {
    clearTimeout(timer);
    if (exchange.signal && onCallerAbort) {
      exchange.signal.removeEventListener('abort', onCallerAbort);
    }
    controller.abort();
    await reader?.cancel().catch(() => {});
  }
}
