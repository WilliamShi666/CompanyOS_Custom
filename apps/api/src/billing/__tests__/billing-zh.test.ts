import { afterEach, describe, expect, test } from 'bun:test';
import { renderContractEndedNotice, renderContractEndingNotice } from '../services/access-notices';
import { buildLocalAccountState } from '../services/account-state';
import { formatTierCreditsDisplayName } from '../routes/credits';

const ORIGINAL_DEFAULT_LOCALE = process.env.KORTIX_DEFAULT_LOCALE;

afterEach(() => {
  if (ORIGINAL_DEFAULT_LOCALE === undefined) delete process.env.KORTIX_DEFAULT_LOCALE;
  else process.env.KORTIX_DEFAULT_LOCALE = ORIGINAL_DEFAULT_LOCALE;
});

describe('billing zh localization', () => {
  test('formatTierCreditsDisplayName uses 积分 in zh and credits in en', () => {
    expect(formatTierCreditsDisplayName(2000, 'zh')).toBe('2,000 积分');
    expect(formatTierCreditsDisplayName(2000, 'en')).toBe('2,000 credits');
    expect(formatTierCreditsDisplayName(2000)).toBe('2,000 credits');
  });

  test('access-notices renders zh-CN date and Chinese notice copy when locale=zh', () => {
    const ending = renderContractEndingNotice({
      accountName: '测试工作区',
      endsAt: '2026-12-31T00:00:00.000Z',
      left: 7,
      locale: 'zh',
    });
    expect(ending.subject).toContain('测试工作区');
    expect(ending.subject).toContain('7');
    expect(ending.title).toContain('2026年12月31日');
    expect(ending.paragraphs.join(' ')).toContain('积分');

    const ended = renderContractEndedNotice({
      accountName: '测试工作区',
      graceEnds: '2027-01-14T00:00:00.000Z',
      locale: 'zh',
    });
    expect(ended.subject).toContain('到期');
    expect(ended.paragraphs.join(' ')).toContain('2027年1月14日');
  });

  test('buildLocalAccountState localizes plan label when locale=zh and preserves en default', () => {
    delete process.env.KORTIX_DEFAULT_LOCALE;
    const en = buildLocalAccountState();
    expect(en.plan?.label).toBe('Free');
    expect(en.tier.display_name).toBe('Free');

    const zh = buildLocalAccountState({ locale: 'zh' });
    expect(zh.plan?.label).toBe('免费版');
    expect(zh.tier.display_name).toBe('免费版');
  });
});
