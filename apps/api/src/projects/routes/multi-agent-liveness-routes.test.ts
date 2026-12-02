import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { ReachableAgentsSchema } from '@kortix/api-contract/multi-agent';
import * as realCallerSession from '../../middleware/caller-session';
import * as realAgentScope from '../../iam/agent-scope';
import * as realAccess from '../../notifications/access';
import * as realLibAccess from '../lib/access';
import * as realPeerService from '../peer-messages/service';
import * as realTeamTasksService from '../team-tasks/service';

const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const LEAD_ID = '11111111-1111-4111-8111-111111111111';
const CHILD_ID = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '55555555-5555-4555-8555-555555555555';

let principalIsSession = false;
let callerSession: string | null = null;
let projectFlags: Record<string, unknown> = {};
const sessionsById = new Map<string, Record<string, unknown>>();
const boardsById = new Map<string, Record<string, unknown>>();

mock.module('../../middleware/caller-session', () => ({
  ...realCallerSession,
  callerKortixSessionId: () => callerSession,
}));
mock.module('../../iam/agent-scope', () => ({
  ...realAgentScope,
  isProjectSessionPrincipal: () => principalIsSession,
  agentMayPerform: () => true,
  getAgentGrant: () => null,
}));
mock.module('../../notifications/access', () => ({
  ...realAccess,
  mayPromptSessions: async (_u: string, _a: string, ids: readonly string[]) => new Set(ids),
  maySeeSessions: async (_u: string, rows: readonly { sessionId: string }[]) => new Set(rows.map((r) => r.sessionId)),
  loadSessionAccessRows: async () => new Map(),
}));
mock.module('../lib/access', () => ({
  ...realLibAccess,
  loadProjectForUser: async () => ({
    userId: USER_ID,
    row: { projectId: PROJECT_ID, accountId: ACCOUNT_ID, metadata: projectFlags },
    actor: { userId: USER_ID, accountId: ACCOUNT_ID, credential: { kind: 'jwt' }, ctx: {} },
  }),
  assertProjectCapability: async () => {},
  loadVisibleSession: async (_loaded: unknown, sid: string) => {
    const row = sessionsById.get(sid);
    return row ? { row, grants: [], canManageProject: true, ownerIsMachine: false } : null;
  },
}));
mock.module('../peer-messages/service', () => ({
  ...realPeerService,
  loadPeerSession: async (sid: string) => sessionsById.get(sid) ?? null,
  reachableAgents: async ({ self }: { self: Record<string, unknown> }) => {
    const toReachable = (sid: string, relation: 'self' | 'teammate') => {
      const row = sessionsById.get(sid)!;
      const b = boardsById.get(sid)!;
      return {
        handle: String((row.metadata as Record<string, unknown>)?.agent_handle ?? sid.slice(0, 8)),
        session_id: sid,
        short_id: sid.slice(0, 8),
        project_id: PROJECT_ID,
        agent_name: String(row.agentName ?? 'worker'),
        title: null,
        relation,
        state: b.board_state,
        inbound: 'accept',
        can_receive: relation !== 'self',
        liveness: b.liveness,
        current_action: b.current_action,
        current_tool: b.current_tool,
        last_activity_at: b.last_activity_at,
        harness: b.harness,
        error_code: b.error_code,
      };
    };
    return {
      self: toReachable(String(self.sessionId), 'self'),
      agents: [toReachable(CHILD_ID, 'teammate')],
    };
  },
  sendPeerMessage: async () => ({ kind: 'result', result: {} }),
  listPeerMessages: async () => [],
  decideHeldMessage: async () => ({}),
  setSessionInbound: async () => 'accept',
}));
mock.module('../team-tasks/service', () => ({
  ...realTeamTasksService,
  isTeammateOf: (meta: unknown, leadId: string) =>
    ((meta as Record<string, unknown> | undefined)?.team_lead === leadId) &&
    ((meta as Record<string, unknown> | undefined)?.spawned_by_session === leadId),
  teamHandle: (row: { sessionId: string }) => row.sessionId.slice(0, 8),
  listTasks: async () => [],
  createTask: async ({ body }: { body: { subject: string } }) => ({
    seq: 1,
    lead_session_id: LEAD_ID,
    subject: body.subject,
    description: '',
    status: 'pending',
    owner_handle: null,
    owner_session_id: null,
    blocked_by: [],
    blocked: false,
    created_by_session_id: callerSession,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }),
  getTask: async () => ({}),
  updateTask: async () => ({}),
  deleteTask: async () => {},
}));

const { projectsApp } = await import('../lib/app');
const { registerPeerMessagesRoutes } = await import('./peer-messages');
const { registerTeamTasksRoutes, sessionSupportsTeamTasks } = await import('./team-tasks');

registerPeerMessagesRoutes();
registerTeamTasksRoutes();

const app = new Hono();
app.route('/v1/projects', projectsApp);

describe('GET /reachable liveness & /tasks external harness compatibility', () => {
  beforeEach(() => {
    principalIsSession = false;
    callerSession = null;
    projectFlags = {};
    sessionsById.clear();
    boardsById.clear();

    sessionsById.set(LEAD_ID, {
      sessionId: LEAD_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
      agentName: 'lead',
      harness: 'claude-code',
      metadata: { agent_handle: 'lead' },
    });
    sessionsById.set(CHILD_ID, {
      sessionId: CHILD_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
      agentName: 'coder',
      harness: 'codex',
      metadata: {
        agent_handle: 'coder',
        team_lead: LEAD_ID,
        spawned_by_session: LEAD_ID,
      },
    });
    boardsById.set(LEAD_ID, {
      board_state: 'working',
      liveness: 'working',
      current_action: 'Coordinating',
      current_tool: 'kortix_agent',
      last_activity_at: '2026-11-29T18:00:00.000Z',
      harness: 'claude-code',
      error_code: null,
    });
    boardsById.set(CHILD_ID, {
      board_state: 'working',
      liveness: 'stalled',
      current_action: 'Waiting for grep',
      current_tool: 'grep',
      last_activity_at: '2026-11-29T17:55:00.000Z',
      harness: 'codex',
      error_code: null,
    });
  });

  test('GET /reachable exposes liveness, current_action, current_tool, last_activity_at, harness, error_code', async () => {
    const res = await app.request(`/v1/projects/${PROJECT_ID}/sessions/${LEAD_ID}/reachable`);
    expect(res.status).toBe(200);
    const body = ReachableAgentsSchema.parse(await res.json());
    expect(body.self).toMatchObject({
      liveness: 'working',
      current_action: 'Coordinating',
      current_tool: 'kortix_agent',
      last_activity_at: '2026-11-29T18:00:00.000Z',
      harness: 'claude-code',
      error_code: null,
    });
    expect(body.agents[0]).toMatchObject({
      handle: 'coder',
      liveness: 'stalled',
      current_action: 'Waiting for grep',
      current_tool: 'grep',
      last_activity_at: '2026-11-29T17:55:00.000Z',
      harness: 'codex',
      error_code: null,
    });
  });

  test('team-tasks keeps agent_teams flag gating for pi, allows claude-code / deepseek-harness / codex / team_lead sessions', async () => {
    expect(sessionSupportsTeamTasks({ harness: 'pi', metadata: {} })).toBe(false);
    expect(sessionSupportsTeamTasks({ harness: 'claude-code', metadata: {} })).toBe(true);
    expect(sessionSupportsTeamTasks({ harness: 'deepseek-harness', metadata: {} })).toBe(true);
    expect(sessionSupportsTeamTasks({ harness: 'codex', metadata: {} })).toBe(true);
    expect(sessionSupportsTeamTasks({ harness: 'pi', metadata: { team_lead: LEAD_ID } })).toBe(true);

    // External harness lead (`claude-code`) succeeds even with agent_teams flag off.
    principalIsSession = true;
    callerSession = LEAD_ID;
    const okGet = await app.request(`/v1/projects/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`);
    expect(okGet.status).toBe(200);
    const okPost = await app.request(`/v1/projects/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subject: 'Benchmark' }),
    });
    expect(okPost.status).toBe(201);

    // `pi` lead without agent_teams flag still answers 403 feature_disabled.
    sessionsById.set(LEAD_ID, {
      sessionId: LEAD_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
      agentName: 'default',
      harness: 'pi',
      metadata: {},
    });
    const blockedPi = await app.request(`/v1/projects/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`);
    expect(blockedPi.status).toBe(403);
    expect(await blockedPi.json()).toMatchObject({ code: 'feature_disabled' });

    // Turning agent_teams flag on allows `pi` again.
    projectFlags = { experimental: { agent_teams: true } };
    const enabledPi = await app.request(`/v1/projects/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`);
    expect(enabledPi.status).toBe(200);

    // A person caller (web UI session projection) listing tasks on a `pi` session
    // with agent_teams off receives an empty 200 list instead of 403 spam, while
    // writes remain gated by agent_teams.
    projectFlags = {};
    principalIsSession = false;
    const personGet = await app.request(`/v1/projects/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`);
    expect(personGet.status).toBe(200);
    expect(await personGet.json()).toEqual({ tasks: [] });
    const personPost = await app.request(`/v1/projects/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subject: 'Should be gated' }),
    });
    expect(personPost.status).toBe(403);
    expect(await personPost.json()).toMatchObject({ code: 'feature_disabled' });
  });
});
