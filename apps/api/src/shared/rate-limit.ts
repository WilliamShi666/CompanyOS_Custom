// The token-bucket limiter lives in @kortix/shared: the LLM gateway applies the same one.
export { TokenBucketRateLimiter, type RateLimitPolicy, type RateLimitResult } from '@kortix/shared/rate-limit';
import {
  MemoryRateLimiterStore,
  type MemoryRateLimiterStoreOptions,
  type PgRateLimitExecutor,
  type RateLimitPolicy as StoreRateLimitPolicy,
  type RateLimitResult as StoreRateLimitResult,
  type RateLimiterStore,
  TieredPgRateLimiterStore,
  type TieredPgRateLimiterStoreOptions,
} from '@kortix/shared/rate-limit-store';
import { sql, type SQL } from 'drizzle-orm';
import { db } from './db';

export {
  MemoryRateLimiterStore,
  TieredPgRateLimiterStore,
  type ConcurrencyLease,
  type MemoryRateLimiterStoreOptions,
  type PgRateLimitExecutor,
  type RateLimiterStore,
  type TieredPgErrorPolicy,
  type TieredPgRateLimiterStoreOptions,
} from '@kortix/shared/rate-limit-store';
export type DistributedRateLimitPolicy = StoreRateLimitPolicy;
export type DistributedRateLimitResult = StoreRateLimitResult;

export interface DrizzleExecuteTarget {
  execute: (query: SQL) => Promise<unknown>;
  transaction?: <T>(fn: (tx: DrizzleExecuteTarget) => Promise<T>) => Promise<T>;
}

function extractRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown[] }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

/**
 * Converts positional `$1, $2, ...` SQL into a Drizzle `SQL` chunk sequence
 * so `TieredPgRateLimiterStore` queries run through `db.execute` / `tx.execute`.
 */
export function buildParameterizedSql(text: string, params: unknown[]): SQL {
  const parts = text.split(/(\$\d+)/g);
  const chunks: SQL[] = [];
  for (const part of parts) {
    if (!part) continue;
    if (/^\$\d+$/.test(part)) {
      const index = Number.parseInt(part.slice(1), 10) - 1;
      chunks.push(sql`${params[index] ?? null}`);
    } else {
      chunks.push(sql.raw(part));
    }
  }
  return chunks.length > 0 ? sql.join(chunks, sql.raw('')) : sql.raw('');
}

/** Adapts Drizzle `db` (or any `{ execute, transaction }` target) to `PgRateLimitExecutor`. */
export function createDrizzlePgRateLimitExecutor(
  target: DrizzleExecuteTarget = db as unknown as DrizzleExecuteTarget,
): PgRateLimitExecutor {
  return {
    async query<T = Record<string, unknown>>(text: string, params: unknown[]): Promise<T[]> {
      const result = await target.execute(buildParameterizedSql(text, params));
      return extractRows<T>(result);
    },
    ...(typeof target.transaction === 'function'
      ? {
          transaction: <T>(fn: (tx: PgRateLimitExecutor) => Promise<T>): Promise<T> =>
            target.transaction!((tx) => fn(createDrizzlePgRateLimitExecutor(tx))),
        }
      : {}),
  };
}

export function isDistributedRateLimitEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.KORTIX_DISTRIBUTED_RATE_LIMIT === '1';
}

export interface CreateRateLimiterStoreOptions
  extends Omit<TieredPgRateLimiterStoreOptions, 'executor'>,
    MemoryRateLimiterStoreOptions {
  store?: RateLimiterStore;
  executor?: PgRateLimitExecutor;
  distributed?: boolean;
}

/**
 * Creates a `RateLimiterStore`: uses an injected `store`, else `TieredPgRateLimiterStore`
 * when `KORTIX_DISTRIBUTED_RATE_LIMIT=1` (or `distributed`/`executor` is given), else
 * `MemoryRateLimiterStore`.
 */
export function createRateLimiterStore(
  options: CreateRateLimiterStoreOptions = {},
): RateLimiterStore {
  if (options.store) return options.store;
  if (options.distributed ?? (Boolean(options.executor) || isDistributedRateLimitEnabled())) {
    return new TieredPgRateLimiterStore({
      executor: options.executor ?? createDrizzlePgRateLimitExecutor(),
      batchSize: options.batchSize,
      smallLimitThreshold: options.smallLimitThreshold,
      onPgError: options.onPgError,
      onError: options.onError,
      now: options.now,
      maxL1Buckets: options.maxL1Buckets,
    });
  }
  return new MemoryRateLimiterStore({
    now: options.now,
    maxBuckets: options.maxBuckets,
  });
}

let sharedStore: RateLimiterStore | null = null;
let sharedStoreDistributed: boolean | null = null;

/** Returns the shared process-level `RateLimiterStore`, lazily initialized from env. */
export function getRateLimiterStore(): RateLimiterStore {
  const distributed = isDistributedRateLimitEnabled();
  if (!sharedStore || sharedStoreDistributed !== distributed) {
    sharedStore = createRateLimiterStore({ distributed });
    sharedStoreDistributed = distributed;
  }
  return sharedStore;
}

/** Overrides the shared `RateLimiterStore` (e.g. in tests or custom wiring). */
export function setRateLimiterStore(store: RateLimiterStore | null): void {
  sharedStore = store;
  sharedStoreDistributed = store ? isDistributedRateLimitEnabled() : null;
}

export async function consumeDistributedRateLimit(
  key: string,
  policy: DistributedRateLimitPolicy,
  store: RateLimiterStore = getRateLimiterStore(),
): Promise<DistributedRateLimitResult> {
  return store.consume(key, policy);
}
