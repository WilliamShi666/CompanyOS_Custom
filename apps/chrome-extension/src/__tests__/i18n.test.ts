import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hydrateI18n, t } from '../lib/i18n';

const SRC_DIR = join(import.meta.dir, '..');
const APP_DIR = join(SRC_DIR, '..');

type LocaleMessage = {
  message: string;
  description?: string;
  placeholders?: Record<string, { content: string; example?: string }>;
};
type MessagesCatalog = Record<string, LocaleMessage>;

function readCatalog(locale: 'en' | 'zh_CN'): MessagesCatalog {
  return JSON.parse(readFileSync(join(SRC_DIR, '_locales', locale, 'messages.json'), 'utf8')) as MessagesCatalog;
}

function extractIndexedPlaceholders(msg: LocaleMessage): string[] {
  const fromMessage = [...msg.message.matchAll(/\$(\d+|[A-Za-z0-9_]+)\$/g)].map((m) => m[1]!.toUpperCase());
  const fromNumeric = [...msg.message.matchAll(/\$(\d+)/g)].map((m) => m[1]!);
  return [...new Set([...fromMessage, ...fromNumeric])].sort();
}

const originalChrome = (globalThis as { chrome?: unknown }).chrome;
afterEach(() => {
  if (originalChrome === undefined) {
    delete (globalThis as { chrome?: unknown }).chrome;
  } else {
    (globalThis as { chrome?: unknown }).chrome = originalChrome;
  }
});

describe('chrome-extension manifest & _locales integrity', () => {
  test('manifest.json sets default_locale=en and uses valid __MSG_...__ keys', () => {
    const manifestRaw = readFileSync(join(SRC_DIR, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as {
      default_locale?: string;
      name?: string;
      description?: string;
      action?: { default_title?: string };
      commands?: Record<string, { description?: string }>;
    };
    expect(manifest.default_locale).toBe('en');

    const en = readCatalog('en');
    const msgRefs = [...manifestRaw.matchAll(/__MSG_([A-Za-z0-9_]+)__/g)].map((m) => m[1]!);
    expect(msgRefs.length).toBeGreaterThanOrEqual(4);
    for (const key of msgRefs) {
      expect(en[key]).toBeDefined();
    }
  });

  test('en and zh_CN messages.json have 100% key parity, non-empty values, and placeholder parity', () => {
    const en = readCatalog('en');
    const zh = readCatalog('zh_CN');
    const enKeys = Object.keys(en).sort();
    const zhKeys = Object.keys(zh).sort();

    expect(zhKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThanOrEqual(90);

    for (const key of enKeys) {
      const enEntry = en[key]!;
      const zhEntry = zh[key]!;
      expect(typeof enEntry.message).toBe('string');
      expect(enEntry.message.trim().length).toBeGreaterThan(0);
      expect(typeof zhEntry.message).toBe('string');
      expect(zhEntry.message.trim().length).toBeGreaterThan(0);

      expect(extractIndexedPlaceholders(zhEntry)).toEqual(extractIndexedPlaceholders(enEntry));
      expect(Object.keys(zhEntry.placeholders ?? {}).sort()).toEqual(
        Object.keys(enEntry.placeholders ?? {}).sort(),
      );
    }
  });

  test('zh_CN catalog obeys locked glossary (智能体, 会话, 沙箱, 技能 (Skill), 工作区)', () => {
    const zh = readCatalog('zh_CN');
    const allZh = Object.values(zh)
      .map((e) => e.message)
      .join('\n');
    expect(allZh).not.toContain('沙盒');
    expect(allZh).not.toContain('点数');
    expect(allZh).not.toContain('工件');
    expect(allZh).not.toContain('驱动器');
    expect(allZh).not.toContain('代理');
    expect(zh.extDescription?.message).toContain('智能体');
    expect(zh.cmdStopAgents?.message).toContain('智能体');
    expect(zh.consentBody?.message).toContain('会话');
  });

  test('every data-i18n* key referenced in HTML pages exists in en and zh_CN catalogs', () => {
    const en = readCatalog('en');
    const zh = readCatalog('zh_CN');
    const htmlFiles = ['welcome.html', 'options.html', 'sidepanel.html', 'consent.html'];
    let totalRefs = 0;

    for (const file of htmlFiles) {
      const html = readFileSync(join(SRC_DIR, 'pages', file), 'utf8');
      const matches = [...html.matchAll(/data-i18n(?:-[a-z]+)?="([A-Za-z0-9_]+)"/g)];
      expect(matches.length).toBeGreaterThan(0);
      for (const m of matches) {
        const key = m[1]!;
        totalRefs++;
        expect(en[key]).toBeDefined();
        expect(zh[key]).toBeDefined();
      }
    }
    expect(totalRefs).toBeGreaterThanOrEqual(40);
  });
});

describe('chrome-extension i18n helper & data-i18n hydration', () => {
  test('t() resolves chrome.i18n.getMessage when available and falls back cleanly in tests', () => {
    delete (globalThis as { chrome?: unknown }).chrome;
    expect(t('overlayWorking')).toBe('Kortix is working');
    expect(t('sidepanelSignInAs', ['alice@example.com'])).toBe('Sign in as alice@example.com');

    const zh = readCatalog('zh_CN');
    (globalThis as { chrome?: unknown }).chrome = {
      i18n: {
        getUILanguage: () => 'zh-CN',
        getMessage: (key: string, subs?: string | string[]) => {
          const entry = zh[key];
          if (!entry) return '';
          const list = Array.isArray(subs) ? subs : subs !== undefined ? [subs] : [];
          return entry.message.replace(/\$(\d+)/g, (_, n) => list[Number(n) - 1] ?? '');
        },
      },
    };
    expect(t('overlayWorking')).toBe('Kortix 正在运行');
    expect(t('sidepanelSignInAs', ['alice@example.com'])).toBe('以 alice@example.com 登录');
  });

  test('hydrateI18n translates data-i18n, data-i18n-title, data-i18n-aria-label, and data-i18n-placeholder', () => {
    const zh = readCatalog('zh_CN');
    const zhTranslator = (key: string) => zh[key]?.message ?? key;

    const makeEl = (attrs: Record<string, string>) => {
      const map = new Map(Object.entries(attrs));
      return {
        textContent: '',
        getAttribute: (name: string) => map.get(name) ?? null,
        setAttribute: (name: string, value: string) => void map.set(name, value),
        hasAttribute: (name: string) => map.has(name),
      };
    };

    const heading = makeEl({ 'data-i18n': 'welcomeHeading' });
    const stopBtn = makeEl({
      'data-i18n': 'overlayStop',
      'data-i18n-title': 'overlayStopTitle',
      'data-i18n-aria-label': 'overlayStop',
    });
    const apiInput = makeEl({ 'data-i18n-placeholder': 'welcomeApiUrlPlaceholder' });

    const allEls = [heading, stopBtn, apiInput];
    const fakeRoot = {
      querySelectorAll: (selector: string) => {
        const attr = selector.slice(1, -1);
        return allEls.filter((el) => el.hasAttribute(attr));
      },
    } as unknown as ParentNode;

    const docEl = makeEl({ lang: 'en' });
    (globalThis as { chrome?: unknown }).chrome = {
      i18n: { getUILanguage: () => 'zh-CN', getMessage: zhTranslator },
    };

    hydrateI18n(fakeRoot, zhTranslator, docEl as unknown as HTMLElement);

    expect(docEl.getAttribute('lang')).toBe('zh-CN');
    expect(heading.textContent).toBe(zh.welcomeHeading!.message);
    expect(stopBtn.textContent).toBe(zh.overlayStop!.message);
    expect(stopBtn.getAttribute('title')).toBe(zh.overlayStopTitle!.message);
    expect(stopBtn.getAttribute('aria-label')).toBe(zh.overlayStop!.message);
    expect(apiInput.getAttribute('placeholder')).toBe(zh.welcomeApiUrlPlaceholder!.message);
  });

  test('build script copies _locales/ into dist/ when run', () => {
    const buildScript = readFileSync(join(APP_DIR, 'scripts', 'build.ts'), 'utf8');
    expect(buildScript).toContain('_locales');
    if (existsSync(join(APP_DIR, 'dist', 'manifest.json'))) {
      expect(existsSync(join(APP_DIR, 'dist', '_locales', 'en', 'messages.json'))).toBe(true);
      expect(existsSync(join(APP_DIR, 'dist', '_locales', 'zh_CN', 'messages.json'))).toBe(true);
    }
  });
});
