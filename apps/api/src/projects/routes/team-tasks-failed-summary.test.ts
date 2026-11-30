import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sessionTasks } from '@kortix/db';
import { SessionTaskSchema } from '@kortix/api-contract/multi-agent';
import * as realCallerSession from '../../middleware/caller-session';
import * as realAgentScope from '../../iam/agent-scope';
import * as realAccess from '../../notifications/access';
import * as realLibAccess from '../lib/access';
import * as realPeerService from '../peer-messages/service';
import * as realDb from '../../shared/db';

const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const LEAD_ID = '11111111-1111-4111-8111-111111111111';
const WORKER_ID = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '55555555-5555-4555-8555-555555555555';

type StoredTaskRow = {
  taskId: string;
  projectId: string;
  leadSessionId: string;
  seq: number;
  subject: string;
  description: string;
  status: string;
  ownerHandle: string | null;
  ownerSessionId: string | null;
  blockedBy: number[];
  summary: string | null;
  createdBySessionId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const storedTasks: StoredTaskRow[] = [];
const sessionsById = new Map<string, Record<string, unknown>>();
let callerSession: string | null = LEAD_ID;
const pgDialect = new PgDialect();
let lastSelectWhere: { sql: string; params: unknown[] } | null = null;

mock.module('../../middleware/caller-session', () => ({
  ...realCallerSession,
  callerKortixSessionId: () => callerSession,
}));
mock.module('../../iam/agent-scope', () => ({
  ...realAgentScope,
  isProjectSessionPrincipal: () => true,
  agentMayPerform: () => true,
  getAgentGrant: () => null,
}));
mock.module('../../notifications/access', () => ({
  ...realAccess,
  mayPromptSessions: async (_u: string, _a: string, ids: readonly string[]) => new Set(ids),
}));
mock.module('../lib/access', () => ({
  ...realLibAccess,
  loadProjectForUser: async () => ({
    userId: USER_ID,
    row: { projectId: PROJECT_ID, accountId: ACCOUNT_ID, metadata: {} },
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
}));
mock.module('../../shared/db', () => ({
  ...realDb,
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: (condition?: unknown) => {
          let rows = table === sessionTasks ? [...storedTasks] : [];
          if (table === sessionTasks && condition && typeof condition === 'object') {
            const compiled = pgDialect.sqlToQuery(condition as Parameters<typeof pgDialect.sqlToQuery>[0]);
            lastSelectWhere = compiled;
            if (compiled.sql.includes('"owner_session_id"')) {
              const ownerId = String(compiled.params[0] ?? '');
              const excluded = new Set(compiled.params.slice(1).map((v) => String(v)));
              rows = rows.filter((r) => r.ownerSessionId === ownerId && !excluded.has(r.status));
            }
          }
          return Object.assign(rows, {
            orderBy: () => Object.assign(rows, { limit: async () => rows }),
            limit: async () => rows,
          });
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (value: Record<string, unknown>) => ({
        returning: async () => {
          if (table !== sessionTasks) return [value];
          const now = new Date();
          const nextSeq = storedTasks.reduce((m, r) => Math.max(m, r.seq), 0) + 1;
          const row: StoredTaskRow = {
            taskId: `task-${nextSeq}`,
            projectId: String(value.projectId),
            leadSessionId: String(value.leadSessionId),
            seq: nextSeq,
            subject: String(value.subject),
            description: String(value.description ?? ''),
            status: String(value.status ?? 'pending'),
            ownerHandle: (value.ownerHandle as string | null) ?? null,
            ownerSessionId: (value.ownerSessionId as string | null) ?? null,
            blockedBy: (value.blockedBy as number[]) ?? [],
            summary: (value.summary as string | null | undefined) ?? null,
            createdBySessionId: (value.createdBySessionId as string | null) ?? null,
            createdAt: now,
            updatedAt: now,
          };
          storedTasks.push(row);
          return [row];
        },
      }),
    }),
    update: (table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            if (table !== sessionTasks || storedTasks.length === 0) return [];
            const target = storedTasks[storedTasks.length - 1]!;
            if ('subject' in patch && patch.subject !== undefined) target.subject = String(patch.subject);
            if ('description' in patch && patch.description !== undefined) target.description = String(patch.description);
            if ('status' in patch && patch.status !== undefined) target.status = String(patch.status);
            if ('summary' in patch) target.summary = (patch.summary as string | null) ?? null;
            if ('ownerHandle' in patch) target.ownerHandle = (patch.ownerHandle as string | null) ?? null;
            if ('ownerSessionId' in patch) target.ownerSessionId = (patch.ownerSessionId as string | null) ?? null;
            if ('blockedBy' in patch && Array.isArray(patch.blockedBy)) target.blockedBy = patch.blockedBy as number[];
            if (patch.updatedAt instanceof Date) target.updatedAt = patch.updatedAt;
            return [target];
          },
        }),
      }),
    }),
  },
}));

const { projectsApp } = await import('../lib/app');
const { registerTeamTasksRoutes } = await import('./team-tasks');

registerTeamTasksRoutes();

const app = new Hono();
app.route('/v1/projects', projectsApp);

describe('team-tasks failed status and summary persistence/serialization', () => {
  beforeEach(() => {
    storedTasks.length = 0;
    sessionsById.clear();
    callerSession = LEAD_ID;

    sessionsById.set(LEAD_ID, {
      sessionId: LEAD_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
      agentName: 'lead',
      harness: 'deepseek-harness',
      metadata: { agent_handle: 'lead' },
    });
    sessionsById.set(WORKER_ID, {
      sessionId: WORKER_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
      agentName: 'worker',
      harness: 'deepseek-harness',
      metadata: {
        agent_handle: 'worker-1',
        team_lead: LEAD_ID,
        spawned_by_session: LEAD_ID,
      },
    });
  });

  test('PATCH and POST accept status="failed" and summary, persist to session_tasks, and serialize cleanly', async () => {
    // 1. Create a task via POST (summary defaults to null)
    const createRes = await app.request(`/v1/projects/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        subject: 'Run benchmark suite',
        description: 'Execute 4h soak test',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = SessionTaskSchema.parse(await createRes.json());
    expect(created.status).toBe('pending');
    expect(created.summary).toBeNull();

    // 2. Teammate updates task to status="failed" with a summary via PATCH
    callerSession = WORKER_ID;
    const patchRes = await app.request(
      `/v1/projects/${PROJECT_ID}/sessions/${LEAD_ID}/tasks/${created.seq}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          status: 'failed',
          summary: 'Upstream sandbox OOM at 88% RSS watermark',
        }),
      },
    );
    expect(patchRes.status).toBe(200);
    const updated = SessionTaskSchema.parse(await patchRes.json());
    expect(updated.status).toBe('failed');
    expect(updated.summary).toBe('Upstream sandbox OOM at 88% RSS watermark');
    expect(storedTasks[0]?.status).toBe('failed');
    expect(storedTasks[0]?.summary).toBe('Upstream sandbox OOM at 88% RSS watermark');

    // 3. GET list & single task return the persisted failed status and summary
    const listRes = await app.request(`/v1/projects/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { tasks: unknown[] };
    expect(SessionTaskSchema.parse(listBody.tasks[0])).toMatchObject({
      seq: 1,
      status: 'failed',
      summary: 'Upstream sandbox OOM at 88% RSS watermark',
    });

    const getRes = await app.request(`/v1/projects/${PROJECT_ID}/sessions/${LEAD_ID}/tasks/1`);
    expect(getRes.status).toBe(200);
    expect(SessionTaskSchema.parse(await getRes.json())).toMatchObject({
      seq: 1,
      status: 'failed',
      summary: 'Upstream sandbox OOM at 88% RSS watermark',
    });

    // 4. POST can also create a task directly with status="failed" and summary
    const directFailedRes = await app.request(`/v1/projects/${PROJECT_ID}/sessions/${LEAD_ID}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        subject: 'Pre-flight check',
        status: 'failed',
        summary: 'Missing API credential',
      }),
    });
    expect(directFailedRes.status).toBe(201);
    const directFailed = SessionTaskSchema.parse(await directFailedRes.json());
    expect(directFailed.status).toBe('failed');
    expect(directFailed.summary).toBe('Missing API credential');

    // 5. Clearing summary with null works cleanly
    const clearSummaryRes = await app.request(
      `/v1/projects/${PROJECT_ID}/sessions/${LEAD_ID}/tasks/${directFailed.seq}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          status: 'completed',
          summary: null,
        }),
      },
    );
    expect(clearSummaryRes.status).toBe(200);
    const cleared = SessionTaskSchema.parse(await clearSummaryRes.json());
    expect(cleared.status).toBe('completed');
    expect(cleared.summary).toBeNull();
  });

  test('tasksOwnedBy excludes both completed and failed tasks', async () => {
    const { tasksOwnedBy } = await import('../team-tasks/service');
    const now = new Date();
    storedTasks.push(
      {
        taskId: 't-1',
        projectId: PROJECT_ID,
        leadSessionId: LEAD_ID,
        seq: 1,
        subject: 'Pending task',
        description: '',
        status: 'pending',
        ownerHandle: 'worker-1',
        ownerSessionId: WORKER_ID,
        blockedBy: [],
        summary: null,
        createdBySessionId: LEAD_ID,
        createdAt: now,
        updatedAt: now,
      },
      {
        taskId: 't-2',
        projectId: PROJECT_ID,
        leadSessionId: LEAD_ID,
        seq: 2,
        subject: 'Active task',
        description: '',
        status: 'in_progress',
        ownerHandle: 'worker-1',
        ownerSessionId: WORKER_ID,
        blockedBy: [],
        summary: null,
        createdBySessionId: LEAD_ID,
        createdAt: now,
        updatedAt: now,
      },
      {
        taskId: 't-3',
        projectId: PROJECT_ID,
        leadSessionId: LEAD_ID,
        seq: 3,
        subject: 'Done task',
        description: '',
        status: 'completed',
        ownerHandle: 'worker-1',
        ownerSessionId: WORKER_ID,
        blockedBy: [],
        summary: 'Finished',
        createdBySessionId: LEAD_ID,
        createdAt: now,
        updatedAt: now,
      },
      {
        taskId: 't-4',
        projectId: PROJECT_ID,
        leadSessionId: LEAD_ID,
        seq: 4,
        subject: 'Failed task',
        description: '',
        status: 'failed',
        ownerHandle: 'worker-1',
        ownerSessionId: WORKER_ID,
        blockedBy: [],
        summary: 'OOM',
        createdBySessionId: LEAD_ID,
        createdAt: now,
        updatedAt: now,
      },
    );

    const owned = await tasksOwnedBy(WORKER_ID);
    expect(owned.map((t) => ({ seq: t.seq, status: t.status }))).toEqual([
      { seq: 1, status: 'pending' },
      { seq: 2, status: 'in_progress' },
    ]);
    expect(lastSelectWhere?.params).toEqual([WORKER_ID, 'completed', 'failed']);
  });
});
