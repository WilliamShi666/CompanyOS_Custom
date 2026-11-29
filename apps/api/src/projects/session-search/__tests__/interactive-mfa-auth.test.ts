/**
 * Real-engine MFA + role-check verification for interactive cross-session access.
 *
 * Unlike rbac-matrix.test.ts (which mocks `authorize`), this file exercises the
 * real `authorize` / `authorizeDecision` and `actorForUser` implementation against
 * an in-memory DB shim so step 6 (`mfaGateBlocks`) and step 7/8 (`no_project_membership`)
 * run verbatim.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { getTableName, isView, type Table } from 'drizzle-orm';
import { getViewConfig, type PgView } from 'drizzle-orm/pg-core';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_A = '00000000-0000-4000-8000-00000000000a';
const SA_CODEX = '00000000-0000-4000-8000-0000000000c0';
const SESS_CODEX_A = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01';
const TOKEN_A = 'ffffffff-ffff-4fff-8fff-ffffffffff01';

const ROLE_ACCOUNT_MEMBER = '10000000-0000-4000-8000-000000000001';
const ROLE_PROJECT_MEMBER = '10000000-0000-4000-8000-000000000002';

let accountMfaRequired = true;
let hasProjectMemberRole = true;

function queryRows(tableName: string, fields?: Record<string, unknown>): any[] {
  if (tableName === 'permissions') {
    return [
      {
        action: 'project.session.read',
        scopeType: 'project',
        resourceType: 'project',
        delegable: true,
        description: 'Read sessions',
        area: 'sessions',
        level: 'view',
        implies: [],
      },
    ];
  }
  if (tableName === 'roles') {
    return [
      { roleId: ROLE_ACCOUNT_MEMBER, key: 'member', scopeType: 'account', name: 'Member' },
      { roleId: ROLE_PROJECT_MEMBER, key: 'member', scopeType: 'project', name: 'Member' },
    ];
  }
  if (tableName === 'role_permissions') {
    return [
      { roleId: ROLE_ACCOUNT_MEMBER, action: 'account.read' },
      { roleId: ROLE_PROJECT_MEMBER, action: 'project.read' },
      { roleId: ROLE_PROJECT_MEMBER, action: 'project.session.read' },
    ];
  }
  if (tableName === 'account_members') {
    return [{ isSuperAdmin: false, mfaRequired: accountMfaRequired, ssoRequired: false }];
  }
  if (tableName === 'account_group_members') {
    return [];
  }
  if (tableName === 'role_assignments') {
    if (fields && 'action' in fields) {
      return [];
    }
    const rows: Array<Record<string, unknown>> = [
      {
        roleId: ROLE_ACCOUNT_MEMBER,
        scopeType: 'account',
        scopeId: null,
        objectType: null,
        roleKey: 'member',
        roleScopeType: 'account',
      },
    ];
    if (hasProjectMemberRole) {
      rows.push({
        roleId: ROLE_PROJECT_MEMBER,
        scopeType: 'project',
        scopeId: PROJECT_A,
        objectType: null,
        roleKey: 'member',
        roleScopeType: 'project',
      });
    }
    return rows;
  }
  if (tableName === 'service_accounts') {
    return [];
  }
  if (tableName === 'account_tokens') {
    return [
      {
        sessionId: SESS_CODEX_A,
        onBehalfOfUserId: USER_A,
        status: 'active',
        revokedAt: null,
      },
    ];
  }
  if (tableName === 'project_sessions') {
    return [{ origin: 'user' }];
  }
  return [];
}

function makeSelectChain(fields?: Record<string, unknown>): any {
  let tableName = '';
  const chain: any = {
    from(table: Table | PgView) {
      tableName = isView(table) ? getViewConfig(table).name : getTableName(table);
      return chain;
    },
    innerJoin() {
      return chain;
    },
    leftJoin() {
      return chain;
    },
    where() {
      return chain;
    },
    limit() {
      return chain;
    },
    orderBy() {
      return chain;
    },
    then(resolve: (rows: any[]) => unknown) {
      return Promise.resolve(resolve(queryRows(tableName, fields)));
    },
  };
  return chain;
}

const realDb = await import('../../../shared/db');

mock.module('../../../shared/db', () => ({
  ...realDb,
  db: {
    select: (fields?: Record<string, unknown>) => makeSelectChain(fields),
    execute: async () => [
      {
        active_projects: [
          { projectId: PROJECT_A, splitPending: false },
          { projectId: PROJECT_B, splitPending: false },
        ],
        deletion_open: false,
      },
    ],
  },
  hasDatabase: true,
}));

const { actorForUser } = await import('../../../iam/actor');
const { authorize } = await import('../../../iam/authorize');
const { resolveInteractiveCrossSessionContext } = await import('../../lib/interactive-cross-session');

beforeEach(() => {
  accountMfaRequired = true;
  hasProjectMemberRole = true;
});

describe('interactive cross-session MFA role check (real authorizeDecision)', () => {
  test('allows project.session.read in MFA-enforced account with { mfaAal: "aal2" }, while bare actorForUser is blocked with account_mfa_required', async () => {
    const bareVerdict = await authorize(actorForUser(USER_A, ACCOUNT_ID), 'project.session.read', {
      type: 'project',
      id: PROJECT_A,
    });
    expect(bareVerdict).toEqual({ allowed: false, reason: 'account_mfa_required' });

    const roleCheckVerdict = await authorize(
      actorForUser(USER_A, ACCOUNT_ID, { mfaAal: 'aal2' }),
      'project.session.read',
      { type: 'project', id: PROJECT_A },
    );
    expect(roleCheckVerdict).toEqual({ allowed: true, reason: 'role' });

    const resolved = await resolveInteractiveCrossSessionContext({
      actor: {
        userId: USER_A,
        accountId: ACCOUNT_ID,
        credential: {
          kind: 'agent_session',
          tokenId: TOKEN_A,
          projectId: PROJECT_A,
          sessionId: SESS_CODEX_A,
          agentGrant: { agent: 'codex', permissions: 'all', connectors: 'all', env: 'all' },
          serviceAccountId: SA_CODEX,
          activated: true,
          agentPrincipal: true,
          onBehalfOfUserId: USER_A,
        },
        ctx: {},
      },
      loadedUserId: USER_A,
      projectId: PROJECT_A,
      accountId: ACCOUNT_ID,
      boundCredentialSessionId: SESS_CODEX_A,
    });
    expect(resolved).toEqual({
      interactiveHumanUserId: USER_A,
      humanProjectAccessRevoked: false,
      canManageProject: false,
      accountSessionOversight: false,
    });
  });

  test('denies removed project member even with { mfaAal: "aal2" } (Case R9 fail-closed)', async () => {
    hasProjectMemberRole = false;

    const verdict = await authorize(
      actorForUser(USER_A, ACCOUNT_ID, { mfaAal: 'aal2' }),
      'project.session.read',
      { type: 'project', id: PROJECT_A },
    );
    expect(verdict).toEqual({ allowed: false, reason: 'no_project_membership' });

    const resolved = await resolveInteractiveCrossSessionContext({
      actor: {
        userId: USER_A,
        accountId: ACCOUNT_ID,
        credential: {
          kind: 'agent_session',
          tokenId: TOKEN_A,
          projectId: PROJECT_A,
          sessionId: SESS_CODEX_A,
          agentGrant: { agent: 'codex', permissions: 'all', connectors: 'all', env: 'all' },
          serviceAccountId: SA_CODEX,
          activated: true,
          agentPrincipal: true,
          onBehalfOfUserId: USER_A,
        },
        ctx: {},
      },
      loadedUserId: USER_A,
      projectId: PROJECT_A,
      accountId: ACCOUNT_ID,
      boundCredentialSessionId: SESS_CODEX_A,
    });
    expect(resolved).toEqual({
      interactiveHumanUserId: null,
      humanProjectAccessRevoked: true,
      canManageProject: false,
      accountSessionOversight: false,
    });
  });
});
