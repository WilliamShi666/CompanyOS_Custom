import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import en from '../../../../../../apps/web/translations/en.json';
import { IntlTestProvider } from '../../../test-utils/intl';
import { SourceTrustBadge, sourceTrustLabel } from './source-trust-badge';

describe('SourceTrustBadge', () => {
  test('renders English labels by default and zh labels in zh locale', () => {
    expect(sourceTrustLabel('official_direct', 'en')).toBe('Official Direct');
    expect(sourceTrustLabel('managed_plaza', 'en')).toBe('Managed Plaza');
    expect(sourceTrustLabel('builtin_adapter', 'en')).toBe('Built-in Adapter');
    expect(sourceTrustLabel('official_direct', 'zh-CN')).toBe('官方直连');
    expect(sourceTrustLabel('managed_plaza', 'zh')).toBe('第三方广场托管');
    expect(sourceTrustLabel('builtin_adapter', 'zh')).toBe('内置适配');

    const enHtml = renderToStaticMarkup(
      <IntlTestProvider locale="en" messages={en}>
        <SourceTrustBadge sourceTrust="managed_plaza" />
      </IntlTestProvider>,
    );
    expect(enHtml).toContain('Managed Plaza');

    const zhHtml = renderToStaticMarkup(
      <IntlTestProvider locale="zh" messages={en}>
        <SourceTrustBadge sourceTrust="official_direct" />
      </IntlTestProvider>,
    );
    expect(zhHtml).toContain('官方直连');
  });

  test('renders nothing when sourceTrust is absent', () => {
    const html = renderToStaticMarkup(
      <IntlTestProvider locale="en" messages={en}>
        <SourceTrustBadge />
      </IntlTestProvider>,
    );
    expect(html).toBe('');
  });
});
