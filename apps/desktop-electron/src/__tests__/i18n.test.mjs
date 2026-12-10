const { afterEach, describe, expect, mock, test } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const i18n = require('../i18n');
const { buildAppMenuTemplate } = require('../app-menu');
const { buildFrontendMenu, frontendMenuLabel } = require('../frontend-menu');
const { contextMenuTemplate } = require('../context-menu');
const computer = require('../computer');
const { pickerItems, relativeTime, normalizeTarget } = require('../quick-entry-rules');
const {
  normalizeInstanceUrl,
  describeDefaultInstance,
  explainNetError,
} = require('../instance-rules');

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kortix-electron-i18n-'));
  tempDirs.push(dir);
  return dir;
}

function extractPlaceholders(str) {
  return [...String(str).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
}

describe('desktop-electron i18n catalog & glossary integrity', () => {
  test('en and zh catalogs have 100% key parity and non-empty strings', () => {
    const enKeys = Object.keys(i18n.MESSAGES.en).sort();
    const zhKeys = Object.keys(i18n.MESSAGES.zh).sort();
    expect(zhKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThanOrEqual(80);
    for (const key of enKeys) {
      expect(typeof i18n.MESSAGES.en[key]).toBe('string');
      expect(i18n.MESSAGES.en[key].trim().length).toBeGreaterThan(0);
      expect(typeof i18n.MESSAGES.zh[key]).toBe('string');
      expect(i18n.MESSAGES.zh[key].trim().length).toBeGreaterThan(0);
    }
  });

  test('en and zh catalogs have 100% placeholder parity', () => {
    for (const key of Object.keys(i18n.MESSAGES.en)) {
      expect(extractPlaceholders(i18n.MESSAGES.zh[key])).toEqual(
        extractPlaceholders(i18n.MESSAGES.en[key]),
      );
    }
  });

  test('zh catalog obeys locked Chinese Mode glossary', () => {
    const allZh = Object.values(i18n.MESSAGES.zh).join('\n');
    expect(allZh).not.toContain('沙盒');
    expect(allZh).not.toContain('点数');
    expect(allZh).not.toContain('工件');
    expect(allZh).not.toContain('驱动器');
    // "代理" is forbidden when referring to AI Agent (allow only legitimate network proxy "代理登录")
    const strippedProxy = allZh.replace(/代理登录/g, '');
    expect(strippedProxy).not.toContain('代理');
    expect(i18n.MESSAGES.zh['main.rendererGone.detail']).toContain('工作区');
    expect(i18n.MESSAGES.zh['menu.file.newSession']).toContain('会话');
    expect(i18n.MESSAGES.zh['quickEntry.agentLabel']).toContain('智能体');
  });
});

describe('desktop-electron locale resolution & persistence', () => {
  test('resolves explicit preference -> KORTIX_DEFAULT_LOCALE -> system app.getLocale() -> en', () => {
    expect(
      i18n.resolveDesktopLocale({
        explicitLocale: 'zh-CN',
        envLocale: 'en',
        systemLocale: 'en-US',
      }),
    ).toBe('zh');
    expect(
      i18n.resolveDesktopLocale({
        explicitLocale: null,
        envLocale: 'zh',
        systemLocale: 'en-US',
      }),
    ).toBe('zh');
    expect(
      i18n.resolveDesktopLocale({
        explicitLocale: undefined,
        envLocale: undefined,
        systemLocale: 'zh-Hans-CN',
      }),
    ).toBe('zh');
    expect(
      i18n.resolveDesktopLocale({
        explicitLocale: undefined,
        envLocale: 'fr',
        systemLocale: 'ja-JP',
      }),
    ).toBe('en');
  });

  test('persists and clears locale preference in userData/locale.json', () => {
    const dir = makeTempDir();
    expect(i18n.initLocale({ dir, envLocale: 'en', systemLocale: 'en-US' })).toBe('en');
    expect(i18n.setLocale('zh', { dir, envLocale: 'en', systemLocale: 'en-US' })).toBe('zh');
    expect(i18n.getLocale()).toBe('zh');
    expect(i18n.readLocalePreference(dir)).toBe('zh');
    // Re-init reads persisted preference even if env/system is en
    expect(i18n.initLocale({ dir, envLocale: 'en', systemLocale: 'en-US' })).toBe('zh');
    // Clearing restores fallback
    expect(i18n.setLocale(null, { dir, envLocale: 'en', systemLocale: 'en-US' })).toBe('en');
    expect(i18n.readLocalePreference(dir)).toBeNull();
  });
});

describe('desktop-electron menus, tray, context menu, quick-entry & rules in zh', () => {
  const noop = () => {};

  test('app menu and frontend menu render Simplified Chinese when locale=zh', () => {
    const on = {
      command: mock(noop),
      about: mock(noop),
      checkForUpdates: mock(noop),
      showQuickEntry: mock(noop),
      chooseQuickEntryShortcut: mock(noop),
      closeWindow: mock(noop),
      back: mock(noop),
      forward: mock(noop),
      home: mock(noop),
      copyUrl: mock(noop),
    };
    const frontendMenu = buildFrontendMenu({
      channel: 'stable',
      locale: 'zh',
      onPreset: noop,
      onChange: noop,
      onReset: noop,
      onForgetPassword: noop,
    });
    expect(frontendMenu.label).toBe('更改 Kortix 实例…');
    expect(frontendMenuLabel('dev', 'zh')).toBe('前端 URL');

    const menu = buildAppMenuTemplate({
      platform: 'win32',
      appName: 'Kortix',
      locale: 'zh',
      shortcuts: { back: 'Alt+Left', forward: 'Alt+Right', home: 'Ctrl+Shift+H' },
      frontendMenu,
      quickEntry: { accelerator: 'Ctrl+Shift+Space', registered: false, choices: [{ accelerator: 'Ctrl+Shift+Space', label: 'Ctrl + Shift + Space' }] },
      on,
    });
    const topLabels = menu.map((m) => m.label);
    expect(topLabels).toEqual(['Kortix', '文件', '编辑', '视图', '前往', '窗口']);
    const fileMenu = menu.find((m) => m.label === '文件');
    expect(fileMenu.submenu.find((i) => i.id === 'kx-file-new-session').label).toBe('新建会话');
    expect(fileMenu.submenu.find((i) => i.id === 'kx-file-close-tab').label).toBe('关闭标签页');
    const goMenu = menu.find((m) => m.label === '前往');
    expect(goMenu.submenu.find((i) => i.id === 'kx-go-home').label).toBe('首页');
    expect(goMenu.submenu.find((i) => i.id === 'kx-go-tab-9').label).toBe('显示最后一个标签页');
  });

  test('tray menu and computer prompts render Simplified Chinese when locale=zh', () => {
    const actions = new Proxy({}, { get: () => noop });
    const status = {
      paired: true,
      state: 'online',
      paused: false,
      serviceActive: true,
      access: { mode: 'ask', grantedUntil: '2030-01-01T14:32:00.000Z', keepAwake: false, keepAwakeSupported: true },
    };
    expect(computer.statusLabel(status, 'zh')).toBe('电脑已连接');
    const tray = computer.trayMenuTemplate(status, { openAtLogin: true, loginItemSupported: true, now: Date.parse('2030-01-01T12:00:00.000Z'), locale: 'zh' }, actions);
    expect(tray.find((i) => i.id === 'open').label).toBe('打开 Kortix');
    expect(tray.find((i) => i.id === 'revoke').label).toBe('立即撤销');
    expect(tray.find((i) => i.id === 'quit').label).toBe('退出 Kortix（您的电脑将保持连接）');

    const prompt = computer.accessPrompt({ capability: 'shell' }, 'Studio', 'zh');
    expect(prompt.title).toBe('允许 Kortix 使用 Studio 吗？');
    expect(prompt.detail).toContain('智能体');
    expect(prompt.buttons).toEqual(['允许 24 小时', '允许 1 小时', '拒绝']);

    const widen = computer.widenPrompt({ mode: 'always' }, 'Studio', 'zh');
    expect(widen.buttons).toEqual(['允许', '取消']);
  });

  test('context menu renders Simplified Chinese when locale=zh', () => {
    const tpl = contextMenuTemplate(
      {
        x: 0,
        y: 0,
        linkURL: 'https://kortix.com',
        srcURL: 'https://kortix.com/a.png',
        mediaType: 'image',
        isEditable: true,
        selectionText: '',
        misspelledWord: 'abc',
        dictionarySuggestions: [],
        editFlags: { canUndo: true, canPaste: true },
      },
      { replaceMisspelling: noop, addToDictionary: noop, openExternal: noop, copyText: noop, copyImageAt: noop },
      'zh',
    );
    expect(tpl.map((i) => i.label).filter(Boolean)).toContain('未找到拼写建议');
    expect(tpl.map((i) => i.label).filter(Boolean)).toContain('添加到词典');
    expect(tpl.map((i) => i.label).filter(Boolean)).toContain('在浏览器中打开链接');
    expect(tpl.map((i) => i.label).filter(Boolean)).toContain('复制图片地址');
    expect(tpl.map((i) => i.label).filter(Boolean)).toContain('粘贴');
  });

  test('quick-entry rules and instance rules render Simplified Chinese when locale=zh', () => {
    const now = Date.parse('2026-10-12T12:00:00Z');
    expect(relativeTime(now - 20_000, now, 'zh')).toBe('刚刚');
    expect(relativeTime(now - 5 * 60_000, now, 'zh')).toBe('5 分钟前');
    expect(relativeTime(now - 30 * 3_600_000, now, 'zh')).toBe('昨天');
    const target = normalizeTarget({
      projectId: 'p1',
      sessions: [{ id: 's1', title: ' ', status: 'running' }],
    }, 'zh');
    expect(target.sessions[0].title).toBe('未命名会话');
    const items = pickerItems(target, null, now, 'zh');
    expect(items[0].label).toBe('新会话');
    expect(items[1].statusText).toBe('运行中');

    expect(normalizeInstanceUrl('', 'zh').error).toBe('请输入您的 Kortix 实例 URL。');
    expect(describeDefaultInstance('https://kortix.com/workspaces', 'zh').title).toBe('Kortix 云端');
    expect(explainNetError('kortix.com', 'ERR_INTERNET_DISCONNECTED', 'zh')).toBe('此电脑已离线。');
  });

  test('all 4 HTML assets exist and support zh localization payload/attributes', () => {
    const assetsDir = path.join(__dirname, '..', '..', 'assets');
    for (const file of ['basic-auth.html', 'instance-chooser.html', 'quick-entry.html', 'splash.html']) {
      const html = fs.readFileSync(path.join(assetsDir, file), 'utf8');
      expect(html).toContain('lang="en"');
    }
    const basicHtml = fs.readFileSync(path.join(assetsDir, 'basic-auth.html'), 'utf8');
    expect(basicHtml).toContain('init.strings');
    const chooserHtml = fs.readFileSync(path.join(assetsDir, 'instance-chooser.html'), 'utf8');
    expect(chooserHtml).toContain('init.strings');
    const quickHtml = fs.readFileSync(path.join(assetsDir, 'quick-entry.html'), 'utf8');
    expect(quickHtml).toContain('nextStrings');
    const splashHtml = fs.readFileSync(path.join(assetsDir, 'splash.html'), 'utf8');
    expect(splashHtml).toContain("params.get('lang')");
    expect(splashHtml).toContain("params.get('loading')");
  });

  test('main.js wires set_locale and get_locale IPC and rebuilds menu and tray', () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    expect(mainSrc).toContain("case 'set_locale':");
    expect(mainSrc).toContain("case 'get_locale':");
    expect(mainSrc).toContain('buildMenu();');
    expect(mainSrc).toContain('computerShell?.refreshTray?.()');
    expect(mainSrc).toContain('quickEntry?.refreshLocale?.()');
  });
});
