import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const PROJECT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '00000000-0000-4000-8000-00000000000a';

let capturedInventoryFilter: Record<string, unknown> | undefined;

const realAccess = await import('../access');
const realSessionList = await import('../session-list');

mock.module('../access', () => ({
  ...realAccess,
  loadProjectForUser: async () => ({
    userId: USER_ID,
    row: { projectId: PROJECT_ID, accountId: ACCOUNT_ID, metadata: {} },
    actor: { userId: USER_ID, accountId: ACCOUNT_ID, credential: { kind: 'jwt' }, ctx: {} },
  }),
  assertProjectCapability: async () => {},
  projectCapabilityAllowed: async () => false,
}));

mock.module('../session-list', () => ({
  ...realSessionList,
  loadProjectSessionInventory: async (input: { filter?: Record<string, unknown> }) => {
    capturedInventoryFilter = input.filter;
    return {
      authorized: true,
      items: [],
      rows: [],
      nextCursor: null,
      canManageProject: false,
      grantsBySession: new Map(),
      ownerIdentities: new Map(),
      runtimeStatusBySession: new Map(),
      subject: { userId: USER_ID, groupIds: [] },
      childCounts: new Map(),
      initiatorNames: new Map(),
      userStates: new Map(),
    };
  },
}));

const { projectsApp } = await import('../app');
projectsApp.use('*', async (c, next) => {
  c.set('userId', USER_ID);
  c.set('accountId', ACCOUNT_ID);
  await next();
});
const { registerProjectSessionsRoutes } = await import('../../routes/project-sessions');
registerProjectSessionsRoutes();

const { sessionListFilterSql, sessionCursorScope } = realSessionList;

beforeEach(() => {
  capturedInventoryFilter = undefined;
});

describe('P1 #4: session list harness filtering and cursor scoping', () => {
  test('sessionListFilterSql emits harness equality predicate when harness is set', () => {
    const dialect = new PgDialect();
    const sqlExpr = sessionListFilterSql({ harness: 'codex', deleted: true }, USER_ID);
    expect(sqlExpr).toBeDefined();
    const compiled = dialect.sqlToQuery(sqlExpr as SQL);
    expect(compiled.sql).toContain('"project_sessions"."harness" = $1');
    expect(compiled.params).toEqual(['codex']);

    const withoutHarness = sessionListFilterSql({ deleted: true }, USER_ID);
    expect(withoutHarness).toBeUndefined();
  });

  test('sessionCursorScope includes harness in cursor filter scope', () => {
    const base = { projectId: PROJECT_ID, userId: USER_ID, orderByActivity: false };
    const codexScope = sessionCursorScope(base, { harness: 'codex' });
    const piScope = sessionCursorScope(base, { harness: 'pi' });
    const emptyScope = sessionCursorScope(base, {});

    expect(codexScope.filter).toBeString();
    expect(codexScope.filter).toContain('codex');
    expect(codexScope.filter).not.toEqual(piScope.filter);
    expect(emptyScope.filter).toBeUndefined();
  });

  test('GET /{workspaceId}/sessions validates harness query param (400 on invalid, threads valid harness)', async () => {
    const invalidRes = await projectsApp.request(`/${PROJECT_ID}/sessions?harness=not-a-harness`);
    expect(invalidRes.status).toBe(400);
    expect(capturedInventoryFilter).toBeUndefined();

    const validRes = await projectsApp.request(`/${PROJECT_ID}/sessions?harness=claude-code`);
    expect(validRes.status).toBe(200);
    expect(capturedInventoryFilter?.harness).toBe('claude-code');

    const omittedRes = await projectsApp.request(`/${PROJECT_ID}/sessions`);
    expect(omittedRes.status).toBe(200);
    expect(capturedInventoryFilter?.harness).toBeNull();
  });
});
