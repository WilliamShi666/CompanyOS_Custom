import { afterEach, describe, expect, test } from 'bun:test';
import { suggestAccountName } from '../core/account-name';
import { renderAccountInviteEmail, renderProjectAccessRequestEmail, renderProjectAddedEmail } from '../email';

const ORIGINAL_DEFAULT_LOCALE = process.env.KORTIX_DEFAULT_LOCALE;

afterEach(() => {
  if (ORIGINAL_DEFAULT_LOCALE === undefined) delete process.env.KORTIX_DEFAULT_LOCALE;
  else process.env.KORTIX_DEFAULT_LOCALE = ORIGINAL_DEFAULT_LOCALE;
});

describe('account invite & workspace emails in zh', () => {
  test('renderAccountInviteEmail renders Simplified Chinese and preserves invite URL & Kortix brand', () => {
    const out = renderAccountInviteEmail({
      email: 'invitee@example.test',
      accountName: '研发团队',
      inviterEmail: 'owner@example.test',
      inviteId: '00000000-0000-4000-8000-000000000001',
      role: 'manager',
      locale: 'zh-CN',
    });

    expect(out.subject).toContain('研发团队');
    expect(out.subject).toContain('Kortix');
    expect(/[\u4e00-\u9fff]/.test(out.subject)).toBe(true);
    expect(out.text).toContain('工作区');
    expect(out.text).toContain('经理');
    expect(out.text).toContain('/invites/00000000-0000-4000-8000-000000000001');
    expect(out.html).toContain('/invites/00000000-0000-4000-8000-000000000001');
    expect(out.html).toContain('研发团队');
  });

  test('renderAccountInviteEmail uses inviterLocale when explicit locale is absent, and honors explicit override', () => {
    const viaInviter = renderAccountInviteEmail({
      email: 'invitee@example.test',
      accountName: 'Acme',
      inviterEmail: 'owner@example.test',
      inviteId: 'inv-1',
      role: 'admin',
      inviterLocale: 'zh_Hans',
    });
    expect(/[\u4e00-\u9fff]/.test(viaInviter.subject)).toBe(true);
    expect(viaInviter.text).toContain('管理员');

    const overridden = renderAccountInviteEmail({
      email: 'invitee@example.test',
      accountName: 'Acme',
      inviterEmail: 'owner@example.test',
      inviteId: 'inv-1',
      role: 'admin',
      locale: 'en',
      inviterLocale: 'zh',
    });
    expect(overridden.subject).toBe('You\'re invited to join "Acme" on Kortix');
  });

  test('renderProjectAddedEmail and renderProjectAccessRequestEmail support zh', () => {
    const added = renderProjectAddedEmail({
      email: 'member@example.test',
      projectId: 'proj-1',
      projectName: '研发空间',
      inviterEmail: null,
      role: 'member',
      locale: 'zh',
    });
    expect(/[\u4e00-\u9fff]/.test(added.subject)).toBe(true);
    expect(added.text).toContain('工作区');
    expect(added.text).toContain('/workspaces/proj-1');

    const req = renderProjectAccessRequestEmail({
      email: 'admin@example.test',
      projectName: null,
      requesterEmail: 'req@example.test',
      reviewUrl: 'https://app.example.test/workspaces/proj-1/customize/members',
      message: '请批准',
      locale: 'zh',
    });
    expect(/[\u4e00-\u9fff]/.test(req.subject)).toBe(true);
    expect(req.text).toContain('工作区设置');
    expect(req.text).toContain('请批准');
  });
});

describe('suggestAccountName in zh', () => {
  test('uses {FirstName}的工作区 and 我的工作区 when locale is zh', () => {
    expect(suggestAccountName({ email: 'ada@example.test', fullName: 'Ada Lovelace', locale: 'zh' })).toBe('Ada的工作区');
    expect(suggestAccountName({ email: 'zhang@example.test', fullName: '张三', locale: 'zh-CN' })).toBe('张三的工作区');
    expect(suggestAccountName({ email: 'anon@example.test', locale: 'zh' })).toBe('我的工作区');
  });

  test('falls back to KORTIX_DEFAULT_LOCALE when locale is omitted and keeps English default', () => {
    delete process.env.KORTIX_DEFAULT_LOCALE;
    expect(suggestAccountName({ email: 'ada@example.test', fullName: 'Ada Lovelace' })).toBe("Ada's workspace");
    expect(suggestAccountName({ email: 'ada@example.test' })).toBe('My workspace');

    process.env.KORTIX_DEFAULT_LOCALE = 'zh';
    expect(suggestAccountName({ email: 'ada@example.test', fullName: 'Ada Lovelace' })).toBe('Ada的工作区');
    expect(suggestAccountName({ email: 'ada@example.test' })).toBe('我的工作区');
  });
});
