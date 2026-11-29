/**
 * Bounded OTLP/JSON span batcher.
 *
 * Buffers up to `maxQueueSize` (default 2,048) spans in a ring buffer, dropping
 * the oldest span on overflow so telemetry never blocks or OOMs the caller.
 * Flushes when `maxBatchSize` (default 100) spans accumulate or every
 * `flushIntervalMs` (default 2,000 ms), bounded by `AbortSignal.timeout(3_000)`.
 */

export interface OtlpAttributeValue {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
}

export interface OtlpAttribute {
  key: string;
  value: OtlpAttributeValue;
}

export interface OtlpSpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  status: { code: number; message?: string };
}

export type OtlpFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface BoundedOtlpBatcherOptions<TSpan = OtlpSpanRecord> {
  /** Maximum buffered spans before dropping the oldest entry (default: 2048). */
  maxQueueSize?: number;
  /** Span count threshold that triggers an immediate flush (default: 100). */
  maxBatchSize?: number;
  /** Interval in ms between periodic flushes while spans are buffered (default: 2000). */
  flushIntervalMs?: number;
  /** HTTP request timeout in ms per flush (default: 3000). */
  timeoutMs?: number;
  /** Target OTLP/HTTP traces endpoint, or resolver returning null when unconfigured. */
  endpoint: string | (() => string | null);
  /** Additional HTTP headers, or resolver evaluated per flush. */
  headers?: Record<string, string> | (() => Record<string, string>);
  /** Resource attributes attached to each exported batch. */
  resourceAttributes?: OtlpAttribute[] | (() => OtlpAttribute[]);
  /** Instrumentation scope name (default: 'kortix'). */
  scopeName?: string;
  /** Optional fetch override (defaults to `globalThis.fetch` at flush time). */
  fetchImpl?: OtlpFetch;
  /** Optional error reporter for non-fatal export failures. */
  onError?: (error: unknown) => void;
  /** Optional hook invoked with dropped count when overflow occurs. */
  onDrop?: (droppedTotal: number) => void;
}

export const DEFAULT_OTLP_MAX_QUEUE_SIZE = 2048;
export const DEFAULT_OTLP_MAX_BATCH_SIZE = 100;
export const DEFAULT_OTLP_FLUSH_INTERVAL_MS = 2000;
export const DEFAULT_OTLP_TIMEOUT_MS = 3000;

export class BoundedOtlpBatcher<TSpan = OtlpSpanRecord> {
  private readonly maxQueueSize: number;
  private readonly maxBatchSize: number;
  private readonly flushIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly getEndpoint: () => string | null;
  private readonly getHeaders: () => Record<string, string>;
  private readonly getResourceAttributes: () => OtlpAttribute[];
  private readonly scopeName: string;
  private readonly fetchImpl?: OtlpFetch;
  private readonly onError: (error: unknown) => void;
  private readonly onDrop?: (droppedTotal: number) => void;

  private readonly queue: TSpan[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;
  private droppedCount = 0;
  private closed = false;

  constructor(options: BoundedOtlpBatcherOptions<TSpan>) {
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? DEFAULT_OTLP_MAX_QUEUE_SIZE);
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_OTLP_MAX_BATCH_SIZE);
    this.flushIntervalMs = Math.max(10, options.flushIntervalMs ?? DEFAULT_OTLP_FLUSH_INTERVAL_MS);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_OTLP_TIMEOUT_MS);
    this.getEndpoint =
      typeof options.endpoint === 'function' ? options.endpoint : () => options.endpoint as string;
    const headersOpt = options.headers;
    this.getHeaders =
      typeof headersOpt === 'function' ? headersOpt : () => headersOpt ?? {};
    const resourceOpt = options.resourceAttributes;
    this.getResourceAttributes =
      typeof resourceOpt === 'function' ? resourceOpt : () => resourceOpt ?? [];
    this.scopeName = options.scopeName ?? 'kortix';
    this.fetchImpl = options.fetchImpl;
    this.onError =
      options.onError ??
      ((error) => {
        console.warn('[otel] batch export failed:', error instanceof Error ? error.message : error);
      });
    this.onDrop = options.onDrop;
  }

  /** Number of spans currently buffered. */
  size(): number {
    return this.queue.length;
  }

  /** Total spans dropped due to queue overflow. */
  dropped(): number {
    return this.droppedCount;
  }

  /** Non-blocking enqueue; drops the oldest span if at capacity. */
  enqueue(span: TSpan): void {
    if (this.closed) return;
    if (this.queue.length >= this.maxQueueSize) {
      this.queue.shift();
      this.droppedCount += 1;
      this.onDrop?.(this.droppedCount);
    }
    this.queue.push(span);
    this.ensureTimer();
    if (this.queue.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  /** Drain all currently buffered spans in chunks of `maxBatchSize`. */
  flush(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    if (this.queue.length === 0) {
      this.clearTimer();
      return Promise.resolve();
    }
    this.inFlight = this.drain().finally(() => {
      this.inFlight = null;
      if (this.queue.length === 0) this.clearTimer();
    });
    return this.inFlight;
  }

  /** Stop periodic flushing and drain any remaining buffered spans. */
  async shutdown(): Promise<void> {
    this.closed = true;
    this.clearTimer();
    await this.flush();
  }

  private ensureTimer(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    // Never keep the event loop alive solely for telemetry flushing.
    (this.timer as { unref?: () => void }).unref?.();
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.maxBatchSize);
      await this.sendBatch(batch);
    }
  }

  private async sendBatch(spans: TSpan[]): Promise<void> {
    const endpoint = this.getEndpoint();
    if (!endpoint || spans.length === 0) return;

    const body = {
      resourceSpans: [
        {
          resource: {
            attributes: this.getResourceAttributes(),
          },
          scopeSpans: [
            {
              scope: { name: this.scopeName },
              spans,
            },
          ],
        },
      ],
    };

    const doFetch: OtlpFetch = this.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    try {
      const response = await doFetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.getHeaders(),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        this.onError(new Error(`OTLP export returned HTTP ${response.status}`));
      }
    } catch (error) {
      this.onError(error);
    }
  }
}
