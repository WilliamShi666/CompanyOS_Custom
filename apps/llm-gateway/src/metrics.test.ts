import { describe, expect, test } from 'bun:test';

process.env.KORTIX_API_URL = process.env.KORTIX_API_URL ?? 'https://api.test.invalid';
process.env.GATEWAY_INTERNAL_TOKEN = process.env.GATEWAY_INTERNAL_TOKEN ?? 'test-internal-token';

const { createGatewayMetrics } = await import('./metrics');
const { buildServer } = await import('./server');
const { InflightBudget } = await import('@kortix/llm-gateway');

describe('gateway Prometheus /metrics', () => {
  test('renders bounded-cardinality Prometheus exposition format', () => {
    const metrics = createGatewayMetrics({
      getInflightUtilization: () => 0.42,
      getBreakerStates: () => [
        { provider: 'aicodewith', protocol: 'anthropic-messages', state: 'open' },
        { provider: 'aicodewith', protocol: 'openai-responses', state: 'closed' },
      ],
      getUpstreamConcurrency: () => ({
        entries: [{ provider: 'aicodewith', protocol: 'anthropic-messages', inFlight: 5, window: 16 }],
        shedCounts: { background_shed: 2, concurrency_limit: 1 },
      }),
    });

    metrics.recordRequest('messages', 200);
    metrics.recordRequest('unknown-unbounded-route', 502);
    metrics.observeTtft(0.3, true);
    metrics.recordStreamIncomplete('upstream_inactivity_timeout');
    metrics.recordStreamIncomplete('arbitrary-unbounded-reason');

    const text = metrics.render();
    expect(text).toContain('# TYPE gateway_requests_total counter');
    expect(text).toContain('gateway_requests_total{protocol="messages",status="200"} 1');
    expect(text).toContain('gateway_requests_total{protocol="other",status="502"} 1');
    expect(text).not.toContain('unknown-unbounded-route');

    expect(text).toContain('# TYPE gateway_ttft_seconds histogram');
    expect(text).toContain('gateway_ttft_seconds_bucket{streaming="true",le="0.5"} 1');
    expect(text).toContain('gateway_ttft_seconds_count{streaming="true"} 1');

    expect(text).toContain('# TYPE gateway_inflight_budget_utilization gauge');
    expect(text).toContain('gateway_inflight_budget_utilization 0.42');

    expect(text).toContain('# TYPE gateway_circuit_breaker_state gauge');
    expect(text).toContain('gateway_circuit_breaker_state{protocol="anthropic-messages",provider="aicodewith"} 2');
    expect(text).toContain('gateway_circuit_breaker_state{protocol="openai-responses",provider="aicodewith"} 0');

    expect(text).toContain('# TYPE gateway_stream_incomplete_total counter');
    expect(text).toContain('gateway_stream_incomplete_total{reason="upstream_inactivity_timeout"} 1');
    expect(text).toContain('gateway_stream_incomplete_total{reason="other"} 1');
    expect(text).not.toContain('arbitrary-unbounded-reason');

    expect(text).toContain('# TYPE gateway_upstream_concurrency_inflight gauge');
    expect(text).toContain('gateway_upstream_concurrency_inflight{protocol="anthropic-messages",provider="aicodewith"} 5');
    expect(text).toContain('# TYPE gateway_upstream_concurrency_window gauge');
    expect(text).toContain('gateway_upstream_concurrency_window{protocol="anthropic-messages",provider="aicodewith"} 16');
    expect(text).toContain('# TYPE gateway_upstream_concurrency_shed_total counter');
    expect(text).toContain('gateway_upstream_concurrency_shed_total{reason="background_shed"} 2');
    expect(text).toContain('gateway_upstream_concurrency_shed_total{reason="concurrency_limit"} 1');
  });

  test('GET /metrics exposes gateway metrics and tracks requests on the server', async () => {
    const inflight = new InflightBudget({ maxBytes: 10_000, perRequestMaxBytes: 10_000, amplification: 1 });
    const { app } = buildServer({ inflight });

    const unauthorizedRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(unauthorizedRes.status).toBe(401);

    const metricsRes = await app.request('/metrics');
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers.get('content-type')).toContain('text/plain; version=0.0.4');
    const body = await metricsRes.text();
    expect(body).toContain('gateway_requests_total{protocol="messages",status="401"} 1');
    expect(body).toContain('gateway_inflight_budget_utilization 0');
    expect(body).toContain('# TYPE gateway_ttft_seconds histogram');
    expect(body).toContain('# TYPE gateway_circuit_breaker_state gauge');
    expect(body).toContain('# TYPE gateway_stream_incomplete_total counter');
  });

  test('GET /metrics returns 404 when METRICS_ENABLED=false', async () => {
    const prev = process.env.METRICS_ENABLED;
    process.env.METRICS_ENABLED = 'false';
    try {
      const { app } = buildServer();
      const res = await app.request('/metrics');
      expect(res.status).toBe(404);
    } finally {
      if (prev === undefined) delete process.env.METRICS_ENABLED;
      else process.env.METRICS_ENABLED = prev;
    }
  });
});
