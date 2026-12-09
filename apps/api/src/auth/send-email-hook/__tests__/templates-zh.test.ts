import { afterEach, describe, expect, test } from 'bun:test';
import { parseSendEmailHookPayload } from '../payload';
import { renderAuthEmail, type AuthEmailActionType } from '../templates';

const ORIGINAL_DEFAULT_LOCALE = process.env.KORTIX_DEFAULT_LOCALE;

afterEach(() => {
  if (ORIGINAL_DEFAULT_LOCALE === undefined) delete process.env.KORTIX_DEFAULT_LOCALE;
  else process.env.KORTIX_DEFAULT_LOCALE = ORIGINAL_DEFAULT_LOCALE;
});

const LINK_ACTION_TYPES: Exclude<AuthEmailActionType, 'reauthentication'>[] = [
  'signup',
  'invite',
  'magiclink',
  'recovery',
  'email_change',
  'email_change_current',
  'email_change_new',
];

const ALL_ACTION_TYPES: AuthEmailActionType[] = [...LINK_ACTION_TYPES, 'reauthentication'];

describe('renderAuthEmail zh localization', () => {
  test.each(ALL_ACTION_TYPES)('%s renders idiomatic Simplified Chinese when locale=zh', (actionType) => {
    const actionUrl = 'https://auth.example.test/auth/email-link?token_hash=abc&type=' + actionType;
    const token = '654321';
    const email = renderAuthEmail({ actionType, actionUrl, token, locale: 'zh-CN' });

    expect(/[\u4e00-\u9fff]/.test(email.subject)).toBe(true);
    expect(/[\u4e00-\u9fff]/.test(email.html)).toBe(true);
    expect(/[\u4e00-\u9fff]/.test(email.text)).toBe(true);
    expect(email.html).toContain('Kortix');
    expect(email.text).toContain('Kortix');

    if (actionType !== 'reauthentication') {
      expect(email.html).toContain(actionUrl.replace(/&/g, '&amp;'));
      expect(email.text).toContain(actionUrl);
    }

    if (actionType === 'signup' || actionType === 'magiclink' || actionType === 'reauthentication') {
      expect(email.html).toContain(token);
      expect(email.text).toContain(token);
    }
  });

  test('defaults to en when locale and KORTIX_DEFAULT_LOCALE are unset, and respects KORTIX_DEFAULT_LOCALE=zh', () => {
    delete process.env.KORTIX_DEFAULT_LOCALE;
    const en = renderAuthEmail({ actionType: 'magiclink', actionUrl: 'https://auth.example.test/verify', token: '123456' });
    expect(en.subject).toBe('Your Kortix sign-in link');

    process.env.KORTIX_DEFAULT_LOCALE = 'zh';
    const zh = renderAuthEmail({ actionType: 'magiclink', actionUrl: 'https://auth.example.test/verify', token: '123456' });
    expect(zh.subject).toBe('你的 Kortix 登录链接');
    expect(zh.text).toContain('123456');
    expect(zh.text).toContain('https://auth.example.test/verify');
  });

  test('parseSendEmailHookPayload extracts user_metadata.locale', () => {
    const parsed = parseSendEmailHookPayload(
      {
        user: {
          email: 'user@example.test',
          user_metadata: { locale: 'zh-CN' },
        },
        email_data: {
          token: '123456',
          token_hash: 'hash-abc',
          email_action_type: 'signup',
        },
      },
      'https://app.example.com',
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.email.locale).toBe('zh');
  });
});
