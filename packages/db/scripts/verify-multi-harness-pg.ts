import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import {
  TieredPgRateLimiterStore,
  type PgRateLimitExecutor,
} from '../../shared/src/rate-limit-store';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(SCRIPT_DIR, '..', 'migrations');

const PHASE_0_TO_3_MIGRATIONS = [
  '20261201000100000_project_sessions_harness.sql',
  '20261201000200000_project_sessions_harness_validate.sql',
  '20261201000300000_trace_id_harness_columns.sql',
  '20261201000400000_session_log_search_entries.sql',
  '20261201000500000_session_tasks_failed_summary.sql',
  '20261201000600000_session_tasks_status_validate.sql',
  '20261201000700000_rate_limit_buckets.sql',
] as const;

const WEIGHTED_ADMISSION_SQL = `
  SELECT
    COALESCE(SUM(w.weight) FILTER (WHERE w.project_id = $1::uuid), 0)::float8 AS project_weight,
    COALESCE(SUM(w.weight) FILTER (WHERE w.account_id = $2::uuid), 0)::float8 AS account_weight,
    COALESCE(SUM(w.weight) FILTER (WHERE w.account_id = $2::uuid AND w.harness = $3::text), 0)::float8 AS harness_weight,
    COALESCE(SUM(w.weight), 0)::float8 AS global_weight
  FROM (
    SELECT
      s.project_id,
      s.account_id,
      COALESCE(ps.harness, 'pi') AS harness,
      CASE
        WHEN COALESCE(ps.harness, 'pi') = 'deepseek-harness'
          AND COALESCE(ps.harness_options->'plugins', '[]'::jsonb) @> '["dsh-agent-teams"]'::jsonb
          THEN 3.0
        WHEN COALESCE(ps.harness, 'pi') = 'deepseek-harness' THEN 2.0
        WHEN COALESCE(ps.harness, 'pi') IN ('claude-code', 'codex') THEN 1.5
        ELSE 1.0
      END AS weight
    FROM kortix.session_sandboxes s
    LEFT JOIN kortix.project_sessions ps ON ps.session_id = s.session_id
    WHERE s.status IN ('active', 'provisioning')
    UNION ALL
    SELECT
      ps.project_id,
      ps.account_id,
      COALESCE(ps.harness, 'pi') AS harness,
      CASE
        WHEN COALESCE(ps.harness, 'pi') = 'deepseek-harness'
          AND COALESCE(ps.harness_options->'plugins', '[]'::jsonb) @> '["dsh-agent-teams"]'::jsonb
          THEN 3.0
        WHEN COALESCE(ps.harness, 'pi') = 'deepseek-harness' THEN 2.0
        WHEN COALESCE(ps.harness, 'pi') IN ('claude-code', 'codex') THEN 1.5
        ELSE 1.0
      END AS weight
    FROM kortix.project_sessions ps
    WHERE ps.status = 'provisioning'
      AND NOT EXISTS (
        SELECT 1 FROM kortix.session_sandboxes s2 WHERE s2.session_id = ps.session_id
      )
  ) w
`;

function getPgErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return undefined;
}

function createPoolRateLimitExecutor(pool: Pool): PgRateLimitExecutor {
  return {
    async query<T = Record<string, unknown>>(text: string, params: unknown[]): Promise<T[]> {
      const result = await pool.query(text, params);
      return result.rows as T[];
    },
    async transaction<T>(fn: (tx: PgRateLimitExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const txExecutor: PgRateLimitExecutor = {
          async query<R = Record<string, unknown>>(text: string, params: unknown[]): Promise<R[]> {
            const result = await client.query(text, params);
            return result.rows as R[];
          },
        };
        const value = await fn(txExecutor);
        await client.query('COMMIT');
        return value;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

async function setupPrePhase0Schema(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          CREATE ROLE anon NOLOGIN;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          CREATE ROLE authenticated NOLOGIN;
        END IF;
      END $$;

      DROP SCHEMA IF EXISTS kortix CASCADE;
      CREATE SCHEMA kortix;

      CREATE TABLE kortix.project_sessions (
        session_id text PRIMARY KEY,
        account_id uuid NOT NULL,
        project_id uuid NOT NULL,
        branch_name text NOT NULL DEFAULT 'main',
        status text NOT NULL DEFAULT 'queued',
        metadata jsonb DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE kortix.session_tasks (
        task_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id uuid NOT NULL,
        lead_session_id text NOT NULL REFERENCES kortix.project_sessions(session_id) ON DELETE CASCADE,
        seq integer NOT NULL,
        subject text NOT NULL,
        description text NOT NULL DEFAULT '',
        status varchar(16) NOT NULL DEFAULT 'pending',
        CONSTRAINT session_tasks_status_check CHECK (status IN ('pending', 'in_progress', 'completed'))
      );

      CREATE TABLE kortix.session_sandboxes (
        sandbox_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        session_id text NOT NULL UNIQUE,
        account_id uuid NOT NULL,
        project_id uuid NOT NULL,
        status text NOT NULL DEFAULT 'provisioning'
      );

      CREATE TABLE kortix.session_turns (
        turn_token text PRIMARY KEY,
        session_id text NOT NULL,
        sandbox_id uuid NOT NULL,
        project_id uuid NOT NULL,
        account_id uuid NOT NULL,
        state varchar(16) NOT NULL DEFAULT 'delivering'
      );

      CREATE TABLE kortix.gateway_request_logs (
        log_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        request_id text NOT NULL,
        account_id uuid NOT NULL,
        project_id uuid
      );
    `);
  } finally {
    client.release();
  }
}

async function verifyInvariant1Migrations(pool: Pool): Promise<void> {
  console.log('\n[1/4] Verifying verbatim Phase 0-3 migrations, CHECK constraints, RLS, and privileges...');

  const migClient = await pool.connect();
  try {
    for (const filename of PHASE_0_TO_3_MIGRATIONS) {
      const sqlText = readFileSync(resolve(MIGRATIONS_DIR, filename), 'utf8');
      await migClient.query(sqlText);
      console.log(`  applied verbatim: ${filename}`);
    }
    await migClient.query('RESET lock_timeout; RESET statement_timeout;');
  } finally {
    migClient.release();
  }

  // Verify validated CHECK constraints in pg_constraint
  const constraintRes = await pool.query<{ conname: string; convalidated: boolean }>(`
    SELECT c.conname, c.convalidated
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'kortix'
      AND c.conname IN ('project_sessions_harness_check', 'session_tasks_status_check')
    ORDER BY c.conname
  `);
  assert.equal(constraintRes.rows.length, 2, 'Expected both validated CHECK constraints in pg_constraint');
  for (const row of constraintRes.rows) {
    assert.equal(row.convalidated, true, `Constraint ${row.conname} must be validated`);
  }

  // Verify trace_id and harness_id columns exist on session_turns and gateway_request_logs
  const colsRes = await pool.query<{ table_name: string; column_name: string }>(`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'kortix'
      AND table_name IN ('session_turns', 'gateway_request_logs')
      AND column_name IN ('trace_id', 'harness_id')
    ORDER BY table_name, column_name
  `);
  assert.equal(colsRes.rows.length, 4, 'Expected trace_id and harness_id on both session_turns and gateway_request_logs');

  const accountId = randomUUID();
  const projectId = randomUUID();

  // Invalid harness rejected by CHECK (23514)
  await assert.rejects(
    async () => {
      await pool.query(
        `INSERT INTO kortix.project_sessions (session_id, account_id, project_id, harness)
         VALUES ($1, $2, $3, 'invalid-harness')`,
        [`sess-bad-${randomUUID()}`, accountId, projectId],
      );
    },
    (err: unknown) => getPgErrorCode(err) === '23514',
    'Invalid harness must fail project_sessions_harness_check with SQLSTATE 23514',
  );

  // Valid harnesses accepted
  const taskSessionId = `sess-task-${randomUUID()}`;
  await pool.query(
    `INSERT INTO kortix.project_sessions (session_id, account_id, project_id, harness)
     VALUES ($1, $2, $3, 'claude-code')`,
    [taskSessionId, accountId, projectId],
  );

  // Invalid session_tasks.status rejected by CHECK (23514)
  await assert.rejects(
    async () => {
      await pool.query(
        `INSERT INTO kortix.session_tasks (project_id, lead_session_id, seq, subject, status)
         VALUES ($1, $2, 1, 'bad task', 'cancelled')`,
        [projectId, taskSessionId],
      );
    },
    (err: unknown) => getPgErrorCode(err) === '23514',
    'Invalid session_tasks.status must fail session_tasks_status_check with SQLSTATE 23514',
  );

  // 'failed' status + summary accepted
  const insertedTask = await pool.query<{ status: string; summary: string | null }>(
    `INSERT INTO kortix.session_tasks (project_id, lead_session_id, seq, subject, status, summary)
     VALUES ($1, $2, 1, 'failed task', 'failed', 'Worker timed out after 30s')
     RETURNING status, summary`,
    [projectId, taskSessionId],
  );
  assert.equal(insertedTask.rows[0]?.status, 'failed');
  assert.equal(insertedTask.rows[0]?.summary, 'Worker timed out after 30s');

  // Verify RLS enabled, UNLOGGED on rate_limit_*, and zero privileges for anon/authenticated
  const protectedTables = [
    'session_log_search_entries',
    'rate_limit_buckets',
    'rate_limit_leases',
  ] as const;

  const rlsRes = await pool.query<{ relname: string; relrowsecurity: boolean; relpersistence: string }>(
    `SELECT c.relname, c.relrowsecurity, c.relpersistence
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'kortix' AND c.relname = ANY($1::text[])
     ORDER BY c.relname`,
    [protectedTables],
  );
  assert.equal(rlsRes.rows.length, 3, 'Expected all 3 RLS-protected tables to exist');
  for (const row of rlsRes.rows) {
    assert.equal(row.relrowsecurity, true, `RLS must be enabled on kortix.${row.relname}`);
    if (row.relname === 'rate_limit_buckets' || row.relname === 'rate_limit_leases') {
      assert.equal(row.relpersistence, 'u', `kortix.${row.relname} must be UNLOGGED`);
    }
  }

  const privileges = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  for (const role of ['anon', 'authenticated']) {
    for (const table of protectedTables) {
      for (const priv of privileges) {
        const privRes = await pool.query<{ allowed: boolean }>(
          `SELECT has_table_privilege($1, $2, $3) AS allowed`,
          [role, `kortix.${table}`, priv],
        );
        assert.equal(
          privRes.rows[0]?.allowed,
          false,
          `Role ${role} must have 0 ${priv} privilege on kortix.${table}`,
        );
      }
    }
  }

  console.log('  PASS: All 7 migrations applied verbatim, constraints validated, RLS enabled, anon/authenticated have 0 privileges.');
}

async function verifyInvariant2Fts(pool: Pool): Promise<void> {
  console.log('\n[2/4] Verifying PostgreSQL FTS (weights A/B/D, suffix file_paths, CASCADE, statement_timeout 57014)...');

  const accountId = randomUUID();
  const projectId = randomUUID();
  const claudeSessionId = `sess-fts-claude-${randomUUID()}`;
  const codexSessionId = `sess-fts-codex-${randomUUID()}`;

  await pool.query(
    `INSERT INTO kortix.project_sessions (session_id, account_id, project_id, harness)
     VALUES ($1, $3, $4, 'claude-code'), ($2, $3, $4, 'codex')`,
    [claudeSessionId, codexSessionId, accountId, projectId],
  );

  const now = new Date().toISOString();
  await pool.query(
    `INSERT INTO kortix.session_log_search_entries
       (session_id, message_id, account_id, project_id, thread_id, seq, harness, role, created_at, title_text, body_text, file_paths, tool_names)
     VALUES
       ($1, 'msg-title-a', $3, $4, 'thread-1', 1, 'claude-code', 'assistant', $5, 'Auth token rotation', 'Completed rollout', ARRAY['README.md']::text[], ARRAY['edit']::text[]),
       ($1, 'msg-file-b', $3, $4, 'thread-1', 2, 'claude-code', 'assistant', $5, 'Middleware update', 'Updated handler', ARRAY['apps/api/src/middleware/auth.ts']::text[], ARRAY['read']::text[]),
       ($2, 'msg-body-d', $3, $4, 'thread-2', 1, 'codex', 'user', $5, 'Database cleanup', 'Please review auth checks', ARRAY['packages/db/src/client.ts']::text[], ARRAY[]::text[])`,
    [claudeSessionId, codexSessionId, accountId, projectId, now],
  );

  // Rank order test: Weight A (title_text) > Weight B (file_paths) > Weight D (body_text)
  const rankRes = await pool.query<{ message_id: string; harness: string; fts_rank: number }>(
    `SELECT e.message_id, e.harness,
            ts_rank_cd(e.search, websearch_to_tsquery('simple'::regconfig, 'auth'))::float8 AS fts_rank
     FROM kortix.session_log_search_entries e
     JOIN kortix.project_sessions ps ON ps.session_id = e.session_id
     WHERE e.account_id = $1
       AND e.project_id = $2
       AND e.search @@ websearch_to_tsquery('simple'::regconfig, 'auth')
     ORDER BY fts_rank DESC`,
    [accountId, projectId],
  );
  assert.equal(rankRes.rows.length, 3, 'Expected all 3 rows across claude-code and codex to match');
  assert.deepEqual(
    rankRes.rows.map((r) => r.message_id),
    ['msg-title-a', 'msg-file-b', 'msg-body-d'],
    'Expected weight A > weight B > weight D ranking',
  );
  assert.ok(rankRes.rows[0]!.fts_rank > rankRes.rows[1]!.fts_rank, 'Weight A must rank strictly above weight B');
  assert.ok(rankRes.rows[1]!.fts_rank > rankRes.rows[2]!.fts_rank, 'Weight B must rank strictly above weight D');

  // Suffix file_paths match ('auth.ts' -> 'apps/api/src/middleware/auth.ts') + generated tsvector check
  const fileRes = await pool.query<{ message_id: string; file_paths: string[] }>(
    `SELECT e.message_id, e.file_paths
     FROM kortix.session_log_search_entries e
     WHERE e.account_id = $1
       AND e.project_id = $2
       AND e.search @@ websearch_to_tsquery('simple'::regconfig, 'auth ts')
       AND EXISTS (
         SELECT 1 FROM unnest(e.file_paths) AS fp
         WHERE lower(fp) = $3 OR lower(fp) LIKE ('%/' || $3) ESCAPE '\\'
       )`,
    [accountId, projectId, 'auth.ts'],
  );
  assert.equal(fileRes.rows.length, 1);
  assert.equal(fileRes.rows[0]?.message_id, 'msg-file-b');
  assert.deepEqual(fileRes.rows[0]?.file_paths, ['apps/api/src/middleware/auth.ts']);

  // ON DELETE CASCADE test
  await pool.query(`DELETE FROM kortix.project_sessions WHERE session_id = $1`, [codexSessionId]);
  const afterDeleteCodex = await pool.query<{ cnt: number }>(
    `SELECT count(*)::int AS cnt FROM kortix.session_log_search_entries WHERE session_id = $1`,
    [codexSessionId],
  );
  assert.equal(afterDeleteCodex.rows[0]?.cnt, 0, 'Deleting parent project_sessions row must CASCADE delete FTS entries');

  const remainingClaude = await pool.query<{ cnt: number }>(
    `SELECT count(*)::int AS cnt FROM kortix.session_log_search_entries WHERE session_id = $1`,
    [claudeSessionId],
  );
  assert.equal(remainingClaude.rows[0]?.cnt, 2, 'Unrelated session FTS entries must remain intact');

  // statement_timeout 57014 test
  const timeoutClient: PoolClient = await pool.connect();
  try {
    await timeoutClient.query('BEGIN');
    await timeoutClient.query(`SET LOCAL statement_timeout = '50ms'`);
    await assert.rejects(
      async () => {
        await timeoutClient.query('SELECT pg_sleep(0.2)');
      },
      (err: unknown) => getPgErrorCode(err) === '57014',
      'SET LOCAL statement_timeout = 50ms on pg_sleep(0.2) must raise SQLSTATE 57014',
    );
    await timeoutClient.query('ROLLBACK');
  } finally {
    timeoutClient.release();
  }

  console.log('  PASS: FTS weights A > B > D, suffix file_paths match, ON DELETE CASCADE, and statement_timeout SQLSTATE 57014 verified.');
}

async function verifyInvariant3RateLimiter(pool: Pool): Promise<void> {
  console.log('\n[3/4] Verifying TieredPgRateLimiterStore (cross-instance consume, expired same-owner lease renewal, 20-way race)...');

  const executor = createPoolRateLimitExecutor(pool);
  const pgErrors: unknown[] = [];
  let nowMs = Date.now();

  const storeA = new TieredPgRateLimiterStore({
    executor,
    onPgError: 'fail-closed',
    onError: (err) => pgErrors.push(err),
    now: () => nowMs,
  });
  const storeB = new TieredPgRateLimiterStore({
    executor,
    onPgError: 'fail-closed',
    onError: (err) => pgErrors.push(err),
    now: () => nowMs,
  });

  // Cross-instance small-limit consume() (limit=5, exact L2 coordination)
  const smallKey = `pg-verify-small:${randomUUID()}`;
  const r1 = await storeA.consume(smallKey, { limit: 5, windowMs: 60_000, cost: 3 });
  assert.equal(r1.allowed, true);
  assert.equal(r1.remaining, 2);

  const r2 = await storeB.consume(smallKey, { limit: 5, windowMs: 60_000, cost: 2 });
  assert.equal(r2.allowed, true);
  assert.equal(r2.remaining, 0);

  const r3 = await storeA.consume(smallKey, { limit: 5, windowMs: 60_000, cost: 1 });
  assert.equal(r3.allowed, false);
  assert.equal(r3.remaining, 0);

  const bucketRow = await pool.query<{ tokens_used: number }>(
    `SELECT tokens_used FROM kortix.rate_limit_buckets WHERE bucket_key = $1`,
    [smallKey],
  );
  assert.equal(bucketRow.rows[0]?.tokens_used, 5);

  // Cross-instance batched consume() (limit=100)
  const batchKey = `pg-verify-batch:${randomUUID()}`;
  const b1 = await storeA.consume(batchKey, { limit: 100, windowMs: 60_000, cost: 1 });
  const b2 = await storeB.consume(batchKey, { limit: 100, windowMs: 60_000, cost: 1 });
  assert.equal(b1.allowed, true);
  assert.equal(b2.allowed, true);
  const batchRow = await pool.query<{ tokens_used: number }>(
    `SELECT tokens_used FROM kortix.rate_limit_buckets WHERE bucket_key = $1`,
    [batchKey],
  );
  assert.ok((batchRow.rows[0]?.tokens_used ?? 0) >= 2, 'L2 bucket should hold leased batches from both stores');

  // Expired lease renewal for SAME (lease_key, owner_id)
  const renewKey = `pg-verify-renew:${randomUUID()}`;
  const lease1 = await storeA.acquireLease(renewKey, 4, 1_000, 'same-owner');
  assert.equal(lease1.acquired, true);
  assert.equal(lease1.activeCount, 1);

  nowMs += 2_000; // Past ttlMs (1000ms) -> expired row still exists in table until deleted
  const lease2 = await storeA.acquireLease(renewKey, 4, 5_000, 'same-owner');
  assert.equal(lease2.acquired, true, 'Expired lease renewal for same (lease_key, owner_id) must succeed');
  assert.equal(lease2.activeCount, 1);

  // Active renewal for same (lease_key, owner_id)
  nowMs += 500;
  const lease3 = await storeB.acquireLease(renewKey, 4, 5_000, 'same-owner');
  assert.equal(lease3.acquired, true, 'Active lease renewal for same (lease_key, owner_id) must succeed');
  assert.equal(lease3.activeCount, 1);
  await storeA.releaseLease(renewKey, 'same-owner');

  // 20 concurrent acquireLease() transactions with maxConcurrency = 4
  const raceKey = `pg-verify-race:${randomUUID()}`;
  const raceResults = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      storeA.acquireLease(raceKey, 4, 30_000, `owner-${i}`),
    ),
  );
  assert.equal(pgErrors.length, 0, `Expected zero PG errors, got: ${pgErrors.map(String).join('; ')}`);

  const acquired = raceResults.filter((r) => r.acquired);
  const rejected = raceResults.filter((r) => !r.acquired);
  assert.equal(acquired.length, 4, `Expected exactly 4 acquired leases, got ${acquired.length}`);
  assert.equal(rejected.length, 16, `Expected exactly 16 rejected leases, got ${rejected.length}`);

  const activeInPg = await pool.query<{ cnt: number }>(
    `SELECT count(*)::int AS cnt FROM kortix.rate_limit_leases WHERE lease_key = $1`,
    [raceKey],
  );
  assert.ok((activeInPg.rows[0]?.cnt ?? 99) <= 4, 'Active rows in rate_limit_leases must be <= 4');
  assert.equal(activeInPg.rows[0]?.cnt, 4);

  console.log('  PASS: Cross-instance consume(), same-owner expired lease renewal, and 20-way race (4/20 acquired) verified with 0 PG errors.');
}

async function tryWeightedAdmission(
  pool: Pool,
  params: {
    accountId: string;
    projectId: string;
    harness: string;
    harnessOptions?: Record<string, unknown>;
    requestedWeight: number;
    accountLimit: number;
  },
): Promise<{ admitted: boolean; accountWeightBefore: number }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '2000ms'`);
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('quota:account:' || $1))`, [
      params.accountId,
    ]);

    const res = await client.query<{
      project_weight: number;
      account_weight: number;
      harness_weight: number;
      global_weight: number;
    }>(WEIGHTED_ADMISSION_SQL, [params.projectId, params.accountId, params.harness]);

    const currentAccountWeight = Number(res.rows[0]?.account_weight ?? 0);
    if (currentAccountWeight + params.requestedWeight > params.accountLimit) {
      await client.query('ROLLBACK');
      return { admitted: false, accountWeightBefore: currentAccountWeight };
    }

    const sessionId = `sess-adm-${randomUUID()}`;
    await client.query(
      `INSERT INTO kortix.project_sessions (session_id, account_id, project_id, harness, harness_options, status)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'provisioning')`,
      [
        sessionId,
        params.accountId,
        params.projectId,
        params.harness,
        JSON.stringify(params.harnessOptions ?? {}),
      ],
    );
    await client.query(
      `INSERT INTO kortix.session_sandboxes (session_id, account_id, project_id, status)
       VALUES ($1, $2, $3, 'active')`,
      [sessionId, params.accountId, params.projectId],
    );
    await client.query('COMMIT');
    return { admitted: true, accountWeightBefore: currentAccountWeight };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function verifyInvariant4AdmissionGate(pool: Pool): Promise<void> {
  console.log('\n[4/4] Verifying SandboxAdmissionGate advisory lock, weights (3.0/1.5/1.0), 20-way race, and lock_timeout 55P03...');

  // Part A: Seed weights (dsh-agent-teams=3.0 + claude-code=1.5 + pi=1.0 => 5.5) and race 20 claude-code (1.5) against cap=10.0
  const accountA = randomUUID();
  const projectA = randomUUID();
  const seeds = [
    { harness: 'deepseek-harness', options: { plugins: ['dsh-agent-teams'] }, status: 'active' },
    { harness: 'claude-code', options: {}, status: 'active' },
    { harness: 'pi', options: {}, status: 'provisioning' },
  ] as const;

  for (const seed of seeds) {
    const sid = `sess-seed-${randomUUID()}`;
    await pool.query(
      `INSERT INTO kortix.project_sessions (session_id, account_id, project_id, harness, harness_options, status)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
      [sid, accountA, projectA, seed.harness, JSON.stringify(seed.options), seed.status],
    );
    await pool.query(
      `INSERT INTO kortix.session_sandboxes (session_id, account_id, project_id, status)
       VALUES ($1, $2, $3, $4)`,
      [sid, accountA, projectA, seed.status],
    );
  }

  const initialWeights = await pool.query<{ account_weight: number; harness_weight: number }>(
    WEIGHTED_ADMISSION_SQL,
    [projectA, accountA, 'claude-code'],
  );
  assert.equal(initialWeights.rows[0]?.account_weight, 5.5, 'Expected initial seeded weight 3.0 + 1.5 + 1.0 = 5.5');
  assert.equal(initialWeights.rows[0]?.harness_weight, 1.5);

  const uniformRace = await Promise.all(
    Array.from({ length: 20 }, () =>
      tryWeightedAdmission(pool, {
        accountId: accountA,
        projectId: projectA,
        harness: 'claude-code',
        requestedWeight: 1.5,
        accountLimit: 10.0,
      }),
    ),
  );
  const uniformAdmitted = uniformRace.filter((r) => r.admitted);
  const uniformRejected = uniformRace.filter((r) => !r.admitted);
  assert.equal(uniformAdmitted.length, 3, `Expected 3 admitted (5.5 + 3*1.5 = 10.0), got ${uniformAdmitted.length}`);
  assert.equal(uniformRejected.length, 17);

  const afterUniform = await pool.query<{ account_weight: number }>(WEIGHTED_ADMISSION_SQL, [
    projectA,
    accountA,
    'claude-code',
  ]);
  assert.equal(afterUniform.rows[0]?.account_weight, 10.0);

  // Part B: 20 concurrent mixed-harness admissions (3.0, 1.5, 1.0) against accountLimit = 9.0
  const accountB = randomUUID();
  const projectB = randomUUID();
  const mixedPlans = Array.from({ length: 20 }, (_, i) => {
    if (i % 3 === 0) {
      return { harness: 'deepseek-harness', harnessOptions: { plugins: ['dsh-agent-teams'] }, weight: 3.0 };
    }
    if (i % 3 === 1) {
      return { harness: 'claude-code', harnessOptions: {}, weight: 1.5 };
    }
    return { harness: 'pi', harnessOptions: {}, weight: 1.0 };
  });

  const mixedRace = await Promise.all(
    mixedPlans.map((plan) =>
      tryWeightedAdmission(pool, {
        accountId: accountB,
        projectId: projectB,
        harness: plan.harness,
        harnessOptions: plan.harnessOptions,
        requestedWeight: plan.weight,
        accountLimit: 9.0,
      }).then((res) => ({ ...res, weight: plan.weight })),
    ),
  );

  const expectedMixedTotal = mixedRace
    .filter((r) => r.admitted)
    .reduce((sum, r) => sum + r.weight, 0);
  const afterMixed = await pool.query<{ account_weight: number }>(WEIGHTED_ADMISSION_SQL, [
    projectB,
    accountB,
    'pi',
  ]);
  assert.ok(expectedMixedTotal > 0 && expectedMixedTotal <= 9.0, `Mixed total ${expectedMixedTotal} must be <= 9.0`);
  assert.equal(afterMixed.rows[0]?.account_weight, expectedMixedTotal);

  // Part C: Lock contention SQLSTATE 55P03
  const lockAccount = randomUUID();
  const connA = await pool.connect();
  const connB = await pool.connect();
  try {
    await connA.query('BEGIN');
    await connA.query(`SELECT pg_advisory_xact_lock(hashtext('quota:account:' || $1))`, [lockAccount]);

    await connB.query('BEGIN');
    await connB.query(`SET LOCAL lock_timeout = '100ms'`);
    await assert.rejects(
      async () => {
        await connB.query(`SELECT pg_advisory_xact_lock(hashtext('quota:account:' || $1))`, [lockAccount]);
      },
      (err: unknown) => getPgErrorCode(err) === '55P03',
      'Contended pg_advisory_xact_lock with lock_timeout = 100ms must raise SQLSTATE 55P03',
    );
    await connB.query('ROLLBACK');
    await connA.query('COMMIT');
  } finally {
    connB.release();
    connA.release();
  }

  console.log(
    `  PASS: Weighted admission (5.5 + 3*1.5 = 10.0, mixed=${expectedMixedTotal}/9.0) and advisory lock timeout SQLSTATE 55P03 verified.`,
  );
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  assert.ok(databaseUrl, 'DATABASE_URL environment variable is required');

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 30,
  });

  try {
    await setupPrePhase0Schema(pool);
    await verifyInvariant1Migrations(pool);
    await verifyInvariant2Fts(pool);
    await verifyInvariant3RateLimiter(pool);
    await verifyInvariant4AdmissionGate(pool);
    console.log('\nALL MULTI-HARNESS POSTGRESQL INVARIANTS VERIFIED PASS.');
  } finally {
    await pool.end();
  }
}

await main();
