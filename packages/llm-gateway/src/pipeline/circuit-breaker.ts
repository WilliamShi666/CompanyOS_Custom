import type { ProviderKind, UpstreamDescriptor, WireDialect } from '../domain';

/**
 * Per-upstream circuit breaker. An upstream (provider + base URL + model +
 * credential) that keeps failing is skipped for a cooldown, so requests go
 * straight to the next candidate or fallback model instead of paying a failed
 * attempt each. After the cooldown exactly one request probes it (half-open):
 * success closes the circuit, failure re-opens it with a doubled cooldown.
 *
 * Only failures that say "this upstream cannot serve now" count: a network
 * error or timeout, 408, 409, 425, 429 and any 5xx. A request error (400, 413,
 * 422) or a credential/permission error (401, 403, 404) belongs to the request
 * or the key owner and never trips it.
 *
 * State is per gateway process (in memory). With several gateway tasks each
 * learns on its own; a failing upstream is still skipped after a handful of
 * requests per task.
 */

export type CircuitState = 'closed' | 'open' | 'half_open';

export type BreakerHintPublisher = (key: string, openUntilMs: number) => void | Promise<void>;

export interface BreakerOptions {
  /** Consecutive failures that open the circuit. */
  consecutiveFailures: number;
  /** Failure share in the window that opens it, once `minRequests` were seen. */
  failureRatio: number;
  minRequests: number;
  windowMs: number;
  /** First cooldown; doubles on every re-open up to `maxCooldownMs`. */
  cooldownMs: number;
  maxCooldownMs: number;
  now: () => number;
}

export const DEFAULT_BREAKER_OPTIONS: BreakerOptions = {
  consecutiveFailures: 5,
  failureRatio: 0.5,
  minRequests: 10,
  windowMs: 30_000,
  cooldownMs: 30_000,
  maxCooldownMs: 300_000,
  now: () => Date.now(),
};

interface Circuit {
  state: CircuitState;
  consecutive: number;
  /** Outcomes in the window: [timestamp, failed]. */
  window: Array<[number, boolean]>;
  openedAt: number;
  cooldownMs: number;
  probing: boolean;
  lastReason?: string;
  provider: string;
  model: string;
  protocol?: string;
  publicListing: boolean;
}

/** Whether a failed attempt with this status says the upstream cannot serve now. */
export function tripsBreaker(status: number | undefined): boolean {
  if (status === undefined) return true;
  return status >= 500 || status === 408 || status === 409 || status === 425 || status === 429;
}

// A credential with no stored reference (a deployment key, a custom endpoint's
// key) is told apart by a per-process number, never by anything derived from
// the secret. replica-local: bounded; a reset only restarts breaker history.
const MAX_CREDENTIAL_IDS = 10_000;
const credentialIds = new Map<string, number>();
let nextCredentialId = 0;

function credentialId(apiKey: string): string {
  let id = credentialIds.get(apiKey);
  if (id === undefined) {
    if (credentialIds.size >= MAX_CREDENTIAL_IDS) credentialIds.clear();
    id = ++nextCredentialId;
    credentialIds.set(apiKey, id);
  }
  return `k${id}`;
}

export function protocolForUpstreamKind(kind: ProviderKind): WireDialect {
  if (kind === 'anthropic') return 'anthropic-messages';
  if (kind === 'openai-responses') return 'openai-responses';
  return 'openai-chat';
}

export function breakerKey(
  descriptor: UpstreamDescriptor,
  model: string,
  protocol?: WireDialect | string,
): string {
  const credential = descriptor.poolSecretId ?? descriptor.credentialRef
    ?? (descriptor.apiKey ? credentialId(descriptor.apiKey) : '');
  const parts = [descriptor.provider];
  if (protocol) parts.push(protocol);
  parts.push(descriptor.baseUrl ?? '', descriptor.resolvedModel ?? model, credential);
  return parts.join('|');
}

export class CircuitBreakers {
  private readonly circuits = new Map<string, Circuit>();
  private readonly opts: BreakerOptions;
  private hintPublisher: BreakerHintPublisher | null = null;

  constructor(opts: Partial<BreakerOptions> = {}) {
    this.opts = { ...DEFAULT_BREAKER_OPTIONS, ...opts };
  }

  /** Register a hook invoked whenever a circuit transitions to `open` locally. */
  setBreakerHintPublisher(fn: BreakerHintPublisher | null): void {
    this.hintPublisher = fn;
  }

  /**
   * Apply an externally broadcast open-circuit hint (e.g. from a peer replica via pg-broadcast)
   * without re-publishing the hint back to peers.
   */
  applyExternalBreakerHint(
    key: string,
    openUntilMs: number,
    meta?: { provider?: string; model?: string; protocol?: string; publicListing?: boolean },
  ): void {
    if (!key || !Number.isFinite(openUntilMs)) return;
    const now = this.opts.now();
    const remainingMs = Math.min(openUntilMs - now, this.opts.maxCooldownMs);
    if (remainingMs <= 0) return;

    let circuit = this.circuits.get(key);
    if (!circuit) {
      const parsed = parseCircuitMetaFromKey(key);
      circuit = {
        state: 'open',
        consecutive: this.opts.consecutiveFailures,
        window: [],
        openedAt: now,
        cooldownMs: remainingMs,
        probing: false,
        lastReason: 'external_breaker_hint',
        provider: meta?.provider ?? parsed.provider,
        model: meta?.model ?? parsed.model,
        protocol: meta?.protocol ?? parsed.protocol,
        publicListing: meta?.publicListing ?? false,
      };
      this.circuits.set(key, circuit);
      return;
    }

    const existingOpenUntil = circuit.state === 'open' ? circuit.openedAt + circuit.cooldownMs : 0;
    const targetOpenUntil = Math.max(existingOpenUntil, now + remainingMs);
    circuit.state = 'open';
    circuit.openedAt = now;
    circuit.cooldownMs = Math.min(Math.max(1, targetOpenUntil - now), this.opts.maxCooldownMs);
    circuit.probing = false;
    circuit.lastReason ??= 'external_breaker_hint';
  }

  /** The breakers' clock; pass its reading to `success()` as `admittedAt`. */
  now(): number {
    return this.opts.now();
  }

  attempt(descriptor: UpstreamDescriptor, model: string) {
    const key = breakerKey(descriptor, model);
    const admitted = this.allow(key);
    // Every attempt reports exactly one outcome to its circuit: success,
    // failure, or release (no verdict). A half-open probe that ends with no
    // verdict would otherwise refuse every later caller. Only an admitted
    // attempt can hold the probe, so only it releases one.
    const admittedAt = this.now();
    let reported = false;
    return {
      admitted,
      success: () => { this.success(key, admittedAt); reported = true; },
      failure: (status: number | undefined) => {
        if (!tripsBreaker(status)) return;
        const state = this.failure(key, {
          provider: descriptor.provider,
          model: descriptor.resolvedModel ?? model,
          reason: status === undefined ? 'network_error' : String(status),
          publicListing: descriptor.billingMode !== 'none',
        });
        reported = true;
        return state;
      },
      release: () => { if (!reported && admitted) this.release(key); },
    };
  }

  /**
   * Whether this attempt may reach the upstream now. An open circuit whose
   * cooldown has passed lets exactly one caller through as the probe.
   */
  allow(key: string): boolean {
    const circuit = this.circuits.get(key);
    if (!circuit || circuit.state === 'closed') return true;
    if (circuit.state === 'open' && this.opts.now() - circuit.openedAt >= circuit.cooldownMs) {
      circuit.state = 'half_open';
      circuit.probing = false;
    }
    if (circuit.state === 'half_open' && !circuit.probing) {
      circuit.probing = true;
      return true;
    }
    return false;
  }

  /**
   * The upstream answered 2xx. `admittedAt` is when the request started: a
   * request admitted before the circuit opened answers about the old
   * upstream, so its success is recorded but does not close the circuit.
   */
  success(key: string, admittedAt: number = this.opts.now()): void {
    const circuit = this.circuits.get(key);
    if (!circuit) return;
    if (circuit.state === 'open' && admittedAt < circuit.openedAt) {
      this.record(circuit, false);
      return;
    }
    if (circuit.state !== 'closed') {
      circuit.state = 'closed';
      circuit.cooldownMs = this.opts.cooldownMs;
      circuit.probing = false;
    }
    circuit.consecutive = 0;
    this.record(circuit, false);
  }

  /**
   * The attempt ended with no verdict on the upstream: the client aborted, the
   * upstream refused the request itself (400, 401, 403, 404, 413, 422), or the
   * attempt threw before it reached the upstream. A probe in that state is
   * released, so the next caller probes. Every attempt that `allow()` admitted
   * ends in exactly one of `success`, `failure` or `release`.
   */
  release(key: string): void {
    const circuit = this.circuits.get(key);
    if (circuit?.state === 'half_open') circuit.probing = false;
  }

  failure(
    key: string,
    meta: { provider: string; model: string; protocol?: string; reason: string; publicListing: boolean },
  ): CircuitState {
    const now = this.opts.now();
    let circuit = this.circuits.get(key);
    if (!circuit) {
      circuit = {
        state: 'closed', consecutive: 0, window: [], openedAt: 0, cooldownMs: this.opts.cooldownMs, probing: false,
        provider: meta.provider, model: meta.model, protocol: meta.protocol, publicListing: meta.publicListing,
      };
      this.circuits.set(key, circuit);
    } else if (meta.protocol && !circuit.protocol) {
      circuit.protocol = meta.protocol;
    }
    circuit.lastReason = meta.reason;
    circuit.consecutive += 1;
    this.record(circuit, true);
    if (circuit.state === 'half_open') {
      circuit.cooldownMs = Math.min(circuit.cooldownMs * 2, this.opts.maxCooldownMs);
      this.open(key, circuit, now);
      return circuit.state;
    }
    if (circuit.state === 'closed') {
      const failed = circuit.window.filter(([, f]) => f).length;
      const ratioTripped = circuit.window.length >= this.opts.minRequests
        && failed / circuit.window.length >= this.opts.failureRatio;
      if (circuit.consecutive >= this.opts.consecutiveFailures || ratioTripped) this.open(key, circuit, now);
    }
    return circuit.state;
  }

  state(key: string): CircuitState {
    return this.circuits.get(key)?.state ?? 'closed';
  }

  /** Circuits that are not closed. `publicOnly` keeps credential-owned (BYOK) circuits out. */
  snapshot(publicOnly = false): Array<{ provider: string; model: string; protocol?: string; state: CircuitState; since: string; cooldownMs: number; lastReason?: string }> {
    const out = [];
    for (const circuit of this.circuits.values()) {
      if (circuit.state === 'closed' || (publicOnly && !circuit.publicListing)) continue;
      out.push({
        provider: circuit.provider,
        model: circuit.model,
        ...(circuit.protocol ? { protocol: circuit.protocol } : {}),
        state: circuit.state,
        since: new Date(circuit.openedAt).toISOString(),
        cooldownMs: circuit.cooldownMs,
        lastReason: circuit.lastReason,
      });
    }
    return out;
  }

  /** Aggregated circuit state per `(provider, protocol)` for bounded-cardinality metrics. */
  stateSummary(): Array<{ provider: string; protocol: string; state: CircuitState }> {
    const rank: Record<CircuitState, number> = { closed: 0, half_open: 1, open: 2 };
    const byPair = new Map<string, { provider: string; protocol: string; state: CircuitState }>();
    for (const circuit of this.circuits.values()) {
      const protocol = circuit.protocol ?? 'default';
      const pairKey = `${circuit.provider}\u0000${protocol}`;
      const existing = byPair.get(pairKey);
      if (!existing || rank[circuit.state] > rank[existing.state]) {
        byPair.set(pairKey, { provider: circuit.provider, protocol, state: circuit.state });
      }
    }
    return [...byPair.values()];
  }

  private open(key: string, circuit: Circuit, now: number): void {
    circuit.state = 'open';
    circuit.openedAt = now;
    circuit.probing = false;
    this.publishHint(key, now + circuit.cooldownMs);
  }

  private publishHint(key: string, openUntilMs: number): void {
    if (!this.hintPublisher) return;
    try {
      const pending = this.hintPublisher(key, openUntilMs);
      if (pending && typeof (pending as Promise<unknown>).catch === 'function') {
        void (pending as Promise<unknown>).catch(() => {});
      }
    } catch {
      // Cross-replica hints are best-effort; never disrupt local request dispatch.
    }
  }

  private record(circuit: Circuit, failed: boolean): void {
    const now = this.opts.now();
    circuit.window.push([now, failed]);
    const cutoff = now - this.opts.windowMs;
    while (circuit.window.length && circuit.window[0]![0] < cutoff) circuit.window.shift();
  }
}

function parseCircuitMetaFromKey(key: string): { provider: string; model: string; protocol?: string } {
  const parts = key.split('|');
  if (parts.length >= 5) {
    return { provider: parts[0] || 'unknown', protocol: parts[1] || undefined, model: parts[3] || 'unknown' };
  }
  if (parts.length === 4) {
    return { provider: parts[0] || 'unknown', model: parts[2] || 'unknown' };
  }
  return { provider: parts[0] || 'unknown', model: 'unknown' };
}

/** The gateway process's breakers. replica-local with optional cross-replica hint hooks. */
export const upstreamBreakers = new CircuitBreakers();

/** Register a cross-replica hint publisher on the process-wide `upstreamBreakers`. */
export function setBreakerHintPublisher(fn: BreakerHintPublisher | null): void {
  upstreamBreakers.setBreakerHintPublisher(fn);
}

/** Apply a cross-replica open-circuit hint to the process-wide `upstreamBreakers`. */
export function applyExternalBreakerHint(key: string, openUntilMs: number): void {
  upstreamBreakers.applyExternalBreakerHint(key, openUntilMs);
}
