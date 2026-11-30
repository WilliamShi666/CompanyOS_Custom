// Dependency-free Prometheus exposition for the standalone LLM gateway.
// Mirrors apps/api/src/lib/metrics.ts with strictly bounded label cardinality
// (never emits model IDs, account IDs, session IDs, or request IDs as labels).

const TTFT_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

const KNOWN_PROTOCOLS = new Set([
  'chat',
  'messages',
  'responses',
  'images:generations',
  'images:edits',
  'audio',
  'claude-code',
]);

const KNOWN_BREAKER_PROTOCOLS = new Set([
  'openai-chat',
  'anthropic-messages',
  'openai-responses',
  'default',
]);

const KNOWN_CONCURRENCY_PROTOCOLS = new Set([
  'openai-chat',
  'anthropic-messages',
  'openai-responses',
  'openai-compat',
  'anthropic',
  'bedrock',
  'custom',
  'default',
]);

const KNOWN_SHED_REASONS = new Set(['background_shed', 'concurrency_limit']);

const KNOWN_INCOMPLETE_REASONS = new Set([
  'upstream_incomplete_stream',
  'upstream_inactivity_timeout',
  'upstream_stream_error',
  'client_aborted',
]);

const MAX_BREAKER_SERIES = 64;
const MAX_REQUEST_STATUS_LENGTH = 3;

type Labels = Record<string, string>;

function escapeLabel(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function seriesKey(labels: Labels): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}="${escapeLabel(labels[k] ?? '')}"`)
    .join(',');
}

export class Counter {
  private values = new Map<string, { labels: Labels; value: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  inc(labels: Labels, by = 1): void {
    const key = seriesKey(labels);
    const cur = this.values.get(key);
    if (cur) cur.value += by;
    else this.values.set(key, { labels, value: by });
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const { labels, value } of this.values.values()) {
      const lbl = seriesKey(labels);
      lines.push(lbl ? `${this.name}{${lbl}} ${value}` : `${this.name} ${value}`);
    }
    return lines.join('\n');
  }
}

export class Gauge {
  private values = new Map<string, { labels: Labels; value: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  set(value: number, labels: Labels = {}): void {
    this.values.set(seriesKey(labels), { labels, value });
  }
  clear(): void {
    this.values.clear();
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    for (const { labels, value } of this.values.values()) {
      const lbl = seriesKey(labels);
      lines.push(lbl ? `${this.name}{${lbl}} ${value}` : `${this.name} ${value}`);
    }
    return lines.join('\n');
  }
}

export class Histogram {
  private series = new Map<
    string,
    { labels: Labels; counts: number[]; sum: number; count: number }
  >();
  constructor(
    readonly name: string,
    readonly help: string,
    readonly buckets: number[] = TTFT_BUCKETS,
  ) {}
  observe(value: number, labels: Labels): void {
    if (!Number.isFinite(value) || value < 0) return;
    const key = seriesKey(labels);
    let s = this.series.get(key);
    if (!s) {
      s = { labels, counts: new Array(this.buckets.length).fill(0), sum: 0, count: 0 };
      this.series.set(key, s);
    }
    s.sum += value;
    s.count += 1;
    for (let i = 0; i < this.buckets.length; i++) {
      if (value <= this.buckets[i]!) s.counts[i]! += 1;
    }
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const s of this.series.values()) {
      const base = seriesKey(s.labels);
      for (let i = 0; i < this.buckets.length; i++) {
        const le = `le="${this.buckets[i]}"`;
        lines.push(`${this.name}_bucket{${base ? base + ',' : ''}${le}} ${s.counts[i]}`);
      }
      lines.push(`${this.name}_bucket{${base ? base + ',' : ''}le="+Inf"} ${s.count}`);
      lines.push(base ? `${this.name}_sum{${base}} ${s.sum}` : `${this.name}_sum ${s.sum}`);
      lines.push(base ? `${this.name}_count{${base}} ${s.count}` : `${this.name}_count ${s.count}`);
    }
    return lines.join('\n');
  }
}

export function metricsEnabled(): boolean {
  return process.env.METRICS_ENABLED !== 'false';
}

export type BreakerStateInput = {
  provider: string;
  protocol: string;
  state: 'closed' | 'half_open' | 'open';
};

export type UpstreamConcurrencyEntryInput = {
  provider: string;
  protocol: string;
  inFlight: number;
  window: number;
};

export type UpstreamConcurrencySnapshotInput = {
  entries: UpstreamConcurrencyEntryInput[];
  shedCounts: {
    background_shed: number;
    concurrency_limit: number;
  };
};

export interface GatewayMetricsDeps {
  getInflightUtilization?: () => number;
  getBreakerStates?: () => BreakerStateInput[];
  getUpstreamConcurrency?: () => UpstreamConcurrencySnapshotInput;
}

function normalizeProtocol(protocol: string | undefined): string {
  return protocol && KNOWN_PROTOCOLS.has(protocol) ? protocol : 'other';
}

function normalizeStatus(status: number): string {
  if (!Number.isInteger(status) || status < 100 || status > 599) return 'unknown';
  return String(status).slice(0, MAX_REQUEST_STATUS_LENGTH);
}

function normalizeIncompleteReason(reason: string | undefined): string {
  return reason && KNOWN_INCOMPLETE_REASONS.has(reason) ? reason : 'other';
}

function sanitizeProvider(provider: string): string {
  const normalized = provider.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return normalized ? normalized.slice(0, 32) : 'unknown';
}

function breakerStateValue(state: BreakerStateInput['state']): number {
  if (state === 'open') return 2;
  if (state === 'half_open') return 1;
  return 0;
}

export function createGatewayMetrics(deps: GatewayMetricsDeps = {}) {
  const requestsTotal = new Counter(
    'gateway_requests_total',
    'Total HTTP inference requests by protocol and status code.',
  );
  const ttftSeconds = new Histogram(
    'gateway_ttft_seconds',
    'Time to upstream first response in seconds.',
    TTFT_BUCKETS,
  );
  const inflightUtilization = new Gauge(
    'gateway_inflight_budget_utilization',
    'In-flight memory budget utilization ratio (0 to 1).',
  );
  const circuitBreakerState = new Gauge(
    'gateway_circuit_breaker_state',
    'Circuit breaker state by provider and protocol (0=closed, 1=half_open, 2=open).',
  );
  const streamIncompleteTotal = new Counter(
    'gateway_stream_incomplete_total',
    'Total incomplete or prematurely terminated streams by reason.',
  );
  const upstreamConcurrencyInflight = new Gauge(
    'gateway_upstream_concurrency_inflight',
    'Current in-flight upstream requests by provider and protocol.',
  );
  const upstreamConcurrencyWindow = new Gauge(
    'gateway_upstream_concurrency_window',
    'Current AIMD upstream concurrency window by provider and protocol.',
  );
  const upstreamConcurrencyShedTotal = new Counter(
    'gateway_upstream_concurrency_shed_total',
    'Total upstream requests shed by the concurrency gate by reason.',
  );

  const syncedShedCounts = { background_shed: 0, concurrency_limit: 0 };

  inflightUtilization.set(0);

  return {
    recordRequest(protocol: string | undefined, status: number): void {
      if (!metricsEnabled()) return;
      requestsTotal.inc({
        protocol: normalizeProtocol(protocol),
        status: normalizeStatus(status),
      });
    },
    observeTtft(seconds: number, streaming: boolean): void {
      if (!metricsEnabled()) return;
      ttftSeconds.observe(seconds, { streaming: streaming ? 'true' : 'false' });
    },
    recordStreamIncomplete(reason: string | undefined): void {
      if (!metricsEnabled()) return;
      streamIncompleteTotal.inc({ reason: normalizeIncompleteReason(reason) });
    },
    recordUpstreamShed(reason: string | undefined): void {
      if (!metricsEnabled()) return;
      const normalized = reason && KNOWN_SHED_REASONS.has(reason) ? reason : 'other';
      upstreamConcurrencyShedTotal.inc({ reason: normalized });
    },
    render(): string {
      const rawUtil = deps.getInflightUtilization ? deps.getInflightUtilization() : 0;
      const clampedUtil = Number.isFinite(rawUtil) ? Math.min(1, Math.max(0, rawUtil)) : 0;
      inflightUtilization.set(clampedUtil);

      circuitBreakerState.clear();
      const states = deps.getBreakerStates ? deps.getBreakerStates() : [];
      let emitted = 0;
      for (const entry of states) {
        if (emitted >= MAX_BREAKER_SERIES) break;
        const provider = sanitizeProvider(entry.provider);
        const protocol = KNOWN_BREAKER_PROTOCOLS.has(entry.protocol) ? entry.protocol : 'other';
        circuitBreakerState.set(breakerStateValue(entry.state), { provider, protocol });
        emitted += 1;
      }

      upstreamConcurrencyInflight.clear();
      upstreamConcurrencyWindow.clear();
      const conc = deps.getUpstreamConcurrency ? deps.getUpstreamConcurrency() : null;
      if (conc) {
        let concEmitted = 0;
        for (const entry of conc.entries) {
          if (concEmitted >= MAX_BREAKER_SERIES) break;
          const provider = sanitizeProvider(entry.provider);
          const protocol = KNOWN_CONCURRENCY_PROTOCOLS.has(entry.protocol) ? entry.protocol : 'other';
          upstreamConcurrencyInflight.set(Math.max(0, entry.inFlight), { provider, protocol });
          upstreamConcurrencyWindow.set(Math.max(0, entry.window), { provider, protocol });
          concEmitted += 1;
        }
        for (const reason of ['background_shed', 'concurrency_limit'] as const) {
          const current = conc.shedCounts[reason] ?? 0;
          const delta = current - syncedShedCounts[reason];
          if (delta > 0) {
            upstreamConcurrencyShedTotal.inc({ reason }, delta);
            syncedShedCounts[reason] = current;
          }
        }
      }

      return (
        [
          requestsTotal.render(),
          ttftSeconds.render(),
          inflightUtilization.render(),
          circuitBreakerState.render(),
          streamIncompleteTotal.render(),
          upstreamConcurrencyInflight.render(),
          upstreamConcurrencyWindow.render(),
          upstreamConcurrencyShedTotal.render(),
        ].join('\n\n') + '\n'
      );
    },
  };
}

export type GatewayMetrics = ReturnType<typeof createGatewayMetrics>;
