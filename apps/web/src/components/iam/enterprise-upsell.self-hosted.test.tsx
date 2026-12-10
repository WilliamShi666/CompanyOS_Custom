import { describe, expect, mock, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

let billingEnabled = false;
let canManage = true;

mock.module('@/lib/config', () => ({
  isBillingEnabled: () => billingEnabled,
}));
mock.module('@kortix/ui/internal/billing/index', () => ({
  useAccountState: () => ({ data: { can_manage_billing: canManage } }),
}));
mock.module('@/features/billing/use-enterprise-sales', () => ({
  useEnterpriseDemo: () => ({ set: () => {}, isPending: false }),
  useTalkToSales: () => ({ talk: () => {}, isPending: false }),
}));

const { EnterpriseUpsell } = await import('./enterprise-upsell');

describe('EnterpriseUpsell self-hosted copy (Gap #7)', () => {
  test('omits Talk to sales and explains self-hosted license vs demo when billing is disabled', () => {
    billingEnabled = false;
    canManage = true;
    const html = renderToStaticMarkup(
      createElement(EnterpriseUpsell, { feature: 'roles', accountId: 'acct-1' }),
    );
    expect(html).toContain('ENTERPRISE_LICENSE_AVAILABLE=true');
    expect(html).toContain('Turn on Enterprise demo');
    expect(html).not.toContain('Talk to sales');
    expect(html).not.toContain('Sales then contacts you');
  });

  test('keeps Talk to sales and cloud copy when billing is enabled', () => {
    billingEnabled = true;
    canManage = true;
    const html = renderToStaticMarkup(
      createElement(EnterpriseUpsell, { feature: 'roles', accountId: 'acct-1' }),
    );
    expect(html).toContain('Talk to sales');
    expect(html).toContain('Sales then contacts you');
    expect(html).toContain('Turn on Enterprise demo');
  });
});
