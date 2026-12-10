import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { __DEV__?: boolean }).__DEV__ = false;

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);

const asyncStorageMap = new Map<string, string>();
mock.module('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (k: string) => asyncStorageMap.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      asyncStorageMap.set(k, v);
    },
    removeItem: async (k: string) => {
      asyncStorageMap.delete(k);
    },
  },
}));
mock.module('@/api/supabase', () => ({
  supabase: {
    auth: {
      getUser: async () => ({ data: { user: { id: 'u1', user_metadata: { locale: 'zh' } } } }),
      updateUser: async () => ({ error: null }),
    },
  },
}));
mock.module('@/lib/logger', () => ({
  log: { log: () => {}, warn: () => {}, error: () => {} },
}));
mock.module('@/lib/haptics', () => ({
  haptics: { tap: () => {}, selection: () => {}, warning: () => {}, medium: () => {}, success: () => {} },
}));
mock.module('react-native', () => ({
  View: host('view'),
  Pressable: host('pressable'),
  Text: host('rn-text'),
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios },
}));
mock.module('posthog-react-native', () => ({ default: class {}, usePostHog: () => ({}) }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/components/kortix/settings-list', () => ({
  SettingsPage: host('settings-page'),
  SettingsGroup: host('settings-group'),
  SettingsRow: host('settings-row'),
}));

mock.module('@/contexts', async () => await import('@/contexts/LanguageContext'));

let i18n: typeof import('@/lib/utils/i18n').default;
let applyProfileLocale: typeof import('@/lib/utils/i18n').applyProfileLocale;
let LanguageProvider: typeof import('@/contexts/LanguageContext').LanguageProvider;
let LanguageScreen: typeof import('@/app/(settings)/language').default;

beforeAll(async () => {
  const i18nMod = await import('@/lib/utils/i18n');
  i18n = i18nMod.default;
  applyProfileLocale = i18nMod.applyProfileLocale;
  await applyProfileLocale({ user_metadata: { locale: 'zh' } });
  ({ LanguageProvider } = await import('@/contexts/LanguageContext'));
  ({ default: LanguageScreen } = await import('@/app/(settings)/language'));
});

let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

describe('mobile zh i18n resolution and language screen render', () => {
  test('activates zh via applyProfileLocale and resolves core mobile keys in Simplified Chinese', () => {
    expect(i18n.language).toBe('zh');

    expect(i18n.t('language.title')).toBe('语言');
    expect(i18n.t('language.selectLanguage')).toBe('选择语言');
    expect(i18n.t('settings.language')).toBe('语言');
    expect(i18n.t('account.logOut')).toBe('退出登录');

    expect(i18n.t('menu.newWorker')).toBe('新建智能体');
    expect(i18n.t('session.drawer.sessions')).toBe('会话');
    expect(i18n.t('session.drawer.closeMenu')).toBe('关闭菜单');

    expect(i18n.t('session.chatInput.recentFiles')).toBe('最近的文件');
    expect(i18n.t('session.actions.deleteSession')).toBe('删除会话');
    expect(i18n.t('session.actions.changedFiles', { count: 3 })).toBe('3 个文件');
    expect(i18n.t('session.turn.openSession')).toBe('打开会话');
    expect(i18n.t('session.tool.sessionStats')).toBe('会话统计');
    expect(i18n.t('session.tool.agentStopped')).toBe('智能体在完成前已停止。');

    expect(i18n.t('workspace.createTitle')).toBe('创建工作区');
    expect(i18n.t('versions.title')).toBe('版本');
    expect(i18n.t('secrets.page.newSecret')).toBe('新建密钥');

    expect(i18n.t('review.page.openChangeRequest')).toBe('发起变更请求');
    expect(i18n.t('review.verdict.approve')).toBe('批准');

    expect(i18n.t('files.loadingPdf')).toBe('正在加载 PDF...');
    expect(i18n.t('files.failedToLoadDocument')).toBe('文档加载失败');

    expect(i18n.t('schedules.addLabel')).toBe('新建定时任务');
    expect(i18n.t('schedules.createSheetTitle')).toBe('新建定时任务');
  });

  test('LanguageScreen renders Chinese group title and selects zh row', () => {
    act(() => {
      tree = create(
        React.createElement(
          LanguageProvider,
          null,
          React.createElement(LanguageScreen, null),
        ),
      );
    });

    const group = tree!.root.findByType('settings-group' as unknown as React.ElementType);
    expect(group.props.title).toBe('选择语言');

    const rows = tree!.root.findAllByType('settings-row' as unknown as React.ElementType);
    expect(rows.length).toBeGreaterThanOrEqual(8);

    const zhRow = rows.find((r) => r.props.label === '中文');
    expect(zhRow).toBeDefined();
    expect(zhRow!.props.checked).toBe(true);
    expect(zhRow!.props.value).toBe('Chinese');
  });
});
