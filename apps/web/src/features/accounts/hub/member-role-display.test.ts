// Bug #9 regression test: /admin/members role resolution and display for
// Account roles (built-in + Account custom) AND Workspace roles (built-in +
// Workspace custom), regardless of explicit_project_count.

import { describe, expect, test } from 'bun:test';
import { builtinRole, customRole, type RoleValue } from '@kortix/ui/access/access/index';
import type { WorkspaceRole } from '@kortix/sdk';
import {
  memberFallbackProjectRole,
  memberRowRoleDisplay,
} from './account-hub-content';
import { ROLE_TONE } from './member-table';

const ACCOUNT_NAMES: Record<string, string> = {
  'role-audit-viewer': 'Audit-Viewer',
};
const WORKSPACE_NAMES: Record<string, string> = {
  'role-cr-strict': 'CR-Strict-3',
};

const accountLabel = (role: RoleValue) =>
  role.kind === 'custom'
    ? (ACCOUNT_NAMES[role.roleId] ?? 'Custom')
    : role.kind === 'builtin'
      ? role.role[0]!.toUpperCase() + role.role.slice(1)
      : '—';

const workspaceLabel = (role: RoleValue) =>
  role.kind === 'custom'
    ? (WORKSPACE_NAMES[role.roleId] ?? 'Custom')
    : role.kind === 'builtin'
      ? role.role[0]!.toUpperCase() + role.role.slice(1)
      : '—';

const ladderLabel = (role: WorkspaceRole) => role[0]!.toUpperCase() + role.slice(1);

describe('memberFallbackProjectRole', () => {
  test('reads direct project manager grant when present, otherwise falls back to ladder role', () => {
    expect(
      memberFallbackProjectRole(
        {
          role: 'member',
          account_role: 'member',
          projects: [{ project_id: 'ws-1', name: 'Workspace', role: 'manager' }],
        },
        'ws-1',
      ),
    ).toBe('manager');

    expect(
      memberFallbackProjectRole(
        { role: 'manager', account_role: 'member', projects: [] },
        'ws-1',
      ),
    ).toBe('manager');

    expect(
      memberFallbackProjectRole(
        { role: 'member', account_role: 'member', projects: [] },
        'ws-1',
      ),
    ).toBe('member');
  });
});

describe('memberRowRoleDisplay — Account + Workspace custom role display (Bug #9)', () => {
  test('shows both Account custom role and Workspace custom role together', () => {
    expect(
      memberRowRoleDisplay({
        accountRole: customRole('role-audit-viewer'),
        workspaceRole: customRole('role-cr-strict'),
        ladderRole: 'member',
        accountLabel,
        workspaceLabel,
        ladderLabel,
      }),
    ).toEqual({
      label: 'Audit-Viewer · CR-Strict-3',
      tone: ROLE_TONE.custom,
    });
  });

  test('shows Workspace custom role even when Account role is built-in Member', () => {
    expect(
      memberRowRoleDisplay({
        accountRole: builtinRole('member'),
        workspaceRole: customRole('role-cr-strict'),
        ladderRole: 'member',
        accountLabel,
        workspaceLabel,
        ladderLabel,
      }),
    ).toEqual({
      label: 'CR-Strict-3',
      tone: ROLE_TONE.custom,
    });
  });

  test('shows Account custom role when Workspace role is built-in Member', () => {
    expect(
      memberRowRoleDisplay({
        accountRole: customRole('role-audit-viewer'),
        workspaceRole: builtinRole('member'),
        ladderRole: 'member',
        accountLabel,
        workspaceLabel,
        ladderLabel,
      }),
    ).toEqual({
      label: 'Audit-Viewer',
      tone: ROLE_TONE.custom,
    });
  });

  test('shows Account custom role + Workspace Manager together', () => {
    expect(
      memberRowRoleDisplay({
        accountRole: customRole('role-audit-viewer'),
        workspaceRole: builtinRole('manager'),
        ladderRole: 'manager',
        accountLabel,
        workspaceLabel,
        ladderLabel,
      }),
    ).toEqual({
      label: 'Audit-Viewer · Manager',
      tone: ROLE_TONE.custom,
    });
  });

  test('shows Owner / Admin / Manager / Member cleanly for built-in roles', () => {
    expect(
      memberRowRoleDisplay({
        accountRole: builtinRole('owner'),
        workspaceRole: builtinRole('manager'),
        ladderRole: 'owner',
        accountLabel,
        workspaceLabel,
        ladderLabel,
      }),
    ).toEqual({ label: 'Owner', tone: ROLE_TONE.owner });

    expect(
      memberRowRoleDisplay({
        accountRole: builtinRole('member'),
        workspaceRole: builtinRole('manager'),
        ladderRole: 'manager',
        accountLabel,
        workspaceLabel,
        ladderLabel,
      }),
    ).toEqual({ label: 'Manager', tone: ROLE_TONE.manager });
  });
});
