'use client';

/**
 * Edit a member's Account role (built-in + Account custom roles) AND
 * Workspace role (built-in + Workspace custom roles) in one dialog.
 *
 * Owners and admins implicitly hold Manager access on every workspace, so the
 * Workspace role selector locks to Manager while the selected Account role is
 * Owner or Admin. For Member and Account custom roles (e.g. Audit-Viewer),
 * both roles are edited independently and saved in one flow.
 */

import {
  createAssignment,
  listAssignments,
  revokeAssignment,
  updateAccountMemberRole,
  updateProjectAccess,
  type AccountRole,
  type ProjectRole,
  type WorkspaceRole,
} from '@kortix/sdk';
import { invalidatePermissionProbes } from '@kortix/sdk/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Field, FieldDescription, FieldLabel } from '../../primitives/field';
import Loading from '../../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../primitives/modal';
import { errorToast, successToast } from '../../primitives/toast';
import {
  RoleSelect,
  baselineBuiltinRole,
  builtinRole,
  roleValuesEqual,
  type RoleValue,
} from './role-select';

/** The ladder, highest first. Kept for callers/tests referencing the 4 rungs. */
export const WORKSPACE_ROLE_LADDER: readonly WorkspaceRole[] = ['owner', 'admin', 'manager', 'member'];

/** The workspace ladder roles a caller may give: Owner only by an owner; Admin only with `member.update`. */
export function assignableWorkspaceRoles(input: { viewerIsOwner: boolean; canGrantAdmin: boolean }): WorkspaceRole[] {
  return WORKSPACE_ROLE_LADDER.filter(
    (role) => (role !== 'owner' || input.viewerIsOwner) && (role !== 'admin' || input.canGrantAdmin),
  );
}

/** The built-in Account roles a caller may give, low -> high (matches ACCOUNT_ROLES_ASCENDING). */
export function assignableAccountRoles(input: { viewerIsOwner: boolean; canGrantAdmin: boolean }): AccountRole[] {
  const roles: AccountRole[] = ['member'];
  if (input.canGrantAdmin) roles.push('admin');
  if (input.viewerIsOwner) roles.push('owner');
  return roles;
}

export function isAccountManagerRoleValue(role: RoleValue): boolean {
  return role.kind === 'builtin' && (role.role === 'owner' || role.role === 'admin');
}

export interface MemberRolesState {
  accountRole: RoleValue;
  workspaceRole: RoleValue;
}

export interface MemberRolesDiff {
  accountChanged: boolean;
  workspaceChanged: boolean;
  dirty: boolean;
}

export function diffMemberRoles(current: MemberRolesState, next: MemberRolesState): MemberRolesDiff {
  const accountChanged = !roleValuesEqual(current.accountRole, next.accountRole);
  const currentIsManager = isAccountManagerRoleValue(current.accountRole);
  const nextIsManager = isAccountManagerRoleValue(next.accountRole);
  const workspaceChanged =
    !nextIsManager &&
    (!roleValuesEqual(current.workspaceRole, next.workspaceRole) ||
      (currentIsManager && !(next.workspaceRole.kind === 'builtin' && next.workspaceRole.role === 'member')));
  return {
    accountChanged,
    workspaceChanged,
    dirty: accountChanged || workspaceChanged,
  };
}

export interface MemberRoleWriters {
  revokeAccountCustomRole: () => Promise<unknown>;
  setAccountBuiltinRole: (role: AccountRole) => Promise<unknown>;
  assignAccountCustomRole: (roleId: string) => Promise<unknown>;
  revokeWorkspaceCustomRole: () => Promise<unknown>;
  setWorkspaceBuiltinRole: (role: ProjectRole) => Promise<unknown>;
  assignWorkspaceCustomRole: (roleId: string) => Promise<unknown>;
}

/**
 * Pure write plan for saving Account + Workspace roles together.
 *
 * Key invariant: when only switching Account custom role <-> Member while the
 * built-in baseline stays `'member'`, do NOT call `setAccountBuiltinRole('member')`
 * (PATCH /members/:userId with `'member'` removes any direct project `manager`
 * row on a 1:1 workspace). Only call `setAccountBuiltinRole` when the built-in
 * account tier actually changes.
 */
export async function writeMemberRoles(
  current: MemberRolesState,
  next: MemberRolesState,
  writers: MemberRoleWriters,
): Promise<void> {
  const diff = diffMemberRoles(current, next);
  if (!diff.dirty) return;

  if (diff.accountChanged) {
    if (current.accountRole.kind === 'custom') {
      await writers.revokeAccountCustomRole();
    }
    const currentAccountBuiltin = (baselineBuiltinRole('account', current.accountRole) ?? 'member') as AccountRole;
    const nextAccountBuiltin = (baselineBuiltinRole('account', next.accountRole) ?? 'member') as AccountRole;
    if (nextAccountBuiltin !== currentAccountBuiltin) {
      await writers.setAccountBuiltinRole(nextAccountBuiltin);
    }
    if (next.accountRole.kind === 'custom') {
      await writers.assignAccountCustomRole(next.accountRole.roleId);
    }
  }

  if (diff.workspaceChanged) {
    if (current.workspaceRole.kind === 'custom') {
      await writers.revokeWorkspaceCustomRole();
    }
    const nextWorkspaceBuiltin = (baselineBuiltinRole('project', next.workspaceRole) ?? 'member') as ProjectRole;
    await writers.setWorkspaceBuiltinRole(nextWorkspaceBuiltin);
    if (next.workspaceRole.kind === 'custom') {
      await writers.assignWorkspaceCustomRole(next.workspaceRole.roleId);
    }
  }
}

export interface WorkspaceRoleDialogTarget {
  userId: string;
  label: string;
  accountRole: RoleValue;
  workspaceRole: RoleValue;
  accountAssignmentId?: string;
  workspaceAssignmentId?: string;
}

export interface WorkspaceRoleDialogProps {
  accountId: string;
  workspaceId: string;
  target: WorkspaceRoleDialogTarget | null;
  onOpenChange: (open: boolean) => void;
  viewerIsOwner: boolean;
  canGrantAdmin: boolean;
  rbacEnabled?: boolean;
  canManageRoles?: boolean;
  onDone?: () => void;
}

export interface WorkspaceRoleFieldsProps {
  accountId: string;
  accountRole: RoleValue;
  workspaceRole: RoleValue;
  accountBuiltinRoles: AccountRole[];
  accountIsManager: boolean;
  rbacEnabled: boolean;
  canManageRoles: boolean;
  disabled: boolean;
  onAccountRoleChange: (next: RoleValue) => void;
  onWorkspaceRoleChange: (next: RoleValue) => void;
}

export function WorkspaceRoleFields({
  accountId,
  accountRole,
  workspaceRole,
  accountBuiltinRoles,
  accountIsManager,
  rbacEnabled,
  canManageRoles,
  disabled,
  onAccountRoleChange,
  onWorkspaceRoleChange,
}: WorkspaceRoleFieldsProps) {
  const t = useTranslations('workspaces.roleDialog');
  return (
    <div className="space-y-4">
      <Field className="gap-1.5">
        <FieldLabel htmlFor="account-role">{t('accountRoleLabel')}</FieldLabel>
        <RoleSelect
          id="account-role"
          scope="account"
          accountId={accountId}
          value={accountRole}
          onChange={onAccountRoleChange}
          builtinRoles={accountBuiltinRoles}
          rbacEnabled={rbacEnabled}
          canManageRoles={canManageRoles}
          disabled={disabled}
          size="md"
          className="w-full"
        />
      </Field>

      <Field className="gap-1.5">
        <FieldLabel htmlFor="workspace-role">{t('workspaceRoleLabel')}</FieldLabel>
        <RoleSelect
          id="workspace-role"
          scope="project"
          accountId={accountId}
          value={workspaceRole}
          onChange={onWorkspaceRoleChange}
          builtinRoles={['member', 'manager']}
          rbacEnabled={rbacEnabled}
          canManageRoles={canManageRoles}
          disabled={disabled || accountIsManager}
          size="md"
          className="w-full"
        />
        {accountIsManager ? (
          <FieldDescription>{t('workspaceImplicitNote')}</FieldDescription>
        ) : null}
      </Field>
    </div>
  );
}

export function WorkspaceRoleDialog({
  accountId,
  workspaceId,
  target,
  onOpenChange,
  viewerIsOwner,
  canGrantAdmin,
  rbacEnabled = true,
  canManageRoles = false,
  onDone,
}: WorkspaceRoleDialogProps) {
  const t = useTranslations('workspaces.roleDialog');
  const queryClient = useQueryClient();
  const [pickedAccountRole, setPickedAccountRole] = useState<RoleValue | null>(null);
  const [pickedWorkspaceRole, setPickedWorkspaceRole] = useState<RoleValue | null>(null);

  const currentAccountRole = target?.accountRole ?? builtinRole('member');
  const currentWorkspaceRole = target?.workspaceRole ?? builtinRole('member');
  const accountRole = pickedAccountRole ?? currentAccountRole;
  const accountIsManager = isAccountManagerRoleValue(accountRole);
  const workspaceRole = accountIsManager
    ? builtinRole('manager')
    : (pickedWorkspaceRole ??
        (isAccountManagerRoleValue(currentAccountRole) ? builtinRole('member') : currentWorkspaceRole));

  const accountBuiltinRoles = assignableAccountRoles({ viewerIsOwner, canGrantAdmin });
  const diff = diffMemberRoles(
    { accountRole: currentAccountRole, workspaceRole: currentWorkspaceRole },
    { accountRole, workspaceRole },
  );

  async function revokeCustomAtScope(
    userId: string,
    scopeType: 'account' | 'project',
    scopeId: string | null,
    knownAssignmentId?: string,
  ) {
    if (knownAssignmentId) {
      await revokeAssignment(accountId, knownAssignmentId);
      return;
    }
    const rows = await listAssignments(accountId, {
      principalType: 'user',
      principalId: userId,
      scopeType,
      ...(scopeId ? { scopeId } : {}),
    });
    for (const row of rows.filter((r) => !r.role_is_system && !r.object_type)) {
      await revokeAssignment(accountId, row.assignment_id);
    }
  }

  const save = useMutation({
    mutationFn: () => {
      if (!target) return Promise.resolve();
      const userId = target.userId;
      return writeMemberRoles(
        { accountRole: target.accountRole, workspaceRole: target.workspaceRole },
        { accountRole, workspaceRole },
        {
          revokeAccountCustomRole: () =>
            revokeCustomAtScope(userId, 'account', null, target.accountAssignmentId),
          setAccountBuiltinRole: (next) => updateAccountMemberRole(accountId, userId, next),
          assignAccountCustomRole: (roleId) =>
            createAssignment(accountId, {
              principal: { type: 'user', id: userId },
              roleId,
              scope: { type: 'account' },
            }),
          revokeWorkspaceCustomRole: () =>
            revokeCustomAtScope(userId, 'project', workspaceId, target.workspaceAssignmentId),
          setWorkspaceBuiltinRole: (next) => updateProjectAccess(workspaceId, userId, next),
          assignWorkspaceCustomRole: (roleId) =>
            createAssignment(accountId, {
              principal: { type: 'user', id: userId },
              roleId,
              scope: { type: 'project', id: workspaceId },
            }),
        },
      );
    },
    onSuccess: () => {
      const label = target?.label ?? '';
      const userId = target?.userId;
      void invalidatePermissionProbes(queryClient, { accountId, userId });
      void queryClient.invalidateQueries({ queryKey: ['account-members', accountId] });
      void queryClient.invalidateQueries({ queryKey: ['iam-policies', accountId] });
      if (userId) {
        void queryClient.invalidateQueries({
          queryKey: ['iam-member-project-access', accountId, userId],
        });
      }
      successToast(t('savedAccessToast', { name: label }));
      setPickedAccountRole(null);
      setPickedWorkspaceRole(null);
      onOpenChange(false);
      onDone?.();
    },
    onError: (error: Error) => errorToast(error.message || t('saveFailed')),
  });

  function resetAndClose(open: boolean) {
    if (save.isPending) return;
    if (!open) {
      setPickedAccountRole(null);
      setPickedWorkspaceRole(null);
    }
    onOpenChange(open);
  }

  return (
    <Modal open={target !== null} onOpenChange={resetAndClose}>
      <ModalContent className="sm:max-w-md">
        <ModalHeader>
          <ModalTitle>{t('title', { name: target?.label ?? '' })}</ModalTitle>
          <ModalDescription>{t('description')}</ModalDescription>
        </ModalHeader>
        <ModalBody>
          <WorkspaceRoleFields
            accountId={accountId}
            accountRole={accountRole}
            workspaceRole={workspaceRole}
            accountBuiltinRoles={accountBuiltinRoles}
            accountIsManager={accountIsManager}
            rbacEnabled={rbacEnabled}
            canManageRoles={canManageRoles}
            disabled={save.isPending}
            onAccountRoleChange={(next) => {
              setPickedAccountRole(next);
              if (!isAccountManagerRoleValue(next) && isAccountManagerRoleValue(accountRole)) {
                setPickedWorkspaceRole(builtinRole('member'));
              }
            }}
            onWorkspaceRoleChange={setPickedWorkspaceRole}
          />
        </ModalBody>
        <ModalFooter>
          <Button variant="outline-ghost" size="sm" disabled={save.isPending} onClick={() => resetAndClose(false)}>
            {t('cancel')}
          </Button>
          <Button
            size="sm"
            className="gap-1.5"
            disabled={save.isPending || !diff.dirty}
            onClick={() => save.mutate()}
          >
            {save.isPending ? <Loading className="size-4 shrink-0" /> : null}
            {t('save')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
