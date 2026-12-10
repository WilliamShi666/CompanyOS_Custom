'use client';

import {
  type SandboxProviderName,
  type SandboxProviderTransitionView,
  getProject,
  getWorkspaceSandboxProviderTransition,
  updateWorkspaceSandboxProvider,
} from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { useTranslations } from '../../../i18n';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { formatSandboxProvider, sortSandboxProviders } from '../../../internal/lib/sandbox-providers';
import { useProjectCans } from '../../../internal/lib/use-project-can';
import { Alert as BannerAlert, AlertDescription as BannerAlertDescription } from '../../../primitives/alert';
import Loading from '../../../primitives/loading';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../../primitives/select';
import { SettingsRow, SettingsRowGroup } from '../../../primitives/settings-row';
import { SettingsSubsectionHeader } from '../../../primitives/settings-subsection-header';
import { Skeleton } from '../../../primitives/skeleton';
import { StatusBadge } from '../../../primitives/status';
import { errorToast, infoToast, successToast } from '../../../primitives/toast';

export const SANDBOX_PROVIDER_AUTO = '__auto__';

const PROVIDER_WRITE_ACTIONS = [PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE] as const;
const TERMINAL_TRANSITION_STATUSES = new Set(['activated', 'failed', 'superseded', 'cancelled']);
const RETIRED_PROVIDERS = new Set<string>(['daytona']);

/** True while a durable sandbox-provider switch transition is actively preparing or verifying. */
export function isTransitionInProgress(status: string | null | undefined): boolean {
  return Boolean(status && !TERMINAL_TRANSITION_STATUSES.has(status));
}

/**
 * Normalize the selectable sandbox provider list: drop retired providers,
 * deduplicate, keep the current pin if set, and rank Platinum first.
 */
export function resolveSelectableProviders(
  available: readonly SandboxProviderName[] | null | undefined,
  currentPin?: SandboxProviderName | null,
): SandboxProviderName[] {
  const seen = new Set<SandboxProviderName>();
  for (const item of available ?? []) {
    if (!RETIRED_PROVIDERS.has(item)) seen.add(item);
  }
  if (currentPin && !RETIRED_PROVIDERS.has(currentPin)) {
    seen.add(currentPin);
  }
  if (seen.size === 0) seen.add('platinum');
  return sortSandboxProviders([...seen]);
}

export interface SandboxProviderViewProps {
  currentPin: SandboxProviderName | null;
  availableProviders: readonly SandboxProviderName[];
  activeProvider?: string | null;
  transition?: SandboxProviderTransitionView | null;
  canManage: boolean;
  isPending?: boolean;
  isLoading?: boolean;
  onSelectProvider?: (next: SandboxProviderName | null) => void;
}

/**
 * Presentational view for the workspace sandbox provider switcher on `/admin/sandbox`.
 * Kept pure (no queries/mutations) so it renders directly under `renderToStaticMarkup`.
 */
export function SandboxProviderView({
  currentPin,
  availableProviders,
  activeProvider,
  transition = null,
  canManage,
  isPending = false,
  isLoading = false,
  onSelectProvider,
}: SandboxProviderViewProps) {
  const t = useTranslations('settings.sandbox.provider');
  const selectable = resolveSelectableProviders(availableProviders, currentPin);
  const inProgress = isTransitionInProgress(transition?.status);
  const failed = transition?.status === 'failed';
  const effectiveActive = currentPin ?? activeProvider ?? selectable[0] ?? 'platinum';
  const effectiveLabel = formatSandboxProvider(effectiveActive);
  const targetLabel = transition?.target_provider
    ? formatSandboxProvider(transition.target_provider)
    : null;
  const canSwitch = canManage && selectable.length > 1 && !inProgress && !isPending;

  const description = inProgress && targetLabel
    ? t('preparingDescription', { target: targetLabel, active: effectiveLabel })
    : selectable.length <= 1
      ? t('singleProviderDescription', { provider: effectiveLabel })
      : currentPin
        ? t('pinnedDescription', { provider: effectiveLabel })
        : t('automaticDescription', { provider: effectiveLabel });

  const selectValue = currentPin ?? SANDBOX_PROVIDER_AUTO;

  return (
    <section className="space-y-3" aria-label={t('title')}>
      <SettingsSubsectionHeader title={t('title')} />
      <SettingsRowGroup>
        <SettingsRow label={t('activeLabel')} description={description}>
          {isLoading ? (
            <Skeleton className="h-8 w-52 rounded-md" />
          ) : canManage ? (
            <div className="flex flex-wrap items-center justify-end gap-2">
              {inProgress ? (
                <StatusBadge tone="warning">
                  <Loading variant="spokes" className="size-3 shrink-0" />
                  {t('statusPreparing')}
                </StatusBadge>
              ) : failed ? (
                <StatusBadge tone="destructive">{t('statusFailed')}</StatusBadge>
              ) : null}
              <Select
                value={selectValue}
                disabled={!canSwitch}
                onValueChange={(value) => {
                  const next =
                    value === SANDBOX_PROVIDER_AUTO ? null : (value as SandboxProviderName);
                  if (next === currentPin) return;
                  onSelectProvider?.(next);
                }}
              >
                <SelectTrigger aria-label={t('activeLabel')} className="w-52">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={SANDBOX_PROVIDER_AUTO}>
                    {t('automaticOption', { provider: formatSandboxProvider(activeProvider ?? selectable[0] ?? 'platinum') })}
                  </SelectItem>
                  {selectable.map((provider) => (
                    <SelectItem key={provider} value={provider}>
                      {formatSandboxProvider(provider)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (
            <div className="flex items-center justify-end gap-2">
              {inProgress ? (
                <StatusBadge tone="warning">{t('statusPreparing')}</StatusBadge>
              ) : null}
              <span className="text-foreground text-sm">{effectiveLabel}</span>
            </div>
          )}
        </SettingsRow>
      </SettingsRowGroup>

      {failed && targetLabel ? (
        <BannerAlert variant="warning">
          <BannerAlertDescription>
            {t('failedNotice', { target: targetLabel, active: effectiveLabel })}
          </BannerAlertDescription>
        </BannerAlert>
      ) : null}
    </section>
  );
}

export function SandboxProviderSection({ projectId }: { projectId: string }) {
  const t = useTranslations('settings.sandbox.provider');
  const queryClient = useQueryClient();
  const caps = useProjectCans(projectId, PROVIDER_WRITE_ACTIONS);
  const canManage = caps[PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE]?.allowed === true;

  const projectQuery = useQuery({
    queryKey: qk.project.summary(projectId),
    queryFn: () => getProject(projectId),
    enabled: Boolean(projectId),
    ...contract('config'),
  });

  const transitionQuery = useQuery({
    queryKey: ['sandbox-provider-transition', projectId],
    queryFn: () => getWorkspaceSandboxProviderTransition(projectId),
    enabled: Boolean(projectId),
    retry: false,
    refetchInterval: (query) =>
      isTransitionInProgress(query.state.data?.latest?.status) ? 3_000 : false,
  });

  const latest = transitionQuery.data?.latest ?? null;
  const prevStatusRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevStatusRef.current;
    const next = latest?.status ?? null;
    prevStatusRef.current = next;
    if (isTransitionInProgress(prev) && next && !isTransitionInProgress(next)) {
      void queryClient.invalidateQueries({ queryKey: qk.project.summary(projectId) });
      void queryClient.invalidateQueries({ queryKey: qk.project.detail(projectId) });
      void queryClient.invalidateQueries({ queryKey: qk.project.snapshots(projectId) });
      if (next === 'activated' && latest?.target_provider) {
        successToast(t('switchedToast', { provider: formatSandboxProvider(latest.target_provider) }));
      } else if (next === 'failed' && latest?.target_provider) {
        errorToast(t('switchFailedToast', { provider: formatSandboxProvider(latest.target_provider) }));
      }
    }
  }, [latest?.status, latest?.target_provider, projectId, queryClient, t]);

  const switchMutation = useMutation({
    mutationFn: (provider: SandboxProviderName | null) =>
      updateWorkspaceSandboxProvider(projectId, provider),
    onSuccess: (result, requested) => {
      void queryClient.invalidateQueries({ queryKey: ['sandbox-provider-transition', projectId] });
      if (result.kind === 'project') {
        void queryClient.invalidateQueries({ queryKey: qk.project.summary(projectId) });
        void queryClient.invalidateQueries({ queryKey: qk.project.detail(projectId) });
        void queryClient.invalidateQueries({ queryKey: qk.project.snapshots(projectId) });
        const label = requested
          ? formatSandboxProvider(requested)
          : t('automaticLabel');
        successToast(t('switchedToast', { provider: label }));
      } else {
        const target = result.target_provider
          ? formatSandboxProvider(result.target_provider)
          : requested
            ? formatSandboxProvider(requested)
            : t('automaticLabel');
        infoToast(t('preparingToast', { provider: target }));
      }
    },
    onError: (err: Error) => {
      errorToast(err.message || t('switchErrorFallback'));
    },
  });

  const project = projectQuery.data;
  const currentPin = project?.default_sandbox_provider ?? null;
  const availableProviders = project?.available_sandbox_providers ?? [];
  const activeProvider = transitionQuery.data?.active_provider ?? currentPin ?? availableProviders[0] ?? 'platinum';

  return (
    <SandboxProviderView
      currentPin={currentPin}
      availableProviders={availableProviders}
      activeProvider={activeProvider}
      transition={latest}
      canManage={canManage}
      isPending={switchMutation.isPending}
      isLoading={projectQuery.isLoading}
      onSelectProvider={(next) => switchMutation.mutate(next)}
    />
  );
}
