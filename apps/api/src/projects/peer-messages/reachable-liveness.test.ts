import { describe, expect, mock, test } from 'bun:test';
import { ReachableAgentsSchema } from '@kortix/api-contract/multi-agent';
import * as realDb from '../../shared/db';
import * as realAccess from '../../notifications/access';
import * as realSessionWorking from '../lib/session-working-read';
import * as realSessionBoard from '../lib/session-board';

const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const LEAD_ID = '11111111-1111-4111-8111-111111111111';
const ACTIVE_CHILD_ID = '22222222-2222-4222-8222-222222222222';
const OOM_CHILD_ID = '66666666-6666-4666-8666-666666666666';
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '55555555-5555-4555-8555-555555555555';

const nowMs = Date.parse('2026-11-29T18:00:00.000Z');
const fortyFiveMinAgo = new Date(nowMs - 45 * 60_000).toISOString();
const twentySecAgo = new Date(nowMs - 20_000).toISOString();

const makeRow = (overrides: Record<string, unknown>) => ({
  sessionId: LEAD_ID,
  projectId: PROJECT_ID,
  accountId: ACCOUNT_ID,
  parentSessionId: null,
  agentName: 'lead',
  harness: 'claude-code',
  harnessOptions: {},
  status: 'active',
  visibility: 'private',
  origin: 'user',
  initiatorType: 'member',
  initiatorId: USER_ID,
  spaceId: null,
  sandboxId: null,
  runtimeUrl: null,
  createdAt: new Date(fortyFiveMinAgo),
  updatedAt: new Date(twentySecAgo),
  metadata: {},
  ...overrides,
});

const leadRow = makeRow({
  sessionId: LEAD_ID,
  agentName: 'lead',
  harness: 'claude-code',
  metadata: { agent_handle: 'lead' },
});
const activeChildRow = makeRow({
  sessionId: ACTIVE_CHILD_ID,
  parentSessionId: LEAD_ID,
  agentName: 'worker',
  harness: 'codex',
  metadata: { agent_handle: 'worker', team_lead: LEAD_ID, spawned_by_session: LEAD_ID },
});
const oomChildRow = makeRow({
  sessionId: OOM_CHILD_ID,
  parentSessionId: LEAD_ID,
  agentName: 'oom-worker',
  harness: 'deepseek-harness',
  status: 'failed',
  metadata: { agent_handle: 'oom-worker', team_lead: LEAD_ID, spawned_by_session: LEAD_ID },
});

mock.module('../../shared/db', () => ({
  ...realDb,
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: async () => [activeChildRow, oomChildRow],
          }),
        }),
      }),
    }),
  },
}));

mock.module('../../notifications/access', () => ({
  ...realAccess,
  loadSessionAccessRows: async () => new Map(),
  maySeeSessions: async () => new Set([ACTIVE_CHILD_ID, OOM_CHILD_ID]),
  mayPromptSessions: async (_u: string, _a: string, ids: readonly string[]) => new Set(ids),
}));

mock.module('../lib/session-working-read', () => ({
  ...realSessionWorking,
  readSessionsWorking: async () =>
    new Map([
      [LEAD_ID, { state: 'working', since: fortyFiveMinAgo, turn_token: 't1', pending_delivery: false }],
      [ACTIVE_CHILD_ID, { state: 'working', since: fortyFiveMinAgo, turn_token: 't2', pending_delivery: false }],
      [OOM_CHILD_ID, { state: 'idle', since: null, turn_token: null, pending_delivery: false }],
    ]),
}));

mock.module('../lib/session-board', () => ({
  ...realSessionBoard,
  readSessionBoards: async (rows: readonly any[], working: Map<string, any>) => {
    const out = new Map();
    for (const row of rows) {
      if (row.sessionId === ACTIVE_CHILD_ID) {
        out.set(
          row.sessionId,
          realSessionBoard.deriveSessionBoard({
            row,
            working: working.get(row.sessionId),
            attention: null,
            lastEnded: undefined,
            runtimeProjection: {
              capturedAt: twentySecAgo,
              lastActivityAt: twentySecAgo,
              currentAction: 'Running pytest',
              currentTool: 'bash',
              harness: 'codex',
            },
            nowMs,
          }),
        );
      } else if (row.sessionId === OOM_CHILD_ID) {
        out.set(
          row.sessionId,
          realSessionBoard.deriveSessionBoard({
            row,
            working: working.get(row.sessionId),
            attention: null,
            lastEnded: {
              endReason: 'failed',
              errorName: 'SandboxMemoryGuard',
              errorCode: null,
              exitCode: 137,
              endedAt: new Date(twentySecAgo),
            },
            nowMs,
          }),
        );
      } else {
        out.set(
          row.sessionId,
          realSessionBoard.deriveSessionBoard({
            row,
            working: working.get(row.sessionId),
            attention: null,
            lastEnded: undefined,
            latestTurn: {
              state: 'running',
              harnessId: 'claude-code',
              lastHeartbeatAt: twentySecAgo,
            },
            runtimeProjection: {
              capturedAt: twentySecAgo,
              currentAction: 'Reviewing worker progress',
              currentTool: 'list_agents',
              harness: 'claude-code',
            },
            nowMs,
          }),
        );
      }
    }
    return out;
  },
}));

const { reachableAgents } = await import('./service');

describe('real reachableAgents() liveness emission', () => {
  test('emits 7-state liveness, current_action, current_tool, last_activity_at, harness, error_code conforming to ReachableAgentsSchema', async () => {
    const result = await reachableAgents({
      self: leadRow as unknown as Parameters<typeof reachableAgents>[0]['self'],
      scope: 'mine',
      caller: {
        actor: { kind: 'member', userId: USER_ID, accountId: ACCOUNT_ID } as unknown as Parameters<typeof reachableAgents>[0]['caller']['actor'],
        userId: USER_ID,
        agentMayPrompt: true,
      },
    });

    const parsed = ReachableAgentsSchema.parse(result);
    expect(parsed.self).toMatchObject({
      handle: 'lead',
      liveness: 'working',
      current_action: 'Reviewing worker progress',
      current_tool: 'list_agents',
      last_activity_at: twentySecAgo,
      harness: 'claude-code',
      error_code: null,
    });

    const worker = parsed.agents.find((a) => a.session_id === ACTIVE_CHILD_ID);
    expect(worker).toMatchObject({
      handle: 'worker',
      relation: 'teammate',
      liveness: 'working',
      current_action: 'Running pytest',
      current_tool: 'bash',
      last_activity_at: twentySecAgo,
      harness: 'codex',
      error_code: null,
    });

    const crashed = parsed.agents.find((a) => a.session_id === OOM_CHILD_ID);
    expect(crashed).toMatchObject({
      handle: 'oom-worker',
      relation: 'teammate',
      liveness: 'crashed',
      harness: 'deepseek-harness',
      error_code: 'oom_killed',
    });
  });
});
