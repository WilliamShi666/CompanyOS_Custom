'use client';

import type { AgentMount, DriveEntry, FolderLevel } from '@kortix/sdk';
import { agentMountsQueryOptions, useAgentMounts } from '@kortix/sdk/react';
import { CaretRightIcon, FolderSimpleIcon, HardDrivesIcon, PlusIcon, XIcon } from '@phosphor-icons/react';
import { useQueries } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import {
  useDriveFolder,
  useFolderAccess,
  useFolderPrincipals,
  useProjectDrive,
  useShareFolder,
  useUnshareFolder,
} from '../../files/drives/use-drives';
import { useTranslations } from '../../i18n';
import { agentDisplayName } from '../../internal/components/agent-mark';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast } from '../../primitives/toast';
import { ManageButton } from '../sections/view/agent-editor-access-fields';
import { EditorList } from '../sections/view/agent-editor-primitives';
import { CapabilityPageShell } from '../shared/capability-page-shell';
import {
  ALL_MOUNT_AGENTS,
  type WorkspaceMountRow,
  buildMountShareRequests,
  collectWorkspaceMounts,
  defaultMountTarget,
  isPathMountedForTargets,
  resolveMountTargetAgents,
  uniqueMountAgents,
} from './agent-drives-mounts';

/**
 * Drives as mounts, ONE component in two modes:
 *
 *  - **Workspace** (Workspace admin → Drives, `agentName` absent): every
 *    agent's shared folder mounts across the workspace. Mounting targets
 *    either all workspace agents or one selected agent — always as explicit
 *    `principalType: 'agent'` grants (matching `PUT /v1/drives/:driveId/access`).
 *  - **Agent** (Agent → Access → Drives, `agentName` set): what a new session
 *    of this agent mounts, isolated to this agent.
 *
 * Mounting, changing the level and unmounting share or unshare the folder
 * with the target agent(s) at once, the same grant Files > Share makes; they
 * do not wait for the page's Save.
 */
export function AgentDrivesSection({
  projectId,
  agentName,
}: {
  projectId: string;
  /** Absent: workspace-level Drives admin (manages mounts per agent or across all agents). */
  agentName?: string;
}) {
  const t = useTranslations('agentMounts');
  const drive = useProjectDrive(projectId);
  const driveId = drive.data?.driveId ?? null;
  const isWorkspaceMode = !agentName;

  const agentPlan = useAgentMounts(agentName ? driveId : null, agentName ?? '', !isWorkspaceMode);
  const principals = useFolderPrincipals(isWorkspaceMode ? driveId : null, isWorkspaceMode);
  const availableAgents = useMemo(
    () => (agentName ? [agentName] : uniqueMountAgents((principals.data?.agents ?? []).map((a) => a.id))),
    [agentName, principals.data?.agents],
  );
  const workspacePlans = useQueries({
    queries: isWorkspaceMode
      ? availableAgents.map((name) => agentMountsQueryOptions(driveId, name, isWorkspaceMode))
      : [],
  });

  const root = useFolderAccess(driveId, '/');
  // Mounting needs `manage` on the folder; someone who holds it at the top holds it below.
  const canMount = root.data?.access === 'manage';
  const [picking, setPicking] = useState(false);

  const workspaceView = useMemo(
    () => collectWorkspaceMounts(availableAgents.map((name, i) => ({ agentName: name, plan: workspacePlans[i]?.data }))),
    [availableAgents, workspacePlans],
  );

  const rows: WorkspaceMountRow[] = isWorkspaceMode
    ? workspaceView.rows
    : (agentPlan.data?.mounts ?? []).map((mount) => ({ agentName: agentName!, mount }));
  const skipped = isWorkspaceMode ? workspaceView.skipped : (agentPlan.data?.skipped ?? []);
  const slots = isWorkspaceMode ? workspaceView.slots : (agentPlan.data?.slots ?? 0);

  const isLoading = isWorkspaceMode
    ? drive.isLoading || principals.isLoading || workspacePlans.some((q) => q.isLoading)
    : drive.isLoading || agentPlan.isLoading;
  const isError = isWorkspaceMode
    ? drive.isError || principals.isError || workspacePlans.some((q) => q.isError) || !driveId
    : drive.isError || agentPlan.isError || !driveId || !agentPlan.data;

  const retry = () => {
    if (isWorkspaceMode) {
      void principals.refetch();
      for (const q of workspacePlans) void q.refetch();
    } else {
      void agentPlan.refetch();
    }
  };

  let body;
  if (isLoading) {
    body = (
      <EditorList>
        {[0, 1].map((i) => (
          <li key={i} className="flex min-h-12 items-center gap-3 px-4 py-2">
            <Skeleton className="h-4 w-48 rounded-sm" />
          </li>
        ))}
      </EditorList>
    );
  } else if (isError) {
    body = (
      <ErrorState
        size="sm"
        title={agentName ? t('loadError') : t('projectLoadError')}
        action={
          <Button variant="outline" size="sm" onClick={retry}>
            {t('retry')}
          </Button>
        }
      />
    );
  } else if (rows.length === 0) {
    body = (
      <EmptyState
        media={<EmptyArt icon={HardDrivesIcon} />}
        title={t('emptyTitle')}
        description={agentName ? t('emptyDescription') : t('projectEmptyDescription')}
      />
    );
  } else {
    body = (
      <div className="space-y-3">
        <EditorList>
          {rows.map((row) => (
            <MountRow
              key={`${row.agentName}:${row.mount.path}`}
              driveId={driveId!}
              agentName={row.agentName}
              showAgent={isWorkspaceMode}
              mount={row.mount}
            />
          ))}
        </EditorList>
        {skipped.length > 0 ? (
          <p className="text-muted-foreground text-xs text-pretty">
            {t('skipped', { slots, list: skipped.join(', ') })}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <CapabilityPageShell
      title={t('title')}
      description={agentName ? t('lead') : t('projectLead')}
      action={
        <>
          {canMount && driveId ? (
            <Button variant="secondary" size="sm" className="gap-1.5" onClick={() => setPicking(true)}>
              <PlusIcon className="size-3.5 shrink-0" />
              {t('mount')}
            </Button>
          ) : null}
          <ManageButton href={(id) => uiRoutes().drive(id)} />
        </>
      }
    >
      <div data-testid="drive-mounts">{body}</div>
      {driveId ? (
        <FolderPicker
          open={picking}
          onOpenChange={setPicking}
          driveId={driveId}
          agentName={agentName}
          availableAgents={availableAgents}
          rows={rows}
        />
      ) : null}
    </CapabilityPageShell>
  );
}

/** The level a mount gives: read only, or read and write. `manage` mounts read and write. */
const levelValue = (level: FolderLevel): 'read' | 'write' => (level === 'read' ? 'read' : 'write');

const toastError = (err: unknown, fallback: string) =>
  errorToast(err instanceof Error && err.message ? err.message : fallback);

function MountRow({
  driveId,
  agentName,
  showAgent,
  mount,
}: {
  driveId: string;
  agentName: string;
  showAgent?: boolean;
  mount: AgentMount;
}) {
  const t = useTranslations('agentMounts');
  const share = useShareFolder();
  const unshare = useUnshareFolder();
  const access = useFolderAccess(driveId, mount.path, !!mount.grantId);
  const canChange = !!mount.grantId && access.data?.access === 'manage';
  const [confirming, setConfirming] = useState(false);
  const pending = share.isPending || unshare.isPending;

  const setLevel = async (level: FolderLevel) => {
    try {
      await share.mutateAsync({ driveId, path: mount.path, principalType: 'agent', principalId: agentName, level });
    } catch (err) {
      toastError(err, t('changeFailed'));
    }
  };
  const unmount = async () => {
    try {
      await unshare.mutateAsync({ driveId, grantId: mount.grantId! });
      setConfirming(false);
    } catch (err) {
      toastError(err, t('changeFailed'));
    }
  };

  const who = showAgent ? agentDisplayName(agentName) : mount.via === 'agent' ? t('viaAgent') : t('viaProject');
  return (
    <li className="flex min-h-12 items-center gap-3 px-4 py-2">
      <span className="min-w-0 flex-1">
        <span className="text-foreground block truncate font-mono text-sm">{mount.mountPath}</span>
        <span className="text-muted-foreground block truncate text-xs">{t('from', { path: mount.path, who })}</span>
      </span>
      {canChange ? (
        <>
          <Select value={levelValue(mount.level)} onValueChange={(v) => void setLevel(v as FolderLevel)} disabled={pending}>
            <SelectTrigger size="sm" className="w-36 shrink-0" aria-label={t('levelFor', { path: mount.path })}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="read">{t('readOnly')}</SelectItem>
              <SelectItem value="write">{t('readWrite')}</SelectItem>
            </SelectContent>
          </Select>
          <Hint label={t('unmountLabel', { path: mount.path })}>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('unmountLabel', { path: mount.path })}
              onClick={() => setConfirming(true)}
              disabled={pending}
            >
              <XIcon className="size-4" />
            </Button>
          </Hint>
          <ConfirmDialog
            open={confirming}
            onOpenChange={setConfirming}
            title={t('unmountTitle', { path: mount.mountPath })}
            description={t('unmountDescription', { agent: agentDisplayName(agentName) })}
            confirmLabel={t('unmount')}
            confirmVariant="destructive"
            isPending={unshare.isPending}
            onConfirm={() => void unmount()}
          />
        </>
      ) : (
        <span className="text-muted-foreground shrink-0 text-xs">{mount.readOnly ? t('readOnly') : t('readWrite')}</span>
      )}
    </li>
  );
}

/** Pick a folder in Files, the target agent(s) in workspace mode, and the level, then mount it. */
function FolderPicker({
  open,
  onOpenChange,
  driveId,
  agentName,
  availableAgents,
  rows,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  driveId: string;
  agentName?: string;
  availableAgents: readonly string[];
  rows: readonly WorkspaceMountRow[];
}) {
  const t = useTranslations('agentMounts');
  const tAgent = useTranslations('agentEditor');
  const [path, setPath] = useState('/');
  const [level, setLevel] = useState<'read' | 'write'>('read');
  const [pickedTarget, setPickedTarget] = useState<string | null>(null);
  const [mounting, setMounting] = useState(false);
  const folder = useDriveFolder(open ? driveId : null, path);
  const share = useShareFolder();

  const targetAgent = pickedTarget ?? defaultMountTarget(availableAgents);
  const targetAgents = useMemo(
    () => resolveMountTargetAgents({ agentName, targetAgent, availableAgents }),
    [agentName, targetAgent, availableAgents],
  );
  const busy = mounting || share.isPending;

  // Personal folders under /Users are their owners' to share, never a mount to pick here.
  const dirs = (folder.data?.entries ?? []).filter(
    (e: DriveEntry) => e.type === 'dir' && !(path === '/' && /^\/?Users$/.test(e.path)),
  );
  const crumbs = path.split('/').filter(Boolean);

  const close = (next: boolean) => {
    if (busy) return;
    if (!next) {
      setPath('/');
      setPickedTarget(null);
    }
    onOpenChange(next);
  };
  const mount = async () => {
    const requests = buildMountShareRequests({
      driveId,
      path,
      level,
      agentName,
      targetAgent,
      availableAgents,
    });
    if (requests.length === 0) return;
    setMounting(true);
    try {
      for (const req of requests) {
        await share.mutateAsync(req);
      }
      setPath('/');
      setPickedTarget(null);
      onOpenChange(false);
    } catch (err) {
      toastError(err, t('changeFailed'));
    } finally {
      setMounting(false);
    }
  };

  return (
    <Modal open={open} onOpenChange={close}>
      <ModalContent className="lg:max-w-lg">
        <ModalHeader>
          <ModalTitle>{t('pickerTitle')}</ModalTitle>
          <ModalDescription>
            {agentName ? t('pickerDescription', { agent: agentDisplayName(agentName) }) : t('pickerProjectDescription')}
          </ModalDescription>
        </ModalHeader>
        <ModalBody className="space-y-3">
          {!agentName && availableAgents.length > 0 ? (
            <Select value={targetAgent} onValueChange={(v) => setPickedTarget(v)} disabled={busy}>
              <SelectTrigger size="sm" className="w-full" aria-label={tAgent('page.kindPrimary')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {availableAgents.length > 1 ? (
                  <SelectItem value={ALL_MOUNT_AGENTS}>{tAgent('tabs.allAgents')}</SelectItem>
                ) : null}
                {availableAgents.map((name) => (
                  <SelectItem key={name} value={name}>
                    {agentDisplayName(name)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <nav aria-label={t('pickerPath')} className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
            <button type="button" className="text-muted-foreground hover:text-foreground rounded-sm" onClick={() => setPath('/')}>
              {t('pickerRoot')}
            </button>
            {crumbs.map((name, i) => (
              <span key={i} className="flex items-center gap-1">
                <CaretRightIcon aria-hidden className="text-muted-foreground size-3" />
                <button
                  type="button"
                  className={i === crumbs.length - 1 ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'}
                  onClick={() => setPath(`/${crumbs.slice(0, i + 1).join('/')}`)}
                >
                  {name}
                </button>
              </span>
            ))}
          </nav>
          <EditorList className="max-h-72 overflow-y-auto">
            {folder.isLoading ? (
              <li className="flex min-h-10 items-center px-4 py-2">
                <Skeleton className="h-4 w-40 rounded-sm" />
              </li>
            ) : dirs.length === 0 ? (
              <li className="text-muted-foreground px-4 py-3 text-sm">{t('pickerEmpty')}</li>
            ) : (
              dirs.map((entry: DriveEntry) => {
                const next = entry.path.startsWith('/') ? entry.path : `/${entry.path}`;
                return (
                  <li key={next}>
                    <button
                      type="button"
                      onClick={() => setPath(next)}
                      className="hover:bg-hover flex min-h-10 w-full items-center gap-2 px-4 py-2 text-left text-sm"
                    >
                      <FolderSimpleIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
                      <span className="text-foreground min-w-0 flex-1 truncate">{entry.name}</span>
                      {isPathMountedForTargets(rows, next, targetAgents) ? (
                        <span className="text-muted-foreground text-xs">{t('alreadyMounted')}</span>
                      ) : null}
                      <CaretRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
                    </button>
                  </li>
                );
              })
            )}
          </EditorList>
        </ModalBody>
        <ModalFooter className="flex items-center justify-between gap-2">
          <Select value={level} onValueChange={(v) => setLevel(v as 'read' | 'write')} disabled={busy}>
            <SelectTrigger size="sm" className="w-36 shrink-0" aria-label={t('levelFor', { path })}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="read">{t('readOnly')}</SelectItem>
              <SelectItem value="write">{t('readWrite')}</SelectItem>
            </SelectContent>
          </Select>
          <Button onClick={() => void mount()} disabled={path === '/' || targetAgents.length === 0 || busy} aria-busy={busy}>
            {path === '/' ? t('pickerChoose') : t('pickerMount', { path })}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
