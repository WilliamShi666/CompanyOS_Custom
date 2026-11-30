import { afterEach, describe, expect, test } from 'bun:test';
import { setBreakerHintPublisher, upstreamBreakers } from '@kortix/llm-gateway';

process.env.KORTIX_API_URL = process.env.KORTIX_API_URL ?? 'https://api.test.invalid';
process.env.GATEWAY_INTERNAL_TOKEN = process.env.GATEWAY_INTERNAL_TOKEN ?? 'test-internal-token';

const { buildServer } = await import('./server');

const TOKEN = 'gateway-sync-test-token-1234567890';
const EDGE_KEY = 'edge-secret-key-1234567890';

describe('standalone gateway cross-replica breaker hint sync', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setBreakerHintPublisher(null);
  });

  test('replica A publishes breaker open to API internal endpoint and replica B receives via POST /internal/breaker-hint without re-broadcast loop', async () => {
    const publishedToApi: Array<{ url: string; auth: string | null; edge: string | null; body: { key: string; open_until_ms: number } }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/internal/gateway/breaker-hint')) {
        const headers = new Headers(init?.headers);
        publishedToApi.push({
          url,
          auth: headers.get('authorization'),
          edge: headers.get('x-kortix-internal-edge-key'),
          body: JSON.parse(String(init?.body)) as { key: string; open_until_ms: number },
        });
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const replicaA = buildServer({
      apiUrl: 'https://api-a.test',
      apiToken: TOKEN,
      internalEdgeKey: EDGE_KEY,
      breakerSyncIntervalMs: 0,
    });

    const key = `sync-test-a|openai-chat|https://up.test/v1|m|${Date.now()}`;
    try {
      for (let i = 0; i < 5; i++) {
        upstreamBreakers.failure(key, {
          provider: 'sync-test-a',
          model: 'm',
          protocol: 'openai-chat',
          reason: '503',
          publicListing: true,
        });
      }
      await new Promise((r) => setTimeout(r, 20));

      expect(upstreamBreakers.state(key)).toBe('open');
      expect(publishedToApi).toHaveLength(1);
      expect(publishedToApi[0]).toMatchObject({
        url: 'https://api-a.test/internal/gateway/breaker-hint',
        auth: `Bearer ${TOKEN}`,
        edge: EDGE_KEY,
        body: { key },
      });
      expect(publishedToApi[0]!.body.open_until_ms).toBeGreaterThan(Date.now());
    } finally {
      replicaA.shutdown();
      upstreamBreakers.success(key, Date.now() + 60_000);
    }

    // Now test replica B receiving the hint via POST /internal/breaker-hint and NOT re-publishing
    const replicaBPublished: Array<{ key: string; open_until_ms: number }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/internal/gateway/breaker-hint')) {
        replicaBPublished.push(JSON.parse(String(init?.body)) as { key: string; open_until_ms: number });
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const replicaB = buildServer({
      apiUrl: 'https://api-b.test',
      apiToken: TOKEN,
      internalEdgeKey: EDGE_KEY,
      breakerSyncIntervalMs: 0,
    });

    const peerKey = `sync-test-b|openai-chat|https://up.test/v1|m|${Date.now()}`;
    const openUntilMs = Date.now() + 30_000;
    try {
      // Missing edge key -> 404
      expect(
        (
          await replicaB.app.request('/internal/breaker-hint', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
            body: JSON.stringify({ key: peerKey, open_until_ms: openUntilMs }),
          })
        ).status,
      ).toBe(404);

      // Missing/bad bearer -> 401
      expect(
        (
          await replicaB.app.request('/internal/breaker-hint', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: 'Bearer wrong-token',
              'x-kortix-internal-edge-key': EDGE_KEY,
            },
            body: JSON.stringify({ key: peerKey, open_until_ms: openUntilMs }),
          })
        ).status,
      ).toBe(401);

      // Valid request applies external hint without re-publishing
      const okRes = await replicaB.app.request('/internal/breaker-hint', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${TOKEN}`,
          'x-kortix-internal-edge-key': EDGE_KEY,
        },
        body: JSON.stringify({ key: peerKey, open_until_ms: openUntilMs }),
      });
      expect(okRes.status).toBe(200);
      expect(upstreamBreakers.state(peerKey)).toBe('open');
      expect(upstreamBreakers.allow(peerKey)).toBe(false);
      await new Promise((r) => setTimeout(r, 20));
      expect(replicaBPublished).toHaveLength(0);
    } finally {
      replicaB.shutdown();
      upstreamBreakers.success(peerKey, Date.now() + 60_000);
    }
  });

  test('background poller pulls GET /internal/gateway/breaker-hints, applies without re-publishing, swallows errors, and stops on shutdown', async () => {
    const polledKey = `polled-breaker|openai-chat|https://up.test/v1|m|${Date.now()}`;
    const openUntilMs = Date.now() + 30_000;
    let getCalls = 0;
    let postCalls = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/internal/gateway/breaker-hints')) {
        getCalls += 1;
        return Response.json({ hints: [{ key: polledKey, open_until_ms: openUntilMs }] });
      }
      if (url.endsWith('/internal/gateway/breaker-hint')) {
        postCalls += 1;
        throw new Error('network error must be swallowed');
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const srv = buildServer({
      apiUrl: 'https://api-poll.test',
      apiToken: TOKEN,
      breakerSyncIntervalMs: 15,
    });

    try {
      await new Promise((r) => setTimeout(r, 60));
      expect(getCalls).toBeGreaterThanOrEqual(1);
      expect(upstreamBreakers.state(polledKey)).toBe('open');
      expect(postCalls).toBe(0);

      // Trigger a local open while POST throws -> never throws synchronously or unhandled
      const localErrKey = `swallow-err|openai-chat|https://up.test/v1|m|${Date.now()}`;
      for (let i = 0; i < 5; i++) {
        upstreamBreakers.failure(localErrKey, {
          provider: 'swallow-err',
          model: 'm',
          protocol: 'openai-chat',
          reason: '503',
          publicListing: true,
        });
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(postCalls).toBe(1);
      upstreamBreakers.success(localErrKey, Date.now() + 60_000);
    } finally {
      srv.shutdown();
      upstreamBreakers.success(polledKey, Date.now() + 60_000);
    }

    const countAtShutdown = getCalls;
    await new Promise((r) => setTimeout(r, 40));
    expect(getCalls).toBe(countAtShutdown);
  });
});
