import { afterEach, describe, expect, test } from 'bun:test';
import { NOTIFICATION_KINDS } from '@kortix/shared/notification-kinds';
import {
  KIND_LABELS,
  KIND_LABELS_ZH,
  kindLabel,
  renderImmediateNotificationEmail,
  renderNotificationDigestEmail,
  type NotificationEmailItem,
} from '../notification-email';
import { buildPushContent, pushBodyFor } from '../push-payload';

const ORIGINAL_DEFAULT_LOCALE = process.env.KORTIX_DEFAULT_LOCALE;

afterEach(() => {
  if (ORIGINAL_DEFAULT_LOCALE === undefined) delete process.env.KORTIX_DEFAULT_LOCALE;
  else process.env.KORTIX_DEFAULT_LOCALE = ORIGINAL_DEFAULT_LOCALE;
});

const PID = '00000000-0000-4000-8000-000000000001';

describe('notification emails & KIND_LABELS in zh', () => {
  test('KIND_LABELS_ZH covers all 11 notification kinds with canonical glossary terms', () => {
    expect(Object.keys(KIND_LABELS_ZH).sort()).toEqual([...NOTIFICATION_KINDS].sort());
    expect(Object.keys(KIND_LABELS).sort()).toEqual([...NOTIFICATION_KINDS].sort());
    expect(KIND_LABELS_ZH.turn_done).toContain('会话');
    expect(KIND_LABELS_ZH.turn_error).toContain('会话');
    expect(KIND_LABELS_ZH.permission).toContain('审批');
    expect(KIND_LABELS_ZH.automation_failed).toContain('触发器');
    expect(KIND_LABELS_ZH.channel_failed).toContain('渠道');
    expect(kindLabel('turn_done', 'zh-CN')).toBe(KIND_LABELS_ZH.turn_done);
    expect(kindLabel('turn_done', 'en')).toBe(KIND_LABELS.turn_done);
  });

  test('immediate notification emails localize all alert kinds without exclamation marks', () => {
    const items: NotificationEmailItem[] = [
      { kind: 'automation_failed', title: '每日报告', body: '余额不足', url: `/projects/${PID}/admin/triggers?notification=n1` },
      { kind: 'automation_recovered', title: '每日报告', body: '', url: `/projects/${PID}/admin/triggers?notification=n2` },
      { kind: 'channel_failed', title: '飞书渠道', body: '未配置模型', url: `/projects/${PID}/admin/connectors?scope=channels` },
      { kind: 'channel_recovered', title: '飞书渠道', body: '', url: `/projects/${PID}/admin/connectors?scope=channels` },
      { kind: 'capture_device_down', title: 'MacBook', body: '离线', url: '/capture/acc/devices' },
      { kind: 'capture_device_recovered', title: 'MacBook', body: '', url: '/capture/acc/devices' },
    ];

    for (const item of items) {
      const out = renderImmediateNotificationEmail({ ...item, locale: 'zh' });
      expect(out).not.toBeNull();
      expect(/[\u4e00-\u9fff]/.test(out!.subject)).toBe(true);
      expect(`${out!.subject}\n${out!.text}`).not.toContain('!');
      expect(out!.text).toContain('设置 → 通知');
    }
  });

  test('digest email renders zh subject, kind labels, and more count', () => {
    const email = renderNotificationDigestEmail({
      items: [{ kind: 'question', title: '部署确认', body: '是否继续？', url: `/projects/${PID}/sessions/s1` }],
      more: 4,
      locale: 'zh',
    });
    expect(email.subject).toContain('5');
    expect(email.subject).toContain('Kortix');
    expect(/[\u4e00-\u9fff]/.test(email.subject)).toBe(true);
    expect(email.text).toContain(`${KIND_LABELS_ZH.question}: 部署确认`);
    expect(email.text).toContain('4');
  });
});

describe('pushBodyFor & buildPushContent in zh', () => {
  test('renders zh copy for all 11 notification kinds and preserves English default', () => {
    for (const kind of NOTIFICATION_KINDS) {
      const zh = pushBodyFor(kind, '详情文本', 'zh-CN');
      expect(/[\u4e00-\u9fff]/.test(zh)).toBe(true);
    }
    expect(pushBodyFor('turn_done', '', 'zh')).toContain('会话');
    expect(pushBodyFor('permission', '', 'zh')).toContain('审批');
    expect(pushBodyFor('channel_failed', '无可用模型', 'zh')).toContain('无可用模型');
    expect(pushBodyFor('turn_done', '')).toBe('Session complete. Tap to see the result.');

    const built = buildPushContent({
      notificationId: 'n-zh-1',
      kind: 'turn_error',
      title: '构建失败',
      body: '',
      projectId: PID,
      sessionId: 's1',
      triggerSlug: null,
      locale: 'zh',
    });
    expect(built.body).toContain('会话');
    expect(built.payload.kind).toBe('turn_error');
  });

  test('falls back to KORTIX_DEFAULT_LOCALE=zh when locale is omitted', () => {
    process.env.KORTIX_DEFAULT_LOCALE = 'zh';
    expect(pushBodyFor('turn_done', '')).toContain('会话');
  });
});
