'use client';

/**
 * Settings › Versions (Config Volume Plan P5.1): every change to a config
 * served from its config volume, newest first. A person opens a version to
 * read who made it, why and the files it changed, and restores it, restores
 * one of its files, or reverts it. Each write is one new version: nothing in
 * the list is lost. An agent's change that waits for a person is listed above
 * with its reason and a link to Review.
 *
 * The rail shows the row only while the workspace's `config_volume` flag is
 * on. A workspace that keeps its config in git answers 409
 * `config_volume_off`: a deep link here says so instead of a list.
 */

import { ApiError, type ChangeRequest, type ConfigVersionDiffFile, type ConfigVersionEntry } from '@kortix/sdk';
import { useChangeRequests, useConfigVersion, useConfigVersions } from '@kortix/sdk/react';
import { CaretRightIcon, ClockCounterClockwiseIcon } from '@phosphor-icons/react';
import { useMemo, useState } from 'react';

import { useLocale, useTranslations as useI18nTranslations } from '../../../i18n';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { reviewHref } from '../../../internal/lib/capability-tab-routes';
import { relativeTime } from '../../../internal/lib/relative-time';
import { useProjectCans } from '../../../internal/lib/use-project-can';
import { Badge } from '../../../primitives/badge';
import { Button } from '../../../primitives/button';
import { ConfirmDialog } from '../../../primitives/confirm-dialog';
import { EmptyArt } from '../../../primitives/empty-art';
import { EmptyState } from '../../../primitives/empty-state';
import { ErrorState } from '../../../primitives/error-state';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../../primitives/modal';
import { SettingsRowGroup } from '../../../primitives/settings-row';
import { SettingsSubsectionHeader } from '../../../primitives/settings-subsection-header';
import { Skeleton } from '../../../primitives/skeleton';
import { errorToast, infoToast, successToast } from '../../../primitives/toast';
import { UiLink as Link } from '../../../providers/ui-provider';

/** The write leaf of the config versions routes; module level, because the list is part of the probe's query key. */
const VERSION_WRITE_ACTIONS = [PROJECT_ACTIONS.PROJECT_FILE_WRITE] as const;

/**
 * A change an agent made that waits for a person (Config Volume Plan P4.4):
 * a change request whose `metadata.held_change` names why. `reason` is
 * `automerge` (the agent may not apply config on its own) or the code of the
 * check that held it, with that check's sentence in `detail`.
 */
interface HeldRecord {
  reason?: string;
  detail?: string | null;
  author?: { label?: string };
}
const heldRecord = (cr: ChangeRequest): HeldRecord | null => {
  const record = (cr.metadata as { held_change?: unknown } | null | undefined)?.held_change;
  return record && typeof record === 'object' ? (record as HeldRecord) : null;
};

const isVolumeOff = (error: unknown) => error instanceof ApiError && error.status === 409 && error.code === 'config_volume_off';
const firstLine = (text: string) => text.split('\n')[0] ?? '';

type Pending = { kind: 'restore' } | { kind: 'revert' } | { kind: 'file'; path: string };

export function ConfigVersionsView({ projectId }: { projectId: string }) {
  const t = useI18nTranslations('configVersions');
  const locale = useLocale();
  const versions = useConfigVersions(projectId, { limit: 20 });
  const held = useChangeRequests(projectId, 'open');
  const cans = useProjectCans(projectId, VERSION_WRITE_ACTIONS);
  const canWrite = cans[PROJECT_ACTIONS.PROJECT_FILE_WRITE]?.allowed === true;
  const [openId, setOpenId] = useState<string | null>(null);

  const pages = versions.data?.pages ?? [];
  const head = pages[0]?.head ?? null;
  const rows = useMemo(() => pages.flatMap((page) => page.versions), [pages]);
  const waiting = (held.data?.change_requests ?? []).filter((cr: ChangeRequest) => heldRecord(cr) !== null);
  const heldReason = (record: HeldRecord) =>
    record.detail || (record.reason === 'automerge' ? t('heldAutomerge') : (record.reason ?? ''));
  const review = reviewHref(projectId);

  if (versions.isLoading) {
    return (
      <section aria-busy className="space-y-3">
        <SettingsRowGroup>
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex min-h-14 items-center gap-3 px-4 py-2">
              <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                <Skeleton className={['h-3 w-64 py-0', 'h-3 w-80 py-0', 'h-3 w-48 py-0'][i]} />
                <Skeleton className="h-3 w-32 py-0" />
              </span>
            </div>
          ))}
        </SettingsRowGroup>
      </section>
    );
  }
  if (versions.isError) {
    if (isVolumeOff(versions.error)) {
      return (
        <EmptyState
          size="sm"
          className="py-16"
          media={<EmptyArt icon={ClockCounterClockwiseIcon} />}
          title={t('gitTitle')}
          description={t('gitDescription')}
        />
      );
    }
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('errorTitle')}
        description={t('errorDescription')}
        action={
          <Button variant="outline" size="sm" onClick={() => versions.refetch()}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  }

  return (
    <div className="space-y-8" data-testid="config-versions">
      {waiting.length ? (
        <section className="space-y-3" data-settings-search-id="versions-held">
          <SettingsSubsectionHeader title={t('heldTitle')} description={t('heldDescription')} />
          <SettingsRowGroup>
            {waiting.map((cr) => {
              const record = heldRecord(cr)!;
              return (
              <div key={cr.cr_id} className="flex min-h-14 items-center gap-3 px-4 py-2">
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-foreground truncate text-sm">
                    {cr.title} <span className="text-muted-foreground tabular-nums">#{cr.number}</span>
                  </span>
                  <span className="text-muted-foreground text-xs text-pretty">
                    {record.author?.label ? `${record.author.label} · ` : ''}
                    {heldReason(record)}
                  </span>
                </span>
                {review ? (
                  <Button variant="secondary" size="sm" asChild>
                    <Link href={`${review.split('?')[0]}?id=cr:${encodeURIComponent(cr.cr_id)}`}>{t('heldReview')}</Link>
                  </Button>
                ) : null}
              </div>
              );
            })}
          </SettingsRowGroup>
        </section>
      ) : null}

      <section className="space-y-3" data-settings-search-id="versions-history">
        <SettingsSubsectionHeader title={t('historyTitle')} />
        <SettingsRowGroup>
          {rows.map((version) => (
            <VersionRow
              key={version.id}
              version={version}
              current={version.id === head}
              time={relativeTime(version.created_at, locale)}
              onOpen={() => setOpenId(version.id)}
            />
          ))}
        </SettingsRowGroup>
        {versions.hasNextPage ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => versions.fetchNextPage()}
            disabled={versions.isFetchingNextPage}
            aria-busy={versions.isFetchingNextPage || undefined}
          >
            {t('showMore')}
          </Button>
        ) : null}
      </section>

      {openId ? (
        <VersionModal
          projectId={projectId}
          versionId={openId}
          current={openId === head}
          canWrite={canWrite}
          onClose={() => setOpenId(null)}
          versions={versions}
        />
      ) : null}
    </div>
  );
}

function VersionRow({
  version,
  current,
  time,
  onOpen,
}: {
  version: ConfigVersionEntry;
  current: boolean;
  time: string;
  onOpen: () => void;
}) {
  const t = useI18nTranslations('configVersions');
  return (
    <button
      type="button"
      onClick={onOpen}
      className="hover:bg-hover focus-visible:ring-ring flex min-h-14 w-full items-center gap-3 px-4 py-2 text-left transition-colors duration-fast outline-none focus-visible:ring-2"
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        {firstLine(version.message) ? (
          <span className="text-foreground truncate text-sm">{firstLine(version.message)}</span>
        ) : (
          <span className="text-muted-foreground truncate text-sm">{t('noMessage')}</span>
        )}
        <span className="text-muted-foreground truncate text-xs">
          {version.author.label} · {time}
        </span>
      </span>
      {current ? <Badge variant="muted">{t('current')}</Badge> : null}
      <CaretRightIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
    </button>
  );
}

function VersionModal({
  projectId,
  versionId,
  current,
  canWrite,
  onClose,
  versions,
}: {
  projectId: string;
  versionId: string;
  current: boolean;
  canWrite: boolean;
  onClose: () => void;
  versions: ReturnType<typeof useConfigVersions>;
}) {
  const t = useI18nTranslations('configVersions');
  const locale = useLocale();
  const detail = useConfigVersion(projectId, versionId);
  const [pending, setPending] = useState<Pending | null>(null);
  const busy = versions.restore.isPending || versions.revert.isPending;
  const version = detail.data?.version;

  const done = (result: { status: 'applied'; noop: boolean } | { status: 'held'; message?: string }, saved: string) => {
    setPending(null);
    if (result.status === 'held') {
      infoToast(t('heldToast'), result.message ? { description: result.message } : undefined);
    } else if (result.noop) {
      infoToast(t('noopToast'));
    } else {
      successToast(saved);
      onClose();
    }
  };
  const failed = (title: string) => (error: Error) => {
    setPending(null);
    errorToast(title, { description: error.message });
  };
  const confirm = () => {
    if (!pending) return;
    if (pending.kind === 'revert') {
      versions.revert.mutate({ versionId }, { onSuccess: (r) => done(r, t('revertedToast')), onError: failed(t('revertFailed')) });
    } else {
      const paths = pending.kind === 'file' ? [pending.path] : undefined;
      versions.restore.mutate(
        { version: versionId, ...(paths ? { paths } : {}) },
        { onSuccess: (r) => done(r, pending.kind === 'file' ? t('fileRestoredToast') : t('restoredToast')), onError: failed(t('restoreFailed')) },
      );
    }
  };

  const confirmCopy =
    pending?.kind === 'revert'
      ? { title: t('revertTitle'), description: t('revertDescription'), label: t('revertConfirm') }
      : pending?.kind === 'file'
        ? { title: t('restoreFileTitle'), description: t('restoreFileDescription', { path: pending.path }), label: t('restoreConfirm') }
        : { title: t('restoreTitle'), description: t('restoreDescription'), label: t('restoreConfirm') };

  return (
    <>
      <Modal open onOpenChange={(open) => !open && !busy && onClose()}>
        <ModalContent className="flex max-h-[85vh] flex-col overflow-hidden lg:max-w-2xl">
          <ModalHeader className="shrink-0">
            <ModalTitle>{version ? firstLine(version.message) || t('noMessage') : t('loadingTitle')}</ModalTitle>
            <ModalDescription>
              {version
                ? `${version.author.label} · ${new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(version.created_at))}`
                : null}
            </ModalDescription>
          </ModalHeader>
          <ModalBody className="min-h-0 flex-1 space-y-4 overflow-y-auto">
            {detail.isLoading ? (
              <div className="space-y-2">
                <Skeleton className="h-3 w-48 py-0" />
                <Skeleton className="h-24 w-full py-0" />
              </div>
            ) : detail.isError ? (
              <ErrorState
                size="sm"
                title={t('detailErrorTitle')}
                description={t('detailErrorDescription')}
                action={
                  <Button variant="outline" size="sm" onClick={() => detail.refetch()}>
                    {t('tryAgain')}
                  </Button>
                }
              />
            ) : (
              <>
                <p className="text-muted-foreground text-xs">
                  {t('filesChanged', { count: detail.data?.diff.length ?? 0 })} · <span className="font-mono">{versionId}</span>
                </p>
                {(detail.data?.diff ?? []).map((file) => (
                  <DiffFile
                    key={file.path}
                    file={file}
                    canRestore={canWrite && !current && file.status !== 'removed'}
                    onRestore={() => setPending({ kind: 'file', path: file.path })}
                  />
                ))}
              </>
            )}
          </ModalBody>
          <ModalFooter>
            <Button variant="outline-ghost" onClick={onClose} disabled={busy}>
              {t('close')}
            </Button>
            {canWrite && version?.parent_id ? (
              <Button variant="secondary" onClick={() => setPending({ kind: 'revert' })} disabled={busy}>
                {t('revertVersion')}
              </Button>
            ) : null}
            {canWrite && version && !current ? (
              <Button onClick={() => setPending({ kind: 'restore' })} disabled={busy}>
                {t('restoreVersion')}
              </Button>
            ) : null}
          </ModalFooter>
        </ModalContent>
      </Modal>
      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setPending(null);
        }}
        title={confirmCopy.title}
        description={confirmCopy.description}
        confirmLabel={confirmCopy.label}
        onConfirm={confirm}
        isPending={busy}
      />
    </>
  );
}

function DiffFile({ file, canRestore, onRestore }: { file: ConfigVersionDiffFile; canRestore: boolean; onRestore: () => void }) {
  const t = useI18nTranslations('configVersions');
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3">
        <span className="text-muted-foreground w-16 shrink-0 text-xs">{t(`status.${file.status}`)}</span>
        <span className="text-foreground min-w-0 flex-1 font-mono text-xs [overflow-wrap:anywhere]">{file.path}</span>
        {canRestore ? (
          <Button variant="ghost" size="sm" className="-mr-2.5 shrink-0" onClick={onRestore} aria-label={t('restoreFileNamed', { path: file.path })}>
            {t('restoreFile')}
          </Button>
        ) : null}
      </div>
      {file.patch !== null ? (
        <pre className="bg-muted text-foreground max-h-64 overflow-auto rounded-md p-3 font-mono text-xs whitespace-pre">{file.patch}</pre>
      ) : (
        <p className="text-muted-foreground text-xs">{file.patch_omitted === 'binary' ? t('noPreviewBinary') : t('noPreviewLarge')}</p>
      )}
    </div>
  );
}
