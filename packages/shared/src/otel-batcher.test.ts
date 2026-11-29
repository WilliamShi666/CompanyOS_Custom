import { describe, expect, test } from 'bun:test';
import {
  BoundedOtlpBatcher,
  DEFAULT_OTLP_MAX_QUEUE_SIZE,
  type OtlpSpanRecord,
} from './otel-batcher';

function makeSpan(id: number): OtlpSpanRecord {
  return {
    traceId: 'a'.repeat(32),
    spanId: id.toString(16).padStart(16, '0'),
    name: `span-${id}`,
    kind: 1,
    startTimeUnixNano: '1000000000',
    endTimeUnixNano: '2000000000',
    attributes: [{ key: 'seq', value: { intValue: String(id) } }],
    status: { code: 1 },
  };
}

describe('BoundedOtlpBatcher', () => {
  test('drops oldest spans when ring buffer exceeds maxQueueSize (2048)', async () => {
    const sent: OtlpSpanRecord[][] = [];
    const batcher = new BoundedOtlpBatcher({
      endpoint: 'https://otel.example.test/v1/traces',
      maxBatchSize: 5000, // disable batch-size auto-flush so we test pure ring overflow
      flushIntervalMs: 60_000,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpanRecord[] }> }>;
        };
        sent.push(body.resourceSpans[0]!.scopeSpans[0]!.spans);
        return new Response('', { status: 204 });
      },
    });

    const total = DEFAULT_OTLP_MAX_QUEUE_SIZE + 10;
    for (let i = 0; i < total; i++) {
      batcher.enqueue(makeSpan(i));
    }

    expect(batcher.size()).toBe(DEFAULT_OTLP_MAX_QUEUE_SIZE);
    expect(batcher.dropped()).toBe(10);

    await batcher.shutdown();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(DEFAULT_OTLP_MAX_QUEUE_SIZE);
    expect(sent[0]![0]!.name).toBe('span-10');
    expect(sent[0]![sent[0]!.length - 1]!.name).toBe(`span-${total - 1}`);
  });

  test('auto-flushes when buffered spans reach maxBatchSize (100)', async () => {
    const batches: number[] = [];
    const batcher = new BoundedOtlpBatcher({
      endpoint: 'https://otel.example.test/v1/traces',
      flushIntervalMs: 60_000,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpanRecord[] }> }>;
        };
        batches.push(body.resourceSpans[0]!.scopeSpans[0]!.spans.length);
        return new Response('', { status: 204 });
      },
    });

    for (let i = 0; i < 100; i++) {
      batcher.enqueue(makeSpan(i));
    }
    // Wait for the triggered async flush to settle.
    await batcher.flush();

    expect(batches).toEqual([100]);
    expect(batcher.size()).toBe(0);
    await batcher.shutdown();
  });

  test('flushes periodically on flushIntervalMs timer', async () => {
    const batches: number[] = [];
    const batcher = new BoundedOtlpBatcher({
      endpoint: 'https://otel.example.test/v1/traces',
      maxBatchSize: 100,
      flushIntervalMs: 25,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpanRecord[] }> }>;
        };
        batches.push(body.resourceSpans[0]!.scopeSpans[0]!.spans.length);
        return new Response('', { status: 204 });
      },
    });

    batcher.enqueue(makeSpan(1));
    batcher.enqueue(makeSpan(2));
    await Bun.sleep(60);

    expect(batches).toEqual([2]);
    expect(batcher.size()).toBe(0);
    await batcher.shutdown();
  });

  test('passes AbortSignal timeout and does not throw on fetch errors or HTTP 5xx', async () => {
    const errors: unknown[] = [];
    let observedSignal: AbortSignal | undefined;

    const failingBatcher = new BoundedOtlpBatcher({
      endpoint: 'https://otel.example.test/v1/traces',
      timeoutMs: 3000,
      flushIntervalMs: 60_000,
      onError: (err) => errors.push(err),
      fetchImpl: async (_url, init) => {
        observedSignal = init?.signal ?? undefined;
        throw new Error('network down');
      },
    });

    failingBatcher.enqueue(makeSpan(1));
    await failingBatcher.shutdown();

    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toContain('network down');

    const httpErrorBatcher = new BoundedOtlpBatcher({
      endpoint: 'https://otel.example.test/v1/traces',
      flushIntervalMs: 60_000,
      onError: (err) => errors.push(err),
      fetchImpl: async () => new Response('bad gateway', { status: 502 }),
    });

    httpErrorBatcher.enqueue(makeSpan(2));
    await httpErrorBatcher.shutdown();
    expect(errors).toHaveLength(2);
    expect((errors[1] as Error).message).toContain('502');
  });
});
