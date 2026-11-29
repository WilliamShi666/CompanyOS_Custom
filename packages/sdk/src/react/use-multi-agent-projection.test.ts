import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { PeerMessage, ReachableAgent, SessionTask, WorkflowRunMetadata } from '../core/rest/projects-client';
import type { ProjectSession } from '../core/rest/projects-client/sessions';
import type { SessionLogThread } from '../core/session-log/types';
import { qk } from './query-keys';

const queryResults = new Map<string, unknown>();

mock.module('react', () => ({
  useMemo: <T>(fn: () => T) => fn(),
  useEffect: () => {},
  useState: <T>(init: T) => [init, () => {}],
  useSyncExternalStore: (_sub: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));

mock.module('@tanstack/react-query', () => ({
  useQuery: (config: { queryKey: unknown[] }) => {
    const data = queryResults.get(JSON.stringify(config.queryKey));
    return { data, isLoading: false, isFetching: false };
  },
  useInfiniteQuery: (config: { queryKey: unknown[] }) => {
    const data = queryResults.get(JSON.stringify(config.queryKey));
    return { data, isLoading: false, isFetching: false };
  },
  useMutation: (config: Record<string, unknown>) => config,
  keepPreviousData: (data: unknown) => data,
  focusManager: { isFocused: () => true },
  useQueryClient: () => ({
    invalidateQueries: () => {},
    getQueryData: (key: unknown[]) => queryResults.get(JSON.stringify(key)),
    setQueryData: (key: unknown[], update: unknown) => {
      queryResults.set(JSON.stringify(key), typeof update === 'function' ? (update as (v: unknown) => unknown)(undefined) : update);
    },
    setQueriesData: () => {},
  }),
}));

const { useMultiAgentProjection } = await import('./use-multi-agent-projection');

beforeEach(() => {
  queryResults.clear();
});

describe('useMultiAgentProjection', () => {
  test('composes children, teammates, tasks, peer messages, workflows, threads, and runtimeProjection', () => {
    const nowMs = Date.parse('2026-11-30T12:00:00.000Z');
    const recent = new Date(nowMs - 5_000).toISOString();
    const childSession: ProjectSession = {
      session_id: 'ses_child_1',
      account_id: 'acc_1',
      project_id: 'p1',
      branch_name: 'kortix/c1',
      base_ref: 'main',
      sandbox_provider: 'platinum',
      sandbox_id: 'sbx_1',
      sandbox_url: null,
      name: 'Researcher',
      custom_name: null,
      agent_name: 'researcher',
      status: 'running',
      error: null,
      metadata: {},
      harness: 'claude-code',
      working: { state: 'working', since: recent, turn_token: 't1', pending_delivery: false },
      last_activity_at: recent,
      created_at: recent,
      updated_at: recent,
    };

    const task: SessionTask = {
      seq: 1,
      lead_session_id: 's1',
      subject: 'Audit routes',
      description: '',
      status: 'in_progress',
      owner_handle: 'researcher',
      owner_session_id: 'ses_child_1',
      blocked_by: [],
      blocked: false,
      created_by_session_id: 's1',
      created_at: recent,
      updated_at: recent,
    };

    const msg: PeerMessage = {
      id: 'pm_1',
      project_id: 'p1',
      from_session_id: 'ses_child_1',
      from_handle: 'researcher',
      to_session_id: 's1',
      to_handle: 'lead',
      type: 'message',
      message: 'Approve schema change?',
      summary: 'Approval needed',
      status: 'held',
      notify_when_idle: false,
      created_at: recent,
      decided_at: null,
    };

    const workflow: WorkflowRunMetadata = {
      runId: 'run_1',
      title: 'Review',
      status: 'running',
      phases: [],
      agents: [{ id: 'a1', label: 'Researcher', sessionId: 'ses_child_1', status: 'running', startedAt: nowMs - 5_000 }],
      startedAt: nowMs - 5_000,
    };

    queryResults.set(JSON.stringify(qk.project.sessionChildren('p1', 's1')), {
      pages: [{ items: [childSession], next_cursor: null }],
      pageParams: [null],
    });
    queryResults.set(JSON.stringify(qk.project.teammates('p1', 's1')), [childSession]);
    queryResults.set(JSON.stringify(qk.project.teamTasks('p1', 's1')), [task]);
    queryResults.set(JSON.stringify(qk.project.peerMessages('p1', 's1', 'all')), [msg]);
    queryResults.set(JSON.stringify(qk.project.sessionWorkflows('p1', 's1')), [workflow]);

    const result = useMultiAgentProjection('p1', 's1', {
      nowMs,
      runtimeProjection: {
        agents: [
          {
            id: 'local_1',
            name: 'local-helper',
            execution_kind: 'local_subagent',
            harness: 'codex',
            turn_active: true,
            working_since: recent,
            last_activity_at: recent,
          },
        ],
      },
    });

    expect(result.projection.schema).toBe('kortix.multi_agent.v1');
    expect(result.agents).toHaveLength(2);
    expect(result.agents.find((a) => a.child_session_id === 'ses_child_1')?.workflow_run_id).toBe('run_1');
    expect(result.agents.find((a) => a.id === 'local_1')?.execution_kind).toBe('local_subagent');
    expect(result.tasks).toHaveLength(1);
    expect(result.handoffs).toHaveLength(1);
    expect(result.capabilities).toEqual({
      has_agents: true,
      has_tasks: true,
      has_dag_edges: false,
      has_mailboxes: true,
    });
    expect(typeof result.approveMessage).toBe('object');
    expect(typeof result.createTask).toBe('object');
    expect(typeof result.controlWorkflow).toBe('object');
  });

  test('merges runtimeProjection from stream cache + threads + boardAgents + reachableAgents with deduplication', () => {
    const nowMs = Date.parse('2026-11-30T12:00:00.000Z');
    const recent = new Date(nowMs - 5_000).toISOString();

    const boardChild: ProjectSession = {
      session_id: 'ses_board_1',
      account_id: 'acc_1',
      project_id: 'p1',
      branch_name: 'kortix/b1',
      base_ref: 'main',
      sandbox_provider: 'platinum',
      sandbox_id: 'sbx_b1',
      sandbox_url: null,
      name: 'Board Worker',
      custom_name: null,
      agent_name: 'board-worker',
      status: 'running',
      error: null,
      metadata: {},
      harness: 'pi',
      working: { state: 'working', since: recent, turn_token: 'tb1', pending_delivery: false },
      last_activity_at: recent,
      created_at: recent,
      updated_at: recent,
    };

    const reachableChild: ReachableAgent = {
      handle: 'board-worker',
      session_id: 'ses_board_1',
      short_id: 'ses_boar',
      project_id: 'p1',
      agent_name: 'board-worker',
      title: 'Board Worker',
      relation: 'child',
      state: 'working',
      inbound: 'accept',
      can_receive: true,
      liveness: 'working',
      harness: 'pi',
    };

    const reachableMate: ReachableAgent = {
      handle: 'helper',
      session_id: 'ses_reach_2',
      short_id: 'ses_reac',
      project_id: 'p1',
      agent_name: 'helper',
      title: 'Reachable Helper',
      relation: 'teammate',
      state: 'working',
      inbound: 'accept',
      can_receive: true,
      liveness: 'working',
      current_tool: 'grep',
      harness: 'hermes',
    };

    const thread: SessionLogThread = {
      schema: 'kortix.session/2',
      v: 1,
      thread_id: 'thr_sub_1',
      parent_thread_id: 'thr_root',
      spawned_by: { message_id: 'm0', call_id: 'c0' },
      agent: 'explorer',
      nickname: 'explorer',
      title: 'Explore',
      created_at: recent,
      messages: [],
    };

    queryResults.set(JSON.stringify(qk.project.sessionMultiAgent('p1', 's1')), {
      agents: [
        {
          id: 'thr_sub_1',
          thread_id: 'thr_sub_1',
          name: 'explorer',
          execution_kind: 'in_process_thread',
          harness: 'pi',
          liveness: 'working',
          current_action: 'Reading files',
          current_tool: 'read',
        },
      ],
    });

    const result = useMultiAgentProjection('p1', 's1', {
      nowMs,
      threads: [thread],
      boardAgents: [boardChild],
      reachableAgents: [reachableChild, reachableMate],
    });

    // ses_board_1 is deduplicated between boardAgents and reachableAgents; plus thr_sub_1 (overlaid by stream) + ses_reach_2 = 3
    expect(result.agents).toHaveLength(3);
    expect(result.agents.find((a) => a.child_session_id === 'ses_board_1')?.name).toBe('Board Worker');
    expect(result.agents.find((a) => a.child_session_id === 'ses_reach_2')).toMatchObject({
      role: 'teammate',
      harness: 'hermes',
      current_tool: 'grep',
    });
    expect(result.agents.find((a) => a.thread_id === 'thr_sub_1')).toMatchObject({
      liveness: 'working',
      current_tool: 'read',
      current_action: 'Reading files',
    });
  });
});
