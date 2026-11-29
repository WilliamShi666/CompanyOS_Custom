import { afterEach, describe, expect, test } from 'bun:test';
import { ProjectSessionSchema } from '@kortix/api-contract';
import type { ProjectSessionRow } from './serializers';
import { serializeSession } from './serializers';
import {
  DEFAULT_STALL_THRESHOLD_MS,
  SHELL_STALL_THRESHOLD_MS,
  deriveSessionBoard,
  extractRuntimeProjectionSnapshot,
} from './session-board';
import {
  __resetControlEventsForTests,
  subscribeControlEvents,
  type ControlEvent,
} from './session-control-events';
import {
  publishMultiAgentFrame,
  publishRuntimeStateFrame,
} from './session-control-reconciler';

const NOW_MS = Date.parse('2026-11-29T18:00:00.000Z');
const isoMinus = (ms: number) => new Date(NOW_MS - ms).toISOString();

const row = (
  metadata: Record<string, unknown> = {},
  opts: { status?: string; harness?: string | null; updatedAt?: Date | null } = {},
) =>
  ({
    sessionId: '11111111-1111-4111-8111-111111111111',
    status: opts.status ?? 'running',
    harness: opts.harness ?? 'claude-code',
    updatedAt: opts.updatedAt ?? null,
    metadata,
  }) as never;

const workingSince = (msAgo: number) => ({
  state: 'working' as const,
  since: isoMinus(msAgo),
  turn_token: 'turn-1',
  pending_delivery: false,
});

describe('deriveSessionBoard — 7-state anti-false-kill SubAgent liveness', () => {
  test('45m active SubAgent with recent last_activity_at stays working (dual-clock invariant)', () => {
    const fortyFiveMinMs = 45 * 60_000;
    const board = deriveSessionBoard({
      row: row(
        { last_activity_at: isoMinus(15_000) },
        { harness: 'claude-code', status: 'running' },
      ),
      working: workingSince(fortyFiveMinMs),
      attention: null,
      lastEnded: undefined,
      runtimeProjection: {
        capturedAt: isoMinus(5_000),
        currentAction: 'Running integration suite',
        currentTool: 'read',
      },
      nowMs: NOW_MS,
    });

    expect(board.liveness).toBe('working');
    expect(board.board_state).toBe('working');
    expect(board.last_activity_at).toBe(isoMinus(5_000));
    expect(board.current_action).toBe('Running integration suite');
    expect(board.current_tool).toBe('read');
    expect(board.harness).toBe('claude-code');
    expect(board.error_code).toBeNull();
  });

  test('45m active SubAgent keeps working via session_turns.accepted_at or updated_at', () => {
    const fortyFiveMinMs = 45 * 60_000;
    const byAccepted = deriveSessionBoard({
      row: row({}, { harness: 'codex', status: 'running' }),
      working: workingSince(fortyFiveMinMs),
      attention: null,
      lastEnded: undefined,
      latestTurn: {
        state: 'active',
        startedAt: isoMinus(fortyFiveMinMs),
        acceptedAt: isoMinus(30_000),
      },
      nowMs: NOW_MS,
    });
    expect(byAccepted.liveness).toBe('working');
    expect(byAccepted.last_activity_at).toBe(isoMinus(30_000));

    const byUpdatedAt = deriveSessionBoard({
      row: row({}, { harness: 'codex', status: 'running', updatedAt: new Date(NOW_MS - 20_000) }),
      working: workingSince(fortyFiveMinMs),
      attention: null,
      lastEnded: undefined,
      nowMs: NOW_MS,
    });
    expect(byUpdatedAt.liveness).toBe('working');
    expect(byUpdatedAt.last_activity_at).toBe(isoMinus(20_000));
  });

  test('4m silent active SubAgent transitions to advisory stalled (non-shell tool)', () => {
    const fourMinMs = 4 * 60_000;
    expect(fourMinMs).toBeGreaterThanOrEqual(DEFAULT_STALL_THRESHOLD_MS);
    const board = deriveSessionBoard({
      row: row({}, { harness: 'claude-code', status: 'running' }),
      working: workingSince(10 * 60_000),
      attention: null,
      lastEnded: undefined,
      latestTurn: {
        state: 'active',
        startedAt: isoMinus(10 * 60_000),
        acceptedAt: isoMinus(fourMinMs),
      },
      runtimeProjection: {
        capturedAt: isoMinus(fourMinMs),
        currentTool: 'read',
        currentAction: 'Reading large file',
      },
      nowMs: NOW_MS,
    });

    expect(board.liveness).toBe('stalled');
    expect(board.board_state).toBe('working');
    expect(board.current_tool).toBe('read');
    expect(board.current_action).toBe('Reading large file');
    expect(board.error_code).toBeNull();
  });

  test('shell tools use 300_000ms threshold: 4m silent stays working, 5m silent becomes stalled', () => {
    const fourMinMs = 4 * 60_000;
    const fiveMinMs = SHELL_STALL_THRESHOLD_MS;

    const workingShell = deriveSessionBoard({
      row: row({ last_activity_at: isoMinus(fourMinMs) }, { harness: 'codex' }),
      working: workingSince(15 * 60_000),
      attention: null,
      lastEnded: undefined,
      runtimeProjection: { currentTool: 'bash', currentAction: 'cargo test' },
      nowMs: NOW_MS,
    });
    expect(workingShell.liveness).toBe('working');

    const stalledShell = deriveSessionBoard({
      row: row({ last_activity_at: isoMinus(fiveMinMs) }, { harness: 'codex' }),
      working: workingSince(15 * 60_000),
      attention: null,
      lastEnded: undefined,
      runtimeProjection: { currentTool: 'bash', currentAction: 'cargo test' },
      nowMs: NOW_MS,
    });
    expect(stalledShell.liveness).toBe('stalled');
  });

  test('pending question or approval transitions to waiting_approval', () => {
    for (const attention of ['question', 'approval'] as const) {
      const board = deriveSessionBoard({
        row: row(),
        working: workingSince(60_000),
        attention,
        lastEnded: undefined,
        runtimeProjection: { currentTool: 'bash', currentAction: 'git push' },
        nowMs: NOW_MS,
      });
      expect(board.liveness).toBe('waiting_approval');
      expect(board.board_state).toBe('needs_input');
      expect(board.current_tool).toBe('bash');
    }
  });

  test('OOM (SandboxMemoryGuard / oom_guard / sandbox_oom / exit_code 137) and runtime_gone transition to crashed', () => {
    const oomGuard = deriveSessionBoard({
      row: row({}, { status: 'stopped' }),
      working: undefined,
      attention: null,
      lastEnded: { endReason: 'failed', errorName: 'SandboxMemoryGuard', endedAt: new Date(NOW_MS - 1_000) },
      nowMs: NOW_MS,
    });
    expect(oomGuard.liveness).toBe('crashed');
    expect(oomGuard.error_code).toBe('oom_killed');
    expect(oomGuard.current_tool).toBeNull();

    const oomExit137 = deriveSessionBoard({
      row: row({}, { status: 'running' }),
      working: workingSince(60_000),
      attention: null,
      lastEnded: undefined,
      runtimeProjection: { exitCode: 137 },
      nowMs: NOW_MS,
    });
    expect(oomExit137.liveness).toBe('crashed');
    expect(oomExit137.error_code).toBe('oom_killed');

    const sandboxOom = deriveSessionBoard({
      row: row({}, { status: 'stopped' }),
      working: undefined,
      attention: null,
      lastEnded: { endReason: 'failed', errorName: 'sandbox_oom', endedAt: new Date(NOW_MS - 1_000) },
      nowMs: NOW_MS,
    });
    expect(sandboxOom.liveness).toBe('crashed');
    expect(sandboxOom.error_code).toBe('oom_killed');

    const runtimeGone = deriveSessionBoard({
      row: row({}, { status: 'stopped' }),
      working: undefined,
      attention: null,
      lastEnded: { endReason: 'runtime_gone', errorName: 'SandboxStoppedMidTurn', endedAt: new Date(NOW_MS - 1_000) },
      nowMs: NOW_MS,
    });
    expect(runtimeGone.liveness).toBe('crashed');
    expect(runtimeGone.error_code).toBe('runtime_gone');
  });

  test('clean end -> completed, turn failure -> failed, provisioning -> starting', () => {
    const completed = deriveSessionBoard({
      row: row({ result_excerpt: 'All checks passed' }, { status: 'running' }),
      working: undefined,
      attention: null,
      lastEnded: { endReason: 'completed', errorName: null, endedAt: new Date(NOW_MS - 1_000) },
      nowMs: NOW_MS,
    });
    expect(completed.liveness).toBe('completed');
    expect(completed.board_state).toBe('completed');
    expect(completed.error_code).toBeNull();

    const failed = deriveSessionBoard({
      row: row({}, { status: 'stopped' }),
      working: undefined,
      attention: null,
      lastEnded: { endReason: 'failed', errorName: 'APIError', endedAt: new Date(NOW_MS - 1_000) },
      nowMs: NOW_MS,
    });
    expect(failed.liveness).toBe('failed');
    expect(failed.board_state).toBe('failed');
    expect(failed.error_code).toBe('APIError');

    const starting = deriveSessionBoard({
      row: row({}, { status: 'provisioning' }),
      working: { state: 'working', since: isoMinus(1_000), turn_token: null, pending_delivery: true },
      attention: null,
      lastEnded: undefined,
      nowMs: NOW_MS,
    });
    expect(starting.liveness).toBe('starting');
  });
});

describe('serializeSession exposes liveness fields from board state', () => {
  test('emits liveness, current_action, current_tool, error_code and passes ProjectSessionSchema.strict()', () => {
    const sessionRow = {
      sessionId: '11111111-1111-4111-8111-111111111111',
      accountId: '22222222-2222-4222-8222-222222222222',
      projectId: '33333333-3333-4333-8333-333333333333',
      branchName: '11111111-1111-4111-8111-111111111111',
      baseRef: 'main',
      sandboxProvider: 'platinum',
      sandboxId: '11111111-1111-4111-8111-111111111111',
      sandboxUrl: null,
      runtimeSessionId: null,
      labels: [],
      agentName: 'worker',
      harness: 'claude-code',
      harnessOptions: { subagent_isolation: 'separate' },
      status: 'running',
      error: null,
      metadata: {},
      createdBy: '44444444-4444-4444-8444-444444444444',
      visibility: 'private',
      origin: 'user',
      parentSessionId: null,
      spaceId: null,
      groupId: null,
      initiatorType: 'member',
      initiatorId: '44444444-4444-4444-8444-444444444444',
      secretsAllowlist: null,
      connectorBindingsConfigured: false,
      connectorBindingsInheritUnbound: true,
      createdAt: new Date(NOW_MS - 60_000),
      updatedAt: new Date(NOW_MS - 5_000),
    } as unknown as ProjectSessionRow;

    const board = deriveSessionBoard({
      row: sessionRow,
      working: workingSince(45 * 60_000),
      attention: null,
      lastEnded: undefined,
      runtimeProjection: {
        capturedAt: isoMinus(5_000),
        currentAction: 'Editing routes',
        currentTool: 'edit',
      },
      nowMs: NOW_MS,
    });

    const out = serializeSession(sessionRow, {
      viewerId: '44444444-4444-4444-8444-444444444444',
      board,
    });

    expect(out.liveness).toBe('working');
    expect(out.current_action).toBe('Editing routes');
    expect(out.current_tool).toBe('edit');
    expect(out.error_code).toBeNull();
    expect(ProjectSessionSchema.strict().parse(out)).toEqual(out);

    const redacted = serializeSession(sessionRow, {
      canAccess: false,
      board,
    });
    expect(redacted.liveness).toBe('starting');
    expect(redacted.current_action).toBeNull();
    expect(redacted.current_tool).toBeNull();
    expect(redacted.error_code).toBeNull();
  });
});

describe('P0 #5: nested multi_agent.agents snapshot parsing & kortix.control.multi_agent SSE publication', () => {
  afterEach(() => {
    __resetControlEventsForTests();
  });

  test('extractRuntimeProjectionSnapshot parses nested multi_agent.agents for matching lead/session and OOM exit_code 137', () => {
    const leadActivityAt = isoMinus(12_000);
    const workerActivityAt = isoMinus(30_000);
    const snap = extractRuntimeProjectionSnapshot({
      sessionId: 'sess-lead-1',
      projRow: {
        harness: 'claude-code',
        capturedAt: new Date(NOW_MS - 20_000),
        updatedAt: new Date(NOW_MS - 20_000),
        projection: {
          schema: 'kortix.runtime.v1',
          identity: { harness: 'claude-code', runtime_session_id: 'rt-lead-1' },
          multi_agent: {
            agents: [
              {
                agent_id: 'sub-1',
                role: 'subagent',
                liveness: 'completed',
                current_tool: 'read',
                current_action: 'Done reading',
                last_activity_at: workerActivityAt,
              },
              {
                id: 'rt-lead-1',
                role: 'lead',
                liveness: 'working',
                current_tool: 'bash',
                current_action: 'Running integration suite',
                last_activity_at: leadActivityAt,
              },
            ],
          },
        },
      },
    });

    expect(snap).toMatchObject({
      harness: 'claude-code',
      liveness: 'working',
      currentTool: 'bash',
      currentAction: 'Running integration suite',
      lastActivityAt: leadActivityAt,
      exitCode: null,
      errorCode: null,
    });

    const board = deriveSessionBoard({
      row: row({}, { harness: 'claude-code', status: 'running' }),
      working: workingSince(45 * 60_000),
      attention: null,
      lastEnded: undefined,
      runtimeProjection: snap ?? undefined,
      nowMs: NOW_MS,
    });
    expect(board.liveness).toBe('working');
    expect(board.current_tool).toBe('bash');
    expect(board.current_action).toBe('Running integration suite');
    expect(board.last_activity_at).toBe(leadActivityAt);

    // No explicit lead/session match -> picks highest-urgency OOM crashed agent.
    const oomActivityAt = isoMinus(2_000);
    const oomSnap = extractRuntimeProjectionSnapshot({
      sessionId: 'sess-codex-1',
      projRow: {
        harness: 'codex',
        capturedAt: new Date(NOW_MS - 5_000),
        updatedAt: new Date(NOW_MS - 5_000),
        projection: {
          schema: 'kortix.runtime.v1',
          multi_agent: {
            agents: [
              {
                agent_id: 'sub-ok',
                role: 'subagent',
                liveness: 'completed',
                current_tool: 'edit',
                current_action: 'Finished edit',
                last_activity_at: workerActivityAt,
              },
              {
                agent_id: 'sub-oom',
                role: 'subagent',
                liveness: 'crashed',
                current_tool: 'bash',
                current_action: 'cargo build --release',
                last_activity_at: oomActivityAt,
                exit_code: 137,
                error_code: 'oom_killed',
              },
            ],
          },
        },
      },
    });

    expect(oomSnap).toMatchObject({
      liveness: 'crashed',
      currentTool: 'bash',
      currentAction: 'cargo build --release',
      lastActivityAt: oomActivityAt,
      exitCode: 137,
      errorCode: 'oom_killed',
    });

    const oomBoard = deriveSessionBoard({
      row: row({}, { harness: 'codex', status: 'running' }),
      working: workingSince(60_000),
      attention: null,
      lastEnded: undefined,
      runtimeProjection: oomSnap ?? undefined,
      nowMs: NOW_MS,
    });
    expect(oomBoard.liveness).toBe('crashed');
    expect(oomBoard.error_code).toBe('oom_killed');
    expect(oomBoard.last_activity_at).toBe(oomActivityAt);

    // Flat multi_agent fields continue to work as before.
    const flatSnap = extractRuntimeProjectionSnapshot({
      sessionId: 'sess-flat-1',
      projRow: {
        harness: 'pi',
        capturedAt: new Date(NOW_MS - 3_000),
        updatedAt: new Date(NOW_MS - 3_000),
        projection: {
          multi_agent: {
            current_tool: 'grep',
            current_action: 'Searching symbols',
            last_activity_at: leadActivityAt,
            exit_code: 0,
          },
        },
      },
    });
    expect(flatSnap).toMatchObject({
      currentTool: 'grep',
      currentAction: 'Searching symbols',
      lastActivityAt: leadActivityAt,
      exitCode: 0,
    });
  });

  test('publishRuntimeStateFrame and publishMultiAgentFrame emit kortix.control.multi_agent SSE frames', () => {
    const sessionId = 'sess-sse-multi-agent';
    const received: ControlEvent[] = [];
    const sub = subscribeControlEvents(sessionId, {}, (event) => {
      received.push(event);
    });

    try {
      const multiAgentPayload = {
        agents: [
          {
            id: 'sub-1',
            name: 'researcher',
            role: 'subagent',
            execution_kind: 'in_process_thread',
            liveness: 'working',
            current_tool: 'read',
            current_action: 'Inspecting config',
            can_steer: true,
            can_stop: true,
          },
        ],
      };

      publishRuntimeStateFrame(sessionId, {
        known: true,
        fresh: true,
        source: 'api_pull',
        captured_at: new Date(NOW_MS).toISOString(),
        age_ms: 0,
        runtime_running: true,
        epoch: 'ep-1',
        seq: 5,
        identity: {
          schema: 'kortix.runtime.v1',
          harness: 'claude-code',
          runtime_session_id: 'rt-1',
          harness_version: null,
          daemon_build: null,
          agent_config_etag: null,
          head_seq: null,
        },
        state: {
          schema: 'kortix.runtime.v1',
          multi_agent: multiAgentPayload,
        },
      });

      expect(received.map((e) => e.type)).toEqual([
        'kortix.control.runtime_state',
        'kortix.control.multi_agent',
      ]);
      expect(received[1]?.payload).toEqual(multiAgentPayload);

      const updatedMultiAgent = {
        agents: [{ ...multiAgentPayload.agents[0], liveness: 'completed', can_steer: false, can_stop: false }],
      };
      publishMultiAgentFrame(sessionId, updatedMultiAgent);
      expect(received).toHaveLength(3);
      expect(received[2]?.type).toBe('kortix.control.multi_agent');
      expect(received[2]?.payload).toEqual(updatedMultiAgent);
    } finally {
      sub.unsubscribe();
    }
  });
});
