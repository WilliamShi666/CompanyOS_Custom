import { describe, expect, test } from 'bun:test';

// Boot config in pure domestic mode (no PLATINUM_API_KEY) before importing config.
process.env.ALLOWED_SANDBOX_PROVIDERS = 'cn-e2b';
process.env.PLATINUM_API_KEY = '';
process.env.PLATINUM_API_URL = '';
process.env.KORTIX_URL ??= 'https://api.example.com';
process.env.FRONTEND_URL ??= 'https://app.example.com';
process.env.DATABASE_URL ??= 'postgres://postgres:postgres@127.0.0.1:54322/postgres';

const { config } = await import('../../config');
const { storageFeeds } = await import('../../billing/services/storage-shared');

describe('Phase 0 domestic cn-e2b non-Platinum boot isolation', () => {
  test('boots cleanly with ALLOWED_SANDBOX_PROVIDERS=cn-e2b and empty PLATINUM_API_KEY', () => {
    expect(config.getDefaultProvider()).toBe('cn-e2b');
    expect(config.isPlatinumEnabled()).toBe(false);
    expect(config.isProviderEnabled('platinum')).toBe(false);
    expect(config.isProviderEnabled('cn-e2b')).toBe(false);
  });

  test('storageFeeds() returns empty list when Platinum is disabled', () => {
    expect(storageFeeds()).toEqual([]);
  });
});
