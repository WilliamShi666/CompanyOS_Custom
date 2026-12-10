// Bug #9 UI regression tests: /admin/members -> Edit access must allow editing
// BOTH Account role (built-in + Account custom roles) AND Workspace role
// (built-in + Workspace custom roles), regardless of whether the member has
// joined workspaces or currently holds a built-in or custom role.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { builtinRole, customRole, IAM_ROLES_KEY, type RoleValue } from './role-select';
import {
  assignableAccountRoles,
  diffMemberRoles,
  WorkspaceRoleFields,
  writeMemberRoles,
  type MemberRoleWriters,
} from './workspace-role-dialog';

function makeSpyWriters() {
  const calls: string[] = [];
  const writers: MemberRoleWriters = {
    revokeAccountCustomRole: async () => {
      calls.push('revokeAccountCustom');
    },
    setAccountBuiltinRole: async (role) => {
      calls.push(`setAccountBuiltin:${role}`);
    },
    assignAccountCustomRole: async (roleId) => {
      calls.push(`assignAccountCustom:${roleId}`);
    },
    revokeWorkspaceCustomRole: async () => {
      calls.push('revokeWorkspaceCustom');
    },
    setWorkspaceBuiltinRole: async (role) => {
      calls.push(`setWorkspaceBuiltin:${role}`);
    },
    assignWorkspaceCustomRole: async (roleId) => {
      calls.push(`assignWorkspaceCustom:${roleId}`);
    },
  };
  return { calls, writers };
}

describe('assignableAccountRoles', () => {
  test('only owners can assign Owner; Admin requires canGrantAdmin', () => {
    expect(assignableAccountRoles({ viewerIsOwner: true, canGrantAdmin: true })).toEqual([
      'member',
      'admin',
      'owner',
    ]);
    expect(assignableAccountRoles({ viewerIsOwner: false, canGrantAdmin: true })).toEqual([
      'member',
      'admin',
    ]);
    expect(assignableAccountRoles({ viewerIsOwner: false, canGrantAdmin: false })).toEqual([
      'member',
    ]);
  });
});

describe('writeMemberRoles — unified Account + Workspace role editor (Bug #9)', () => {
  test('assigns both an Account custom role and a Workspace custom role in one save', async () => {
    const { calls, writers } = makeSpyWriters();
    await writeMemberRoles(
      { accountRole: builtinRole('member'), workspaceRole: builtinRole('member') },
      { accountRole: customRole('role-audit-viewer'), workspaceRole: customRole('role-cr-strict') },
      writers,
    );
    expect(calls).toEqual([
      'assignAccountCustom:role-audit-viewer',
      'setWorkspaceBuiltin:member',
      'assignWorkspaceCustom:role-cr-strict',
    ]);
  });

  test('changing Workspace custom role preserves an existing Account custom role', async () => {
    const { calls, writers } = makeSpyWriters();
    await writeMemberRoles(
      { accountRole: customRole('role-audit-viewer'), workspaceRole: builtinRole('member') },
      { accountRole: customRole('role-audit-viewer'), workspaceRole: customRole('role-cr-strict') },
      writers,
    );
    expect(calls).toEqual([
      'setWorkspaceBuiltin:member',
      'assignWorkspaceCustom:role-cr-strict',
    ]);
  });

  test('changing Account custom role preserves an existing Workspace Manager role', async () => {
    const { calls, writers } = makeSpyWriters();
    await writeMemberRoles(
      { accountRole: builtinRole('member'), workspaceRole: builtinRole('manager') },
      { accountRole: customRole('role-audit-viewer'), workspaceRole: builtinRole('manager') },
      writers,
    );
    // Must NOT call setAccountBuiltin:member (which would delete the project manager row).
    expect(calls).toEqual(['assignAccountCustom:role-audit-viewer']);
  });

  test('resetting Account custom role to Member preserves Workspace custom role', async () => {
    const { calls, writers } = makeSpyWriters();
    await writeMemberRoles(
      { accountRole: customRole('role-audit-viewer'), workspaceRole: customRole('role-cr-strict') },
      { accountRole: builtinRole('member'), workspaceRole: customRole('role-cr-strict') },
      writers,
    );
    expect(calls).toEqual(['revokeAccountCustom']);
  });

  test('promoting to Admin skips workspace writes because Admin has implicit Manager access', async () => {
    const { calls, writers } = makeSpyWriters();
    await writeMemberRoles(
      { accountRole: customRole('role-audit-viewer'), workspaceRole: customRole('role-cr-strict') },
      { accountRole: builtinRole('admin'), workspaceRole: builtinRole('manager') },
      writers,
    );
    expect(calls).toEqual(['revokeAccountCustom', 'setAccountBuiltin:admin']);
  });

  test('demoting Admin to Account custom role + Workspace custom role writes both scopes', async () => {
    const { calls, writers } = makeSpyWriters();
    await writeMemberRoles(
      { accountRole: builtinRole('admin'), workspaceRole: builtinRole('manager') },
      { accountRole: customRole('role-audit-viewer'), workspaceRole: customRole('role-cr-strict') },
      writers,
    );
    expect(calls).toEqual([
      'setAccountBuiltin:member',
      'assignAccountCustom:role-audit-viewer',
      'setWorkspaceBuiltin:member',
      'assignWorkspaceCustom:role-cr-strict',
    ]);
  });

  test('switching Workspace custom role to Workspace Manager revokes old custom role first', async () => {
    const { calls, writers } = makeSpyWriters();
    await writeMemberRoles(
      { accountRole: builtinRole('member'), workspaceRole: customRole('role-cr-strict') },
      { accountRole: builtinRole('member'), workspaceRole: builtinRole('manager') },
      writers,
    );
    expect(calls).toEqual(['revokeWorkspaceCustom', 'setWorkspaceBuiltin:manager']);
  });

  test('untouched roles produce no diff and no writes', async () => {
    const state = {
      accountRole: customRole('role-audit-viewer') as RoleValue,
      workspaceRole: customRole('role-cr-strict') as RoleValue,
    };
    expect(diffMemberRoles(state, state).dirty).toBe(false);
    const { calls, writers } = makeSpyWriters();
    await writeMemberRoles(state, state, writers);
    expect(calls).toEqual([]);
  });
});

describe('WorkspaceRoleFields — renders both Account and Workspace role controls', () => {
  test('renders both Account role and Workspace role fields with custom roles active', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
    client.setQueryData(IAM_ROLES_KEY('acc-1'), [
      {
        role_id: 'role-audit-viewer',
        key: 'audit_viewer',
        name: 'Audit-Viewer',
        description: 'Read audit log',
        resource_type: 'account',
        is_system: false,
        account_id: 'acc-1',
      },
      {
        role_id: 'role-cr-strict',
        key: 'cr_strict_3',
        name: 'CR-Strict-3',
        description: 'Review and merge CRs',
        resource_type: 'project',
        is_system: false,
        account_id: 'acc-1',
      },
    ]);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <WorkspaceRoleFields
          accountId="acc-1"
          accountRole={customRole('role-audit-viewer')}
          workspaceRole={customRole('role-cr-strict')}
          accountBuiltinRoles={['member', 'admin', 'owner']}
          accountIsManager={false}
          rbacEnabled
          canManageRoles
          disabled={false}
          onAccountRoleChange={() => {}}
          onWorkspaceRoleChange={() => {}}
        />
      </QueryClientProvider>,
    );
    client.clear();

    expect(html).toContain('Account role');
    expect(html).toContain('Workspace role');
    expect(html).toContain('id="account-role"');
    expect(html).toContain('id="workspace-role"');
    expect(html).not.toContain('automatically have Manager access');
  });

  test('shows implicit Manager note when Owner/Admin is selected', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <WorkspaceRoleFields
          accountId="acc-1"
          accountRole={builtinRole('admin')}
          workspaceRole={builtinRole('manager')}
          accountBuiltinRoles={['member', 'admin', 'owner']}
          accountIsManager
          rbacEnabled
          canManageRoles
          disabled={false}
          onAccountRoleChange={() => {}}
          onWorkspaceRoleChange={() => {}}
        />
      </QueryClientProvider>,
    );
    client.clear();

    expect(html).toContain('Account role');
    expect(html).toContain('Workspace role');
    expect(html).toContain('automatically have Manager access');
  });
});
