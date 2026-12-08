import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import * as realDb from '../../../shared/db';
import * as realBillingGate from '../../../billing/services/billing-gate';
import * as realEntitlements from '../../../billing/services/entitlements';
import * as realAudit from '../../../shared/audit';
import * as realAgents from '../../agents';
import * as realLauncherRepoAccess from '../launcher-repository-access';
import * as realSessionRepoAccess from '../session-repository-access';
import * as realConnectorBindings from '../session-connector-bindings';
import * as realRuntimeContext from '../session-runtime-context';
import * as realSessionSandbox from '../../../platform/services/session-sandbox';
import * as realDefaultModel from '../../../llm-gateway/resolution/default-model';
import * as realServedManagedModels from '../../../llm-gateway/models/served-managed-models';
import * as realServableCatalog from '../../../llm-gateway/models/servable-catalog';
import * as realGit from '../git';
import {
  DSH_TEAM_ADMISSION_WEIGHT,
  HARNESS_ADMISSION_WEIGHT,
  SandboxConcurrencyLimitError,
  assertSandboxAdmission,
  computeSandboxAdmissionWeight,
  resolveSandboxAdmissionLimits,
  type SandboxAdmissionLimits,
  type SandboxAdmissionTx,
} from '../sandbox-admission-gate';

type ActiveSandboxRow = {
  sessionId: string;
  accountId: string;
  projectId: string;
  harness: string;
  harnessOptions: Record<string, unknown>;
  status: 'active' | 'provisioning' | 'stopped';
};

/**
 * In-memory Postgres transaction simulator that enforces per-account
 * `pg_advisory_xact_lock` serialization across concurrent callers and evaluates
 * the exact active weights for project/account/harness/global tiers.
 */
class SerializedQuotaDbSimulator {
  readonly rows: ActiveSandboxRow[] = [];
  private readonly accountQueues = new Map<string, Promise<void>>();
  readonly lockCommands: string[] = [];

  async runInTx<T>(
    accountId: string,
    fn: (tx: SandboxAdmissionTx, insertRow: (row: ActiveSandboxRow) => void) => Promise<T>,
  ): Promise<T> {
    let txLockReleased = false;
    let releaseAccountLock!: () => void;
    const prev = this.accountQueues.get(accountId) ?? Promise.resolve();
    const current = new Promise<void>((resolve) => {
      releaseAccountLock = resolve;
    });
    const tail = prev.then(() => current, () => current);
    this.accountQueues.set(accountId, tail);

    let acquiredLock = false;
    const stagedInserts: ActiveSandboxRow[] = [];

    const tx: SandboxAdmissionTx = {
      execute: async (query) => {
        const { text, params } = extractSqlAndParams(query);
        if (text.includes('SET LOCAL lock_timeout')) {
          this.lockCommands.push('SET LOCAL lock_timeout');
          return [];
        }
        if (text.includes('pg_advisory_xact_lock')) {
          this.lockCommands.push('pg_advisory_xact_lock');
          await prev.catch(() => {});
          acquiredLock = true;
          return [{ pg_advisory_xact_lock: '' }];
        }
        // Compute 4-tier sums from committed rows (plus staged rows in same tx)
        const active = [...this.rows, ...stagedInserts].filter(
          (r) => r.status === 'active' || r.status === 'provisioning',
        );
        const paramStrings = params.filter((v): v is string => typeof v === 'string');
        const projectId = paramStrings[0] ?? '';
        const account = paramStrings[1] ?? accountId;
        const harness = paramStrings[3] ?? 'pi';

        let projectWeight = 0;
        let accountWeight = 0;
        let harnessWeight = 0;
        let globalWeight = 0;
        for (const r of active) {
          const w = computeSandboxAdmissionWeight(r.harness, r.harnessOptions);
          globalWeight += w;
          if (r.projectId === projectId) projectWeight += w;
          if (r.accountId === account) {
            accountWeight += w;
            if (r.harness === harness) harnessWeight += w;
          }
        }
        return [
          {
            project_weight: projectWeight,
            account_weight: accountWeight,
            harness_weight: harnessWeight,
            global_weight: globalWeight,
          },
        ];
      },
    };

    try {
      const result = await fn(tx, (row) => stagedInserts.push(row));
      this.rows.push(...stagedInserts);
      return result;
    } finally {
      if (!acquiredLock) {
        await prev.catch(() => {});
      }
      if (!txLockReleased) {
        txLockReleased = true;
        releaseAccountLock();
        if (this.accountQueues.get(accountId) === tail) {
          this.accountQueues.delete(accountId);
        }
      }
    }
  }
}

const pgDialect = new PgDialect();

function extractSqlAndParams(query: Parameters<SandboxAdmissionTx['execute']>[0]): { text: string; params: unknown[] } {
  const { sql, params } = pgDialect.sqlToQuery(query);
  return { text: sql, params };
}

describe('SandboxAdmissionGate weights and limits', () => {
  test('enforces canonical weights including dsh-agent-teams 3.0', () => {
    expect(HARNESS_ADMISSION_WEIGHT).toEqual({
      pi: 1.0,
      'pi-minimal': 1.0,
      hermes: 1.0,
      'claude-code': 1.5,
      codex: 1.5,
      'deepseek-harness': 2.0,
    });
    expect(DSH_TEAM_ADMISSION_WEIGHT).toBe(3.0);

    expect(computeSandboxAdmissionWeight('pi')).toBe(1.0);
    expect(computeSandboxAdmissionWeight('pi-minimal')).toBe(1.0);
    expect(computeSandboxAdmissionWeight('hermes')).toBe(1.0);
    expect(computeSandboxAdmissionWeight('claude-code')).toBe(1.5);
    expect(computeSandboxAdmissionWeight('codex')).toBe(1.5);
    expect(computeSandboxAdmissionWeight('deepseek-harness')).toBe(2.0);
    expect(
      computeSandboxAdmissionWeight('deepseek-harness', { plugins: ['billion-context'] }),
    ).toBe(2.0);
    expect(
      computeSandboxAdmissionWeight('deepseek-harness', { plugins: ['dsh-agent-teams'] }),
    ).toBe(3.0);
    expect(computeSandboxAdmissionWeight('deepseek-harness', {}, true)).toBe(3.0);
  });

  test('resolveSandboxAdmissionLimits reads env overrides with generous defaults', () => {
    const defaults = resolveSandboxAdmissionLimits({});
    expect(defaults).toEqual({ project: 100, account: 250, harness: 150, global: 1000 });

    const custom = resolveSandboxAdmissionLimits({
      KORTIX_SANDBOX_WEIGHT_LIMIT_PROJECT: '12',
      KORTIX_SANDBOX_WEIGHT_LIMIT_ACCOUNT: '24',
      KORTIX_SANDBOX_WEIGHT_LIMIT_HARNESS: '9',
      KORTIX_SANDBOX_WEIGHT_LIMIT_GLOBAL: '60',
    });
    expect(custom).toEqual({ project: 12, account: 24, harness: 9, global: 60 });
  });
});

describe('SandboxAdmissionGate 20-concurrent weighted race and 4-tier limits', () => {
  const ACCT_1 = '11111111-1111-4111-8111-111111111111';
  const PROJ_1 = '22222222-2222-4222-8222-222222222222';
  const PROJ_2 = '33333333-3333-4333-8333-333333333333';

  test('20 concurrent mixed-harness admissions (dsh-agent-teams 3.0, claude-code 1.5, pi 1.0) enforce exact weighted quota and return 429 sandbox_concurrency_limit', async () => {
    const sim = new SerializedQuotaDbSimulator();
    // Seed a stopped sandbox (must be ignored by RUNNING_SANDBOX_STATUSES filter)
    sim.rows.push({
      sessionId: 'sess-stopped',
      accountId: ACCT_1,
      projectId: PROJ_1,
      harness: 'deepseek-harness',
      harnessOptions: { plugins: ['dsh-agent-teams'] },
      status: 'stopped',
    });

    const limits: SandboxAdmissionLimits = {
      project: 12.0,
      account: 20.0,
      harness: 20.0,
      global: 50.0,
    };

    // 20 concurrent requests: 4x dsh-agent-teams (3.0), 6x claude-code (1.5), 10x pi (1.0)
    const requests = [
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `dsh-team-${i}`,
        harness: 'deepseek-harness',
        harnessOptions: { plugins: ['dsh-agent-teams'] },
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `claude-${i}`,
        harness: 'claude-code',
        harnessOptions: {},
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `pi-${i}`,
        harness: 'pi',
        harnessOptions: {},
      })),
    ];

    const outcomes = await Promise.all(
      requests.map(async (req) => {
        try {
          const res = await sim.runInTx(ACCT_1, async (tx, insertRow) => {
            const admission = await assertSandboxAdmission(
              tx,
              {
                accountId: ACCT_1,
                projectId: PROJ_1,
                harness: req.harness,
                harnessOptions: req.harnessOptions,
              },
              limits,
            );
            // Yield microtask to verify advisory lock serializes overlapping transactions
            await Promise.resolve();
            insertRow({
              sessionId: req.id,
              accountId: ACCT_1,
              projectId: PROJ_1,
              harness: req.harness,
              harnessOptions: req.harnessOptions,
              status: 'provisioning',
            });
            return admission;
          });
          return { ok: true as const, id: req.id, weight: res.weight };
        } catch (err) {
          return { ok: false as const, id: req.id, error: err };
        }
      }),
    );

    const admitted = outcomes.filter((o) => o.ok);
    const rejected = outcomes.filter((o) => !o.ok);

    // 4 * 3.0 = 12.0 fills the project limit of 12.0; remaining 16 requests must be rejected with 429
    const totalAdmittedWeight = admitted.reduce((sum, o) => sum + o.weight, 0);
    expect(totalAdmittedWeight).toBeLessThanOrEqual(limits.project);
    expect(totalAdmittedWeight).toBe(12.0);
    expect(admitted).toHaveLength(4);
    expect(rejected).toHaveLength(16);

    for (const rej of rejected) {
      expect(rej.error).toBeInstanceOf(SandboxConcurrencyLimitError);
      const err = rej.error as SandboxConcurrencyLimitError;
      expect(err.status).toBe(429);
      expect(err.code).toBe('sandbox_concurrency_limit');
      expect(err.scope).toBe('project');
    }

    expect(sim.lockCommands).toContain('SET LOCAL lock_timeout');
    expect(sim.lockCommands).toContain('pg_advisory_xact_lock');
  });

  test('enforces account, harness, and global tiers independently', async () => {
    const baseInput = {
      accountId: ACCT_1,
      projectId: PROJ_2,
      harness: 'claude-code',
      harnessOptions: {},
    };

    const makeMockTx = (weights: {
      project_weight: number;
      account_weight: number;
      harness_weight: number;
      global_weight: number;
    }): SandboxAdmissionTx => ({
      execute: async () => [weights],
    });

    // Account tier exceeded
    await expect(
      assertSandboxAdmission(
        makeMockTx({ project_weight: 2, account_weight: 9, harness_weight: 2, global_weight: 9 }),
        baseInput,
        { project: 20, account: 10, harness: 20, global: 100 },
      ),
    ).rejects.toMatchObject({ status: 429, code: 'sandbox_concurrency_limit', scope: 'account' });

    // Harness tier exceeded
    await expect(
      assertSandboxAdmission(
        makeMockTx({ project_weight: 2, account_weight: 5, harness_weight: 4, global_weight: 5 }),
        baseInput,
        { project: 20, account: 20, harness: 5, global: 100 },
      ),
    ).rejects.toMatchObject({ status: 429, code: 'sandbox_concurrency_limit', scope: 'harness' });

    // Global tier exceeded
    await expect(
      assertSandboxAdmission(
        makeMockTx({ project_weight: 1, account_weight: 1, harness_weight: 1, global_weight: 99 }),
        baseInput,
        { project: 20, account: 20, harness: 20, global: 100 },
      ),
    ).rejects.toMatchObject({ status: 429, code: 'sandbox_concurrency_limit', scope: 'global' });
  });
});

describe('createProjectSession integration with SandboxAdmissionGate', () => {
  const prevProjectLimit = process.env.KORTIX_SANDBOX_WEIGHT_LIMIT_PROJECT;
  const prevGateFlag = process.env.KORTIX_SANDBOX_ADMISSION_GATE;
  let currentProjectWeight = 0;
  let nextTxError: unknown = null;

  beforeEach(() => {
    currentProjectWeight = 0;
    nextTxError = null;
    delete process.env.KORTIX_SANDBOX_ADMISSION_GATE;
    process.env.KORTIX_SANDBOX_WEIGHT_LIMIT_PROJECT = '3';
  });

  afterEach(() => {
    if (prevProjectLimit === undefined) delete process.env.KORTIX_SANDBOX_WEIGHT_LIMIT_PROJECT;
    else process.env.KORTIX_SANDBOX_WEIGHT_LIMIT_PROJECT = prevProjectLimit;
    if (prevGateFlag === undefined) delete process.env.KORTIX_SANDBOX_ADMISSION_GATE;
    else process.env.KORTIX_SANDBOX_ADMISSION_GATE = prevGateFlag;
  });

  test('createProjectSession returns flat 429 sandbox_concurrency_limit when weighted quota is exceeded', async () => {
    mock.module('../../../billing/services/billing-gate', () => ({
      ...realBillingGate,
      checkBillingAdmission: async () => ({ ok: true }),
    }));
    mock.module('../../../billing/services/entitlements', () => ({
      ...realEntitlements,
      accountMayUseManagedModels: async () => true,
    }));
    mock.module('../../../shared/audit', () => ({
      ...realAudit,
      recordAuditEvent: async () => {},
    }));
    mock.module('../../agents', () => ({
      ...realAgents,
      loadProjectAgents: async () => ({
        specs: [],
        errors: [],
        defaultAgent: 'worker',
        builtinAgents: { my_kortix: false },
      }),
      agentGrantAllowsRepository: () => false,
      sandboxFromLoadedAgents: () => null,
      resolveGovernedAgentGrant: () => ({ ok: true }),
      projectRequiresDeclaredAgents: () => false,
      grantFromLoadedAgents: () => null,
      isLaunchableAgentName: () => true,
    }));
    mock.module('../launcher-repository-access', () => ({
      ...realLauncherRepoAccess,
      launcherMayReadRepository: async () => false,
    }));
    mock.module('../session-repository-access', () => ({
      ...realSessionRepoAccess,
      repositoryAccessFor: async () => false,
    }));
    mock.module('../session-connector-bindings', () => ({
      ...realConnectorBindings,
      parseSessionConnectorBindings: () => ({ ok: true, bindings: undefined }),
      validateSessionConnectorBindings: async () => ({ ok: true, bindings: [] }),
      sessionConnectorBindingsRequirePrivateVisibility: () => false,
    }));
    mock.module('../session-runtime-context', () => ({
      ...realRuntimeContext,
      parseSessionRuntimeContext: () => ({ ok: true, context: {} }),
      mergeSessionSandboxEnv: (env: unknown) => env,
      reservedRuntimeContextRefusal: () => null,
      buildSessionRuntimeContextEnv: () => ({}),
    }));
    mock.module('../../../platform/services/session-sandbox', () => ({
      ...realSessionSandbox,
      provisionSessionSandbox: async () => {},
    }));
    mock.module('../git', () => ({
      ...realGit,
      withProjectGitAuth: async (project: unknown) => project,
    }));
    mock.module('../../../llm-gateway/resolution/default-model', () => ({
      ...realDefaultModel,
      isModelServableForAccount: async () => true,
      resolveEffectiveModel: async () => ({ model: null, source: 'platform' as const }),
    }));
    mock.module('../../../llm-gateway/models/served-managed-models', () => ({
      ...realServedManagedModels,
      platformDefaultModelId: () => 'deepseek-v4.1-flash',
      isPlatformDefaultModelId: (id: string) => id === 'deepseek-v4.1-flash',
      servedManagedModels: () => [],
      platformVisionModelId: () => '',
    }));
    mock.module('../../../llm-gateway/models/servable-catalog', () => ({
      ...realServableCatalog,
      servableProjectCatalog: async () => ({ models: { 'deepseek/deepseek-chat': {} } }),
    }));
    mock.module('../../../shared/db', () => ({
      ...realDb,
      db: {
        select: () => {
          const joinChain = (): any => ({
            leftJoin: () => joinChain(),
            innerJoin: () => joinChain(),
            where: () => Object.assign([], { limit: async () => [] }),
            limit: async () => [],
          });
          return { from: () => joinChain() };
        },
        transaction: async (fn: (tx: unknown) => unknown) =>
          fn({
            execute: async (query: Parameters<SandboxAdmissionTx['execute']>[0]) => {
              if (nextTxError) throw nextTxError;
              const { text } = extractSqlAndParams(query);
              if (text.includes('project_weight')) {
                return [
                  {
                    project_weight: currentProjectWeight,
                    account_weight: currentProjectWeight,
                    harness_weight: currentProjectWeight,
                    global_weight: currentProjectWeight,
                  },
                ];
              }
              return [];
            },
            select: () => ({
              from: () => ({
                where: async () => [],
              }),
            }),
            insert: () => ({
              values: (value: Record<string, unknown>) => ({
                returning: async () => [value],
              }),
            }),
          }),
      },
    }));

    const { createProjectSession } = await import('../session-create');
    const { config } = await import('../../../config');
    config.KORTIX_URL = 'https://api.example.test';

    const project = {
      projectId: '11111111-1111-4111-8111-111111111111',
      accountId: '22222222-2222-4222-8222-222222222222',
      defaultBranch: 'main',
      metadata: {},
      repoUrl: 'https://example.test/repo',
      manifestPath: 'kortix.yaml',
    } as unknown as Parameters<typeof createProjectSession>[0]['project'];

    // First dsh-agent-teams session (weight 3.0) fits in project limit 3.0
    const allowed = await createProjectSession({
      project,
      userId: '33333333-3333-4333-8333-333333333333',
      requestingPrincipalType: 'human',
      body: {
        harness: 'deepseek-harness',
        harness_options: { plugins: ['dsh-agent-teams'] },
      },
    });
    expect(allowed.error).toBeUndefined();

    // Now active weight = 3.0 -> next session must be rejected with flat 429 sandbox_concurrency_limit
    currentProjectWeight = 3.0;
    const rejected = await createProjectSession({
      project,
      userId: '33333333-3333-4333-8333-333333333333',
      requestingPrincipalType: 'human',
      body: {
        harness: 'pi',
      },
    });

    expect(rejected.error).toMatchObject({
      status: 429,
      body: {
        code: 'sandbox_concurrency_limit',
        scope: 'project',
        current_weight: 3,
        requested_weight: 1,
        limit: 3,
      },
    });
    expect(typeof rejected.error?.body.error).toBe('string');
    expect(typeof rejected.error?.body.message).toBe('string');
  });

  test('SQLSTATE 55P03 (lock_not_available) maps to HTTP 503 sandbox_admission_timeout (not 500)', async () => {
    const { createProjectSession, resolveSessionInsertFailure } = await import('../session-create');
    const { config } = await import('../../../config');
    config.KORTIX_URL = 'https://api.example.test';

    const directErr = resolveSessionInsertFailure(
      Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }),
    );
    expect(directErr).toEqual({
      status: 503,
      headers: { 'Retry-After': '2' },
      body: {
        error: 'Sandbox admission is temporarily busy; please retry.',
        code: 'sandbox_admission_timeout',
        message: 'Sandbox admission is temporarily busy; please retry.',
        retry: true,
      },
    });

    const wrappedErr = Object.assign(new Error('Failed query: SELECT pg_advisory_xact_lock(...)'), {
      cause: Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }),
    });
    expect(resolveSessionInsertFailure(wrappedErr).status).toBe(503);
    expect(resolveSessionInsertFailure(wrappedErr).body.code).toBe('sandbox_admission_timeout');

    nextTxError = wrappedErr;
    const project = {
      projectId: '11111111-1111-4111-8111-111111111111',
      accountId: '22222222-2222-4222-8222-222222222222',
      defaultBranch: 'main',
      metadata: {},
      repoUrl: 'https://example.test/repo',
      manifestPath: 'kortix.yaml',
    } as unknown as Parameters<typeof createProjectSession>[0]['project'];

    const timedOut = await createProjectSession({
      project,
      userId: '33333333-3333-4333-8333-333333333333',
      requestingPrincipalType: 'human',
      body: { harness: 'pi' },
    });

    expect(timedOut.error).toEqual({
      status: 503,
      headers: { 'Retry-After': '2' },
      body: {
        error: 'Sandbox admission is temporarily busy; please retry.',
        code: 'sandbox_admission_timeout',
        message: 'Sandbox admission is temporarily busy; please retry.',
        retry: true,
      },
    });
  });
});
