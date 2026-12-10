// Bug #9 regression test: PATCH /v1/accounts/:accountId/members/:userId must
// accept built-in workspace ladder roles AND active account-scoped custom role
// keys for that account, while rejecting unknown/invalid or project-scoped keys.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

const ACCOUNT_ID = '00000000-0000-4000-a000-000000000101';
const PROJECT_ID = '00000000-0000-4000-a000-000000000202';
const CALLER_ID = '00000000-0000-4000-a000-000000000001';
const TARGET_ID = '00000000-0000-4000-a000-000000000002';
const AUDIT_ROLE_ID = '00000000-0000-4000-a000-000000000301';
const BILLING_ROLE_ID = '00000000-0000-4000-a000-000000000302';
const CR_PROJECT_ROLE_ID = '00000000-0000-4000-a000-000000000303';

interface MockAssignment {
  assignmentId: string;
  accountId: string;
  principalType: string;
  principalId: string;
  roleId: string;
  roleKey: string;
  roleIsSystem: boolean;
  scopeType: string;
  scopeId: string | null;
  objectType: string | null;
  objectId: string | null;
  expiresAt: Date | null;
  grantedBy: string | null;
  source: string;
  createdAt: Date;
  updatedAt: Date;
}

let callerAccountRole: 'owner' | 'admin' | 'member' = 'owner';
let targetAccountRole: 'owner' | 'admin' | 'member' = 'member';
let ownerCount = 2;
let rbacEntitled = true;
let customRoles: Array<{
  roleId: string;
  accountId: string;
  key: string;
  name: string;
  scopeType: 'account' | 'project';
  isBuiltin: boolean;
}> = [];
let liveAssignments: MockAssignment[] = [];
let assignCalls: Array<Record<string, unknown>> = [];
let revokeCalls: string[] = [];
let grantedAccountRoles: string[] = [];
let deletedProjectScope = false;

function makeAssignment(overrides: Partial<MockAssignment>): MockAssignment {
  return {
    assignmentId: '00000000-0000-4000-a000-000000000901',
    accountId: ACCOUNT_ID,
    principalType: 'user',
    principalId: TARGET_ID,
    roleId: AUDIT_ROLE_ID,
    roleKey: 'audit_viewer',
    roleIsSystem: false,
    scopeType: 'account',
    scopeId: null,
    objectType: null,
    objectId: null,
    expiresAt: null,
    grantedBy: CALLER_ID,
    source: 'manual',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

const actualIam = await import('../iam');
const actualActor = await import('../iam/actor');
const actualCache = await import('../iam/cache-invalidation');
const actualRoleRead = await import('../iam/role-read');
const actualHttpHelpers = await import('../accounts/iam/http-helpers');
const actualAssignments = await import('../iam/assignments');

mock.module('../iam', () => ({
  ...actualIam,
  assertAuthorized: async () => {},
  authorize: async (_actor: unknown, action: string) => ({
    allowed: action === 'member.super_admin.grant' ? callerAccountRole === 'owner' : true,
  }),
  workspaceFactsOf: async () => ({ soleProjectId: PROJECT_ID }),
}));

mock.module('../iam/actor', () => ({
  ...actualActor,
  actorOf: async () => ({ userId: CALLER_ID, accountId: ACCOUNT_ID }),
}));

mock.module('../iam/cache-invalidation', () => ({
  ...actualCache,
  invalidateIamCacheForUser: () => {},
}));

mock.module('../iam/role-read', () => ({
  ...actualRoleRead,
  accountCustomRoles: async (accountId: string) =>
    customRoles.filter((r) => r.accountId === accountId),
}));

mock.module('../accounts/iam/http-helpers', () => ({
  ...actualHttpHelpers,
  requireEntitlement: async (c: { json: (body: unknown, status: number) => Response }) =>
    rbacEntitled ? null : c.json({ error: 'Enterprise RBAC required' }, 402),
}));

mock.module('../iam/assignments', () => ({
  ...actualAssignments,
  assignRole: async (_writer: unknown, _accountId: string, input: Record<string, unknown>) => {
    assignCalls.push(input);
    const roleId = (input.roleId as string | undefined) ?? 'sys-role-id';
    const roleKey =
      (input.roleKey as string | undefined) ??
      customRoles.find((r) => r.roleId === roleId)?.key ??
      'unknown';
    const row = makeAssignment({
      assignmentId: `assign-${assignCalls.length}`,
      roleId,
      roleKey,
      roleIsSystem: !input.roleId,
      scopeType: ((input.scope as { type: string })?.type) ?? 'account',
      scopeId: ((input.scope as { id?: string | null })?.id) ?? null,
    });
    liveAssignments.push(row);
    return row;
  },
  revokeAssignment: async (_writer: unknown, _accountId: string, assignmentId: string) => {
    revokeCalls.push(assignmentId);
    liveAssignments = liveAssignments.filter((a) => a.assignmentId !== assignmentId);
  },
  auditAssignmentRevoked: async () => {},
  deleteProjectScopeAssignments: async () => {
    deletedProjectScope = true;
  },
  listAssignments: async (filter: { scopeType?: string; scopeId?: string }) =>
    liveAssignments.filter((a) => {
      if (filter.scopeType && a.scopeType !== filter.scopeType) return false;
      if (filter.scopeId && a.scopeId !== filter.scopeId) return false;
      return true;
    }),
}));

mock.module('../accounts/core/member-role-write', () => ({
  grantAccountRole: async (_writer: unknown, _accountId: string, _userId: string, role: string) => {
    grantedAccountRoles.push(role);
    targetAccountRole = role as 'owner' | 'admin' | 'member';
  },
}));

const actualDrivesService = await import('../drives/service');
mock.module('../drives/service', () => ({
  ...actualDrivesService,
  enforceDriveMounts: async () => {},
}));

const actualApp = await import('../accounts/core/app');
mock.module('../accounts/core/app', () => ({
  ...actualApp,
  getMembership: async (userId: string) => {
    if (userId === CALLER_ID) return { accountRole: callerAccountRole, isSuperAdmin: false };
    if (userId === TARGET_ID) return { accountRole: targetAccountRole, isSuperAdmin: false };
    return null;
  },
  countOwners: async () => ownerCount,
}));

const { accountsRouter } = await import('../accounts/core/app');
const { registerMemberRoutes } = await import('../accounts/core/members');
registerMemberRoutes();

function createApp() {
  const app = new Hono();
  app.use('/*', async (c, next) => {
    c.set('userId' as never, CALLER_ID as never);
    await next();
  });
  app.route('/v1/accounts', accountsRouter);
  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    return c.json({ error: (err as Error).message }, 500);
  });
  return app;
}

function patchMember(role: unknown) {
  return createApp().request(`/v1/accounts/${ACCOUNT_ID}/members/${TARGET_ID}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role }),
  });
}

describe('PATCH /v1/accounts/:accountId/members/:userId — Account custom roles (Bug #9)', () => {
  beforeEach(() => {
    callerAccountRole = 'owner';
    targetAccountRole = 'member';
    ownerCount = 2;
    rbacEntitled = true;
    assignCalls = [];
    revokeCalls = [];
    grantedAccountRoles = [];
    deletedProjectScope = false;
    liveAssignments = [];
    customRoles = [
      {
        roleId: AUDIT_ROLE_ID,
        accountId: ACCOUNT_ID,
        key: 'audit_viewer',
        name: 'Audit-Viewer',
        scopeType: 'account',
        isBuiltin: false,
      },
      {
        roleId: BILLING_ROLE_ID,
        accountId: ACCOUNT_ID,
        key: 'billing_viewer',
        name: 'Billing-Viewer',
        scopeType: 'account',
        isBuiltin: false,
      },
      {
        roleId: CR_PROJECT_ROLE_ID,
        accountId: ACCOUNT_ID,
        key: 'cr_strict_3',
        name: 'CR-Strict-3',
        scopeType: 'project',
        isBuiltin: false,
      },
    ];
  });

  test('assigns an active Account custom role key (200) without wiping project assignments', async () => {
    const res = await patchMember('audit_viewer');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      user_id: TARGET_ID,
      role: 'audit_viewer',
      account_role: 'member',
      role_id: AUDIT_ROLE_ID,
    });
    expect(assignCalls).toHaveLength(1);
    expect(assignCalls[0]).toMatchObject({
      principal: { type: 'user', id: TARGET_ID },
      roleId: AUDIT_ROLE_ID,
      scope: { type: 'account' },
    });
    expect(deletedProjectScope).toBe(false);
  });

  test('is idempotent (unchanged: true) when member already holds the same Account custom role', async () => {
    liveAssignments = [
      makeAssignment({
        assignmentId: 'existing-audit',
        roleId: AUDIT_ROLE_ID,
        roleKey: 'audit_viewer',
      }),
    ];
    const res = await patchMember('audit_viewer');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      user_id: TARGET_ID,
      role: 'audit_viewer',
      account_role: 'member',
      unchanged: true,
    });
    expect(assignCalls).toHaveLength(0);
    expect(revokeCalls).toHaveLength(0);
  });

  test('replaces a previous Account custom role when switching to another Account custom role', async () => {
    liveAssignments = [
      makeAssignment({
        assignmentId: 'existing-audit',
        roleId: AUDIT_ROLE_ID,
        roleKey: 'audit_viewer',
      }),
    ];
    const res = await patchMember('billing_viewer');
    expect(res.status).toBe(200);
    expect(assignCalls[0]).toMatchObject({ roleId: BILLING_ROLE_ID, scope: { type: 'account' } });
    expect(revokeCalls).toEqual(['existing-audit']);
  });

  test('demotes admin to member baseline when assigning an Account custom role', async () => {
    targetAccountRole = 'admin';
    const res = await patchMember('audit_viewer');
    expect(res.status).toBe(200);
    expect(grantedAccountRoles).toEqual(['member']);
    expect(assignCalls[0]).toMatchObject({ roleId: AUDIT_ROLE_ID, scope: { type: 'account' } });
  });

  test('revokes existing Account custom role when resetting back to built-in member', async () => {
    liveAssignments = [
      makeAssignment({
        assignmentId: 'existing-audit',
        roleId: AUDIT_ROLE_ID,
        roleKey: 'audit_viewer',
      }),
    ];
    const res = await patchMember('member');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.unchanged).toBeUndefined();
    expect(revokeCalls).toEqual(['existing-audit']);
  });

  test('rejects a project-scoped custom role key with 400 (wrong scope)', async () => {
    const res = await patchMember('cr_strict_3');
    expect(res.status).toBe(400);
    expect(assignCalls).toHaveLength(0);
  });

  test('rejects an unknown role key with 400', async () => {
    const res = await patchMember('does_not_exist');
    expect(res.status).toBe(400);
    expect(assignCalls).toHaveLength(0);
  });

  test('enforces owner guard (403) and last-owner guard (409) when demoting an owner to an Account custom role', async () => {
    targetAccountRole = 'owner';
    callerAccountRole = 'admin';
    const forbidden = await patchMember('audit_viewer');
    expect(forbidden.status).toBe(403);

    callerAccountRole = 'owner';
    ownerCount = 1;
    const conflict = await patchMember('audit_viewer');
    expect(conflict.status).toBe(409);
    expect(assignCalls).toHaveLength(0);
  });

  test('requires rbac entitlement (402) for Account custom role assignment', async () => {
    rbacEntitled = false;
    const res = await patchMember('audit_viewer');
    expect(res.status).toBe(402);
    expect(assignCalls).toHaveLength(0);
  });
});
