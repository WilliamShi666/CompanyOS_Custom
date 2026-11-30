import { describe, expect, test } from 'bun:test';
import type { PeerMessage, SessionTask } from '../rest/projects-client/multi-agent';
import type { ProjectSession } from '../rest/projects-client/sessions';
import type { SessionLogThread } from '../session-log/types';
import {
  AGENT_LIVENESS_STATES,
  TASK_NODE_STATUSES,
  buildMultiAgentProjection,
  deriveAgentLiveness,
} from './projection';

const NOW_MS = Date.parse('2026-11-30T12:00:00.000Z');
const isoAgo = (ms: number) => new Date(NOW_MS - ms).toISOString();

function makeSession(overrides: Partial<ProjectSession> = {}): ProjectSession {
  return {
    session_id: 'ses_child_1',
    account_id: 'acc_1',
    project_id: 'proj_1',
    branch_name: 'kortix/child-1',
    base_ref: 'main',
    sandbox_provider: 'platinum',
    sandbox_id: 'sbx_1',
    sandbox_url: null,
    name: 'Worker',
    custom_name: null,
    agent_name: 'worker',
    status: 'running',
    error: null,
    metadata: {},
    created_at: isoAgo(120_000),
    updated_at: isoAgo(10_000),
    ...overrides,
  };
}

function makeThread(overrides: Partial<SessionLogThread> = {}): SessionLogThread {
  return {
    schema: 'kortix.session/2',
    v: 1,
    thread_id: 'thr_sub_1',
    parent_thread_id: 'thr_root',
    spawned_by: { message_id: 'msg_1', call_id: 'call_1' },
    agent: 'researcher',
    nickname: 'scout',
    title: 'Explore codebase',
    created_at: isoAgo(45 * 60_000),
    messages: [],
    ...overrides,
  };
}

describe('deriveAgentLiveness (7-state anti-false-kill)', () => {
  test('45-minute active SubAgent with recent activity stays working and is never stalled or failed', () => {
    const liveness = deriveAgentLiveness({
      turnActive: true,
      workingSince: isoAgo(45 * 60_000),
      lastActivityAt: isoAgo(10_000),
      stallThresholdMs: 180_000,
      nowMs: NOW_MS,
    });
    expect(liveness).toBe('working');
  });

  test('alive silent SubAgent past stallThresholdMs becomes stalled without killing', () => {
    const liveness = deriveAgentLiveness({
      turnActive: true,
      workingSince: isoAgo(10 * 60_000),
      lastActivityAt: isoAgo(4 * 60_000),
      stallThresholdMs: 180_000,
      nowMs: NOW_MS,
    });
    expect(liveness).toBe('stalled');
  });

  test('OOM exit_code 137 or runtime_gone transitions to crashed', () => {
    expect(
      deriveAgentLiveness({
        turnActive: false,
        exitCode: 137,
        workingSince: isoAgo(5 * 60_000),
        lastActivityAt: isoAgo(30_000),
        stallThresholdMs: 180_000,
        nowMs: NOW_MS,
      }),
    ).toBe('crashed');

    expect(
      deriveAgentLiveness({
        turnActive: false,
        endReason: 'runtime_gone',
        workingSince: isoAgo(5 * 60_000),
        lastActivityAt: isoAgo(30_000),
        stallThresholdMs: 180_000,
        nowMs: NOW_MS,
      }),
    ).toBe('crashed');
  });

  test('handles waiting_approval, failed, completed, and starting states', () => {
    expect(
      deriveAgentLiveness({
        turnActive: true,
        attention: 'approval',
        workingSince: isoAgo(60_000),
        lastActivityAt: isoAgo(5_000),
        stallThresholdMs: 180_000,
        nowMs: NOW_MS,
      }),
    ).toBe('waiting_approval');

    expect(
      deriveAgentLiveness({
        turnActive: false,
        endReason: 'failed',
        workingSince: isoAgo(60_000),
        lastActivityAt: isoAgo(5_000),
        stallThresholdMs: 180_000,
        nowMs: NOW_MS,
      }),
    ).toBe('failed');

    expect(
      deriveAgentLiveness({
        turnActive: false,
        workingSince: isoAgo(60_000),
        lastActivityAt: isoAgo(5_000),
        stallThresholdMs: 180_000,
        nowMs: NOW_MS,
      }),
    ).toBe('completed');

    expect(
      deriveAgentLiveness({
        turnActive: false,
        workingSince: null,
        lastActivityAt: null,
        stallThresholdMs: 180_000,
        nowMs: NOW_MS,
      }),
    ).toBe('starting');
  });
});

describe('buildMultiAgentProjection', () => {
  test('exports closed status vocabularies matching contract', () => {
    expect(AGENT_LIVENESS_STATES).toEqual([
      'starting',
      'working',
      'waiting_approval',
      'stalled',
      'completed',
      'failed',
      'crashed',
    ]);
    expect(TASK_NODE_STATUSES).toEqual([
      'pending',
      'ready',
      'in_progress',
      'blocked',
      'completed',
      'failed',
    ]);
  });

  test('merges cloud sessions, separate-sandbox teammates across harnesses, threads, runtime projection, tasks, and peer messages with deduplication', () => {
    const sharedChild = makeSession({
      session_id: 'ses_codex_mate',
      name: 'Codex Reviewer',
      agent_handle: 'reviewer',
      team_lead_session_id: 'ses_lead',
      parent_session_id: 'ses_lead',
      harness: 'codex',
      model: 'openai/gpt-5-codex',
      working: { state: 'working', since: isoAgo(45 * 60_000), turn_token: 't1', pending_delivery: false },
      last_activity_at: isoAgo(10_000),
      board_state: 'working',
      work_state: 'running',
    });

    const silentChild = makeSession({
      session_id: 'ses_claude_child',
      name: 'Claude Tester',
      agent_handle: 'tester',
      parent_session_id: 'ses_lead',
      harness: 'claude-code',
      model: 'anthropic/claude-opus-4-5',
      working: { state: 'working', since: isoAgo(8 * 60_000), turn_token: 't2', pending_delivery: false },
      last_activity_at: isoAgo(4 * 60_000),
      board_state: 'working',
      work_state: 'running',
    });

    const rootThread = makeThread({ thread_id: 'thr_root', parent_thread_id: null, spawned_by: null });
    const inProcessThread = makeThread({
      thread_id: 'thr_in_proc',
      parent_thread_id: 'thr_root',
      nickname: 'mapper',
      messages: [
        {
          schema: 'kortix.session/2',
          v: 1,
          message_id: 'm_1',
          thread_id: 'thr_in_proc',
          seq: 1,
          role: 'assistant',
          kind: 'turn',
          status: 'streaming',
          in_context: true,
          model: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
          usage: null,
          finish: null,
          error: null,
          created_at: isoAgo(30_000),
          completed_at: null,
          producer: { harness: 'pi', harness_version: '1.0.0', adapter_version: '1.0.0' },
          blocks: [
            {
              id: 'b_1',
              type: 'tool_call',
              call_id: 'c_1',
              name: 'grep',
              kind: 'grep',
              input: { pattern: 'auth' },
              status: 'running',
              title: 'Searching auth symbols',
            },
          ],
        },
      ],
    });

    const tasks: SessionTask[] = [
      {
        seq: 1,
        lead_session_id: 'ses_lead',
        subject: 'Design contract',
        description: '',
        status: 'completed',
        owner_handle: 'lead',
        owner_session_id: 'ses_lead',
        blocked_by: [],
        blocked: false,
        created_by_session_id: 'ses_lead',
        created_at: isoAgo(600_000),
        updated_at: isoAgo(300_000),
      },
      {
        seq: 2,
        lead_session_id: 'ses_lead',
        subject: 'Implement API',
        description: '',
        status: 'pending',
        owner_handle: 'reviewer',
        owner_session_id: 'ses_codex_mate',
        blocked_by: [1],
        blocked: false,
        created_by_session_id: 'ses_lead',
        created_at: isoAgo(500_000),
        updated_at: isoAgo(300_000),
      },
      {
        seq: 3,
        lead_session_id: 'ses_lead',
        subject: 'Run e2e',
        description: '',
        status: 'pending',
        owner_handle: null,
        owner_session_id: null,
        blocked_by: [2],
        blocked: true,
        created_by_session_id: 'ses_lead',
        created_at: isoAgo(400_000),
        updated_at: isoAgo(300_000),
      },
      {
        seq: 4,
        lead_session_id: 'ses_lead',
        subject: 'Lint pass',
        description: '',
        status: 'failed',
        owner_handle: 'tester',
        owner_session_id: 'ses_claude_child',
        blocked_by: [],
        blocked: false,
        summary: 'Type error in handler',
        created_by_session_id: 'ses_lead',
        created_at: isoAgo(400_000),
        updated_at: isoAgo(100_000),
      },
    ];

    const peerMessages: PeerMessage[] = [
      {
        id: 'pm_1',
        project_id: 'proj_1',
        from_session_id: 'ses_codex_mate',
        from_handle: 'reviewer',
        to_session_id: 'ses_lead',
        to_handle: 'lead',
        type: 'message',
        message: 'Need sign-off to modify schema',
        summary: 'Schema sign-off',
        status: 'held',
        notify_when_idle: false,
        created_at: isoAgo(20_000),
        decided_at: null,
      },
    ];

    const projection = buildMultiAgentProjection({
      projectId: 'proj_1',
      sessionId: 'ses_lead',
      // sharedChild intentionally present in BOTH children and teammates to test deduplication
      children: [sharedChild, silentChild],
      teammates: [sharedChild],
      threads: [rootThread, inProcessThread],
      runtimeProjection: {
        agents: [
          {
            id: 'thr_in_proc',
            thread_id: 'thr_in_proc',
            name: 'mapper',
            execution_kind: 'in_process_thread',
            harness: 'pi',
            liveness: 'working',
            current_action: 'Searching auth symbols',
            current_tool: 'grep',
            last_activity_at: isoAgo(5_000),
          },
          {
            id: 'local_oom_1',
            name: 'heavy-runner',
            execution_kind: 'local_subagent',
            harness: 'claude-code',
            exit_code: 137,
            working_since: isoAgo(120_000),
            last_activity_at: isoAgo(30_000),
          },
        ],
      },
      tasks,
      peerMessages: [peerMessages[0]!, peerMessages[0]!],
      nowMs: NOW_MS,
      stallThresholdMs: 180_000,
    });

    expect(projection.schema).toBe('kortix.multi_agent.v1');
    // 2 cloud sessions (deduped) + 1 in-process thread (deduped with runtimeProjection) + 1 local_subagent = 4
    expect(projection.agents).toHaveLength(4);

    const codexMate = projection.agents.find((a) => a.child_session_id === 'ses_codex_mate');
    expect(codexMate).toMatchObject({
      execution_kind: 'cloud_session',
      role: 'teammate',
      harness: 'codex',
      liveness: 'working',
      can_steer: true,
      can_stop: true,
      can_open_session: true,
    });

    const claudeChild = projection.agents.find((a) => a.child_session_id === 'ses_claude_child');
    expect(claudeChild).toMatchObject({
      execution_kind: 'cloud_session',
      harness: 'claude-code',
      liveness: 'stalled',
      can_steer: true,
      can_stop: true,
    });

    const inProc = projection.agents.find((a) => a.thread_id === 'thr_in_proc');
    expect(inProc).toMatchObject({
      execution_kind: 'in_process_thread',
      harness: 'pi',
      liveness: 'working',
      current_tool: 'grep',
      current_action: 'Searching auth symbols',
    });

    const crashedLocal = projection.agents.find((a) => a.id === 'local_oom_1');
    expect(crashedLocal).toMatchObject({
      execution_kind: 'local_subagent',
      liveness: 'crashed',
      error_code: 'oom_killed',
      can_steer: false,
      can_stop: false,
    });

    // Tasks DAG statuses
    expect(projection.tasks.map((t) => [t.seq, t.status, t.blocks])).toEqual([
      [1, 'completed', [2]],
      [2, 'ready', [3]],
      [3, 'blocked', []],
      [4, 'failed', []],
    ]);

    // Peer handoffs deduplicated
    expect(projection.handoffs).toHaveLength(1);
    expect(projection.handoffs[0]?.requires_approval).toBe(true);

    // Capabilities & counts
    expect(projection.capabilities).toEqual({
      has_agents: true,
      has_tasks: true,
      has_dag_edges: true,
      has_mailboxes: true,
    });
    expect(projection.counts).toMatchObject({
      total_agents: 4,
      active_agents: 2,
      stalled_agents: 1,
      crashed_agents: 1,
      pending_approvals: 1,
      total_tasks: 4,
      completed_tasks: 1,
    });
  });

  test('computes false capabilities when session has no multi-agent entities', () => {
    const empty = buildMultiAgentProjection({
      projectId: 'proj_1',
      sessionId: 'ses_solo',
      nowMs: NOW_MS,
    });
    expect(empty.agents).toEqual([]);
    expect(empty.tasks).toEqual([]);
    expect(empty.handoffs).toEqual([]);
    expect(empty.capabilities).toEqual({
      has_agents: false,
      has_tasks: false,
      has_dag_edges: false,
      has_mailboxes: false,
    });
  });

  test('merges deepseek-harness runtimeProjection tasks and peer_handoffs when REST tasks and peerMessages are empty', () => {
    const projection = buildMultiAgentProjection({
      projectId: 'proj_1',
      sessionId: 'ses_dsh_lead',
      tasks: [],
      peerMessages: [],
      nowMs: NOW_MS,
      runtimeProjection: {
        agents: [
          {
            id: 'dsh-coder-1',
            thread_id: 'dsh-worker:dsh-coder-1',
            name: 'coder-1',
            handle: 'coder-1',
            role: 'teammate',
            execution_kind: 'in_process_thread',
            harness: 'deepseek-harness',
            liveness: 'working',
            working_since: isoAgo(60_000),
            last_activity_at: isoAgo(5_000),
          },
        ],
        tasks: [
          {
            id: '1',
            seq: 1,
            subject: 'Parse NDJSON stream',
            status: 'failed',
            raw_status: 'failed',
            owner_agent_id: 'dsh-coder-1',
            owner_handle: 'coder-1',
            depends_on: [],
            summary: 'Malformed checkpoint line 42',
            created_at: isoAgo(60_000),
            updated_at: isoAgo(10_000),
          },
          {
            task_id: '2',
            seq: 2,
            title: 'Verify schema',
            status: 'pending',
            owner: 'dsh-qa',
            blocked_by: [1],
            created_at: isoAgo(30_000),
            updated_at: isoAgo(5_000),
          },
        ],
        peer_handoffs: [
          {
            id: 'hm-dsh-1',
            from_id: 'dsh-coder-1',
            from_handle: 'coder-1',
            to_id: 'ses_dsh_lead',
            to_handle: 'lead',
            type: 'message',
            status: 'held',
            summary: 'Approve retry?',
            body: 'Approve retry after NDJSON failure?',
            created_at: isoAgo(15_000),
          },
          {
            id: 'hm-dsh-2',
            from_agent_id: 'ses_dsh_lead',
            to_agent_id: 'dsh-qa',
            status: 'delivered',
            summary: 'Hold verification',
            body: 'Wait for coder-1 retry',
            created_at: isoAgo(10_000),
          },
        ],
      },
    });

    expect(projection.tasks).toHaveLength(2);
    expect(projection.tasks[0]).toMatchObject({
      id: '1',
      seq: 1,
      subject: 'Parse NDJSON stream',
      status: 'failed',
      raw_status: 'failed',
      owner_handle: 'coder-1',
      summary: 'Malformed checkpoint line 42',
      depends_on: [],
      blocks: [2],
    });
    expect(projection.tasks[1]).toMatchObject({
      id: '2',
      seq: 2,
      subject: 'Verify schema',
      status: 'blocked',
      owner_handle: 'dsh-qa',
      depends_on: [1],
      blocks: [],
    });

    expect(projection.handoffs).toHaveLength(2);
    expect(projection.handoffs[0]).toMatchObject({
      id: 'hm-dsh-1',
      from_id: 'dsh-coder-1',
      to_id: 'ses_dsh_lead',
      status: 'held',
      requires_approval: true,
      summary: 'Approve retry?',
      message: 'Approve retry after NDJSON failure?',
      decided_at: null,
    });
    expect(projection.handoffs[1]).toMatchObject({
      id: 'hm-dsh-2',
      from_id: 'ses_dsh_lead',
      to_id: 'dsh-qa',
      status: 'delivered',
      requires_approval: false,
      summary: 'Hold verification',
      message: 'Wait for coder-1 retry',
    });

    expect(projection.capabilities).toEqual({
      has_agents: true,
      has_tasks: true,
      has_dag_edges: true,
      has_mailboxes: true,
    });
    expect(projection.counts).toMatchObject({
      total_tasks: 2,
      completed_tasks: 0,
      pending_approvals: 1,
    });
  });

  test('deduplicates runtimeProjection tasks and peer_handoffs against REST inputs with REST taking precedence', () => {
    const restTask: SessionTask = {
      seq: 1,
      lead_session_id: 'ses_dsh_lead',
      subject: 'REST canonical subject',
      description: 'From REST',
      status: 'completed',
      owner_handle: 'coder-1',
      owner_session_id: 'ses_coder_1',
      blocked_by: [],
      blocked: false,
      summary: 'Finished cleanly',
      created_by_session_id: 'ses_dsh_lead',
      created_at: isoAgo(120_000),
      updated_at: isoAgo(20_000),
    };
    const restMsg: PeerMessage = {
      id: 'hm-1',
      project_id: 'proj_1',
      from_session_id: 'ses_coder_1',
      from_handle: 'coder-1',
      to_session_id: 'ses_dsh_lead',
      to_handle: 'lead',
      type: 'message',
      message: 'REST canonical body',
      summary: 'Canonical',
      status: 'delivered',
      notify_when_idle: false,
      created_at: isoAgo(30_000),
      decided_at: isoAgo(25_000),
    };

    const projection = buildMultiAgentProjection({
      projectId: 'proj_1',
      sessionId: 'ses_dsh_lead',
      tasks: [restTask],
      peerMessages: [restMsg],
      nowMs: NOW_MS,
      runtimeProjection: {
        tasks: [
          {
            id: '1',
            seq: 1,
            subject: 'Stale runtime subject',
            status: 'in_progress',
          },
          {
            id: '2',
            seq: 2,
            subject: 'Runtime-only task',
            status: 'pending',
            depends_on: [1],
          },
        ],
        peer_handoffs: [
          {
            id: 'hm-1',
            from_id: 'dsh-coder-1',
            to_id: 'ses_dsh_lead',
            status: 'held',
            body: 'Stale runtime body',
          },
          {
            id: 'hm-2',
            from_id: 'dsh-qa',
            to_id: 'ses_dsh_lead',
            status: 'delivered',
            body: 'Runtime-only handoff',
          },
        ],
      },
    });

    expect(projection.tasks).toHaveLength(2);
    expect(projection.tasks[0]).toMatchObject({
      id: '1',
      seq: 1,
      subject: 'REST canonical subject',
      status: 'completed',
      summary: 'Finished cleanly',
      blocks: [2],
    });
    expect(projection.tasks[1]).toMatchObject({
      id: '2',
      seq: 2,
      subject: 'Runtime-only task',
      status: 'ready',
      depends_on: [1],
    });

    expect(projection.handoffs).toHaveLength(2);
    expect(projection.handoffs.find((h) => h.id === 'hm-1')).toMatchObject({
      status: 'delivered',
      message: 'REST canonical body',
      requires_approval: false,
    });
    expect(projection.handoffs.find((h) => h.id === 'hm-2')).toMatchObject({
      status: 'delivered',
      message: 'Runtime-only handoff',
    });
  });
});
