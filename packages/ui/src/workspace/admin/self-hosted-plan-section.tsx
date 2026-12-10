'use client';

import { useSetEnterpriseDemo } from '@kortix/sdk/react';

import { projectAdminHref } from '../../customize/project-settings/project-admin-sections';
import { useTranslations } from '../../i18n';
import { useAccountState } from '../../internal/billing/index';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { SettingsRow, SettingsRowGroup } from '../../primitives/settings-row';
import { SETTINGS_PAGE_COLUMN_CLASS, SettingsPageHeader } from '../../primitives/settings-section-header';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, successToast } from '../../primitives/toast';
import { UiLink as Link } from '../../providers/ui-provider';

export type SelfHostedEnterpriseMode = 'instance_licensed' | 'licensed' | 'demo' | 'off';

/** Decide whether `/admin/plan` should render the self-hosted plan/license screen instead of redirecting. */
export function shouldRenderSelfHostedPlan({
  requested,
  billingEnabled,
  isAccountMember,
  canReadBilling,
  canWriteBilling,
}: {
  requested: string | null | undefined;
  billingEnabled: boolean;
  isAccountMember: boolean;
  canReadBilling: boolean | undefined;
  canWriteBilling: boolean | undefined;
}): boolean {
  return (
    requested === 'plan' &&
    !billingEnabled &&
    isAccountMember &&
    (canWriteBilling === true || canReadBilling === true)
  );
}

/** Resolve the effective Enterprise license state shown on the self-hosted Plan & license view. */
export function resolveSelfHostedEnterpriseMode({
  enterpriseLicenseAvailable,
  enterpriseState,
}: {
  enterpriseLicenseAvailable?: boolean | null;
  enterpriseState?: 'off' | 'demo' | 'licensed' | null;
}): SelfHostedEnterpriseMode {
  if (enterpriseLicenseAvailable === true) return 'instance_licensed';
  if (enterpriseState === 'licensed') return 'licensed';
  if (enterpriseState === 'demo') return 'demo';
  return 'off';
}

export interface SelfHostedPlanViewProps {
  projectId: string;
  mode: SelfHostedEnterpriseMode;
  canManageBilling: boolean;
  isLoading?: boolean;
  isPending?: boolean;
  onToggleDemo?: (enabled: boolean) => void;
}

/**
 * Presentational view for `/workspaces/[id]/admin/plan` on self-hosted instances
 * where SaaS billing (`KORTIX_BILLING_INTERNAL_ENABLED`) is disabled.
 */
export function SelfHostedPlanView({
  projectId,
  mode,
  canManageBilling,
  isLoading = false,
  isPending = false,
  onToggleDemo,
}: SelfHostedPlanViewProps) {
  const t = useTranslations('workspaces.settings.selfHostedPlan');

  const enterpriseDescription =
    mode === 'instance_licensed'
      ? t('enterpriseInstanceLicensed')
      : mode === 'licensed'
        ? t('enterpriseLicensed')
        : mode === 'demo'
          ? t('enterpriseDemo')
          : t('enterpriseStandard');

  const enterpriseBadge =
    mode === 'instance_licensed' || mode === 'licensed'
      ? { variant: 'success' as const, label: t('badgeLicensed') }
      : mode === 'demo'
        ? { variant: 'info' as const, label: t('badgeDemo') }
        : { variant: 'muted' as const, label: t('badgeStandard') };

  return (
    <div className={SETTINGS_PAGE_COLUMN_CLASS}>
      <div className="mx-auto flex w-full max-w-2xl flex-col space-y-8">
        <SettingsPageHeader title={t('title')} description={t('description')} />

        <SettingsRowGroup>
          <SettingsRow label={t('deploymentLabel')} description={t('deploymentDescription')}>
            <Badge variant="secondary">{t('deploymentBadge')}</Badge>
          </SettingsRow>

          <SettingsRow label={t('enterpriseLabel')} description={enterpriseDescription}>
            {isLoading ? (
              <Skeleton className="h-7 w-28 rounded-md" />
            ) : (
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Badge variant={enterpriseBadge.variant}>{enterpriseBadge.label}</Badge>
                {canManageBilling && mode === 'off' && onToggleDemo ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={isPending}
                    onClick={() => onToggleDemo(true)}
                  >
                    {isPending ? <Loading /> : null}
                    {t('turnOnDemo')}
                  </Button>
                ) : null}
                {canManageBilling && mode === 'demo' && onToggleDemo ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={isPending}
                    onClick={() => onToggleDemo(false)}
                  >
                    {isPending ? <Loading /> : null}
                    {t('turnOffDemo')}
                  </Button>
                ) : null}
              </div>
            )}
          </SettingsRow>

          <SettingsRow label={t('usageLabel')} description={t('usageDescription')}>
            <Button asChild size="sm" variant="outline">
              <Link href={projectAdminHref(projectId, 'usage')}>{t('openUsage')}</Link>
            </Button>
          </SettingsRow>
        </SettingsRowGroup>
      </div>
    </div>
  );
}

export function SelfHostedPlanSection({
  projectId,
  accountId,
  canManageBilling,
}: {
  projectId: string;
  accountId: string;
  canManageBilling: boolean;
}) {
  const t = useTranslations('workspaces.settings.selfHostedPlan');
  const accountStateQuery = useAccountState({ accountId, enabled: Boolean(accountId) });
  const setDemo = useSetEnterpriseDemo();
  const mode = resolveSelfHostedEnterpriseMode({
    enterpriseLicenseAvailable: accountStateQuery.data?.enterprise_license_available,
    enterpriseState: accountStateQuery.data?.enterprise?.state,
  });

  return (
    <SelfHostedPlanView
      projectId={projectId}
      mode={mode}
      canManageBilling={canManageBilling}
      isLoading={accountStateQuery.isLoading}
      isPending={setDemo.isPending}
      onToggleDemo={(enabled) => {
        setDemo.mutate(
          { accountId, enabled },
          {
            onSuccess: () => successToast(enabled ? t('demoOnToast') : t('demoOffToast')),
            onError: (err) => errorToast(t('demoFailed'), { description: err.message }),
          },
        );
      }}
    />
  );
}
