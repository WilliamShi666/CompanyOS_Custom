import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { Window } from 'happy-dom';
import { NextIntlClientProvider } from 'next-intl';
import zh from '../../../translations/zh.json';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ url: 'https://kortix.com/zh' });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.location = win.location;
globals.history = win.history;
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
globals.ResizeObserver = win.ResizeObserver;
globals.Event = win.Event;
globals.CustomEvent = win.CustomEvent;

let mockPathname = '/zh';
const pushedUrls: string[] = [];

mock.module('next/navigation', () => ({
  useRouter: () => ({
    push: (url: string) => {
      pushedUrls.push(url);
    },
    replace: () => undefined,
    refresh: () => undefined,
    prefetch: () => undefined,
    back: () => undefined,
  }),
  usePathname: () => mockPathname,
  useParams: () => ({ locale: 'zh' }),
  useSearchParams: () => new URLSearchParams(),
  useSelectedLayoutSegment: () => null,
  useSelectedLayoutSegments: () => [],
  redirect: () => undefined,
}));

mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({ user: null, session: null, isLoading: false }),
}));

mock.module('@/hooks/use-github-stars', () => ({
  useGitHubStars: () => ({ stars: 20500, formattedStars: '20.5k', loading: false }),
}));

mock.module('@/lib/analytics/gtm', () => ({
  trackCtaSignup: () => undefined,
}));

mock.module('@/features/contact/request-demo-provider', () => ({
  useRequestDemo: () => () => undefined,
}));

const { Navbar } = await import('./navbar');
const { default: Footer } = await import('./footer');

let root: Root | undefined;
let container: HTMLElement | undefined;

function wrapZh(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="zh" messages={zh} onError={() => {}}>
      {node}
    </NextIntlClientProvider>
  );
}

beforeEach(() => {
  mockPathname = '/zh';
  pushedUrls.length = 0;
});

afterEach(async () => {
  if (root) {
    const r = root;
    root = undefined;
    await act(async () => r.unmount());
  }
  container?.remove();
  container = undefined;
});

describe('public navigation zh localization', () => {
  test('Navbar and ProductMenu render Simplified Chinese and expose explicit LanguageSwitcher', () => {
    const html = renderToStaticMarkup(wrapZh(<Navbar />));

    // Top-level bar & CTAs in Chinese
    expect(html).toContain('产品');
    expect(html).toContain('资源');
    expect(html).toContain('定价');
    expect(html).toContain('登录');
    expect(html).toContain('开始使用');
    expect(html).toContain('aria-label="Kortix 首页"');
    expect(html).toContain('aria-label="打开菜单"');

    // ProductMenu panels in Chinese with locked glossary terms
    expect(html).toContain('多人协作 AI');
    expect(html).toContain('公司即代码');
    expect(html).toContain('自主可控且开源');
    expect(html).toContain('智能体');
    expect(html).toContain('技能 (Skill)');
    expect(html).toContain('云盘');
    expect(html).toContain('连接器');
    expect(html).toContain('自动化');
    expect(html).toContain('计算机');
    expect(html).toContain('模型');
    expect(html).toContain('合规性');
    expect(html).toContain('Kortix 完全开源');
    expect(html).toContain('在 GitHub 上查看');

    // Explicit LanguageSwitcher present in Navbar
    expect(html).toContain(`aria-label="${zh.settings.preferences.languageTitle}"`);
    expect(html).toContain('中文');

    // No raw English leaks for localized nav items
    expect(html).not.toContain('Kortix is open source');
    expect(html).not.toContain('View on GitHub');
    expect(html).not.toContain('>Get started<');
  });

  test('Footer renders Simplified Chinese CTA, link groups, and explicit LanguageSwitcher', () => {
    const html = renderToStaticMarkup(wrapZh(<Footer />));

    expect(html).toContain('真正拥有你公司的 AI。');
    expect(html).toContain('即刻开启，部署在我们的云端或你的基础设施中。');
    expect(html).toContain('免费开始');
    expect(html).toContain('联系销售');
    expect(html).toContain('aria-label="Kortix 首页"');
    expect(html).toContain('aria-label="页脚"');

    // Footer link sections
    expect(html).toContain('产品');
    expect(html).toContain('开发者');
    expect(html).toContain('公司');
    expect(html).toContain('联系我们');
    expect(html).toContain('合规性');
    expect(html).toContain('移动端');
    expect(html).toContain('指南');
    expect(html).toContain('使用场景');
    expect(html).toContain('品牌');
    expect(html).toContain('联系');

    // Explicit LanguageSwitcher present in Footer
    expect(html).toContain(`aria-label="${zh.settings.preferences.languageTitle}"`);
    expect(html).toContain('中文');

    // No English leaks in Footer
    expect(html).not.toContain('Own your company’s AI.');
    expect(html).not.toContain('Start today, in our cloud or yours.');
  });

  test('clicking LanguageSwitcher in public Navbar switches explicitly from /zh to /', async () => {
    const raw = win.document.createElement('div');
    container = raw as unknown as HTMLElement;
    win.document.body.appendChild(raw);
    root = createRoot(container);

    await act(async () => {
      root!.render(wrapZh(<Navbar />));
    });

    const switcherBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${zh.settings.preferences.languageTitle}"]`,
    );
    expect(switcherBtn).not.toBeNull();

    await act(async () => {
      switcherBtn!.click();
    });

    const englishOption = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(
      (btn) => btn.textContent?.includes('English'),
    );
    expect(englishOption).toBeDefined();

    await act(async () => {
      englishOption!.click();
    });

    expect(pushedUrls).toEqual(['/']);
  });
});
