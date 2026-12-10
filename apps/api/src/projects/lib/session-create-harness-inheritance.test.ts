import { beforeEach, describe, expect, mock, test } from 'bun:test';
import * as realBillingGate from '../../billing/services/billing-gate';
import * as realEntitlements from '../../billing/services/entitlements';
import * as realAudit from '../../shared/audit';
import * as realAgents from '../agents';
import * as realLauncherRepoAccess from './launcher-repository-access';
import * as realSessionRepoAccess from './session-repository-access';
import * as realConnectorBindings from './session-connector-bindings';
import * as realSessionVisibility from './session-visibility';
import * as realChildSessionLimit from './child-session-limit';
import * as realRuntimeContext from './session-runtime-context';
import * as realSessionSandbox from '../../platform/services/session-sandbox';
import * as realDefaultModel from '../../llm-gateway/resolution/default-model';
import * as realServedManagedModels from '../../llm-gateway/models/served-managed-models';
import * as realServableCatalog from '../../llm-gateway/models/servable-catalog';
import * as realDb from '../../shared/db';
import { projectSessions } from '@kortix/db';
import * as realGit from './git';
import { extractAgents } from '../agents/parse';
import type { LoadedAgents } from '../agents/types';
import { config } from '../../config';

const PARENT_CLAUDE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARENT_PI_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const parentRows = new Map<string, Record<string, unknown>>([
  [
    PARENT_CLAUDE_ID,
    {
      sessionId: PARENT_CLAUDE_ID,
      projectId: 'synthetic-project',
      accountId: 'synthetic-account',
      visibility: 'private',
      origin: 'user',
      initiatorType: 'member',
      initiatorId: 'synthetic-user',
      spaceId: null,
      agentName: 'lead',
      harness: 'claude-code',
      harnessOptions: { permission_mode: 'acceptEdits', subagent_isolation: 'separate' },
      metadata: {},
    },
  ],
  [
    PARENT_PI_ID,
    {
      sessionId: PARENT_PI_ID,
      projectId: 'synthetic-project',
      accountId: 'synthetic-account',
      visibility: 'private',
      origin: 'user',
      initiatorType: 'member',
      initiatorId: 'synthetic-user',
      spaceId: null,
      agentName: 'mykortix',
      harness: 'pi',
      harnessOptions: { codemode: 'on' },
      metadata: {},
    },
  ],
]);

let loadedAgentsState: LoadedAgents = {
  specs: [],
  errors: [],
  defaultAgent: 'worker',
  builtinAgents: { my_kortix: false },
};
let inserted: Record<string, unknown> | undefined;
const resetInserted = () => {
  inserted = undefined;
};
let selectedSessionId: string | null = null;

mock.module('../../billing/services/billing-gate', () => ({ ...realBillingGate, checkBillingAdmission: async () => ({ ok: true }) }));
mock.module('../../billing/services/entitlements', () => ({ ...realEntitlements, accountMayUseManagedModels: async () => true }));
mock.module('../../shared/audit', () => ({ ...realAudit, recordAuditEvent: async () => {} }));
mock.module('../agents', () => ({
  ...realAgents,
  loadProjectAgents: async () => loadedAgentsState,
  agentGrantAllowsRepository: () => false,
  sandboxFromLoadedAgents: () => null,
  resolveGovernedAgentGrant: () => ({ ok: true }),
  projectRequiresDeclaredAgents: () => false,
  grantFromLoadedAgents: () => null,
  isLaunchableAgentName: () => true,
}));
mock.module('./launcher-repository-access', () => ({
  ...realLauncherRepoAccess,
  launcherMayReadRepository: async () => false,
}));
mock.module('./session-repository-access', () => ({
  ...realSessionRepoAccess,
  repositoryAccessFor: async () => false,
}));
mock.module('./session-connector-bindings', () => ({
  ...realConnectorBindings,
  parseSessionConnectorBindings: () => ({ ok: true, bindings: undefined }),
  validateSessionConnectorBindings: async () => ({ ok: true, bindings: [] }),
  sessionConnectorBindingsRequirePrivateVisibility: () => false,
}));
mock.module('./session-visibility', () => ({
  ...realSessionVisibility,
  loadVisibleSession: async (_loaded: unknown, sessionId: string) => {
    const row = parentRows.get(sessionId);
    return row ? { row, grants: [], canManageProject: true, ownerIsMachine: false } : null;
  },
  sessionIsTombstoned: () => false,
}));
mock.module('./child-session-limit', () => ({
  ...realChildSessionLimit,
  childSessionLimitRefusal: async () => null,
}));
mock.module('./session-runtime-context', () => ({
  ...realRuntimeContext,
  parseSessionRuntimeContext: () => ({ ok: true, context: {} }),
  mergeSessionSandboxEnv: (env: unknown) => env,
  reservedRuntimeContextRefusal: () => null,
  buildSessionRuntimeContextEnv: () => ({}),
}));
mock.module('../../platform/services/session-sandbox', () => ({ ...realSessionSandbox, provisionSessionSandbox: async () => {} }));
mock.module('./git', () => ({ ...realGit, withProjectGitAuth: async (project: unknown) => project }));
mock.module('../../llm-gateway/resolution/default-model', () => ({
  ...realDefaultModel,
  isModelServableForAccount: async () => true,
  resolveEffectiveModel: async () => ({ model: null, source: 'platform' as const }),
}));
mock.module('../../llm-gateway/models/served-managed-models', () => ({
  ...realServedManagedModels,
  platformDefaultModelId: () => 'deepseek-v4.1-flash',
  isPlatformDefaultModelId: (id: string) => id === 'deepseek-v4.1-flash',
  servedManagedModels: () => [],
  platformVisionModelId: () => '',
}));
mock.module('../../llm-gateway/models/servable-catalog', () => ({
  ...realServableCatalog,
  servableProjectCatalog: async () => ({ models: { 'anthropic/claude-sonnet-4-6': {}, 'openai/gpt-5.3-codex': {} } }),
}));
mock.module('../../shared/db', () => ({
  ...realDb,
  db: {
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        let hasJoin = false;
        const rowsForTable = () => {
          if (table !== projectSessions || hasJoin || (fields && 'space' in fields)) return [];
          const row = selectedSessionId ? parentRows.get(selectedSessionId) : undefined;
          return row ? [row] : [];
        };
        const resultChain = () => Object.assign(rowsForTable(), { limit: async () => rowsForTable() });
        const joinChain = (): any => ({
          leftJoin: () => {
            hasJoin = true;
            return joinChain();
          },
          innerJoin: () => {
            hasJoin = true;
            return joinChain();
          },
          where: () => resultChain(),
          limit: async () => rowsForTable(),
        });
        return joinChain();
      },
    }),
    transaction: async (fn: (tx: unknown) => unknown) =>
      fn({
        execute: async () => [],
        select: () => ({
          from: () => ({
            where: async () => [],
          }),
        }),
        insert: (table: unknown) => ({
          values: (value: Record<string, unknown>) => {
            if (table === projectSessions) inserted = value;
            return { returning: async () => [value] };
          },
        }),
      }),
  },
}));

const { createProjectSession } = await import('./session-create');

const project = {
  projectId: 'synthetic-project',
  accountId: 'synthetic-account',
  defaultBranch: 'main',
  metadata: {},
  repoUrl: 'https://example.test/repo',
  manifestPath: 'kortix.yaml',
} as unknown as Parameters<typeof createProjectSession>[0]['project'];

describe('kortix.yaml harness flow & ADR-9 parent -> child inheritance', () => {
  beforeEach(() => {
    inserted = undefined;
    selectedSessionId = null;
    config.KORTIX_URL = 'https://api.example.test';
    loadedAgentsState = {
      specs: [],
      errors: [],
      defaultAgent: 'worker',
      builtinAgents: { my_kortix: false },
    };
  });

  test('kortix.yaml agents.<name>.harness + harness_options flows through extractAgents into session creation', async () => {
    const extracted = extractAgents({
      path: 'kortix.yaml',
      raw: {
        default_agent: 'coder',
        agents: {
          coder: {
            prompt: 'Write code.',
            harness: 'claude-code',
            harness_options: {
              permission_mode: 'acceptEdits',
              subagent_isolation: 'separate',
            },
          },
        },
      },
    });
    loadedAgentsState = { ...extracted, builtinAgents: { my_kortix: false } };

    const result = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {
        agent_name: 'coder',
        model: 'aicodewith/claude-sonnet-4-6',
      },
    });
    expect(result.error).toBeUndefined();
    expect(inserted?.harness).toBe('claude-code');
    expect(inserted?.harnessOptions).toEqual({
      permission_mode: 'acceptEdits',
      subagent_isolation: 'separate',
    });
  });

  test('parent claude-code -> separate-sandbox child inherits harness & subagent_isolation when body.harness is omitted', async () => {
    selectedSessionId = PARENT_CLAUDE_ID;
    const result = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      callerSessionId: PARENT_CLAUDE_ID,
      body: {
        model: 'aicodewith/claude-sonnet-4-6',
        metadata: { team_lead: PARENT_CLAUDE_ID, agent_handle: 'researcher' },
      },
    });
    expect(result.error).toBeUndefined();
    expect(inserted?.harness).toBe('claude-code');
    expect(inserted?.harnessOptions).toEqual({
      permission_mode: 'acceptEdits',
      subagent_isolation: 'separate',
    });
  });

  test('parent_session_id inheritance works for non-callerSessionId child spawns too', async () => {
    const result = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {
        parent_session_id: PARENT_CLAUDE_ID,
        model: 'aicodewith/claude-sonnet-4-6',
      },
    });
    expect(result.error).toBeUndefined();
    expect(inserted?.harness).toBe('claude-code');
    expect(inserted?.harnessOptions).toEqual({
      permission_mode: 'acceptEdits',
      subagent_isolation: 'separate',
    });
  });

  test('cross-harness team: claude-code lead spawns codex teammate with explicit body.harness and inherits subagent_isolation safely', async () => {
    selectedSessionId = PARENT_CLAUDE_ID;
    const result = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      callerSessionId: PARENT_CLAUDE_ID,
      body: {
        harness: 'codex',
        harness_options: { approval_policy: 'never' },
        model: 'aicodewith/gpt-5.3-codex',
        metadata: { team_lead: PARENT_CLAUDE_ID, agent_handle: 'perf-tester' },
      },
    });
    expect(result.error).toBeUndefined();
    expect(inserted?.harness).toBe('codex');
    // permission_mode (claude-code only) must NOT leak onto codex; subagent_isolation inherits safely.
    expect(inserted?.harnessOptions).toEqual({
      approval_policy: 'never',
      subagent_isolation: 'separate',
    });
  });

  test('specialist agentSpec.harness in kortix.yaml overrides pi parent when body.harness is omitted', async () => {
    selectedSessionId = PARENT_PI_ID;
    const extracted = extractAgents({
      path: 'kortix.yaml',
      raw: {
        default_agent: 'worker',
        agents: {
          codex_reviewer: {
            prompt: 'Review diffs.',
            harness: 'codex',
            harness_options: { reasoning_effort: 'high' },
          },
        },
      },
    });
    loadedAgentsState = { ...extracted, builtinAgents: { my_kortix: false } };

    const result = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      callerSessionId: PARENT_PI_ID,
      body: {
        agent_name: 'codex_reviewer',
        model: 'aicodewith/gpt-5.3-codex',
      },
    });
    expect(result.error).toBeUndefined();
    expect(inserted?.harness).toBe('codex');
    expect(inserted?.harnessOptions).toEqual({ reasoning_effort: 'high' });
  });

  test('P0 #4: non-Claude models work cross-harness while Claude parent models auto-select a compatible model for non-Claude harnesses', async () => {
    const claudeRes = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { harness: 'claude-code' },
    });
    expect(claudeRes.error).toBeUndefined();
    expect(inserted?.harness).toBe('claude-code');
    expect(inserted?.metadata).toMatchObject({
      model: 'kortix/deepseek-v4.1-flash',
      model_source: 'platform',
    });

    resetInserted();
    selectedSessionId = PARENT_PI_ID;
    const codexCrossHarnessRes = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      callerSessionId: PARENT_PI_ID,
      body: {
        harness: 'codex',
        runtime_context: { 'kortix.parent_model': 'kortix/deepseek-v4.1-flash' },
      },
    });
    expect(codexCrossHarnessRes.error).toBeUndefined();
    expect(inserted?.harness).toBe('codex');
    expect(inserted?.metadata).toMatchObject({
      model: 'kortix/deepseek-v4.1-flash',
      model_source: 'explicit',
    });

    resetInserted();
    selectedSessionId = PARENT_CLAUDE_ID;
    const codexFromClaudeParentRes = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      callerSessionId: PARENT_CLAUDE_ID,
      body: {
        harness: 'codex',
        runtime_context: { 'kortix.parent_model': 'kortix/anthropic/claude-sonnet-4-6' },
      },
    });
    expect(codexFromClaudeParentRes.error).toBeUndefined();
    expect(inserted?.harness).toBe('codex');
    expect(inserted?.metadata).toMatchObject({
      model: 'kortix/deepseek-v4.1-flash',
      model_source: 'platform',
    });

    resetInserted();
    selectedSessionId = null;
    const extracted = extractAgents({
      path: 'kortix.yaml',
      raw: {
        default_agent: 'codex_default',
        agents: {
          codex_default: {
            prompt: 'Use codex.',
            harness: 'codex',
          },
        },
      },
    });
    loadedAgentsState = { ...extracted, builtinAgents: { my_kortix: false } };
    const defaultAgentRes = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {},
    });
    expect(defaultAgentRes.error).toBeUndefined();
    expect(inserted?.harness).toBe('codex');
    expect(inserted?.metadata).toMatchObject({
      model: 'kortix/deepseek-v4.1-flash',
      model_source: 'platform',
    });
  });

  test('P0 #4: explicitly passing a Claude model to a non-Claude harness fails with 400 model_incompatible_with_harness while non-Claude works on claude-code', async () => {
    const claudeWithNonClaude = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {
        harness: 'claude-code',
        model: 'deepseek-v4.1-flash',
      },
    });
    expect(claudeWithNonClaude.error).toBeUndefined();
    expect(inserted?.harness).toBe('claude-code');

    resetInserted();
    const codexBad = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {
        harness: 'codex',
        model: 'anthropic/claude-sonnet-4-6',
      },
    });
    expect(codexBad.error).toMatchObject({
      status: 400,
      body: { code: 'model_incompatible_with_harness', harness: 'codex' },
    });
    expect(Array.isArray(codexBad.error?.body.compatible_models)).toBe(true);
    expect(inserted).toBeUndefined();

    const piBad = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: {
        harness: 'pi',
        model: 'anthropic/claude-sonnet-4-6',
      },
    });
    expect(piBad.error).toMatchObject({
      status: 400,
      body: { code: 'model_incompatible_with_harness', harness: 'pi' },
    });
    expect(Array.isArray(piBad.error?.body.compatible_models)).toBe(true);
    expect(inserted).toBeUndefined();
  });

  test('Goal autonomous hermes sessions default approval_policy to accept-edits while interactive sessions stay default and agent/caller overrides win', async () => {
    const extracted = extractAgents({
      path: 'kortix.yaml',
      raw: {
        agents: {
          research: {
            prompt: 'Evaluate goals.',
            harness: 'hermes',
          },
          strict_research: {
            prompt: 'Require manual approval even in goals.',
            harness: 'hermes',
            harness_options: { approval_policy: 'on-request' },
          },
          full_auto_research: {
            prompt: 'Run fully autonomous in goals.',
            harness: 'hermes',
            harness_options: { approval_policy: 'never' },
          },
        },
      },
    });
    loadedAgentsState = { ...extracted, builtinAgents: { my_kortix: false } };

    // 1. Interactive hermes session preserves explicit/safe default (no auto-approval).
    const interactive = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { agent_name: 'research' },
      metadata: { source: 'ui' },
    });
    expect(interactive.error).toBeUndefined();
    expect(inserted?.harness).toBe('hermes');
    expect(inserted?.harnessOptions).toEqual({});

    // 2. Autonomous Goal owner session on hermes defaults to controlled accept-edits.
    resetInserted();
    const goalOwner = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { agent_name: 'research' },
      metadata: { source: 'ui', unattended: 'true', goal_id: 'goal-1', goal: '/me/Goals/sla', goal_role: 'owner' },
    });
    expect(goalOwner.error).toBeUndefined();
    expect(inserted?.harness).toBe('hermes');
    expect(inserted?.harnessOptions).toEqual({ approval_policy: 'accept-edits' });

    // 3. Autonomous Goal verifier session on hermes also defaults to accept-edits.
    resetInserted();
    const goalVerifier = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { agent_name: 'research' },
      metadata: { source: 'ui', unattended: 'true', goal_id: 'goal-1', goal: '/me/Goals/sla', goal_role: 'verifier' },
    });
    expect(goalVerifier.error).toBeUndefined();
    expect(inserted?.harness).toBe('hermes');
    expect(inserted?.harnessOptions).toEqual({ approval_policy: 'accept-edits' });

    // 4. Agent-level kortix.yaml approval_policy: on-request overrides the Goal default.
    resetInserted();
    const strictGoal = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { agent_name: 'strict_research' },
      metadata: { source: 'ui', unattended: 'true', goal_id: 'goal-2', goal: '/me/Goals/strict', goal_role: 'owner' },
    });
    expect(strictGoal.error).toBeUndefined();
    expect(inserted?.harnessOptions).toEqual({ approval_policy: 'on-request' });

    // 5. Agent-level kortix.yaml approval_policy: never overrides the Goal default.
    resetInserted();
    const fullAutoGoal = await createProjectSession({
      project,
      userId: 'synthetic-user',
      requestingPrincipalType: 'human',
      body: { agent_name: 'full_auto_research' },
      metadata: { source: 'ui', unattended: 'true', goal_id: 'goal-3', goal: '/me/Goals/auto', goal_role: 'owner' },
    });
    expect(fullAutoGoal.error).toBeUndefined();
    expect(inserted?.harnessOptions).toEqual({ approval_policy: 'never' });
  });
});
