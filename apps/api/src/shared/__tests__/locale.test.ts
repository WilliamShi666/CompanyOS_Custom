import { afterEach, describe, expect, test } from 'bun:test';
import { normalizeLocale, resolveDefaultLocale, resolveUserLocale } from '../locale';

const ORIGINAL_DEFAULT_LOCALE = process.env.KORTIX_DEFAULT_LOCALE;

afterEach(() => {
  if (ORIGINAL_DEFAULT_LOCALE === undefined) delete process.env.KORTIX_DEFAULT_LOCALE;
  else process.env.KORTIX_DEFAULT_LOCALE = ORIGINAL_DEFAULT_LOCALE;
});

describe('normalizeLocale', () => {
  test('normalizes Chinese locale variants to zh', () => {
    for (const raw of ['zh', 'ZH', 'zh-CN', 'zh_CN', 'zh-Hans', 'zh_Hans', 'zh-Hans-CN', 'zh-TW', 'zh-Hant']) {
      expect(normalizeLocale(raw)).toBe('zh');
    }
  });

  test('normalizes English locale variants to en', () => {
    for (const raw of ['en', 'EN', 'en-US', 'en_GB', 'en-AU']) {
      expect(normalizeLocale(raw)).toBe('en');
    }
  });

  test('returns null for empty, non-string, or unsupported values', () => {
    for (const raw of [undefined, null, '', '   ', 42, 'invalid', 'xx-YY', 'fr']) {
      expect(normalizeLocale(raw)).toBeNull();
    }
  });
});

describe('resolveDefaultLocale', () => {
  test('defaults to en when KORTIX_DEFAULT_LOCALE is unset or invalid', () => {
    delete process.env.KORTIX_DEFAULT_LOCALE;
    expect(resolveDefaultLocale()).toBe('en');

    process.env.KORTIX_DEFAULT_LOCALE = 'bogus';
    expect(resolveDefaultLocale()).toBe('en');
  });

  test('resolves KORTIX_DEFAULT_LOCALE=zh and regional variants', () => {
    process.env.KORTIX_DEFAULT_LOCALE = 'zh';
    expect(resolveDefaultLocale()).toBe('zh');

    process.env.KORTIX_DEFAULT_LOCALE = 'zh-CN';
    expect(resolveDefaultLocale()).toBe('zh');
  });
});

describe('resolveUserLocale (3-tier precedence)', () => {
  test('tier 1: explicitLocale > userLocale > inviterLocale', () => {
    process.env.KORTIX_DEFAULT_LOCALE = 'zh';
    expect(resolveUserLocale({ explicitLocale: 'en-US', userLocale: 'zh', inviterLocale: 'zh' })).toBe('en');
    expect(resolveUserLocale({ explicitLocale: undefined, userLocale: 'zh-CN', inviterLocale: 'en' })).toBe('zh');
    expect(resolveUserLocale({ explicitLocale: null, userLocale: '', inviterLocale: 'zh_Hans' })).toBe('zh');
  });

  test('tier 2: falls back to KORTIX_DEFAULT_LOCALE when tier 1 is absent or invalid', () => {
    process.env.KORTIX_DEFAULT_LOCALE = 'zh-CN';
    expect(resolveUserLocale()).toBe('zh');
    expect(resolveUserLocale({ explicitLocale: null, userLocale: 'invalid', inviterLocale: undefined })).toBe('zh');
  });

  test('tier 3: falls back to en when both tier 1 and tier 2 are absent or invalid', () => {
    delete process.env.KORTIX_DEFAULT_LOCALE;
    expect(resolveUserLocale()).toBe('en');
    process.env.KORTIX_DEFAULT_LOCALE = 'invalid';
    expect(resolveUserLocale({ explicitLocale: 'unknown' })).toBe('en');
  });
});
