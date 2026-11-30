import { describe, expect, test } from 'bun:test';
import type { GatewayHooks, UpstreamDescriptor } from '../../domain';
import { respond } from '../chat-response';
import { CircuitBreakers, breakerKey } from '../circuit-breaker';
import { executeDirectDispatch } from '../direct-dispatch';
import { dispatch } from '../dispatch';
import {
  UpstreamConcurrencyGate,
  concurrencyKey,
  concurrencyKeyForDescriptor,
  isThrottleStatus,
} from '../upstream-concurrency';

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

describe('UpstreamConcurrencyGate', () => {
  test('AIMD ramp-up increments window by +1 after 10 consecutive 2xx successes, capped at maxWindow', () => {
    const gate = new UpstreamConcurrencyGate({
      initialWindow: 62,
      minWindow: 2,
      maxWindow: 64,
      rampSuccessThreshold: 10,
    });
    const key = concurrencyKey({
      provider: 'anthropic',
      protocol: 'anthropic-messages',
      credentialId: 'cred-1',
    });

    expect(gate.window(key)).toBe(62);
    for (let i = 0; i < 9; i += 1) {
      gate.onSuccess(key);
    }
    expect(gate.window(key)).toBe(62);

    gate.onSuccess(key);
    expect(gate.window(key)).toBe(63);

    for (let i = 0; i < 10; i += 1) {
      gate.onSuccess(key);
    }
    expect(gate.window(key)).toBe(64);

    // Capped at maxWindow=64 even after another 20 successes
    for (let i = 0; i < 20; i += 1) {
      gate.onSuccess(key);
    }
    expect(gate.window(key)).toBe(64);
  });

  test('onThrottle immediately halves window on 429/503 down to floor 2 and resets success streak', () => {
    const gate = new UpstreamConcurrencyGate({
      initialWindow: 16,
      minWindow: 2,
      maxWindow: 64,
      rampSuccessThreshold: 10,
    });
    const key = concurrencyKey({
      provider: 'aicodewith',
      protocol: 'openai-responses',
      credentialId: 'pool-1',
    });

    expect(isThrottleStatus(429)).toBe(true);
    expect(isThrottleStatus(503)).toBe(true);
    expect(isThrottleStatus(500)).toBe(false);
    expect(isThrottleStatus(200)).toBe(false);

    // Build a partial streak of 8 successes, then hit a throttle -> streak resets
    for (let i = 0; i < 8; i += 1) gate.onSuccess(key);
    expect(gate.successStreak(key)).toBe(8);

    expect(gate.onThrottle(key)).toBe(8);
    expect(gate.successStreak(key)).toBe(0);
    expect(gate.onThrottle(key)).toBe(4);
    expect(gate.onThrottle(key)).toBe(2);
    // Floor at minWindow = 2
    expect(gate.onThrottle(key)).toBe(2);

    // Must see full 10 consecutive successes again to ramp to 3
    for (let i = 0; i < 9; i += 1) gate.onSuccess(key);
    expect(gate.window(key)).toBe(2);
    gate.onSuccess(key);
    expect(gate.window(key)).toBe(3);
  });

  test('background shedding triggers at >= 0.85 utilization while interactive requests continue up to 1.0', () => {
    const gate = new UpstreamConcurrencyGate({ initialWindow: 20, minWindow: 2, maxWindow: 64 });
    const key = concurrencyKey({
      provider: 'openai',
      protocol: 'openai-responses',
      credentialId: 'cred-bg',
    });

    const leases: Array<() => void> = [];
    // Fill 17 / 20 = 0.85 utilization
    for (let i = 0; i < 17; i += 1) {
      const res = gate.tryAcquire(key, 'background');
      expect(res.acquired).toBe(true);
      if (res.acquired) leases.push(res.release);
    }

    expect(gate.inFlight(key)).toBe(17);
    expect(gate.canAdmit(key, 'background')).toBe(false);
    expect(gate.canAdmit(key, 'interactive')).toBe(true);

    // 18th background request must be shed
    const bgShed = gate.tryAcquire(key, 'background');
    expect(bgShed).toEqual({
      acquired: false,
      reason: 'background_shed',
      inFlight: 17,
      window: 20,
    });

    // Interactive requests continue up to 20 / 20 = 1.0
    for (let i = 17; i < 20; i += 1) {
      const res = gate.tryAcquire(key, 'interactive');
      expect(res.acquired).toBe(true);
      if (res.acquired) leases.push(res.release);
    }
    expect(gate.inFlight(key)).toBe(20);
    expect(gate.canAdmit(key, 'interactive')).toBe(false);

    // 21st interactive request hits concurrency_limit
    const full = gate.tryAcquire(key, 'interactive');
    expect(full).toEqual({
      acquired: false,
      reason: 'concurrency_limit',
      inFlight: 20,
      window: 20,
    });

    expect(gate.shedCounts()).toEqual({
      background_shed: 1,
      concurrency_limit: 1,
    });

    for (const release of leases) release();
    expect(gate.inFlight(key)).toBe(0);
  });

  test('release idempotency: double release never decrements twice or drops inFlight below 0', () => {
    const gate = new UpstreamConcurrencyGate({ initialWindow: 4 });
    const key = concurrencyKey({ provider: 'anthropic', protocol: 'anthropic-messages', credentialId: 'c1' });

    const first = gate.tryAcquire(key, 'interactive');
    const second = gate.tryAcquire(key, 'interactive');
    expect(first.acquired && second.acquired).toBe(true);
    expect(gate.inFlight(key)).toBe(2);

    if (first.acquired) {
      first.release();
      first.release();
      first.release();
    }
    expect(gate.inFlight(key)).toBe(1);

    if (second.acquired) {
      second.release();
      second.release();
    }
    expect(gate.inFlight(key)).toBe(0);
  });

  test('concurrencyKeyForDescriptor isolates protocols and never leaks raw apiKey', () => {
    const d1: UpstreamDescriptor = {
      provider: 'aicodewith',
      kind: 'anthropic',
      baseUrl: 'https://api.aicodewith.com/v1',
      apiKey: 'secret-raw-token-xyz',
      billingMode: 'credits',
      markup: 1,
    };
    const kAnthropic = concurrencyKeyForDescriptor(d1, 'anthropic-messages');
    const kResponses = concurrencyKeyForDescriptor(d1, 'openai-responses');

    expect(kAnthropic).not.toBe(kResponses);
    expect(kAnthropic).not.toContain('secret-raw-token-xyz');
    expect(kAnthropic.startsWith('aicodewith|anthropic-messages|')).toBe(true);
  });

  test('executeDirectDispatch integrates AIMD feedback, priority shedding, and release on stream/error', async () => {
    const gate = new UpstreamConcurrencyGate({ initialWindow: 2, minWindow: 2, maxWindow: 8 });
    const descriptor: UpstreamDescriptor = {
      provider: 'aicodewith',
      kind: 'anthropic',
      baseUrl: 'https://api.aicodewith.com/v1',
      apiKey: 'synthetic-key-direct',
      billingMode: 'credits',
      markup: 1,
      resolvedModel: 'claude-sonnet-4-6',
    };
    const concKey = concurrencyKeyForDescriptor(descriptor, 'anthropic-messages');

    // Hold 1 interactive slot via in-flight gate so utilization = 0.5 < 0.85, then hold 2nd -> 1.0
    const held1 = gate.tryAcquire(concKey, 'interactive');
    const held2 = gate.tryAcquire(concKey, 'interactive');
    expect(held1.acquired && held2.acquired).toBe(true);

    const settled: Array<{ upstreamStatus: number; publicFailure: unknown }> = [];
    const shedRes = await executeDirectDispatch({
      protocol: 'anthropic-messages',
      body: { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] },
      descriptor,
      requestedModel: 'claude-sonnet-4-6',
      routedModel: 'claude-sonnet-4-6',
      requestId: 'req_shed',
      upstreamConcurrency: gate,
      priority: 'background',
      breakers: new CircuitBreakers(),
      logger: silentLogger,
      fetchImpl: async () => {
        throw new Error('fetch should not run when shed');
      },
      settle: async (_u, _e, _o, meta) => {
        settled.push({ upstreamStatus: meta.upstreamStatus, publicFailure: meta.publicFailure });
      },
    });
    expect(shedRes.status).toBe(429);
    expect(settled[0]?.publicFailure).toMatchObject({ code: 'concurrency_limit' });

    if (held1.acquired) held1.release();
    if (held2.acquired) held2.release();
    expect(gate.inFlight(concKey)).toBe(0);

    // 429 triggers onThrottle and releases slot
    const throttled = await executeDirectDispatch({
      protocol: 'anthropic-messages',
      body: { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] },
      descriptor,
      requestedModel: 'claude-sonnet-4-6',
      routedModel: 'claude-sonnet-4-6',
      requestId: 'req_429',
      upstreamConcurrency: gate,
      breakers: new CircuitBreakers(),
      logger: silentLogger,
      fetchImpl: async () => new Response('{"error":"rate limit"}', { status: 429 }),
      settle: async () => {},
    });
    expect(throttled.status).toBe(429);
    expect(gate.inFlight(concKey)).toBe(0);
    expect(gate.window(concKey)).toBe(2);
  });

  test('dispatch + respond keeps inFlight=1 while streaming response body is open and drops to 0 only on completion or cancel', async () => {
    const gate = new UpstreamConcurrencyGate({ initialWindow: 2, minWindow: 1, maxWindow: 4 });
    const descriptor: UpstreamDescriptor = {
      provider: 'mock-stream',
      kind: 'openai-compat',
      baseUrl: 'https://mock-stream.test/v1',
      apiKey: 'synthetic-key-stream',
      billingMode: 'none',
      markup: 0,
      resolvedModel: 'gpt-test',
    };
    const concKey = concurrencyKeyForDescriptor(descriptor, 'openai-chat');
    const stubHooks = {
      authenticate: async () => null,
      authorize: async () => ({ ok: false, status: 401, errorCode: 'unauthorized', message: 'no' }),
      resolveRoute: async () => null,
      resolveUpstream: async () => [],
      assertBillingActive: async () => {},
      assertBudget: async () => {},
      recordUsage: async () => {},
      recordTrace: async () => {},
      listModels: async () => ({}),
    } as unknown as GatewayHooks;
    const stubEmit = Object.assign(() => {}, {
      mark: () => {},
      admitSteps: () => {},
    });

    // 1. Stream completion case
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const upstreamBody1 = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    const outcome1 = await dispatch(
      { model: 'gpt-test', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      { model: 'gpt-test', candidates: [descriptor] },
      {
        requestId: 'req_stream_complete',
        logger: silentLogger,
        upstreamConcurrency: gate,
        breakers: new CircuitBreakers(),
        protocol: 'openai-chat',
        resolveCandidates: async () => [],
        fetchImpl: async () =>
          new Response(upstreamBody1, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
      },
    );

    // Must STILL hold the concurrency lease on HTTP headers before respond() consumes the body
    expect(gate.inFlight(concKey)).toBe(1);

    const res1 = await respond({
      runtime: { hooks: stubHooks, logger: silentLogger },
      req: { authorization: 'Bearer t', rawBody: '{}' },
      id: 'req_stream_complete',
      emit: stubEmit,
      principal: { userId: 'u', accountId: 'a' },
      requestedModel: 'gpt-test',
      routedModel: 'gpt-test',
      routeModel: 'gpt-test',
      streaming: true,
      promptTokenEstimate: 0,
      cachedTokenEstimate: 0,
      streamRedispatchBody: null,
      resolvedCandidates: [descriptor],
      sentRequestBytes: 2,
      outcome: outcome1,
    });

    expect(res1.status).toBe(200);
    expect(gate.inFlight(concKey)).toBe(1);

    const reader1 = res1.body!.getReader();
    streamController.enqueue(
      new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'),
    );
    const chunk1 = await reader1.read();
    expect(chunk1.done).toBe(false);
    expect(gate.inFlight(concKey)).toBe(1);

    streamController.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
    streamController.close();
    while (!(await reader1.read()).done) {
      // drain remaining chunks until EOF
    }
    expect(gate.inFlight(concKey)).toBe(0);

    // 2. Client cancel case
    let cancelController!: ReadableStreamDefaultController<Uint8Array>;
    const upstreamBody2 = new ReadableStream<Uint8Array>({
      start(controller) {
        cancelController = controller;
      },
    });
    const outcome2 = await dispatch(
      { model: 'gpt-test', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      { model: 'gpt-test', candidates: [descriptor] },
      {
        requestId: 'req_stream_cancel',
        logger: silentLogger,
        upstreamConcurrency: gate,
        breakers: new CircuitBreakers(),
        protocol: 'openai-chat',
        resolveCandidates: async () => [],
        fetchImpl: async () =>
          new Response(upstreamBody2, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
      },
    );
    expect(gate.inFlight(concKey)).toBe(1);

    const res2 = await respond({
      runtime: { hooks: stubHooks, logger: silentLogger },
      req: { authorization: 'Bearer t', rawBody: '{}' },
      id: 'req_stream_cancel',
      emit: stubEmit,
      principal: { userId: 'u', accountId: 'a' },
      requestedModel: 'gpt-test',
      routedModel: 'gpt-test',
      routeModel: 'gpt-test',
      streaming: true,
      promptTokenEstimate: 0,
      cachedTokenEstimate: 0,
      streamRedispatchBody: null,
      resolvedCandidates: [descriptor],
      sentRequestBytes: 2,
      outcome: outcome2,
      heartbeatMs: 25,
    });
    const reader2 = res2.body!.getReader();
    cancelController.enqueue(
      new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'),
    );
    await reader2.read();
    expect(gate.inFlight(concKey)).toBe(1);

    await reader2.cancel('client stopped');
    expect(gate.inFlight(concKey)).toBe(0);
  });
});

describe('Cross-replica CircuitBreaker hints', () => {
  test('setBreakerHintPublisher emits on local open and applyExternalBreakerHint opens peer without re-publishing', () => {
    let nowMs = 1_000_000;
    const replicaA = new CircuitBreakers({
      consecutiveFailures: 2,
      cooldownMs: 30_000,
      maxCooldownMs: 300_000,
      now: () => nowMs,
    });
    const replicaB = new CircuitBreakers({
      consecutiveFailures: 2,
      cooldownMs: 30_000,
      maxCooldownMs: 300_000,
      now: () => nowMs,
    });

    const publishedFromA: Array<{ key: string; openUntilMs: number }> = [];
    const publishedFromB: Array<{ key: string; openUntilMs: number }> = [];

    replicaA.setBreakerHintPublisher((key, openUntilMs) => {
      publishedFromA.push({ key, openUntilMs });
      replicaB.applyExternalBreakerHint(key, openUntilMs);
    });
    replicaB.setBreakerHintPublisher((key, openUntilMs) => {
      publishedFromB.push({ key, openUntilMs });
    });

    const descriptor: UpstreamDescriptor = {
      provider: 'aicodewith',
      kind: 'anthropic',
      baseUrl: 'https://api.aicodewith.com/v1',
      apiKey: 'acw-key',
      billingMode: 'credits',
      markup: 1,
      resolvedModel: 'claude-sonnet-4-6',
    };
    const key = breakerKey(descriptor, 'claude-sonnet-4-6', 'anthropic-messages');

    // Replica A fails twice -> opens and broadcasts hint to Replica B
    replicaA.failure(key, {
      provider: 'aicodewith',
      model: 'claude-sonnet-4-6',
      protocol: 'anthropic-messages',
      reason: '503',
      publicListing: true,
    });
    expect(publishedFromA).toHaveLength(0);

    replicaA.failure(key, {
      provider: 'aicodewith',
      model: 'claude-sonnet-4-6',
      protocol: 'anthropic-messages',
      reason: '503',
      publicListing: true,
    });

    expect(replicaA.state(key)).toBe('open');
    expect(publishedFromA).toEqual([{ key, openUntilMs: 1_030_000 }]);

    // Replica B is now open too, and did NOT re-publish (no broadcast storm)
    expect(replicaB.state(key)).toBe('open');
    expect(replicaB.allow(key)).toBe(false);
    expect(publishedFromB).toHaveLength(0);

    // After cooldown expires, Replica B transitions to half_open and allows one probe
    nowMs += 30_000;
    expect(replicaB.allow(key)).toBe(true);
    expect(replicaB.state(key)).toBe('half_open');
    replicaB.success(key, nowMs);
    expect(replicaB.state(key)).toBe('closed');
  });
});
