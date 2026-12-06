import { afterEach, describe, expect, test } from 'bun:test';

import { isKortixAppUrl } from './kortix-app-url';

const savedPublicDomain = process.env.NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN;
const savedApiDomain = process.env.KORTIX_APPS_BASE_DOMAIN;

afterEach(() => {
  if (savedPublicDomain === undefined) delete process.env.NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN;
  else process.env.NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN = savedPublicDomain;
  if (savedApiDomain === undefined) delete process.env.KORTIX_APPS_BASE_DOMAIN;
  else process.env.KORTIX_APPS_BASE_DOMAIN = savedApiDomain;
});

describe('isKortixAppUrl', () => {
  test('keeps every Kortix Apps environment on its direct origin', () => {
    expect(isKortixAppUrl('https://dev-store-aaaaaaaaaaaaaaaa.apps.kortix.com/')).toBe(true);
    expect(isKortixAppUrl('https://staging-demo-bbbbbbbbbbbbbbbb.apps.kortix.com/path?q=1')).toBe(
      true,
    );
    expect(isKortixAppUrl('http://aaaaaaaaaaaaaaaa.apps.localhost:8008/')).toBe(true);
  });

  test('supports custom NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN and explicit baseDomain', () => {
    process.env.NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN = 'apps.example.cn';
    expect(isKortixAppUrl('https://apps.example.cn/')).toBe(true);
    expect(isKortixAppUrl('https://my-app-1234.apps.example.cn/dashboard')).toBe(true);
    expect(isKortixAppUrl('https://evilapps.example.cn/')).toBe(false);
    expect(isKortixAppUrl('https://apps.example.cn.evil.test/')).toBe(false);

    delete process.env.NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN;
    expect(isKortixAppUrl('https://sub.apps.custom.cn/', 'https://apps.custom.cn/')).toBe(true);
    expect(isKortixAppUrl('https://evilapps.custom.cn/', 'apps.custom.cn')).toBe(false);
  });

  test('does not bypass the sandbox web proxy for unrelated websites', () => {
    expect(isKortixAppUrl('https://example.com/apps.kortix.com')).toBe(false);
    expect(isKortixAppUrl('https://apps.kortix.com.evil.test/')).toBe(false);
    expect(isKortixAppUrl('javascript:alert(1)')).toBe(false);
  });
});
