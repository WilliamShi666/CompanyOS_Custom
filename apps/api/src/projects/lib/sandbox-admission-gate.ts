import type { HarnessId } from '@kortix/api-contract';
import { sql, type SQL } from 'drizzle-orm';
import { RUNNING_SANDBOX_STATUSES } from '../session-turn-ledger';
import { isUuid } from '../../shared/validate';

export type SandboxAdmissionScope = 'project' | 'account' | 'harness' | 'global';

export const HARNESS_ADMISSION_WEIGHT: Record<HarnessId, number> = {
  pi: 1.0,
  'pi-minimal': 1.0,
  hermes: 1.0,
  'claude-code': 1.5,
  codex: 1.5,
  'deepseek-harness': 2.0,
};

export const DSH_TEAM_ADMISSION_WEIGHT = 3.0;

export const DEFAULT_SANDBOX_WEIGHT_LIMITS: SandboxAdmissionLimits = {
  project: 100,
  account: 250,
  harness: 150,
  global: 1000,
};

export interface SandboxAdmissionLimits {
  project: number;
  account: number;
  harness: number;
  global: number;
}

export interface SandboxAdmissionInput {
  accountId: string;
  projectId: string;
  harness: HarnessId | string;
  harnessOptions?: Record<string, unknown> | null;
  teamEnabled?: boolean;
}

export interface SandboxAdmissionWeights {
  project: number;
  account: number;
  harness: number;
  global: number;
}

export interface SandboxAdmissionResult {
  weight: number;
  weights: SandboxAdmissionWeights;
}

export interface SandboxAdmissionTx {
  execute: (query: SQL) => Promise<unknown>;
}

export class SandboxConcurrencyLimitError extends Error {
  readonly status = 429 as const;
  readonly code = 'sandbox_concurrency_limit' as const;
  readonly scope: SandboxAdmissionScope;
  readonly currentWeight: number;
  readonly requestedWeight: number;
  readonly limit: number;

  constructor(params: {
    scope: SandboxAdmissionScope;
    currentWeight: number;
    requestedWeight: number;
    limit: number;
    message?: string;
  }) {
    const message =
      params.message ??
      `Sandbox concurrency limit exceeded for ${params.scope}: current weight ${params.currentWeight} + requested ${params.requestedWeight} > limit ${params.limit}`;
    super(message);
    this.name = 'SandboxConcurrencyLimitError';
    this.scope = params.scope;
    this.currentWeight = params.currentWeight;
    this.requestedWeight = params.requestedWeight;
    this.limit = params.limit;
  }
}

function parsePositiveLimit(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Resolve 4-tier sandbox weight limits from environment variables with enterprise defaults. */
export function resolveSandboxAdmissionLimits(
  env: Record<string, string | undefined> = process.env,
): SandboxAdmissionLimits {
  return {
    project: parsePositiveLimit(
      env.KORTIX_SANDBOX_WEIGHT_LIMIT_PROJECT,
      DEFAULT_SANDBOX_WEIGHT_LIMITS.project,
    ),
    account: parsePositiveLimit(
      env.KORTIX_SANDBOX_WEIGHT_LIMIT_ACCOUNT,
      DEFAULT_SANDBOX_WEIGHT_LIMITS.account,
    ),
    harness: parsePositiveLimit(
      env.KORTIX_SANDBOX_WEIGHT_LIMIT_HARNESS,
      DEFAULT_SANDBOX_WEIGHT_LIMITS.harness,
    ),
    global: parsePositiveLimit(
      env.KORTIX_SANDBOX_WEIGHT_LIMIT_GLOBAL,
      DEFAULT_SANDBOX_WEIGHT_LIMITS.global,
    ),
  };
}

/** Compute weighted sandbox admission cost for a harness and its options. */
export function computeSandboxAdmissionWeight(
  harness: HarnessId | string | null | undefined,
  harnessOptions?: Record<string, unknown> | null,
  teamEnabled?: boolean,
): number {
  const plugins = harnessOptions?.plugins;
  const dshTeamEnabled =
    teamEnabled === true ||
    (Array.isArray(plugins) && plugins.includes('dsh-agent-teams'));
  if (harness === 'deepseek-harness' && dshTeamEnabled) {
    return DSH_TEAM_ADMISSION_WEIGHT;
  }
  if (harness && Object.prototype.hasOwnProperty.call(HARNESS_ADMISSION_WEIGHT, harness)) {
    return HARNESS_ADMISSION_WEIGHT[harness as HarnessId];
  }
  return 1.0;
}

function extractRows(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result as Record<string, unknown>[];
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown[] }).rows)) {
    return (result as { rows: Record<string, unknown>[] }).rows;
  }
  return [];
}

function asNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/**
 * Atomically enforces 4-tier weighted sandbox concurrency quotas inside a Postgres transaction
 * using a per-account advisory lock (`pg_advisory_xact_lock`) and bounded `lock_timeout`.
 */
export async function assertSandboxAdmission(
  tx: SandboxAdmissionTx,
  input: SandboxAdmissionInput,
  limitsOverride?: Partial<SandboxAdmissionLimits>,
): Promise<SandboxAdmissionResult> {
  const baseLimits = resolveSandboxAdmissionLimits();
  const limits: SandboxAdmissionLimits = {
    project: limitsOverride?.project ?? baseLimits.project,
    account: limitsOverride?.account ?? baseLimits.account,
    harness: limitsOverride?.harness ?? baseLimits.harness,
    global: limitsOverride?.global ?? baseLimits.global,
  };

  const harness = input.harness || 'pi';
  const requestedWeight = computeSandboxAdmissionWeight(
    harness,
    input.harnessOptions,
    input.teamEnabled,
  );

  await tx.execute(sql`SET LOCAL lock_timeout = '2000ms'`);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('quota:account:' || ${input.accountId}))`,
  );

  const runningStatuses = [...RUNNING_SANDBOX_STATUSES];
  const statusList = sql.join(
    runningStatuses.map((status) => sql`${status}`),
    sql`, `,
  );
  const projectFilter = isUuid(input.projectId)
    ? sql`w.project_id = ${input.projectId}::uuid`
    : sql`false`;
  const accountFilter = isUuid(input.accountId)
    ? sql`w.account_id = ${input.accountId}::uuid`
    : sql`false`;

  const rawResult = await tx.execute(sql`
    SELECT
      COALESCE(SUM(w.weight) FILTER (WHERE ${projectFilter}), 0)::float8 AS project_weight,
      COALESCE(SUM(w.weight) FILTER (WHERE ${accountFilter}), 0)::float8 AS account_weight,
      COALESCE(SUM(w.weight) FILTER (WHERE ${accountFilter} AND w.harness = ${harness}), 0)::float8 AS harness_weight,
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
      WHERE s.status IN (${statusList})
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
  `);

  const row = extractRows(rawResult)[0] ?? {};
  const weights: SandboxAdmissionWeights = {
    project: asNumber(row.project_weight),
    account: asNumber(row.account_weight),
    harness: asNumber(row.harness_weight),
    global: asNumber(row.global_weight),
  };

  const checks: Array<{ scope: SandboxAdmissionScope; current: number; limit: number }> = [
    { scope: 'project', current: weights.project, limit: limits.project },
    { scope: 'account', current: weights.account, limit: limits.account },
    { scope: 'harness', current: weights.harness, limit: limits.harness },
    { scope: 'global', current: weights.global, limit: limits.global },
  ];

  for (const check of checks) {
    if (check.current + requestedWeight > check.limit) {
      throw new SandboxConcurrencyLimitError({
        scope: check.scope,
        currentWeight: check.current,
        requestedWeight,
        limit: check.limit,
      });
    }
  }

  return { weight: requestedWeight, weights };
}
