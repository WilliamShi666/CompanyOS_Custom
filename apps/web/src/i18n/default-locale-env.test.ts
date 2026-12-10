import { afterEach, describe, expect, test } from 'bun:test';

import { defaultLocale, getDefaultLocale, locales, resolveDefaultLocale } from './catalog.mjs';
import { getExplicitLocale } from './locale';
import { buildExplicitLocaleUrl, stripLocalePrefix } from './routing';

const ORIGINAL_NEXT = process.env.NEXT_PUBLIC_DEFAULT_LOCALE;
const ORIGINAL_KORTIX = process.env.KORTIX_PUBLIC_DEFAULT_LOCALE;

afterEach(() => {
  if (ORIGINAL_NEXT === undefined) delete process.env.NEXT_PUBLIC_DEFAULT_LOCALE;
  else process.env.NEXT_PUBLIC_DEFAULT_LOCALE = ORIGINAL_NEXT;
  if (ORIGINAL_KORTIX === undefined) delete process.env.KORTIX_PUBLIC_DEFAULT_LOCALE;
  else process.env.KORTIX_PUBLIC_DEFAULT_LOCALE = ORIGINAL_KORTIX;
});

describe('NEXT_PUBLIC_DEFAULT_LOCALE resolution', () => {
  test('defaults to en when unset or invalid', () => {
    delete process.env.NEXT_PUBLIC_DEFAULT_LOCALE;
    delete process.env.KORTIX_PUBLIC_DEFAULT_LOCALE;

    expect(defaultLocale).toBe('en');
    expect(getDefaultLocale()).toBe('en');
    expect(resolveDefaultLocale(undefined)).toBe('en');
    expect(resolveDefaultLocale('')).toBe('en');
    expect(resolveDefaultLocale('xx')).toBe('en');
  });

  test('resolves NEXT_PUBLIC_DEFAULT_LOCALE=zh and regional variants', () => {
    process.env.NEXT_PUBLIC_DEFAULT_LOCALE = 'zh';
    expect(getDefaultLocale()).toBe('zh');
    expect(getExplicitLocale(null)).toBe('zh');
    expect(getExplicitLocale({ user_metadata: { locale: 'en' } })).toBe('en');

    expect(resolveDefaultLocale('zh-CN')).toBe('zh');
    expect(resolveDefaultLocale('zh_Hans')).toBe('zh');
  });

  test('accepts every supported locale and lets KORTIX_PUBLIC_DEFAULT_LOCALE override', () => {
    for (const loc of locales) {
      expect(resolveDefaultLocale(loc)).toBe(loc);
    }
    process.env.NEXT_PUBLIC_DEFAULT_LOCALE = 'en';
    process.env.KORTIX_PUBLIC_DEFAULT_LOCALE = 'zh';
    expect(getDefaultLocale()).toBe('zh');
  });
});

describe('Scheme A explicit locale URL helpers', () => {
  test('strips explicit locale prefixes cleanly', () => {
    expect(stripLocalePrefix('/zh/auth')).toBe('/auth');
    expect(stripLocalePrefix('/en/pricing')).toBe('/pricing');
    expect(stripLocalePrefix('/zh')).toBe('/');
    expect(stripLocalePrefix('/auth')).toBe('/auth');
    expect(stripLocalePrefix('/')).toBe('/');
  });

  test('builds explicit URLs for both en and zh deployment defaults', () => {
    expect(buildExplicitLocaleUrl('/auth', 'zh', '?returnUrl=%2Fworkspaces', 'en')).toBe(
      '/zh/auth?returnUrl=%2Fworkspaces',
    );
    expect(buildExplicitLocaleUrl('/zh/auth', 'en', '?returnUrl=%2Fworkspaces', 'en')).toBe(
      '/auth?returnUrl=%2Fworkspaces',
    );
    expect(buildExplicitLocaleUrl('/auth', 'en', '', 'zh')).toBe('/en/auth');
    expect(buildExplicitLocaleUrl('/en/auth', 'zh', '', 'zh')).toBe('/auth');
    expect(buildExplicitLocaleUrl('/', 'zh', '', 'en')).toBe('/zh');
    expect(buildExplicitLocaleUrl('/zh', 'en', '', 'en')).toBe('/');
  });
});
