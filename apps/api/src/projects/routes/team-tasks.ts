// A team's shared task list (flag `agent_teams`, `@kortix/api-contract/multi-agent`).
// Logic lives in `projects/team-tasks/service.ts`.
//
// Who may call: the lead session's own credential, a teammate's own
// credential (its `team_lead` is the lead), or a person who can see the lead
// (reads) or may prompt it (writes). Every route answers 403
// `feature_disabled` while the project has the flag off.
import { createRoute, z } from '@hono/zod-openapi';
import {
  SessionTaskCreateBodySchema,
  SessionTaskSchema,
  SessionTaskStatusSchema,
  SessionTaskUpdateBodySchema,
} from '@kortix/api-contract/multi-agent';
import type { Context } from 'hono';
import { requireFeatureFlag } from '../../feature-flags/gate';
import { PROJECT_ACTIONS } from '../../iam';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { mayPromptSessions } from '../../notifications/access';
import { auth, errors, json } from '../../openapi';
import { assertProjectCapability, loadProjectForUser, loadVisibleSession } from '../lib/access';
import { projectsApp } from '../lib/app';
import { sessionTeamLead } from '../lib/session-board';
import { sessionIsTombstoned } from '../lib/session-visibility';
import { loadPeerSession } from '../peer-messages/service';
import {
  AGENT_TEAMS_FLAG,
  TeamTaskError,
  createTask,
  deleteTask,
  getTask,
  isTeammateOf,
  listTasks,
  teamHandle,
  updateTask,
  type TeamCaller,
} from '../team-tasks/service';

const LeadParams = z.object({ workspaceId: z.string().uuid(), sessionId: z.string().min(1).max(128) });
const TaskParams = LeadParams.extend({ seq: z.coerce.number().int().positive() });
const TASK_SUMMARY_MAX_CHARS = 2_000;

const TeamTaskCreateBodySchema = SessionTaskCreateBodySchema.extend({
  status: SessionTaskStatusSchema.optional(),
  summary: z.string().max(TASK_SUMMARY_MAX_CHARS).nullable().optional(),
});

const TeamTaskUpdateBodySchema = SessionTaskUpdateBodySchema.extend({
  summary: z.string().max(TASK_SUMMARY_MAX_CHARS).nullable().optional(),
});

const TEAM_TASKS_CAPABLE_HARNESSES: ReadonlySet<string> = new Set([
  'claude-code',
  'codex',
  'deepseek-harness',
  'hermes',
]);

/**
 * External harnesses with native/MCP `session.team_tasks` support and explicit
 * `team_lead` teammates can use `session_tasks` without requiring the `pi`-only
 * workspace `agent_teams` flag.
 */
export function sessionSupportsTeamTasks(
  row: { harness?: string | null; metadata?: unknown } | null | undefined,
): boolean {
  if (!row) return false;
  if (typeof row.harness === 'string' && TEAM_TASKS_CAPABLE_HARNESSES.has(row.harness)) return true;
  return sessionTeamLead(row.metadata) !== null;
}

/** The lead, the flag, and who calls (`TeamCaller`). */
async function authorizeTeam(
  c: Context,
  projectId: string,
  leadSessionId: string,
  mode: 'read' | 'write',
  options?: { allowEmptyWhenDisabled?: boolean },
) {
  const fail = (status: 403 | 404, error: string, code?: string) =>
    ({ ok: false as const, response: c.json({ error, ...(code ? { code } : {}) }, status) });
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return fail(404, 'Not found');
  const disabled = requireFeatureFlag(c, loaded.row.metadata, AGENT_TEAMS_FLAG);
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SESSION_READ);
  const callerSessionId = callerKortixSessionId(c);
  if (isProjectSessionPrincipal(c)) {
    // A session token: the lead itself, or one of its teammates.
    const self = callerSessionId ? await loadPeerSession(callerSessionId) : null;
    const lead = callerSessionId === leadSessionId ? self : await loadPeerSession(leadSessionId);
    if (!self || !lead || lead.projectId !== projectId || sessionIsTombstoned(lead)) {
      return disabled ? { ok: false as const, response: disabled } : fail(404, 'Session not found');
    }
    if (disabled && !sessionSupportsTeamTasks(self) && !sessionSupportsTeamTasks(lead)) {
      return { ok: false as const, response: disabled };
    }
    const role = self.sessionId === leadSessionId ? 'lead' : isTeammateOf(self.metadata, leadSessionId) ? 'teammate' : null;
    if (!role) return fail(403, 'Only the lead and its teammates use this task list', 'not_in_team');
    const caller: TeamCaller = { kind: 'session', sessionId: self.sessionId, handle: teamHandle(self), role };
    return { ok: true as const, empty: false as const, lead, caller };
  }
  const visible = await loadVisibleSession(loaded, leadSessionId, c.get('sessionId') ?? null, callerSessionId);
  if (!visible || sessionIsTombstoned(visible.row)) {
    return disabled ? { ok: false as const, response: disabled } : fail(404, 'Session not found');
  }
  if (disabled && !sessionSupportsTeamTasks(visible.row)) {
    if (options?.allowEmptyWhenDisabled && mode === 'read') {
      const caller: TeamCaller = { kind: 'person', userId: loaded.userId };
      return { ok: true as const, empty: true as const, lead: visible.row, caller };
    }
    return { ok: false as const, response: disabled };
  }
  if (mode === 'write' && !(await mayPromptSessions(loaded.userId, loaded.row.accountId, [leadSessionId])).has(leadSessionId)) {
    return fail(403, 'You may not prompt this session', 'cannot_prompt');
  }
  const caller: TeamCaller = { kind: 'person', userId: loaded.userId };
  return { ok: true as const, empty: false as const, lead: visible.row, caller };
}

function taskError(c: Context, err: unknown) {
  // Each route declares the statuses it can answer; the service picks one of them.
  if (err instanceof TeamTaskError) return c.json({ error: err.message, code: err.code }, err.status) as never;
  throw err;
}

export function registerTeamTasksRoutes(): void {
  projectsApp.openapi(createRoute({
    method: 'get', path: '/{workspaceId}/sessions/{sessionId}/tasks', tags: ['sessions'],
    operationId: 'sessions.tasks.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_READ,
    'x-kortix-exposure': 'agent',
    summary: "List a team's tasks",
    description: '`sessionId` is the lead. Tasks in number order; `blocked` is true while a task in `blocked_by` is not completed. Flag `agent_teams`.',
    ...auth,
    request: { params: LeadParams },
    responses: { 200: json(z.object({ tasks: z.array(SessionTaskSchema) }), 'The tasks'), ...errors(400, 403, 404) },
  }), async (c) => {
    const { workspaceId: projectId, sessionId } = c.req.valid('param');
    const access = await authorizeTeam(c, projectId, sessionId, 'read', { allowEmptyWhenDisabled: true });
    if (!access.ok) return access.response;
    if (access.empty) return c.json({ tasks: [] }, 200);
    return c.json({ tasks: await listTasks(sessionId) }, 200);
  });

  projectsApp.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/sessions/{sessionId}/tasks', tags: ['sessions'],
    operationId: 'sessions.tasks.create',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_READ,
    'x-kortix-exposure': 'agent',
    summary: 'Add a task to a team',
    description: '`owner` is a teammate handle; `blocked_by` lists task numbers of this team. Flag `agent_teams`.',
    ...auth,
    request: { params: LeadParams, body: { required: true, content: { 'application/json': { schema: TeamTaskCreateBodySchema } } } },
    responses: { 201: json(SessionTaskSchema, 'The task'), ...errors(400, 403, 404, 409) },
  }), async (c) => {
    const { workspaceId: projectId, sessionId } = c.req.valid('param');
    const access = await authorizeTeam(c, projectId, sessionId, 'write');
    if (!access.ok) return access.response;
    try {
      const task = await createTask({
        lead: access.lead,
        body: c.req.valid('json'),
        createdBySessionId: access.caller.kind === 'session' ? access.caller.sessionId : null,
      });
      return c.json(task, 201);
    } catch (err) {
      return taskError(c, err);
    }
  });

  projectsApp.openapi(createRoute({
    method: 'get', path: '/{workspaceId}/sessions/{sessionId}/tasks/{seq}', tags: ['sessions'],
    operationId: 'sessions.tasks.get',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_READ,
    'x-kortix-exposure': 'agent',
    summary: 'Read one task of a team',
    ...auth,
    request: { params: TaskParams },
    responses: { 200: json(SessionTaskSchema, 'The task'), ...errors(400, 403, 404, 409) },
  }), async (c) => {
    const { workspaceId: projectId, sessionId, seq } = c.req.valid('param');
    const access = await authorizeTeam(c, projectId, sessionId, 'read');
    if (!access.ok) return access.response;
    try {
      return c.json(await getTask(sessionId, seq), 200);
    } catch (err) {
      return taskError(c, err);
    }
  });

  projectsApp.openapi(createRoute({
    method: 'patch', path: '/{workspaceId}/sessions/{sessionId}/tasks/{seq}', tags: ['sessions'],
    operationId: 'sessions.tasks.update',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_READ,
    'x-kortix-exposure': 'agent',
    summary: 'Change or claim a task',
    description:
      '`claim: true` takes the task for the calling session in one step: only a pending, unowned task whose blockers are all completed. ' +
      'The loser of a race gets `409 task_taken`; a blocked task gives `409 task_blocked`. Flag `agent_teams`.',
    ...auth,
    request: { params: TaskParams, body: { required: true, content: { 'application/json': { schema: TeamTaskUpdateBodySchema } } } },
    responses: { 200: json(SessionTaskSchema, 'The task'), ...errors(400, 403, 404, 409) },
  }), async (c) => {
    const { workspaceId: projectId, sessionId, seq } = c.req.valid('param');
    const access = await authorizeTeam(c, projectId, sessionId, 'write');
    if (!access.ok) return access.response;
    try {
      return c.json(await updateTask({ lead: access.lead, seq, body: c.req.valid('json'), caller: access.caller }), 200);
    } catch (err) {
      return taskError(c, err);
    }
  });

  projectsApp.openapi(createRoute({
    method: 'delete', path: '/{workspaceId}/sessions/{sessionId}/tasks/{seq}', tags: ['sessions'],
    operationId: 'sessions.tasks.delete',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_READ,
    'x-kortix-exposure': 'agent',
    summary: 'Delete a task of a team',
    description: 'Tasks that waited for it no longer do. Flag `agent_teams`.',
    ...auth,
    request: { params: TaskParams },
    responses: { 200: json(z.object({ deleted: z.literal(true) }), 'Deleted'), ...errors(400, 403, 404, 409) },
  }), async (c) => {
    const { workspaceId: projectId, sessionId, seq } = c.req.valid('param');
    const access = await authorizeTeam(c, projectId, sessionId, 'write');
    if (!access.ok) return access.response;
    try {
      await deleteTask(sessionId, seq);
      return c.json({ deleted: true as const }, 200);
    } catch (err) {
      return taskError(c, err);
    }
  });
}
