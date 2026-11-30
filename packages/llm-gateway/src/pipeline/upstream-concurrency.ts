import type { UpstreamDescriptor, WireDialect } from '../domain';

export type RequestPriority = 'interactive' | 'background';
export type UpstreamShedReason = 'background_shed' | 'concurrency_limit';

export interface UpstreamConcurrencyKeyInput {
  provider: string;
  protocol?: WireDialect | string | null;
  credentialId?: string | null;
}

export interface UpstreamConcurrencyOptions {
  /** Initial AIMD concurrency window per key (default: 16). */
  initialWindow?: number;
  /** Minimum AIMD window floor on throttle (default: 2). */
  minWindow?: number;
  /** Maximum AIMD window ceiling on ramp-up (default: 64). */
  maxWindow?: number;
  /** Consecutive 2xx successes required to increment window by 1 (default: 10). */
  rampSuccessThreshold?: number;
  /** Maximum utilization ratio [0..1] for background requests (default: 0.85). */
  backgroundMaxUtilization?: number;
  /** Hard cap on distinct tracked keys to prevent unbounded memory growth (default: 10_000). */
  maxKeys?: number;
}

export type UpstreamConcurrencyAcquireResult =
  | {
      acquired: true;
      release: () => void;
      inFlight: number;
      window: number;
    }
  | {
      acquired: false;
      reason: UpstreamShedReason;
      inFlight: number;
      window: number;
    };

export interface UpstreamConcurrencySnapshotEntry {
  key: string;
  provider: string;
  protocol: string;
  inFlight: number;
  window: number;
  successStreak: number;
}

export interface UpstreamConcurrencyMetricsEntry {
  provider: string;
  protocol: string;
  inFlight: number;
  window: number;
}

export interface UpstreamConcurrencyMetricsSummary {
  entries: UpstreamConcurrencyMetricsEntry[];
  shedCounts: Record<UpstreamShedReason, number>;
}

interface KeyState {
  provider: string;
  protocol: string;
  inFlight: number;
  window: number;
  successStreak: number;
}

const DEFAULT_INITIAL_WINDOW = 16;
const DEFAULT_MIN_WINDOW = 2;
const DEFAULT_MAX_WINDOW = 64;
const DEFAULT_RAMP_SUCCESS_THRESHOLD = 10;
const DEFAULT_BACKGROUND_MAX_UTILIZATION = 0.85;
const DEFAULT_MAX_KEYS = 10_000;

// Never store or emit raw apiKeys in concurrency keys or metrics.
const MAX_CREDENTIAL_IDS = 10_000;
const credentialIds = new Map<string, number>();
let nextCredentialId = 0;

function opaqueCredentialId(apiKey: string): string {
  let id = credentialIds.get(apiKey);
  if (id === undefined) {
    if (credentialIds.size >= MAX_CREDENTIAL_IDS) credentialIds.clear();
    id = ++nextCredentialId;
    credentialIds.set(apiKey, id);
  }
  return `k${id}`;
}

/** True for upstream HTTP statuses that indicate congestion/throttling (429 or 503). */
export function isThrottleStatus(status: number | undefined): boolean {
  return status === 429 || status === 503;
}

/** Canonical concurrency key scoped by `(provider, protocol, credential)`. */
export function concurrencyKey(input: UpstreamConcurrencyKeyInput): string {
  const provider = input.provider || 'unknown';
  const protocol = input.protocol || 'default';
  const credential = input.credentialId ?? '';
  return `${provider}|${protocol}|${credential}`;
}

/** Derives a safe concurrency key from an `UpstreamDescriptor` without exposing raw secrets. */
export function concurrencyKeyForDescriptor(
  descriptor: UpstreamDescriptor,
  protocol?: WireDialect | string,
): string {
  const credentialId =
    descriptor.poolSecretId ??
    descriptor.credentialRef ??
    (descriptor.apiKey ? opaqueCredentialId(descriptor.apiKey) : '');
  return concurrencyKey({
    provider: descriptor.provider,
    protocol: protocol ?? descriptor.kind,
    credentialId,
  });
}

function parseProviderAndProtocol(key: string): { provider: string; protocol: string } {
  const parts = key.split('|');
  return {
    provider: parts[0] || 'unknown',
    protocol: parts[1] || 'default',
  };
}

/**
 * AIMD upstream concurrency gate with interactive-vs-background priority shedding.
 */
export class UpstreamConcurrencyGate {
  private readonly initialWindow: number;
  private readonly minWindow: number;
  private readonly maxWindow: number;
  private readonly rampSuccessThreshold: number;
  private readonly backgroundMaxUtilization: number;
  private readonly maxKeys: number;

  private readonly states = new Map<string, KeyState>();
  private readonly shedByReason: Record<UpstreamShedReason, number> = {
    background_shed: 0,
    concurrency_limit: 0,
  };

  constructor(options: UpstreamConcurrencyOptions = {}) {
    this.minWindow = Math.max(1, Math.floor(options.minWindow ?? DEFAULT_MIN_WINDOW));
    this.maxWindow = Math.max(this.minWindow, Math.floor(options.maxWindow ?? DEFAULT_MAX_WINDOW));
    const rawInitial = Math.floor(options.initialWindow ?? DEFAULT_INITIAL_WINDOW);
    this.initialWindow = Math.min(this.maxWindow, Math.max(this.minWindow, rawInitial));
    this.rampSuccessThreshold = Math.max(
      1,
      Math.floor(options.rampSuccessThreshold ?? DEFAULT_RAMP_SUCCESS_THRESHOLD),
    );
    this.backgroundMaxUtilization = options.backgroundMaxUtilization ?? DEFAULT_BACKGROUND_MAX_UTILIZATION;
    this.maxKeys = Math.max(1, Math.floor(options.maxKeys ?? DEFAULT_MAX_KEYS));
  }

  window(key: string): number {
    return this.states.get(key)?.window ?? this.initialWindow;
  }

  inFlight(key: string): number {
    return this.states.get(key)?.inFlight ?? 0;
  }

  successStreak(key: string): number {
    return this.states.get(key)?.successStreak ?? 0;
  }

  canAdmit(key: string, priority: RequestPriority = 'interactive'): boolean {
    const state = this.states.get(key);
    const inFlight = state?.inFlight ?? 0;
    const window = state?.window ?? this.initialWindow;
    const utilization = inFlight / window;
    return priority === 'background'
      ? utilization < this.backgroundMaxUtilization
      : utilization < 1.0;
  }

  tryAcquire(
    key: string,
    priority: RequestPriority = 'interactive',
  ): UpstreamConcurrencyAcquireResult {
    const state = this.ensureState(key);
    const utilization = state.inFlight / state.window;

    if (utilization >= 1.0) {
      this.shedByReason.concurrency_limit += 1;
      return {
        acquired: false,
        reason: 'concurrency_limit',
        inFlight: state.inFlight,
        window: state.window,
      };
    }

    if (priority === 'background' && utilization >= this.backgroundMaxUtilization) {
      this.shedByReason.background_shed += 1;
      return {
        acquired: false,
        reason: 'background_shed',
        inFlight: state.inFlight,
        window: state.window,
      };
    }

    state.inFlight += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      state.inFlight = Math.max(0, state.inFlight - 1);
    };

    return {
      acquired: true,
      release,
      inFlight: state.inFlight,
      window: state.window,
    };
  }

  /** Record a 2xx upstream response; ramps window +1 after `rampSuccessThreshold` consecutive successes. */
  onSuccess(key: string): number {
    const state = this.ensureState(key);
    state.successStreak += 1;
    if (state.successStreak >= this.rampSuccessThreshold) {
      state.successStreak = 0;
      state.window = Math.min(this.maxWindow, state.window + 1);
    }
    return state.window;
  }

  /** Record an upstream 429/503 throttle; resets streak and halves window down to `minWindow`. */
  onThrottle(key: string): number {
    const state = this.ensureState(key);
    state.successStreak = 0;
    state.window = Math.max(this.minWindow, Math.floor(state.window / 2));
    return state.window;
  }

  shedCounts(): Record<UpstreamShedReason, number> {
    return { ...this.shedByReason };
  }

  snapshot(): UpstreamConcurrencySnapshotEntry[] {
    return Array.from(this.states.entries(), ([key, state]) => ({
      key,
      provider: state.provider,
      protocol: state.protocol,
      inFlight: state.inFlight,
      window: state.window,
      successStreak: state.successStreak,
    }));
  }

  /** Bounded-cardinality summary grouped by `(provider, protocol)` for Prometheus `/metrics`. */
  metricsSummary(): UpstreamConcurrencyMetricsSummary {
    const byPair = new Map<string, UpstreamConcurrencyMetricsEntry>();
    for (const state of this.states.values()) {
      const pairKey = `${state.provider}\u0000${state.protocol}`;
      const existing = byPair.get(pairKey);
      if (existing) {
        existing.inFlight += state.inFlight;
        existing.window += state.window;
      } else {
        byPair.set(pairKey, {
          provider: state.provider,
          protocol: state.protocol,
          inFlight: state.inFlight,
          window: state.window,
        });
      }
    }
    return {
      entries: [...byPair.values()],
      shedCounts: { ...this.shedByReason },
    };
  }

  reset(): void {
    this.states.clear();
    this.shedByReason.background_shed = 0;
    this.shedByReason.concurrency_limit = 0;
  }

  private ensureState(key: string): KeyState {
    let state = this.states.get(key);
    if (state) return state;

    if (this.states.size >= this.maxKeys) {
      for (const [candidateKey, candidate] of this.states) {
        if (candidate.inFlight === 0) {
          this.states.delete(candidateKey);
          if (this.states.size < this.maxKeys) break;
        }
      }
    }

    const { provider, protocol } = parseProviderAndProtocol(key);
    state = {
      provider,
      protocol,
      inFlight: 0,
      window: this.initialWindow,
      successStreak: 0,
    };
    this.states.set(key, state);
    return state;
  }
}

/** Process-wide AIMD concurrency gate used by gateway dispatchers. */
export const upstreamConcurrencyGate = new UpstreamConcurrencyGate();
