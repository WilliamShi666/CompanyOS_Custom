/**
 * Default postgres.js main-pool limit for one Kortix API process.
 *
 * 5 (2026-09-27 incident): one connection of the former 6 was silently spent
 * by the base-move LISTEN/NOTIFY subscription (`apps/api/src/shared/pg-broadcast.ts`),
 * which `database-capacity.ts` did not count — the same deploy produced
 * SQLSTATE `53300` until the ceiling counted every pool.
 *
 * 10 (multi-harness Phase 0): calibrated for multi-harness concurrency
 * against the rolling-deployment envelope in `apps/api/src/shared/database-capacity.ts`:
 * 10 × 2 × (10 + 2 + 1) + 1 × 2 × (10 + 2 + 1 + 1) = 288 ≤ 365 API connections
 * (397 usable minus the 32 non-API reserve).
 */
export const DEFAULT_DB_POOL_MAX = 10;
