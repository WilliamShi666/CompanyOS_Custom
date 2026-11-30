import { describe, expect, test } from 'bun:test';
import {
  MemoryRateLimiterStore,
  type PgRateLimitExecutor,
  TieredPgRateLimiterStore,
} from './rate-limit-store';

interface SimulatedBucketRow {
  windowStartMs: number;
  windowMs: number;
  tokensUsed: number;
  expiresAtMs: number;
}

interface SimulatedTxContext {
  heldLocks: Set<string>;
}

class SimulatedPgRateLimitExecutor implements PgRateLimitExecutor {
  readonly buckets = new Map<string, SimulatedBucketRow>();
  readonly leases = new Map<string, Map<string, number>>();
  readonly queries: Array<{ sql: string; params: unknown[] }> = [];
  private readonly activeAdvisoryLocks = new Map<string, Array<() => void>>();
  private defaultConnTx: SimulatedTxContext | null = null;
  failNext = false;
  alwaysFail = false;

  createClient(withTransaction = false): PgRateLimitExecutor {
    let connTx: SimulatedTxContext | null = null;
    const executor: PgRateLimitExecutor = {
      query: <T = Record<string, unknown>>(text: string, params: unknown[]) =>
        this.executeQuery<T>(text, params, {
          getTx: () => connTx,
          setTx: (tx) => {
            connTx = tx;
          },
        }),
    };
    if (withTransaction) {
      executor.transaction = <T>(fn: (tx: PgRateLimitExecutor) => Promise<T>) =>
        this.runInTransaction(fn);
    }
    return executor;
  }

  async runInTransaction<T>(fn: (tx: PgRateLimitExecutor) => Promise<T>): Promise<T> {
    const txCtx: SimulatedTxContext = { heldLocks: new Set() };
    const txExecutor: PgRateLimitExecutor = {
      query: <R = Record<string, unknown>>(text: string, params: unknown[]) =>
        this.executeQuery<R>(text, params, {
          getTx: () => txCtx,
          setTx: () => {},
        }),
    };
    try {
      return await fn(txExecutor);
    } finally {
      this.releaseAdvisoryLocks(txCtx);
    }
  }

  async query<T = Record<string, unknown>>(text: string, params: unknown[]): Promise<T[]> {
    return this.executeQuery<T>(text, params, {
      getTx: () => this.defaultConnTx,
      setTx: (tx) => {
        this.defaultConnTx = tx;
      },
    });
  }

  private async acquireAdvisoryLock(lockKey: string, txCtx: SimulatedTxContext | null): Promise<void> {
    if (!this.activeAdvisoryLocks.has(lockKey)) {
      this.activeAdvisoryLocks.set(lockKey, []);
    } else if (!txCtx || !txCtx.heldLocks.has(lockKey)) {
      await new Promise<void>((resolve) => {
        this.activeAdvisoryLocks.get(lockKey)!.push(resolve);
      });
    }
    if (txCtx) {
      txCtx.heldLocks.add(lockKey);
    } else {
      // Outside an explicit transaction, a statement-scoped lock would release immediately.
      this.releaseOneAdvisoryLock(lockKey);
    }
  }

  private releaseOneAdvisoryLock(lockKey: string): void {
    const waiters = this.activeAdvisoryLocks.get(lockKey);
    if (!waiters) return;
    const next = waiters.shift();
    if (next) {
      next();
    } else {
      this.activeAdvisoryLocks.delete(lockKey);
    }
  }

  private releaseAdvisoryLocks(txCtx: SimulatedTxContext): void {
    for (const lockKey of txCtx.heldLocks) {
      this.releaseOneAdvisoryLock(lockKey);
    }
    txCtx.heldLocks.clear();
  }

  private async executeQuery<T = Record<string, unknown>>(
    text: string,
    params: unknown[],
    txSlot: { getTx: () => SimulatedTxContext | null; setTx: (tx: SimulatedTxContext | null) => void },
  ): Promise<T[]> {
    this.queries.push({ sql: text, params });
    if (this.alwaysFail || this.failNext) {
      this.failNext = false;
      throw new Error('simulated pg connection failure');
    }

    const trimmed = text.trim();

    if (trimmed === 'BEGIN') {
      if (txSlot.getTx()) {
        throw new Error('simulated pg error: BEGIN inside active transaction');
      }
      txSlot.setTx({ heldLocks: new Set() });
      return [] as T[];
    }

    if (trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
      const tx = txSlot.getTx();
      if (tx) {
        this.releaseAdvisoryLocks(tx);
        txSlot.setTx(null);
      }
      return [] as T[];
    }

    if (trimmed.includes('INSERT INTO kortix.rate_limit_buckets')) {
      const [key, nowIso, windowMsRaw, requestedRaw, expiresIso, limitRaw] = params as [
        string,
        string,
        number,
        number,
        string,
        number,
      ];
      const nowMs = Date.parse(nowIso);
      const windowMs = Number(windowMsRaw);
      const requested = Number(requestedRaw);
      const expiresAtMs = Date.parse(expiresIso);
      const limit = Number(limitRaw);

      const existing = this.buckets.get(key);
      if (!existing || existing.expiresAtMs <= nowMs) {
        if (requested <= limit) {
          const row: SimulatedBucketRow = {
            windowStartMs: nowMs,
            windowMs,
            tokensUsed: requested,
            expiresAtMs,
          };
          this.buckets.set(key, row);
          return [
            {
              granted: true,
              tokens_used: row.tokensUsed,
              expires_at: new Date(row.expiresAtMs),
            } as unknown as T,
          ];
        }
        return [
          {
            granted: false,
            tokens_used: 0,
            expires_at: new Date(expiresAtMs),
          } as unknown as T,
        ];
      }

      if (existing.tokensUsed + requested <= limit) {
        existing.tokensUsed += requested;
        return [
          {
            granted: true,
            tokens_used: existing.tokensUsed,
            expires_at: new Date(existing.expiresAtMs),
          } as unknown as T,
        ];
      }

      return [
        {
          granted: false,
          tokens_used: existing.tokensUsed,
          expires_at: new Date(existing.expiresAtMs),
        } as unknown as T,
      ];
    }

    if (trimmed.startsWith('SELECT pg_advisory_xact_lock')) {
      const [key] = params as [string];
      await this.acquireAdvisoryLock(`rate_limit_lease:${key}`, txSlot.getTx());
      return [] as T[];
    }

    if (
      trimmed.includes('DELETE FROM kortix.rate_limit_leases') &&
      trimmed.includes('INSERT INTO kortix.rate_limit_leases')
    ) {
      throw new Error('ON CONFLICT DO UPDATE command cannot affect row a second time');
    }

    if (
      trimmed.startsWith('DELETE FROM kortix.rate_limit_leases') &&
      trimmed.includes('expires_at <=')
    ) {
      const [key, nowIso] = params as [string, string];
      const nowMs = Date.parse(nowIso);
      const owners = this.leases.get(key);
      if (owners) {
        for (const [id, exp] of owners) {
          if (exp <= nowMs) {
            owners.delete(id);
          }
        }
        if (owners.size === 0) {
          this.leases.delete(key);
        }
      }
      return [] as T[];
    }

    if (
      trimmed.includes('FROM kortix.rate_limit_leases') &&
      trimmed.includes('active_count') &&
      trimmed.includes('already_owned')
    ) {
      await Promise.resolve();
      const [key, ownerId, nowIso] = params as [string, string, string];
      const nowMs = Date.parse(nowIso);
      const owners = this.leases.get(key);
      let activeCount = 0;
      let alreadyOwned = false;
      if (owners) {
        for (const [id, exp] of owners) {
          if (exp > nowMs) {
            activeCount += 1;
            if (id === ownerId) {
              alreadyOwned = true;
            }
          }
        }
      }
      return [
        {
          active_count: activeCount,
          already_owned: activeCount > 0 ? alreadyOwned : null,
        } as unknown as T,
      ];
    }

    if (trimmed.startsWith('INSERT INTO kortix.rate_limit_leases')) {
      await Promise.resolve();
      const [key, ownerId, expiresIso] = params as [string, string, string];
      const expiresAtMs = Date.parse(expiresIso);
      let owners = this.leases.get(key);
      if (!owners) {
        owners = new Map<string, number>();
        this.leases.set(key, owners);
      }
      owners.set(ownerId, expiresAtMs);
      return [{ expires_at: new Date(expiresAtMs) } as unknown as T];
    }

    if (trimmed.startsWith('DELETE FROM kortix.rate_limit_leases') && trimmed.includes('owner_id =')) {
      const [key, ownerId] = params as [string, string];
      const owners = this.leases.get(key);
      if (owners) {
        owners.delete(ownerId);
        if (owners.size === 0) {
          this.leases.delete(key);
        }
      }
      return [] as T[];
    }

    throw new Error(`Unexpected SQL in simulated executor: ${text}`);
  }

  bucketQueryCount(): number {
    return this.queries.filter((q) => q.sql.includes('kortix.rate_limit_buckets')).length;
  }
}

describe('MemoryRateLimiterStore', () => {
  test('enforces fixed-window quota and resets after windowMs', async () => {
    let now = 1_000_000;
    const store = new MemoryRateLimiterStore({ now: () => now });
    const policy = { limit: 3, windowMs: 10_000 };

    const r1 = await store.consume('user:1', policy);
    expect(r1).toEqual({ allowed: true, remaining: 2, resetAtMs: 1_010_000, retryAfterMs: 0 });

    const r2 = await store.consume('user:1', policy);
    expect(r2).toEqual({ allowed: true, remaining: 1, resetAtMs: 1_010_000, retryAfterMs: 0 });

    const r3 = await store.consume('user:1', policy);
    expect(r3).toEqual({ allowed: true, remaining: 0, resetAtMs: 1_010_000, retryAfterMs: 0 });

    now += 2_500;
    const r4 = await store.consume('user:1', policy);
    expect(r4).toEqual({
      allowed: false,
      remaining: 0,
      resetAtMs: 1_010_000,
      retryAfterMs: 7_500,
    });

    // Advance past window expiry: bucket resets cleanly.
    now = 1_010_000;
    const r5 = await store.consume('user:1', policy);
    expect(r5).toEqual({ allowed: true, remaining: 2, resetAtMs: 1_020_000, retryAfterMs: 0 });
  });

  test('supports weighted cost and zero-limit denial', async () => {
    const now = 5_000;
    const store = new MemoryRateLimiterStore({ now: () => now });

    expect(await store.consume('k', { limit: 5, windowMs: 1_000, cost: 3 })).toEqual({
      allowed: true,
      remaining: 2,
      resetAtMs: 6_000,
      retryAfterMs: 0,
    });
    expect(await store.consume('k', { limit: 5, windowMs: 1_000, cost: 3 })).toEqual({
      allowed: false,
      remaining: 2,
      resetAtMs: 6_000,
      retryAfterMs: 1_000,
    });
    expect(await store.consume('zero', { limit: 0, windowMs: 1_000 })).toEqual({
      allowed: false,
      remaining: 0,
      resetAtMs: 6_000,
      retryAfterMs: 1_000,
    });
  });

  test('acquires, denies at cap, expires by TTL, and releases concurrency leases', async () => {
    let now = 10_000;
    const store = new MemoryRateLimiterStore({ now: () => now });

    const l1 = await store.acquireLease('prov:a', 2, 5_000, 'owner-1');
    expect(l1).toEqual({
      acquired: true,
      key: 'prov:a',
      ownerId: 'owner-1',
      activeCount: 1,
      maxConcurrency: 2,
      expiresAtMs: 15_000,
    });

    const l2 = await store.acquireLease('prov:a', 2, 5_000, 'owner-2');
    expect(l2.acquired).toBe(true);
    expect(l2.activeCount).toBe(2);

    // 3rd distinct owner is rejected while 2 are active.
    const l3 = await store.acquireLease('prov:a', 2, 5_000, 'owner-3');
    expect(l3).toEqual({
      acquired: false,
      key: 'prov:a',
      ownerId: 'owner-3',
      activeCount: 2,
      maxConcurrency: 2,
      expiresAtMs: 0,
    });

    // Existing owner can renew idempotently.
    now += 1_000;
    const l1Renew = await store.acquireLease('prov:a', 2, 5_000, 'owner-1');
    expect(l1Renew.acquired).toBe(true);
    expect(l1Renew.expiresAtMs).toBe(16_000);
    expect(l1Renew.activeCount).toBe(2);

    // Advance past owner-2 TTL (15_000), while owner-1 is still valid until 16_000.
    now = 15_000;
    const l3AfterExpiry = await store.acquireLease('prov:a', 2, 5_000, 'owner-3');
    expect(l3AfterExpiry.acquired).toBe(true);
    expect(l3AfterExpiry.activeCount).toBe(2);

    // Explicit release frees a slot immediately.
    await store.releaseLease('prov:a', 'owner-1');
    const l4 = await store.acquireLease('prov:a', 2, 5_000, 'owner-4');
    expect(l4.acquired).toBe(true);
    expect(l4.activeCount).toBe(2);
  });
});

describe('TieredPgRateLimiterStore', () => {
  test('L1 batch leasing limits 50 local consume() calls to 1 L2 PG round-trip', async () => {
    const now = 100_000;
    const pg = new SimulatedPgRateLimitExecutor();
    const store = new TieredPgRateLimiterStore({
      executor: pg,
      batchSize: 50,
      now: () => now,
    });
    const policy = { limit: 1_000, windowMs: 60_000 };

    for (let i = 0; i < 50; i++) {
      const res = await store.consume('org:big', policy);
      expect(res.allowed).toBe(true);
      expect(res.remaining).toBe(1_000 - (i + 1));
    }
    expect(pg.bucketQueryCount()).toBe(1);

    // 51st call triggers the second L2 batch lease.
    const r51 = await store.consume('org:big', policy);
    expect(r51.allowed).toBe(true);
    expect(r51.remaining).toBe(949);
    expect(pg.bucketQueryCount()).toBe(2);
  });

  test('coalesces concurrent same-key bursts into a single L2 batch lease', async () => {
    const now = 100_000;
    const pg = new SimulatedPgRateLimitExecutor();
    const store = new TieredPgRateLimiterStore({
      executor: pg,
      batchSize: 50,
      now: () => now,
    });
    const policy = { limit: 1_000, windowMs: 60_000 };

    const results = await Promise.all(
      Array.from({ length: 50 }, () => store.consume('org:burst', policy)),
    );
    expect(results.every((r) => r.allowed)).toBe(true);
    expect(pg.bucketQueryCount()).toBe(1);
  });

  test('small limits (limit = 5) accurately reject the 6th call across two replicas', async () => {
    let now = 200_000;
    const pg = new SimulatedPgRateLimitExecutor();
    const replicaA = new TieredPgRateLimiterStore({ executor: pg, now: () => now });
    const replicaB = new TieredPgRateLimiterStore({ executor: pg, now: () => now });
    const policy = { limit: 5, windowMs: 30_000 };

    expect((await replicaA.consume('key:small', policy)).allowed).toBe(true);
    expect((await replicaB.consume('key:small', policy)).allowed).toBe(true);
    expect((await replicaA.consume('key:small', policy)).allowed).toBe(true);
    expect((await replicaB.consume('key:small', policy)).allowed).toBe(true);
    const fifth = await replicaA.consume('key:small', policy);
    expect(fifth.allowed).toBe(true);
    expect(fifth.remaining).toBe(0);

    const sixth = await replicaB.consume('key:small', policy);
    expect(sixth.allowed).toBe(false);
    expect(sixth.remaining).toBe(0);
    expect(sixth.retryAfterMs).toBe(30_000);

    // After window expires, both replicas can consume again.
    now += 30_000;
    expect((await replicaB.consume('key:small', policy)).allowed).toBe(true);
  });

  test('falls back to needed cost at tail of window when full batch does not fit', async () => {
    const now = 300_000;
    const pg = new SimulatedPgRateLimitExecutor();
    const replicaA = new TieredPgRateLimiterStore({
      executor: pg,
      batchSize: 50,
      now: () => now,
    });
    const replicaB = new TieredPgRateLimiterStore({
      executor: pg,
      batchSize: 50,
      now: () => now,
    });
    const policy = { limit: 200, windowMs: 60_000 };

    // Replica A leases 50, then Replica B consumes 140 across weighted requests (leaves 10 in L2).
    expect((await replicaA.consume('tail', policy)).allowed).toBe(true);
    expect((await replicaB.consume('tail', { ...policy, cost: 140 })).allowed).toBe(true);

    // Exhaust Replica A's remaining 49 L1 tokens.
    for (let i = 0; i < 49; i++) {
      expect((await replicaA.consume('tail', policy)).allowed).toBe(true);
    }

    // Next call on Replica A wants batch 50, which exceeds the 10 remaining in L2,
    // so it retries with needed=1 and succeeds.
    const tailHit = await replicaA.consume('tail', policy);
    expect(tailHit.allowed).toBe(true);
    expect(tailHit.remaining).toBe(9);
  });

  test('caps concurrency leases across two replicas and releases cleanly', async () => {
    let now = 400_000;
    const pg = new SimulatedPgRateLimitExecutor();
    // Test optional transaction() path on one replica and default BEGIN/COMMIT path on the other.
    const txExecutor = pg.createClient(true);
    const replicaA = new TieredPgRateLimiterStore({ executor: txExecutor, now: () => now });
    const replicaB = new TieredPgRateLimiterStore({ executor: pg, now: () => now });

    const a1 = await replicaA.acquireLease('upstream:anthropic', 2, 10_000, 'req-a1');
    expect(a1.acquired).toBe(true);
    expect(a1.activeCount).toBe(1);

    const b1 = await replicaB.acquireLease('upstream:anthropic', 2, 10_000, 'req-b1');
    expect(b1.acquired).toBe(true);
    expect(b1.activeCount).toBe(2);

    const a2 = await replicaA.acquireLease('upstream:anthropic', 2, 10_000, 'req-a2');
    expect(a2.acquired).toBe(false);
    expect(a2.activeCount).toBe(2);

    // Release from Replica A unblocks Replica B for a new owner.
    await replicaA.releaseLease('upstream:anthropic', 'req-a1');
    const b2 = await replicaB.acquireLease('upstream:anthropic', 2, 10_000, 'req-b2');
    expect(b2.acquired).toBe(true);
    expect(b2.activeCount).toBe(2);

    // TTL expiry frees expired leases on subsequent acquire.
    now += 10_000;
    const a3 = await replicaA.acquireLease('upstream:anthropic', 2, 10_000, 'req-a3');
    expect(a3.acquired).toBe(true);
    expect(a3.activeCount).toBe(1);
  });

  test('renews an expired lease for the same (lease_key, owner_id) across separate DELETE and INSERT statements', async () => {
    let now = 450_000;
    const pg = new SimulatedPgRateLimitExecutor();
    const txStore = new TieredPgRateLimiterStore({
      executor: pg.createClient(true),
      onPgError: 'fail-closed',
      now: () => now,
    });
    const noTxStore = new TieredPgRateLimiterStore({
      executor: pg.createClient(false),
      onPgError: 'fail-closed',
      now: () => now,
    });

    // Acquire, let it expire, then renew with the exact same (lease_key, owner_id) via tx path.
    const first = await txStore.acquireLease('upstream:openai', 1, 5_000, 'owner-same');
    expect(first).toEqual({
      acquired: true,
      key: 'upstream:openai',
      ownerId: 'owner-same',
      activeCount: 1,
      maxConcurrency: 1,
      expiresAtMs: 455_000,
    });

    now += 5_000;
    const renewedTx = await txStore.acquireLease('upstream:openai', 1, 5_000, 'owner-same');
    expect(renewedTx).toEqual({
      acquired: true,
      key: 'upstream:openai',
      ownerId: 'owner-same',
      activeCount: 1,
      maxConcurrency: 1,
      expiresAtMs: 460_000,
    });

    // Expire again, then renew with the exact same (lease_key, owner_id) via BEGIN/COMMIT path.
    now += 5_000;
    const renewedNoTx = await noTxStore.acquireLease('upstream:openai', 1, 5_000, 'owner-same');
    expect(renewedNoTx).toEqual({
      acquired: true,
      key: 'upstream:openai',
      ownerId: 'owner-same',
      activeCount: 1,
      maxConcurrency: 1,
      expiresAtMs: 465_000,
    });
  });

  test('serializes concurrent acquisitions via pg_advisory_xact_lock and never exceeds maxConcurrency', async () => {
    const now = 480_000;
    const pg = new SimulatedPgRateLimitExecutor();
    // Test concurrent acquisitions across both transaction() and BEGIN/COMMIT clients.
    const stores = Array.from({ length: 6 }, (_, idx) =>
      new TieredPgRateLimiterStore({
        executor: pg.createClient(idx % 2 === 0),
        onPgError: 'fail-closed',
        now: () => now,
      }),
    );

    const results = await Promise.all(
      stores.map((store, idx) => store.acquireLease('upstream:concurrent', 2, 10_000, `owner-${idx}`)),
    );

    const granted = results.filter((r) => r.acquired);
    const denied = results.filter((r) => !r.acquired);
    expect(granted).toHaveLength(2);
    expect(denied).toHaveLength(4);
    expect(pg.leases.get('upstream:concurrent')?.size).toBe(2);
    expect(Math.max(...results.map((r) => r.activeCount))).toBe(2);
  });

  test('handles transient L2 PG errors safely for l1-fallback, fail-open, and fail-closed', async () => {
    const now = 500_000;
    const errors: unknown[] = [];

    // 1. l1-fallback (default): enforces local limits while PG is unreachable, then recovers.
    const pgFallback = new SimulatedPgRateLimitExecutor();
    const fallbackStore = new TieredPgRateLimiterStore({
      executor: pgFallback,
      onPgError: 'l1-fallback',
      onError: (e) => errors.push(e),
      now: () => now,
    });
    pgFallback.alwaysFail = true;

    expect((await fallbackStore.consume('outage', { limit: 2, windowMs: 10_000 })).allowed).toBe(true);
    expect((await fallbackStore.consume('outage', { limit: 2, windowMs: 10_000 })).allowed).toBe(true);
    expect((await fallbackStore.consume('outage', { limit: 2, windowMs: 10_000 })).allowed).toBe(false);

    expect((await fallbackStore.acquireLease('lease', 1, 5_000, 'o1')).acquired).toBe(true);
    expect((await fallbackStore.acquireLease('lease', 1, 5_000, 'o2')).acquired).toBe(false);
    await fallbackStore.releaseLease('lease', 'o1');
    expect((await fallbackStore.acquireLease('lease', 1, 5_000, 'o2')).acquired).toBe(true);

    // Recover PG and verify normal L2 operation resumes.
    pgFallback.alwaysFail = false;
    expect((await fallbackStore.consume('recovered', { limit: 5, windowMs: 10_000 })).allowed).toBe(true);
    expect(pgFallback.buckets.get('recovered')?.tokensUsed).toBe(1);

    // 2. fail-open: allows requests and leases on PG error.
    const pgOpen = new SimulatedPgRateLimitExecutor();
    pgOpen.alwaysFail = true;
    const openStore = new TieredPgRateLimiterStore({
      executor: pgOpen,
      onPgError: 'fail-open',
      onError: (e) => errors.push(e),
      now: () => now,
    });
    expect((await openStore.consume('k', { limit: 1, windowMs: 10_000 })).allowed).toBe(true);
    expect((await openStore.acquireLease('k', 1, 5_000, 'o1')).acquired).toBe(true);

    // 3. fail-closed: denies requests and leases on PG error.
    const pgClosed = new SimulatedPgRateLimitExecutor();
    pgClosed.alwaysFail = true;
    const closedStore = new TieredPgRateLimiterStore({
      executor: pgClosed,
      onPgError: 'fail-closed',
      onError: (e) => errors.push(e),
      now: () => now,
    });
    expect((await closedStore.consume('k', { limit: 10, windowMs: 10_000 })).allowed).toBe(false);
    expect((await closedStore.acquireLease('k', 5, 5_000, 'o1')).acquired).toBe(false);

    expect(errors.length).toBeGreaterThanOrEqual(9);
  });
});
