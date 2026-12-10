import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  SelfHostedPlanView,
  resolveSelfHostedEnterpriseMode,
  shouldRenderSelfHostedPlan,
} from './self-hosted-plan-section';

describe('self-hosted /admin/plan section (Gap #7)', () => {
  test('shouldRenderSelfHostedPlan keeps /admin/plan on screen for authorized self-hosted members only', () => {
    expect(
      shouldRenderSelfHostedPlan({
        requested: 'plan',
        billingEnabled: false,
        isAccountMember: true,
        canReadBilling: true,
        canWriteBilling: true,
      }),
    ).toBe(true);

    expect(
      shouldRenderSelfHostedPlan({
        requested: 'plan',
        billingEnabled: false,
        isAccountMember: true,
        canReadBilling: true,
        canWriteBilling: false,
      }),
    ).toBe(true);

    expect(
      shouldRenderSelfHostedPlan({
        requested: 'plan',
        billingEnabled: true,
        isAccountMember: true,
        canReadBilling: true,
        canWriteBilling: true,
      }),
    ).toBe(false);

    expect(
      shouldRenderSelfHostedPlan({
        requested: 'plan',
        billingEnabled: false,
        isAccountMember: true,
        canReadBilling: false,
        canWriteBilling: false,
      }),
    ).toBe(false);

    expect(
      shouldRenderSelfHostedPlan({
        requested: 'general',
        billingEnabled: false,
        isAccountMember: true,
        canReadBilling: true,
        canWriteBilling: true,
      }),
    ).toBe(false);
  });

  test('resolveSelfHostedEnterpriseMode prioritizes instance license > licensed > demo > off', () => {
    expect(
      resolveSelfHostedEnterpriseMode({ enterpriseLicenseAvailable: true, enterpriseState: 'off' }),
    ).toBe('instance_licensed');
    expect(
      resolveSelfHostedEnterpriseMode({ enterpriseLicenseAvailable: false, enterpriseState: 'licensed' }),
    ).toBe('licensed');
    expect(
      resolveSelfHostedEnterpriseMode({ enterpriseLicenseAvailable: false, enterpriseState: 'demo' }),
    ).toBe('demo');
    expect(
      resolveSelfHostedEnterpriseMode({ enterpriseLicenseAvailable: false, enterpriseState: 'off' }),
    ).toBe('off');
  });

  test('renders clear self-hosted deployment and Enterprise demo controls', () => {
    const offHtml = renderToStaticMarkup(
      <SelfHostedPlanView
        projectId="ws-1"
        mode="off"
        canManageBilling
        onToggleDemo={() => {}}
      />,
    );
    expect(offHtml).toContain('Self-hosted');
    expect(offHtml).toContain('ENTERPRISE_LICENSE_AVAILABLE=true');
    expect(offHtml).toContain('Turn on Enterprise demo');
    expect(offHtml).toContain('/workspaces/ws-1/admin/usage');

    const demoHtml = renderToStaticMarkup(
      <SelfHostedPlanView
        projectId="ws-1"
        mode="demo"
        canManageBilling
        onToggleDemo={() => {}}
      />,
    );
    expect(demoHtml).toContain('Turn off demo');

    const licensedHtml = renderToStaticMarkup(
      <SelfHostedPlanView
        projectId="ws-1"
        mode="instance_licensed"
        canManageBilling
        onToggleDemo={() => {}}
      />,
    );
    expect(licensedHtml).toContain('Licensed');
    expect(licensedHtml).not.toContain('Turn on Enterprise demo');
  });
});
