/**
 * MembersNavPage — the project's members (`page:members`; web parity:
 * customize/sections/members-view). Pushed as a sub-page from project
 * Settings → Customize → Members (`onBack` shows Go back in the header).
 * Restored after COR-160 deleted it (Jay, 2026-09-24: Customize shows
 * Members as an in-app page, not a web handoff).
 *
 * Groups (`SettingsGroup`/`SettingsRow`, tap a row to act in a sheet):
 *   • Pending invites (managers) — emailed invites not yet accepted; the
 *     sheet resends or revokes.
 *   • People — everyone with access. Only a direct project grant is editable
 *     here (change role, revoke); account owners/admins hold Manager by their
 *     account role. Groups are an enterprise feature and have no mobile
 *     surface at all (Jay, 2026-09-24).
 *
 * Invite is the header's `+` and the People group's first row (managers).
 * Confirms use `useConfirmDialog` (never `Alert.alert`); failures use toasts.
 */

import { PROJECT_ACTIONS } from '@kortix/sdk';
import { useCan } from '@kortix/sdk/react';
import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useColorScheme } from 'nativewind';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import {
  UserPlusIcon as UserPlus,
  EnvelopeIcon as Mail,
  ArrowClockwiseIcon as RefreshCw,
  XIcon as X,
  TrashIcon as Trash2,
  type AppIcon,
} from '@/lib/icons';
import { Text } from '@/components/ui/text';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { PageHeader } from '@/components/kortix/page-header';
import { PageContent } from '@/components/kortix/page-content';
import { PageList } from '@/components/kortix/page-list';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { SearchPill } from '@/components/kortix/search-pill';
import { useToast } from '@/components/kortix/toast-provider';
import { useConfirmDialog, type ConfirmRequest } from '@/components/kortix/confirm-dialog';
import { KortixBottomSheetModal } from '@/components/kortix/sheet';
import { THEME } from '@/lib/utils/theme';
import {
  useProjectAccess,
  usePendingProjectInvites,
  useInviteWorkspaceMember,
  useUpdateProjectAccess,
  useRevokeProjectAccess,
  useResendProjectInvite,
  useRevokeProjectInvite,
  type InviteRole,
} from '@/lib/projects/hooks';
import type {
  ProjectAccessMember,
  ProjectRole,
  PendingProjectInvite,
} from '@/lib/projects/projects-client';
import { haptics } from '@/lib/haptics';

type TranslateFn = (key: string, options?: any) => string;

const ROLES: ProjectRole[] = ['member', 'manager'];
const ROLE_LABEL: Record<ProjectRole, string> = { member: 'Member', manager: 'Manager' };
const ROLE_KEY: Record<ProjectRole, string> = {
  member: 'members.roles.member',
  manager: 'members.roles.manager',
};

interface PageTabLike {
  id: string;
  label: string;
}

interface MembersNavPageProps {
  page: PageTabLike;
  projectId: string;
  /** Pushed as a sub-page of project Settings: Go back in place of the hamburger. */
  onBack?: () => void;
  onOpenDrawer?: () => void;
}

type Confirm = (request: ConfirmRequest) => void;

// ─── helpers ──────────────────────────────────────────────────────────────────

const userLabel = (m: Pick<ProjectAccessMember, 'email' | 'user_id'>) => m.email || m.user_id;
const roleLabel = (role: string, t?: TranslateFn) => {
  const key = ROLE_KEY[role as ProjectRole];
  const fallback = ROLE_LABEL[role as ProjectRole] ?? role;
  return t && key ? t(key, fallback) : fallback;
};

function formatDate(input: string | null | undefined, t?: TranslateFn) {
  const never = t ? t('common.never', 'Never') : 'Never';
  if (!input) return never;
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) return never;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function accountRoleRank(role: string): number {
  return role === 'owner' ? 0 : role === 'admin' ? 1 : role === 'member' ? 2 : 99;
}

/** The role a member holds here, as a row's value. */
function memberRoleLabel(m: ProjectAccessMember, t?: TranslateFn): string {
  // One role per workspace (owner > admin > manager > member): an owner or
  // admin reaches the workspace through that role, so it is the label.
  if (m.has_implicit_access) {
    return m.account_role === 'owner'
      ? (t ? t('members.roles.owner', 'Owner') : 'Owner')
      : (t ? t('members.roles.admin', 'Admin') : 'Admin');
  }
  return m.effective_project_role
    ? roleLabel(m.effective_project_role, t)
    : (t ? t('common.noAccess', 'No access') : 'No access');
}

// ─── row leading slots ────────────────────────────────────────────────────────

/** Leading slot of every row on this page: 28pt, so every label starts on one x. */
const LEADING = 28;

function Avatar({ email }: { email: string | null }) {
  const letter = (email || '?').trim().charAt(0).toUpperCase();
  return (
    <View className="items-center justify-center rounded-full bg-secondary" style={{ width: LEADING, height: LEADING }}>
      <Text variant="small">{letter}</Text>
    </View>
  );
}

/** An icon in the avatar's 28pt circle, for a row that has no person. */
function LeadingIcon({ icon }: { icon: AppIcon }) {
  return (
    <View className="items-center justify-center rounded-full bg-secondary" style={{ width: LEADING, height: LEADING }}>
      <Icon as={icon} size={15} className="text-foreground/80" />
    </View>
  );
}

/** Holds the chevron's 16pt slot on a row that does not open, so every value ends on one x. */
const NO_CHEVRON = <View style={{ width: 16 }} />;

/** A picker group of the two project roles, the selected one checked. */
function RolePicker({
  title,
  value,
  onChange,
  disabled,
}: {
  title: string;
  value: ProjectRole | null;
  onChange: (role: ProjectRole) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <SettingsGroup title={title}>
      {ROLES.map((r) => (
        <SettingsRow
          key={r}
          label={t(ROLE_KEY[r], ROLE_LABEL[r])}
          checked={value === r}
          right={null}
          onPress={disabled ? undefined : () => { haptics.selection(); onChange(r); }}
        />
      ))}
    </SettingsGroup>
  );
}

// ─── sheets ───────────────────────────────────────────────────────────────────

function SheetBody({ children }: { children: React.ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <SheetScrollView
      contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: insets.bottom + 24, gap: 16 }}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}>
      {children}
    </SheetScrollView>
  );
}

/** The roles an invite can carry: one rung of the workspace ladder (Owner is a transfer). */
const INVITE_ROLES: InviteRole[] = ['member', 'manager', 'admin'];
const INVITE_ROLE_LABEL: Record<InviteRole, string> = { member: 'Member', manager: 'Manager', admin: 'Admin' };
const INVITE_ROLE_KEY: Record<InviteRole, string> = {
  member: 'members.roles.member',
  manager: 'members.roles.manager',
  admin: 'members.roles.admin',
};

function InviteSheet({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  // `POST /v1/workspaces/:id/members {email, role}`: the server writes what
  // the role needs, as on web (design.md C3).
  const invite = useInviteWorkspaceMember(projectId);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<InviteRole>('member');

  const canSubmit = email.trim().length > 0 && !invite.isPending;
  const submit = () => {
    if (!canSubmit) return;
    haptics.tap();
    invite.mutate({ email: email.trim(), role }, {
      onSuccess: (result) => {
        haptics.success();
        toast.success(
          result.status === 'pending'
            ? t('members.inviteSent', { email: result.email, defaultValue: 'Invitation sent to {{email}}' })
            : t('members.memberAdded', 'Member added'),
        );
        onClose();
      },
      onError: (e: any) =>
        toast.error(t('members.unableToInvite', 'Unable to invite'), {
          description: e?.message || t('schedules.sheet.tryAgainPeriod', 'Try again.'),
        }),
    });
  };

  return (
    <SheetBody>
      {/* The list pages' search pill (`SearchPill`), with the envelope: one
          input look across the app. A row holds it: the pill is `flex-1`. */}
      <View className="flex-row">
        <SearchPill
          value={email}
          onChangeText={setEmail}
          placeholder={t('members.emailLabel', 'Email')}
          icon={Mail}
          clearLabel={t('members.clearEmail', 'Clear email')}
          inputProps={{
            accessibilityLabel: t('members.emailLabel', 'Email'),
            autoFocus: true,
            keyboardType: 'email-address',
            textContentType: 'emailAddress',
            returnKeyType: 'send',
            onSubmitEditing: submit,
            editable: !invite.isPending,
          }}
        />
      </View>
      <SettingsGroup title={t('members.roleTitle', 'Role')}>
        {INVITE_ROLES.map((r) => (
          <SettingsRow
            key={r}
            label={t(INVITE_ROLE_KEY[r], INVITE_ROLE_LABEL[r])}
            checked={role === r}
            right={null}
            onPress={invite.isPending ? undefined : () => { haptics.selection(); setRole(r); }}
          />
        ))}
      </SettingsGroup>
      <Button size="lg" onPress={submit} disabled={!canSubmit} className="rounded-full">
        <Text>{invite.isPending ? t('members.invitingEllipsis', 'Inviting…') : t('members.inviteButton', 'Invite')}</Text>
      </Button>
    </SheetBody>
  );
}

function PendingInviteSheet({
  projectId,
  invite,
  onClose,
}: {
  projectId: string;
  invite: PendingProjectInvite;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const resend = useResendProjectInvite(projectId);
  const revoke = useRevokeProjectInvite(projectId);
  const busy = resend.isPending || revoke.isPending;

  return (
    <SheetBody>
      <SettingsGroup>
        <SettingsRow label={t('members.roleTitle', 'Role')} value={roleLabel(invite.project_role, t)} />
        <SettingsRow
          label={invite.invite_expired ? t('members.linkExpired', 'Link expired') : t('members.linkExpires', 'Link expires')}
          value={invite.invite_expired ? undefined : formatDate(invite.invite_expires_at, t)}
        />
      </SettingsGroup>
      <SettingsGroup>
        <SettingsRow
          icon={RefreshCw}
          label={resend.isPending ? t('common.sendingEllipsis', 'Sending…') : t('members.resendInvitation', 'Resend invitation')}
          right={null}
          onPress={busy ? undefined : () => {
            haptics.tap();
            resend.mutate(invite.invite_id, {
              onSuccess: (res) => {
                toast.success(
                  res.email_sent
                    ? t('members.invitationSent', 'Invitation sent')
                    : t('members.shareLinkYourself', 'Email is unavailable. Share the link yourself.'),
                );
                onClose();
              },
              onError: (e: any) =>
                toast.error(t('members.unableToResend', 'Unable to resend'), {
                  description: e?.message || t('schedules.sheet.tryAgainPeriod', 'Try again.'),
                }),
            });
          }}
        />
        <SettingsRow
          icon={X}
          label={revoke.isPending ? t('common.revokingEllipsis', 'Revoking…') : t('members.revokeInvitation', 'Revoke invitation')}
          destructive
          right={null}
          onPress={busy ? undefined : () => {
            haptics.medium();
            revoke.mutate(invite.invite_id, {
              onSuccess: onClose,
              onError: (e: any) =>
                toast.error(t('members.unableToRevoke', 'Unable to revoke'), {
                  description: e?.message || t('schedules.sheet.tryAgainPeriod', 'Try again.'),
                }),
            });
          }}
        />
      </SettingsGroup>
    </SheetBody>
  );
}

function MemberSheet({
  projectId,
  member,
  onClose,
  confirm,
}: {
  projectId: string;
  member: ProjectAccessMember;
  onClose: () => void;
  confirm: Confirm;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const update = useUpdateProjectAccess(projectId);
  const revoke = useRevokeProjectAccess(projectId);
  const busy = update.isPending || revoke.isPending;
  const done = () => { haptics.success(); onClose(); };

  const changeRole = (role: ProjectRole) => {
    if (role === member.project_role) { onClose(); return; }
    update.mutate({ userId: member.user_id, role }, {
      onSuccess: done,
      onError: (e: any) =>
        toast.error(t('members.unableToChangeRole', 'Unable to change the role'), {
          description: e?.message || t('schedules.sheet.tryAgainPeriod', 'Try again.'),
        }),
    });
  };
  const doRevoke = () =>
    confirm({
      title: t('members.revokeAccessTitle', 'Revoke access'),
      description: t('members.revokeAccessDescription', {
        name: userLabel(member),
        defaultValue: '{{name}} loses direct access to this workspace.',
      }),
      confirmLabel: t('members.revokeConfirm', 'Revoke'),
      destructive: true,
      onConfirm: () => {
        haptics.medium();
        revoke.mutate(member.user_id, {
          onSuccess: done,
          onError: (e: any) =>
            toast.error(t('members.unableToRevokeAccess', 'Unable to revoke access'), {
              description: e?.message || t('schedules.sheet.tryAgainPeriod', 'Try again.'),
            }),
        });
      },
    });

  return (
    <SheetBody>
      <RolePicker title={t('members.workspaceRoleTitle', 'Workspace role')} value={member.project_role ?? 'member'} onChange={changeRole} disabled={busy} />
      <SettingsGroup>
        <SettingsRow
          icon={Trash2}
          label={revoke.isPending ? t('common.revokingEllipsis', 'Revoking…') : t('members.revokeAccessTitle', 'Revoke access')}
          destructive
          right={null}
          onPress={busy ? undefined : doRevoke}
        />
      </SettingsGroup>
    </SheetBody>
  );
}

// ─── page ─────────────────────────────────────────────────────────────────────

type SheetState =
  | { kind: 'invite' }
  | { kind: 'pending'; invite: PendingProjectInvite }
  | { kind: 'member'; member: ProjectAccessMember }
  | null;

export function MembersNavPage({
  page,
  projectId,
  onBack,
  onOpenDrawer,
}: MembersNavPageProps) {
  const { t } = useTranslation();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const { confirm, dialog: confirmDialog } = useConfirmDialog();

  const accessQuery = useProjectAccess(projectId);
  const canManage = useCan({ projectId }, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE).allowed;
  const invitesQuery = usePendingProjectInvites(projectId, canManage);

  const [sheet, setSheet] = useState<SheetState>(null);
  const sheetRef = React.useRef<BottomSheetModal>(null);
  const open = (s: NonNullable<SheetState>) => { haptics.tap(); setSheet(s); };
  const close = () => sheetRef.current?.dismiss();
  useEffect(() => { if (sheet) sheetRef.current?.present(); }, [sheet]);

  const members = useMemo(
    () =>
      (accessQuery.data?.members ?? [])
        .filter((m) => m.has_implicit_access || m.effective_project_role != null)
        .sort((a, b) => {
          const d = accountRoleRank(a.account_role) - accountRoleRank(b.account_role);
          return d !== 0 ? d : userLabel(a).localeCompare(userLabel(b));
        }),
    [accessQuery.data],
  );
  const pending = canManage ? (invitesQuery.data?.pending ?? []) : [];
  const bgColor = isDark ? THEME.dark.background : THEME.light.background;

  const sheetTitle =
    sheet?.kind === 'invite' ? t('members.inviteMember', 'Invite member')
    : sheet?.kind === 'pending' ? sheet.invite.email
    : sheet?.kind === 'member' ? userLabel(sheet.member)
    : undefined;

  return (
    <View style={{ flex: 1, backgroundColor: bgColor }}>
      <PageHeader
        title={t('pages.members', page.label)}
        onBack={onBack}
        onOpenDrawer={onBack ? undefined : onOpenDrawer}
        onAdd={canManage ? () => open({ kind: 'invite' }) : undefined}
        addLabel={t('members.inviteMember', 'Invite member')}
      />

      <PageContent>
        <PageList
          isLoading={accessQuery.isLoading}
          errorMessage={accessQuery.isError && members.length === 0 ? ((accessQuery.error as Error)?.message || t('members.loadFailed', 'Unable to load members')) : null}
          onRetry={() => void accessQuery.refetch()}
          onRefresh={() => Promise.all([accessQuery.refetch(), canManage ? invitesQuery.refetch() : null])}>
          <View className="gap-6 px-4 pt-1">
            {pending.length > 0 ? (
              <SettingsGroup title={t('members.pendingInvites', 'Pending invites')}>
                {pending.map((inv) => (
                  <SettingsRow
                    key={inv.invite_id}
                    leading={<LeadingIcon icon={Mail} />}
                    label={inv.email}
                    value={inv.invite_expired ? t('members.expired', 'Expired') : roleLabel(inv.project_role, t)}
                    onPress={() => open({ kind: 'pending', invite: inv })}
                  />
                ))}
              </SettingsGroup>
            ) : null}

            <SettingsGroup title={t('members.people', 'People')}>
              {canManage ? (
                <SettingsRow leading={<LeadingIcon icon={UserPlus} />} label={t('members.inviteMember', 'Invite member')} onPress={() => open({ kind: 'invite' })} />
              ) : null}
              {members.map((m) => {
                // Only a direct project grant is editable here.
                const tappable = canManage && !m.has_implicit_access && !!m.project_role;
                return (
                  <SettingsRow
                    key={m.user_id}
                    leading={<Avatar email={m.email} />}
                    label={userLabel(m)}
                    value={memberRoleLabel(m, t)}
                    right={tappable ? undefined : NO_CHEVRON}
                    onPress={tappable ? () => open({ kind: 'member', member: m }) : undefined}
                  />
                );
              })}
            </SettingsGroup>

          </View>
        </PageList>
      </PageContent>

      <KortixBottomSheetModal
        ref={sheetRef}
        title={sheetTitle}
        snapPoints={sheet?.kind === 'pending' ? ['42%'] : sheet?.kind === 'invite' ? ['58%'] : ['52%']}
        enableDynamicSizing={false}
        onDismiss={() => setSheet(null)}
        keyboardBehavior="interactive"
        keyboardBlurBehavior="restore">
        {sheet?.kind === 'invite' ? (
          <InviteSheet projectId={projectId} onClose={close} />
        ) : sheet?.kind === 'pending' ? (
          <PendingInviteSheet projectId={projectId} invite={sheet.invite} onClose={close} />
        ) : sheet?.kind === 'member' ? (
          <MemberSheet projectId={projectId} member={sheet.member} onClose={close} confirm={confirm} />
        ) : (
          <View style={{ height: 1 }} />
        )}
      </KortixBottomSheetModal>

      {confirmDialog}
    </View>
  );
}
