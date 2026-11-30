/**
 * Distributed tiered rate limiter & concurrency lease store (ADR-6).
 *
 * Provides:
 * - `MemoryRateLimiterStore`: deterministic in-memory store for single-instance
 *   execution, local fallback, and unit testing with an injectable clock.
 * - `TieredPgRateLimiterStore`: L1 local batch token reservation (default batch
 *   50, clamped for small limits) backed by L2 `UNLOGGED` Postgres tables
 *   (`kortix.rate_limit_buckets` and `kortix.rate_limit_leases`) via a minimal
 *   pluggable `PgRateLimitExecutor` interface (no `pg` or Drizzle dependency).
 */

export interface RateLimitPolicy {
  limit: number;
  windowMs: number;
  cost?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAtMs: number;
  retryAfterMs: number;
}

export interface ConcurrencyLease {
  acquired: boolean;
  key: string;
  ownerId: string;
  activeCount: number;
  maxConcurrency: number;
  expiresAtMs: number;
}

export interface RateLimiterStore {
  consume(key: string, policy: RateLimitPolicy): Promise<RateLimitResult>;
  acquireLease(
    key: string,
    maxConcurrency: number,
    ttlMs: number,
    ownerId: string,
  ): Promise<ConcurrencyLease>;
  releaseLease(key: string, ownerId: string): Promise<void>;
}

export interface PgRateLimitExecutor {
  query<T = Record<string, unknown>>(text: string, params: unknown[]): Promise<T[]>;
  /**
   * Optional transaction runner for `acquireLease` so `pg_advisory_xact_lock`
   * runs in its own statement before reading `kortix.rate_limit_leases` with
   * a fresh READ COMMITTED snapshot.
   */
  transaction?<T>(fn: (tx: PgRateLimitExecutor) => Promise<T>): Promise<T>;
}

export const DEFAULT_RATE_LIMIT_BATCH_SIZE = 50;
export const DEFAULT_SMALL_LIMIT_THRESHOLD = 10;
export const DEFAULT_MAX_BUCKETS = 50_000;

interface MemoryBucket {
  windowStartMs: number;
  windowMs: number;
  tokensUsed: number;
  expiresAtMs: number;
}

export interface MemoryRateLimiterStoreOptions {
  /** Injectable wall-clock in milliseconds (default: `Date.now`). */
  now?: () => number;
  /** Cap on distinct tracked bucket keys before evicting expired/oldest entries. */
  maxBuckets?: number;
}

function normalizePolicy(policy: RateLimitPolicy): {
  limit: number;
  windowMs: number;
  cost: number;
} {
  return {
    limit: Math.max(0, Math.floor(policy.limit)),
    windowMs: Math.max(1, Math.floor(policy.windowMs)),
    cost: Math.max(0, Math.floor(policy.cost ?? 1)),
  };
}

function evictMapIfAtCap<V>(
  map: Map<string, V>,
  maxEntries: number,
  isExpired: (value: V) => boolean,
): void {
  if (map.size < maxEntries) return;
  for (const [k, v] of map) {
    if (isExpired(v)) {
      map.delete(k);
    }
  }
  if (map.size < maxEntries) return;
  const dropCount = Math.max(1, Math.ceil(maxEntries * 0.1));
  let dropped = 0;
  for (const k of map.keys()) {
    map.delete(k);
    if (++dropped >= dropCount) break;
  }
}

function toEpochMs(value: Date | string | number): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toInt(value: number | string | bigint): number {
  if (typeof value === 'number') return Math.trunc(value);
  if (typeof value === 'bigint') return Number(value);
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * In-memory fixed-window rate limiter and concurrency lease store.
 */
export class MemoryRateLimiterStore implements RateLimiterStore {
  private readonly now: () => number;
  private readonly maxBuckets: number;
  private readonly buckets = new Map<string, MemoryBucket>();
  private readonly leases = new Map<string, Map<string, number>>();

  constructor(options: MemoryRateLimiterStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxBuckets = Math.max(1, options.maxBuckets ?? DEFAULT_MAX_BUCKETS);
  }

  async consume(key: string, policy: RateLimitPolicy): Promise<RateLimitResult> {
    const nowMs = this.now();
    const { limit, windowMs, cost } = normalizePolicy(policy);

    if (limit <= 0) {
      return {
        allowed: false,
        remaining: 0,
        resetAtMs: nowMs + windowMs,
        retryAfterMs: windowMs,
      };
    }

    let bucket = this.buckets.get(key);
    if (!bucket) {
      evictMapIfAtCap(this.buckets, this.maxBuckets, (b) => b.expiresAtMs <= nowMs);
      bucket = {
        windowStartMs: nowMs,
        windowMs,
        tokensUsed: 0,
        expiresAtMs: nowMs + windowMs,
      };
      this.buckets.set(key, bucket);
    } else if (bucket.expiresAtMs <= nowMs) {
      bucket.windowStartMs = nowMs;
      bucket.windowMs = windowMs;
      bucket.tokensUsed = 0;
      bucket.expiresAtMs = nowMs + windowMs;
    }

    if (bucket.tokensUsed + cost <= limit) {
      bucket.tokensUsed += cost;
      return {
        allowed: true,
        remaining: Math.max(0, limit - bucket.tokensUsed),
        resetAtMs: bucket.expiresAtMs,
        retryAfterMs: 0,
      };
    }

    return {
      allowed: false,
      remaining: Math.max(0, limit - bucket.tokensUsed),
      resetAtMs: bucket.expiresAtMs,
      retryAfterMs: Math.max(0, bucket.expiresAtMs - nowMs),
    };
  }

  async acquireLease(
    key: string,
    maxConcurrency: number,
    ttlMs: number,
    ownerId: string,
  ): Promise<ConcurrencyLease> {
    const nowMs = this.now();
    const cap = Math.max(0, Math.floor(maxConcurrency));
    const ttl = Math.max(1, Math.floor(ttlMs));

    let owners = this.leases.get(key);
    if (owners) {
      for (const [id, exp] of owners) {
        if (exp <= nowMs) {
          owners.delete(id);
        }
      }
      if (owners.size === 0) {
        this.leases.delete(key);
        owners = undefined;
      }
    }

    const activeBefore = owners?.size ?? 0;
    if (cap <= 0) {
      return {
        acquired: false,
        key,
        ownerId,
        activeCount: activeBefore,
        maxConcurrency: cap,
        expiresAtMs: 0,
      };
    }

    const expiresAtMs = nowMs + ttl;
    if (owners?.has(ownerId)) {
      owners.set(ownerId, expiresAtMs);
      return {
        acquired: true,
        key,
        ownerId,
        activeCount: owners.size,
        maxConcurrency: cap,
        expiresAtMs,
      };
    }

    if (activeBefore >= cap) {
      return {
        acquired: false,
        key,
        ownerId,
        activeCount: activeBefore,
        maxConcurrency: cap,
        expiresAtMs: 0,
      };
    }

    if (!owners) {
      owners = new Map<string, number>();
      this.leases.set(key, owners);
    }
    owners.set(ownerId, expiresAtMs);
    return {
      acquired: true,
      key,
      ownerId,
      activeCount: owners.size,
      maxConcurrency: cap,
      expiresAtMs,
    };
  }

  async releaseLease(key: string, ownerId: string): Promise<void> {
    const owners = this.leases.get(key);
    if (!owners) return;
    owners.delete(ownerId);
    if (owners.size === 0) {
      this.leases.delete(key);
    }
  }

  reset(): void {
    this.buckets.clear();
    this.leases.clear();
  }
}

export type TieredPgErrorPolicy = 'l1-fallback' | 'fail-open' | 'fail-closed';

export interface TieredPgRateLimiterStoreOptions {
  /** SQL executor targeting the Postgres database hosting `kortix.rate_limit_*`. */
  executor: PgRateLimitExecutor;
  /** Target L1 local token batch size for high-limit buckets (default: 50). */
  batchSize?: number;
  /**
   * Limits at or below this threshold lease `cost` tokens directly from L2
   * without over-leasing so small cross-replica limits (e.g. 3-10) are exact
   * (default: 10).
   */
  smallLimitThreshold?: number;
  /** Behavior on transient Postgres errors (default: `'l1-fallback'`). */
  onPgError?: TieredPgErrorPolicy;
  /** Optional error callback when an L2 Postgres operation fails. */
  onError?: (error: unknown) => void;
  /** Injectable wall-clock in milliseconds (default: `Date.now`). */
  now?: () => number;
  /** Maximum L1 cached buckets before evicting expired/oldest entries (default: 50_000). */
  maxL1Buckets?: number;
}

interface L1Bucket {
  leasedRemaining: number;
  resetAtMs: number;
  windowMs: number;
  l2RemainingAtLease: number;
}

interface PgConsumeRow {
  granted: boolean;
  tokens_used: number | string;
  expires_at: Date | string | number;
}

interface PgLeaseCountRow {
  active_count: number | string;
  already_owned: boolean | null;
}

interface PgLeaseUpsertRow {
  expires_at: Date | string | number;
}

const CONSUME_BUCKET_SQL = `
WITH upsert AS (
  INSERT INTO kortix.rate_limit_buckets (
    bucket_key, window_start, window_ms, tokens_used, expires_at, updated_at
  )
  VALUES ($1::text, $2::timestamptz, $3::integer, $4::integer, $5::timestamptz, $2::timestamptz)
  ON CONFLICT (bucket_key) DO UPDATE
  SET
    window_start = CASE
      WHEN kortix.rate_limit_buckets.expires_at <= $2::timestamptz THEN $2::timestamptz
      ELSE kortix.rate_limit_buckets.window_start
    END,
    window_ms = CASE
      WHEN kortix.rate_limit_buckets.expires_at <= $2::timestamptz THEN $3::integer
      ELSE kortix.rate_limit_buckets.window_ms
    END,
    expires_at = CASE
      WHEN kortix.rate_limit_buckets.expires_at <= $2::timestamptz THEN $5::timestamptz
      ELSE kortix.rate_limit_buckets.expires_at
    END,
    tokens_used = CASE
      WHEN kortix.rate_limit_buckets.expires_at <= $2::timestamptz THEN $4::integer
      ELSE kortix.rate_limit_buckets.tokens_used + $4::integer
    END,
    updated_at = $2::timestamptz
  WHERE kortix.rate_limit_buckets.expires_at <= $2::timestamptz
     OR kortix.rate_limit_buckets.tokens_used + $4::integer <= $6::integer
  RETURNING tokens_used, expires_at
)
SELECT true AS granted, tokens_used, expires_at FROM upsert
UNION ALL
SELECT false AS granted, tokens_used, expires_at
FROM kortix.rate_limit_buckets
WHERE bucket_key = $1::text AND NOT EXISTS (SELECT 1 FROM upsert)
`.trim();

const ACQUIRE_LEASE_LOCK_SQL =
  `SELECT pg_advisory_xact_lock(hashtext('rate_limit_lease:' || $1::text))`;

const ACQUIRE_LEASE_DELETE_EXPIRED_SQL = `
DELETE FROM kortix.rate_limit_leases
WHERE lease_key = $1::text AND expires_at <= $2::timestamptz
`.trim();

const ACQUIRE_LEASE_COUNT_SQL = `
SELECT
  count(*)::int AS active_count,
  bool_or(owner_id = $2::text) AS already_owned
FROM kortix.rate_limit_leases
WHERE lease_key = $1::text AND expires_at > $3::timestamptz
`.trim();

const ACQUIRE_LEASE_UPSERT_SQL = `
INSERT INTO kortix.rate_limit_leases (lease_key, owner_id, expires_at)
VALUES ($1::text, $2::text, $3::timestamptz)
ON CONFLICT (lease_key, owner_id) DO UPDATE
  SET expires_at = EXCLUDED.expires_at
RETURNING expires_at
`.trim();

const RELEASE_LEASE_SQL = `
DELETE FROM kortix.rate_limit_leases
WHERE lease_key = $1::text AND owner_id = $2::text
`.trim();

/**
 * Tiered distributed rate limiter:
 * - L1: per-process local batch reservation to avoid per-request Postgres round-trips
 * - L2: shared `UNLOGGED` Postgres tables (`kortix.rate_limit_buckets`, `kortix.rate_limit_leases`)
 */
export class TieredPgRateLimiterStore implements RateLimiterStore {
  private readonly executor: PgRateLimitExecutor;
  private readonly batchSize: number;
  private readonly smallLimitThreshold: number;
  private readonly onPgError: TieredPgErrorPolicy;
  private readonly onError: (error: unknown) => void;
  private readonly now: () => number;
  private readonly maxL1Buckets: number;

  private readonly l1Buckets = new Map<string, L1Bucket>();
  private readonly keyLocks = new Map<string, Promise<unknown>>();
  private noTxQueue: Promise<unknown> = Promise.resolve();
  private readonly fallbackStore: MemoryRateLimiterStore;

  constructor(options: TieredPgRateLimiterStoreOptions) {
    this.executor = options.executor;
    this.batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_RATE_LIMIT_BATCH_SIZE));
    this.smallLimitThreshold = Math.max(
      1,
      Math.floor(options.smallLimitThreshold ?? DEFAULT_SMALL_LIMIT_THRESHOLD),
    );
    this.onPgError = options.onPgError ?? 'l1-fallback';
    this.onError =
      options.onError ??
      ((error) => {
        console.warn(
          '[rate-limit] L2 PG store error:',
          error instanceof Error ? error.message : error,
        );
      });
    this.now = options.now ?? (() => Date.now());
    this.maxL1Buckets = Math.max(1, options.maxL1Buckets ?? DEFAULT_MAX_BUCKETS);
    this.fallbackStore = new MemoryRateLimiterStore({
      now: this.now,
      maxBuckets: this.maxL1Buckets,
    });
  }

  async consume(key: string, policy: RateLimitPolicy): Promise<RateLimitResult> {
    return this.withKeyLock(key, () => this.consumeLocked(key, policy));
  }

  async acquireLease(
    key: string,
    maxConcurrency: number,
    ttlMs: number,
    ownerId: string,
  ): Promise<ConcurrencyLease> {
    const nowMs = this.now();
    const cap = Math.max(0, Math.floor(maxConcurrency));
    const ttl = Math.max(1, Math.floor(ttlMs));
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + ttl;
    const expiresIso = new Date(expiresAtMs).toISOString();

    try {
      const runLease = async (tx: PgRateLimitExecutor): Promise<ConcurrencyLease> => {
        await tx.query(ACQUIRE_LEASE_LOCK_SQL, [key]);
        await tx.query(ACQUIRE_LEASE_DELETE_EXPIRED_SQL, [key, nowIso]);
        const countRows = await tx.query<PgLeaseCountRow>(ACQUIRE_LEASE_COUNT_SQL, [
          key,
          ownerId,
          nowIso,
        ]);
        const countRow = countRows[0];
        if (!countRow) {
          throw new Error('PG rate_limit_leases query returned no rows');
        }
        const activeBefore = toInt(countRow.active_count);
        const alreadyOwned = Boolean(countRow.already_owned);

        if (cap > 0 && (alreadyOwned || activeBefore < cap)) {
          const upsertRows = await tx.query<PgLeaseUpsertRow>(ACQUIRE_LEASE_UPSERT_SQL, [
            key,
            ownerId,
            expiresIso,
          ]);
          const upserted = upsertRows[0];
          return {
            acquired: true,
            key,
            ownerId,
            activeCount: alreadyOwned ? activeBefore : activeBefore + 1,
            maxConcurrency: cap,
            expiresAtMs: upserted ? toEpochMs(upserted.expires_at) || expiresAtMs : expiresAtMs,
          };
        }

        return {
          acquired: false,
          key,
          ownerId,
          activeCount: activeBefore,
          maxConcurrency: cap,
          expiresAtMs: 0,
        };
      };

      return this.executor.transaction
        ? await this.executor.transaction(runLease)
        : await this.withManualTransaction(runLease);
    } catch (error) {
      this.onError(error);
      if (this.onPgError === 'fail-closed') {
        return {
          acquired: false,
          key,
          ownerId,
          activeCount: cap,
          maxConcurrency: cap,
          expiresAtMs: 0,
        };
      }
      if (this.onPgError === 'fail-open') {
        return {
          acquired: cap > 0,
          key,
          ownerId,
          activeCount: cap > 0 ? 1 : 0,
          maxConcurrency: cap,
          expiresAtMs: cap > 0 ? expiresAtMs : 0,
        };
      }
      return this.fallbackStore.acquireLease(key, cap, ttl, ownerId);
    }
  }

  async releaseLease(key: string, ownerId: string): Promise<void> {
    try {
      await this.executor.query(RELEASE_LEASE_SQL, [key, ownerId]);
    } catch (error) {
      this.onError(error);
    } finally {
      await this.fallbackStore.releaseLease(key, ownerId);
    }
  }

  private async consumeLocked(key: string, policy: RateLimitPolicy): Promise<RateLimitResult> {
    const nowMs = this.now();
    const { limit, windowMs, cost } = normalizePolicy(policy);

    if (limit <= 0) {
      return {
        allowed: false,
        remaining: 0,
        resetAtMs: nowMs + windowMs,
        retryAfterMs: windowMs,
      };
    }

    const existing = this.l1Buckets.get(key);
    const l1Valid =
      existing !== undefined && existing.resetAtMs > nowMs && existing.windowMs === windowMs;

    if (l1Valid && existing.leasedRemaining >= cost) {
      existing.leasedRemaining -= cost;
      return {
        allowed: true,
        remaining: Math.min(limit, existing.l2RemainingAtLease + existing.leasedRemaining),
        resetAtMs: existing.resetAtMs,
        retryAfterMs: 0,
      };
    }

    if (cost > limit) {
      const resetAtMs = l1Valid ? existing.resetAtMs : nowMs + windowMs;
      const remaining = l1Valid
        ? Math.min(limit, existing.l2RemainingAtLease + existing.leasedRemaining)
        : limit;
      return {
        allowed: false,
        remaining,
        resetAtMs,
        retryAfterMs: Math.max(0, resetAtMs - nowMs),
      };
    }

    const carriedL1 = l1Valid ? existing.leasedRemaining : 0;
    const needed = Math.max(0, cost - carriedL1);
    const batchCap = this.computeBatchCap(limit);
    const requested = Math.min(limit, Math.max(needed, batchCap));

    try {
      let result = await this.leaseFromPg(key, nowMs, windowMs, requested, limit);
      let granted = result.granted ? requested : 0;

      // If a full L1 batch did not fit at the tail of the window, retry once for `needed`.
      if (!result.granted && requested > needed) {
        const l2Rem = Math.max(0, limit - toInt(result.tokens_used));
        if (l2Rem >= needed) {
          result = await this.leaseFromPg(key, nowMs, windowMs, needed, limit);
          if (result.granted) {
            granted = needed;
          }
        }
      }

      const resetAtMs = toEpochMs(result.expires_at) || nowMs + windowMs;
      const l2Remaining = Math.max(0, limit - toInt(result.tokens_used));

      if (result.granted) {
        const totalAvailable = carriedL1 + granted;
        const leasedRemaining = Math.max(0, totalAvailable - cost);
        this.setL1Bucket(
          key,
          {
            leasedRemaining,
            resetAtMs,
            windowMs,
            l2RemainingAtLease: l2Remaining,
          },
          nowMs,
        );
        return {
          allowed: true,
          remaining: Math.min(limit, l2Remaining + leasedRemaining),
          resetAtMs,
          retryAfterMs: 0,
        };
      }

      this.setL1Bucket(
        key,
        {
          leasedRemaining: carriedL1,
          resetAtMs,
          windowMs,
          l2RemainingAtLease: l2Remaining,
        },
        nowMs,
      );
      return {
        allowed: false,
        remaining: Math.min(limit, l2Remaining + carriedL1),
        resetAtMs,
        retryAfterMs: Math.max(0, resetAtMs - nowMs),
      };
    } catch (error) {
      this.onError(error);
      if (this.onPgError === 'fail-closed') {
        return {
          allowed: false,
          remaining: 0,
          resetAtMs: nowMs + windowMs,
          retryAfterMs: windowMs,
        };
      }
      if (this.onPgError === 'fail-open') {
        return {
          allowed: true,
          remaining: Math.max(0, limit - cost),
          resetAtMs: nowMs + windowMs,
          retryAfterMs: 0,
        };
      }
      return this.fallbackStore.consume(key, policy);
    }
  }

  private computeBatchCap(limit: number): number {
    if (limit <= this.smallLimitThreshold) {
      return 1;
    }
    return Math.max(1, Math.min(this.batchSize, Math.ceil(limit / 4)));
  }

  private async leaseFromPg(
    key: string,
    nowMs: number,
    windowMs: number,
    requested: number,
    limit: number,
  ): Promise<PgConsumeRow> {
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + windowMs).toISOString();
    const rows = await this.executor.query<PgConsumeRow>(CONSUME_BUCKET_SQL, [
      key,
      nowIso,
      windowMs,
      requested,
      expiresIso,
      limit,
    ]);
    const row = rows[0];
    if (!row) {
      throw new Error('PG rate_limit_buckets query returned no rows');
    }
    return row;
  }

  private setL1Bucket(key: string, bucket: L1Bucket, nowMs: number): void {
    if (!this.l1Buckets.has(key)) {
      evictMapIfAtCap(this.l1Buckets, this.maxL1Buckets, (b) => b.resetAtMs <= nowMs);
    }
    this.l1Buckets.set(key, bucket);
  }

  private async withManualTransaction<T>(fn: (tx: PgRateLimitExecutor) => Promise<T>): Promise<T> {
    const prev = this.noTxQueue;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.noTxQueue = prev.then(() => gate, () => gate);
    await prev.catch(() => {});
    try {
      await this.executor.query('BEGIN', []);
      try {
        const result = await fn(this.executor);
        await this.executor.query('COMMIT', []);
        return result;
      } catch (error) {
        await this.executor.query('ROLLBACK', []).catch(() => {});
        throw error;
      }
    } finally {
      release();
    }
  }

  private async withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.keyLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate, () => gate);
    this.keyLocks.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.keyLocks.get(key) === tail) {
        this.keyLocks.delete(key);
      }
    }
  }
}
