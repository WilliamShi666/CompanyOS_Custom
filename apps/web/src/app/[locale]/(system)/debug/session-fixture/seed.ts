/**
 * Seeds the COR-91 parity fixture into the SDK session store, so the task /
 * agent_spawn / session_spawn renderers find their child transcripts through
 * `useSessionLogThread` exactly as they do in a live session.
 *
 * React-free and network-free: the store is a zustand store, and the fixture
 * ids (`ses_FixtureParity…`, `ses_FixtureChild…`) never reach a runtime.
 */

import { SESSION_FIXTURE, type SessionFixture } from '@kortix/shared/session-fixture';
import {
  MULTI_AGENT_PROJECTION_SCHEMA_VERSION,
  SESSION_LOG_SCHEMA,
  sessionLogOfV1Rows,
  sessionLogTurns,
  type MultiAgentProjection,
  type ProjectSession,
  type SessionLogThread,
  type SessionLogTurn,
  type SessionLogTurnsOptions,
} from '@kortix/sdk';
import { qk, useSessionStateStore } from '@kortix/sdk/react';
import type { QueryClient } from '@tanstack/react-query';
import type { SessionStatus } from '@/ui';

export type FixtureStatusMode = 'busy' | 'retry';

export type SessionFixtureVariant = 'default' | 'dsh-agent-teams';

/**
 * Resolves the `/debug/session-fixture?variant=` query parameter to a supported
 * fixture variant, falling back to `'default'` when omitted or unrecognized.
 */
export function resolveSessionFixtureVariant(
  variant: string | string[] | null | undefined,
): SessionFixtureVariant {
  const value = Array.isArray(variant) ? variant[0] : variant;
  return value === 'dsh-agent-teams' ? 'dsh-agent-teams' : 'default';
}

export function fixtureSessionIds(fixture: SessionFixture = SESSION_FIXTURE): string[] {
  return [fixture.sessionId, ...Object.keys(fixture.childSessions)];
}

/** The session status the working turn reads in `mode`. */
export function fixtureStatus(
  mode: FixtureStatusMode,
  fixture: SessionFixture = SESSION_FIXTURE,
): SessionStatus {
  return mode === 'retry' ? { ...fixture.working.retryStatus } : { ...fixture.working.status };
}

/**
 * Writes the root and child transcripts and statuses into the store (after
 * clearing earlier fixture state). Returns the cleanup that clears them again.
 */
export function seedSessionFixture(
  mode: FixtureStatusMode = 'busy',
  fixture: SessionFixture = SESSION_FIXTURE,
): () => void {
  const ids = fixtureSessionIds(fixture);
  const store = useSessionStateStore.getState();
  for (const id of ids) store.clearSession(id);
  store.hydrate(fixture.sessionId, fixture.messages);
  for (const [childId, messages] of Object.entries(fixture.childSessions)) {
    store.hydrate(childId, messages);
  }
  store.setStatus(fixture.sessionId, fixtureStatus(mode, fixture));
  for (const [childId, status] of Object.entries(fixture.childStatuses)) {
    store.setStatus(childId, { ...status });
  }
  return () => {
    const current = useSessionStateStore.getState();
    for (const id of ids) current.clearSession(id);
  };
}

/** The root transcript as the session-log turns `SessionChat` renders (the v1 rows converted, `sessionLogOfV1Rows`). */
export function fixtureTurns(
  options?: SessionLogTurnsOptions,
  fixture: SessionFixture = SESSION_FIXTURE,
): SessionLogTurn[] {
  return sessionLogTurns(sessionLogOfV1Rows(fixture.sessionId, fixture.sessionId, fixture.messages as never).threads[0]!, options);
}

/** User message ids of the turns queued behind the working turn (`pendingTurnIds`). */
export function fixturePendingTurnIds(fixture: SessionFixture = SESSION_FIXTURE): Set<string> {
  return new Set(
    Object.entries(fixture.queueStates).flatMap(([id, state]) => (state === 'queued' ? [id] : [])),
  );
}

export interface DshAgentTeamsFixtureSeed {
  variant: 'dsh-agent-teams';
  projectId: string;
  sessionId: string;
  projection: MultiAgentProjection;
  threads: SessionLogThread[];
  boardSessions: ProjectSession[];
}

const DSH_FIXTURE_TS = '2026-11-29T12:00:00.000Z';

/**
 * Additive `dsh-agent-teams` Phase 3 fixture seed:
 * - 8-node diamond DAG (`#1` -> `{#2, #3, #4}` -> `#5` -> `#6` -> `#7` -> `#8`)
 * - 5 team agents across DeepSeek Harness roles + live threads
 * - Pinned `held` mailbox message awaiting inline approval + delivered handoffs
 */
export function buildDshAgentTeamsFixture(): DshAgentTeamsFixtureSeed {
  const projectId = 'proj_dsh_fixture';
  const sessionId = 'ses_dsh_team_lead_fixture';

  const projection: MultiAgentProjection = {
    schema: MULTI_AGENT_PROJECTION_SCHEMA_VERSION,
    session_id: sessionId,
    project_id: projectId,
    generated_at: DSH_FIXTURE_TS,
    agents: [
      {
        id: 'dsh-architect',
        name: 'architect',
        handle: 'architect',
        role: 'teammate',
        execution_kind: 'in_process_thread',
        harness: 'deepseek-harness',
        model: 'deepseek-v4',
        liveness: 'completed',
        working_since: '2026-11-29T11:50:00.000Z',
        last_activity_at: '2026-11-29T11:54:00.000Z',
        current_action: 'Published API & schema contract',
        current_tool: null,
        summary: 'Defined 8-task diamond DAG',
        error_code: null,
        error_message: null,
        child_session_id: null,
        thread_id: 'dsh-architect',
        parent_id: sessionId,
        team_lead_session_id: sessionId,
        workflow_run_id: null,
        attention: null,
        can_steer: false,
        can_stop: false,
        can_open_session: false,
      },
      {
        id: 'dsh-coder-1',
        name: 'coder-1',
        handle: 'coder-1',
        role: 'teammate',
        execution_kind: 'in_process_thread',
        harness: 'deepseek-harness',
        model: 'deepseek-v4',
        liveness: 'working',
        working_since: '2026-11-29T11:54:10.000Z',
        last_activity_at: '2026-11-29T11:59:45.000Z',
        current_action: 'Implementing team task router',
        current_tool: 'edit_file',
        summary: null,
        error_code: null,
        error_message: null,
        child_session_id: null,
        thread_id: 'dsh-coder-1',
        parent_id: sessionId,
        team_lead_session_id: sessionId,
        workflow_run_id: null,
        attention: null,
        can_steer: true,
        can_stop: true,
        can_open_session: false,
      },
      {
        id: 'dsh-coder-2',
        name: 'coder-2',
        handle: 'coder-2',
        role: 'teammate',
        execution_kind: 'in_process_thread',
        harness: 'deepseek-harness',
        model: 'deepseek-v4',
        liveness: 'working',
        working_since: '2026-11-29T11:54:15.000Z',
        last_activity_at: '2026-11-29T11:59:50.000Z',
        current_action: 'Wiring mailbox approval feed',
        current_tool: 'write_file',
        summary: null,
        error_code: null,
        error_message: null,
        child_session_id: null,
        thread_id: 'dsh-coder-2',
        parent_id: sessionId,
        team_lead_session_id: sessionId,
        workflow_run_id: null,
        attention: null,
        can_steer: true,
        can_stop: true,
        can_open_session: false,
      },
      {
        id: 'dsh-db-ops',
        name: 'db-ops',
        handle: 'db-ops',
        role: 'teammate',
        execution_kind: 'in_process_thread',
        harness: 'deepseek-harness',
        model: 'deepseek-v4',
        liveness: 'failed',
        working_since: '2026-11-29T11:54:20.000Z',
        last_activity_at: '2026-11-29T11:56:00.000Z',
        current_action: 'Checking session_tasks migration constraint',
        current_tool: 'bash',
        summary: null,
        error_code: 'migration_check_failed',
        error_message: 'Constraint session_tasks_status_check missing failed status',
        child_session_id: null,
        thread_id: 'dsh-db-ops',
        parent_id: sessionId,
        team_lead_session_id: sessionId,
        workflow_run_id: null,
        attention: null,
        can_steer: false,
        can_stop: false,
        can_open_session: false,
      },
      {
        id: 'dsh-qa-agent',
        name: 'qa-agent',
        handle: 'qa-agent',
        role: 'teammate',
        execution_kind: 'in_process_thread',
        harness: 'deepseek-harness',
        model: 'deepseek-v4',
        liveness: 'waiting_approval',
        working_since: '2026-11-29T11:57:00.000Z',
        last_activity_at: '2026-11-29T11:58:00.000Z',
        current_action: 'Waiting to run cross-harness regression',
        current_tool: null,
        summary: null,
        error_code: null,
        error_message: null,
        child_session_id: null,
        thread_id: 'dsh-qa-agent',
        parent_id: sessionId,
        team_lead_session_id: sessionId,
        workflow_run_id: null,
        attention: 'held_message',
        can_steer: true,
        can_stop: true,
        can_open_session: false,
      },
    ],
    tasks: [
      {
        id: '1',
        seq: 1,
        subject: 'Architecture & API contract',
        description: 'Define shared projection & task DAG schemas',
        status: 'completed',
        raw_status: 'completed',
        owner_handle: 'architect',
        owner_session_id: 'dsh-architect',
        depends_on: [],
        blocks: [2, 3, 4],
        summary: 'Contract frozen',
        created_at: DSH_FIXTURE_TS,
        updated_at: DSH_FIXTURE_TS,
      },
      {
        id: '2',
        seq: 2,
        subject: 'Backend task router',
        description: 'Expose team tasks CRUD under workspace routes',
        status: 'in_progress',
        raw_status: 'in_progress',
        owner_handle: 'coder-1',
        owner_session_id: 'dsh-coder-1',
        depends_on: [1],
        blocks: [6],
        summary: 'Adding PATCH claim lock',
        created_at: DSH_FIXTURE_TS,
        updated_at: DSH_FIXTURE_TS,
      },
      {
        id: '3',
        seq: 3,
        subject: 'DAG layout engine',
        description: 'Zero-dependency Kahn + longest-path + barycenter layout',
        status: 'completed',
        raw_status: 'completed',
        owner_handle: 'coder-2',
        owner_session_id: 'dsh-coder-2',
        depends_on: [1],
        blocks: [5, 6],
        summary: '50-node layout < 1ms',
        created_at: DSH_FIXTURE_TS,
        updated_at: DSH_FIXTURE_TS,
      },
      {
        id: '4',
        seq: 4,
        subject: 'Migration schema check',
        description: 'Verify session_tasks failed status and summary column',
        status: 'failed',
        raw_status: 'failed',
        owner_handle: 'db-ops',
        owner_session_id: 'dsh-db-ops',
        depends_on: [1],
        blocks: [7],
        summary: 'Constraint mismatch detected',
        created_at: DSH_FIXTURE_TS,
        updated_at: DSH_FIXTURE_TS,
      },
      {
        id: '5',
        seq: 5,
        subject: 'Mailbox approval feed',
        description: 'Pin held messages with inline approve and reject',
        status: 'in_progress',
        raw_status: 'in_progress',
        owner_handle: 'coder-2',
        owner_session_id: 'dsh-coder-2',
        depends_on: [3],
        blocks: [6],
        summary: 'Wiring optimistic status',
        created_at: DSH_FIXTURE_TS,
        updated_at: DSH_FIXTURE_TS,
      },
      {
        id: '6',
        seq: 6,
        subject: 'Integration wiring',
        description: 'Connect TaskDagGraph and TeamActivityFeed in MultiAgentDetailPanel',
        status: 'blocked',
        raw_status: 'pending',
        owner_handle: 'coder-1',
        owner_session_id: 'dsh-coder-1',
        depends_on: [2, 3, 5],
        blocks: [7, 8],
        summary: null,
        created_at: DSH_FIXTURE_TS,
        updated_at: DSH_FIXTURE_TS,
      },
      {
        id: '7',
        seq: 7,
        subject: 'Regression test suite',
        description: 'Run targeted unit and browser verification',
        status: 'blocked',
        raw_status: 'pending',
        owner_handle: 'qa-agent',
        owner_session_id: 'dsh-qa-agent',
        depends_on: [4, 6],
        blocks: [8],
        summary: null,
        created_at: DSH_FIXTURE_TS,
        updated_at: DSH_FIXTURE_TS,
      },
      {
        id: '8',
        seq: 8,
        subject: 'Final release sign-off',
        description: 'Verify 0 audit errors and green typecheck gates',
        status: 'blocked',
        raw_status: 'pending',
        owner_handle: 'architect',
        owner_session_id: 'dsh-architect',
        depends_on: [6, 7],
        blocks: [],
        summary: null,
        created_at: DSH_FIXTURE_TS,
        updated_at: DSH_FIXTURE_TS,
      },
    ],
    handoffs: [
      {
        id: 'hm-dsh-1',
        from_id: 'dsh-qa-agent',
        from_handle: 'qa-agent',
        to_id: sessionId,
        to_handle: 'captain',
        type: 'message',
        status: 'held',
        summary: 'Requesting approval to reset staging fixture DB before regression run',
        message: 'Task #4 failed on migration constraint. Approve running the staging fixture reset before #7 starts?',
        notify_when_idle: true,
        requires_approval: true,
        created_at: DSH_FIXTURE_TS,
        decided_at: null,
      },
      {
        id: 'hm-dsh-2',
        from_id: 'dsh-architect',
        from_handle: 'architect',
        to_id: 'dsh-coder-1',
        to_handle: 'coder-1',
        type: 'message',
        status: 'delivered',
        summary: 'API contract ready for #2',
        message: 'TaskNode and MultiAgentProjection schemas are frozen. Proceed with #2.',
        notify_when_idle: false,
        requires_approval: false,
        created_at: '2026-11-29T11:54:00.000Z',
        decided_at: '2026-11-29T11:54:01.000Z',
      },
    ],
    capabilities: {
      has_agents: true,
      has_tasks: true,
      has_dag_edges: true,
      has_mailboxes: true,
    },
    counts: {
      total_agents: 5,
      active_agents: 2,
      waiting_approval: 1,
      stalled_agents: 0,
      crashed_agents: 0,
      completed_agents: 1,
      failed_agents: 1,
      pending_approvals: 2,
      total_tasks: 8,
      completed_tasks: 2,
    },
  };

  const threads: SessionLogThread[] = projection.agents.map((agent) => ({
    schema: SESSION_LOG_SCHEMA,
    v: 1,
    thread_id: agent.thread_id ?? agent.id,
    parent_thread_id: sessionId,
    spawned_by: null,
    agent: agent.name,
    nickname: agent.handle ?? null,
    title: agent.current_action ?? null,
    created_at: agent.working_since ?? DSH_FIXTURE_TS,
    messages: [
      {
        schema: SESSION_LOG_SCHEMA,
        v: 1,
        message_id: `msg-${agent.id}-1`,
        thread_id: agent.thread_id ?? agent.id,
        seq: 1,
        role: 'assistant',
        kind: 'turn',
        status: agent.liveness === 'working' ? 'streaming' : agent.liveness === 'failed' ? 'error' : 'complete',
        in_context: true,
        model: { provider: 'deepseek', model: 'deepseek-v4' },
        usage: null,
        finish: null,
        error: agent.error_message ? { code: agent.error_code ?? 'failed', message: agent.error_message } : null,
        created_at: DSH_FIXTURE_TS,
        completed_at: agent.liveness === 'working' ? null : DSH_FIXTURE_TS,
        producer: { harness: 'deepseek-harness', harness_version: '1.0', adapter_version: '1.0' },
        blocks: [
          {
            id: `blk-${agent.id}-1`,
            type: 'text',
            text: agent.current_action ?? `Working as ${agent.name}`,
          },
        ],
      },
    ],
  }));

  const makeBoardSession = (
    id: string,
    name: string,
    harness: ProjectSession['harness'],
    model: string,
    liveness: ProjectSession['liveness'],
    currentAction: string,
  ): ProjectSession => ({
    session_id: id,
    account_id: 'acct_fixture',
    project_id: projectId,
    branch_name: `feat/${id}`,
    base_ref: 'main',
    sandbox_provider: 'platinum',
    sandbox_id: `sbx_${id}`,
    sandbox_url: null,
    runtime_session_id: null,
    name,
    custom_name: null,
    agent_name: name,
    harness,
    model,
    status: liveness === 'crashed' ? 'failed' : 'running',
    board_state: liveness === 'crashed' ? 'failed' : 'working',
    liveness,
    current_action: currentAction,
    error: null,
    metadata: {},
    runtime_sessions: [],
    created_at: DSH_FIXTURE_TS,
    updated_at: DSH_FIXTURE_TS,
    last_activity_at: DSH_FIXTURE_TS,
  });

  const boardSessions: ProjectSession[] = [
    makeBoardSession('ses_board_claude', 'Auth refactor', 'claude-code', 'claude-opus-4-5', 'working', 'Edit auth.ts'),
    makeBoardSession('ses_board_codex', 'Unit test suite', 'codex', 'gpt-5-codex', 'crashed', 'Process exited 137'),
    makeBoardSession('ses_board_dsh', 'Migration check', 'deepseek-harness', 'deepseek-v4', 'stalled', 'Waiting on DB lock'),
    makeBoardSession('ses_board_hermes', 'Log attribution', 'hermes', 'qwen3-max', 'working', 'delegate_task'),
  ];

  return {
    variant: 'dsh-agent-teams',
    projectId,
    sessionId,
    projection,
    threads,
    boardSessions,
  };
}

export const DSH_AGENT_TEAMS_FIXTURE: DshAgentTeamsFixtureSeed = buildDshAgentTeamsFixture();

/**
 * Seeds the `dsh-agent-teams` 8-node diamond DAG and held mailbox fixture into
 * the SDK session log store (and optionally a TanStack QueryClient cache).
 */
export function seedDshAgentTeamsFixture(queryClient?: QueryClient): () => void {
  const seed = buildDshAgentTeamsFixture();
  const store = useSessionStateStore.getState();
  store.clearSession(seed.sessionId);
  store.applySessionLogPage(seed.sessionId, {
    session: {
      session_id: seed.sessionId,
      title: 'DSH Agent Teams',
      created_at: DSH_FIXTURE_TS,
      restore_grade: 'native',
    },
    generation: 1,
    threads: seed.threads.map(({ messages: _messages, ...meta }) => meta),
    thread_id: seed.threads[0]!.thread_id,
    messages: seed.threads[0]!.messages,
    has_more: false,
  });
  store.setStatus(seed.sessionId, { type: 'busy' });

  if (queryClient) {
    queryClient.setQueryData(
      qk.project.sessionMultiAgent(seed.projectId, seed.sessionId),
      { agents: seed.projection.agents },
    );
  }

  return () => {
    useSessionStateStore.getState().clearSession(seed.sessionId);
    if (queryClient) {
      queryClient.removeQueries({
        queryKey: qk.project.sessionMultiAgent(seed.projectId, seed.sessionId),
      });
    }
  };
}
