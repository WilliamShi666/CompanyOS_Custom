import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mockUser: { id: string; user_metadata?: { locale?: string } } | null = null;
let mockPathname = '/auth';
let mockSearch = '';
let mockActiveLocale = 'en';
const pushedUrls: string[] = [];
let refreshCount = 0;
const updatedMetadata: Array<Record<string, unknown>> = [];
const dispatchedEvents: Array<{ type: string; detail: unknown }> = [];

mock.module('next/navigation', () => ({
  useRouter: () => ({
    push: (url: string) => {
      pushedUrls.push(url);
    },
    replace: () => {},
    refresh: () => {
      refreshCount += 1;
    },
    prefetch: () => {},
    back: () => {},
  }),
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams(mockSearch),
  useParams: () => ({}),
}));

mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({ user: mockUser, session: null, isLoading: false }),
}));

mock.module('@/lib/auth/update-profile', () => ({
  updateProfileMetadata: async (data: Record<string, unknown>) => {
    updatedMetadata.push(data);
  },
}));

mock.module('@/i18n/use-translations', () => ({
  useLocale: () => mockActiveLocale,
  useTranslations: () => (key: string) => (key === 'languageTitle' ? 'Language' : key),
}));

const { useLanguage } = await import('@/hooks/use-language');
const { LanguageSwitcher, LanguageSwitcherView, ORDERED_LOCALES } = await import('./language-switcher');
const { LOCALE_CHANGE_EVENT } = await import('@/i18n/locale');

const ORIGINAL_NEXT = process.env.NEXT_PUBLIC_DEFAULT_LOCALE;
const listeners = new Map<string, Set<(event: CustomEvent) => void>>();

beforeEach(() => {
  mockUser = null;
  mockPathname = '/auth';
  mockSearch = '';
  mockActiveLocale = 'en';
  pushedUrls.length = 0;
  refreshCount = 0;
  updatedMetadata.length = 0;
  dispatchedEvents.length = 0;
  listeners.clear();

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: {
        get search() {
          return mockSearch ? `?${mockSearch}` : '';
        },
      },
      addEventListener: (type: string, fn: (event: CustomEvent) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (event: CustomEvent) => void) => {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent: (event: CustomEvent) => {
        dispatchedEvents.push({ type: event.type, detail: event.detail });
        listeners.get(event.type)?.forEach((fn) => fn(event));
        return true;
      },
    },
  });
});

afterEach(() => {
  if (ORIGINAL_NEXT === undefined) delete process.env.NEXT_PUBLIC_DEFAULT_LOCALE;
  else process.env.NEXT_PUBLIC_DEFAULT_LOCALE = ORIGINAL_NEXT;
  Reflect.deleteProperty(globalThis, 'window');
});

describe('LanguageSwitcherView', () => {
  test('orders 中文 and English first while preserving all supported locales', () => {
    expect(ORDERED_LOCALES[0]).toBe('zh');
    expect(ORDERED_LOCALES[1]).toBe('en');
    expect(ORDERED_LOCALES.length).toBe(9);
  });

  test('renders current locale label in dropdown mode and target locale in toggle mode', () => {
    const dropdownEn = renderToStaticMarkup(
      <LanguageSwitcherView locale="en" onSelect={() => {}} />,
    );
    expect(dropdownEn).toContain('English');
    expect(dropdownEn).toContain('aria-label="Language"');

    const dropdownZh = renderToStaticMarkup(
      <LanguageSwitcherView locale="zh" onSelect={() => {}} />,
    );
    expect(dropdownZh).toContain('中文');

    const toggleEn = renderToStaticMarkup(
      <LanguageSwitcherView locale="en" variant="toggle" onSelect={() => {}} />,
    );
    expect(toggleEn).toContain('中文');

    const toggleZh = renderToStaticMarkup(
      <LanguageSwitcherView locale="zh" variant="toggle" onSelect={() => {}} />,
    );
    expect(toggleZh).toContain('English');
  });

  test('opens dropdown menu and selects 中文 explicitly', () => {
    const selected: string[] = [];
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <LanguageSwitcherView locale="en" onSelect={(next) => selected.push(next)} />,
      );
    });
    const trigger = renderer.root.findByProps({ 'aria-haspopup': 'menu' });
    act(() => {
      trigger.props.onClick();
    });
    const zhItem = renderer.root
      .findAllByProps({ role: 'menuitemradio', 'aria-checked': false })
      .find((node) => node.findAll((child) => child.children.includes('中文')).length > 0);
    expect(zhItem).toBeDefined();
    act(() => {
      zhItem!.props.onClick();
    });
    expect(selected).toEqual(['zh']);
    act(() => {
      renderer.unmount();
    });
  });
});

describe('useLanguage & LanguageSwitcher explicit switching', () => {
  function mountHookHarness() {
    let latest!: ReturnType<typeof useLanguage>;
    function Harness() {
      latest = useLanguage();
      return <LanguageSwitcher variant="toggle" />;
    }
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<Harness />);
    });
    return {
      renderer,
      get: () => latest,
      unmount: () => {
        act(() => {
          renderer.unmount();
        });
      },
    };
  }

  test('renders dropdown switcher with SSR markup', () => {
    const html = renderToStaticMarkup(<LanguageSwitcher />);
    expect(html).toContain('English');
    expect(html).toContain('aria-label="Language"');
  });

  test('clicking LanguageSwitcher toggle switches between English and 中文', async () => {
    delete process.env.NEXT_PUBLIC_DEFAULT_LOCALE;
    mockUser = null;
    mockPathname = '/auth';
    mockActiveLocale = 'en';

    const harness = mountHookHarness();
    const button = harness.renderer.root.findByType('button');
    expect(button.props['aria-label']).toBe('Language');

    await act(async () => {
      button.props.onClick();
    });
    expect(pushedUrls).toEqual(['/zh/auth']);
    harness.unmount();
  });

  test('signed-out switch navigates explicitly to /zh/... and back to unprefixed default without cookie/storage', async () => {
    delete process.env.NEXT_PUBLIC_DEFAULT_LOCALE;
    mockUser = null;
    mockPathname = '/auth';
    mockSearch = 'returnUrl=%2Fworkspaces';
    mockActiveLocale = 'en';

    const harness = mountHookHarness();
    expect(harness.get().locale).toBe('en');

    await act(async () => {
      await harness.get().setLanguage('zh');
    });

    expect(updatedMetadata).toEqual([]);
    expect(pushedUrls).toEqual(['/zh/auth?returnUrl=%2Fworkspaces']);
    expect(dispatchedEvents).toContainEqual({ type: LOCALE_CHANGE_EVENT, detail: 'zh' });

    mockPathname = '/zh/auth';
    mockActiveLocale = 'zh';
    await act(async () => {
      await harness.get().setLanguage('en');
    });
    expect(pushedUrls).toEqual(['/zh/auth?returnUrl=%2Fworkspaces', '/auth?returnUrl=%2Fworkspaces']);
    harness.unmount();
  });

  test('signed-out switch under NEXT_PUBLIC_DEFAULT_LOCALE=zh uses /en/... for English and unprefixed for zh', async () => {
    process.env.NEXT_PUBLIC_DEFAULT_LOCALE = 'zh';
    mockUser = null;
    mockPathname = '/auth';
    mockActiveLocale = 'zh';

    const harness = mountHookHarness();
    expect(harness.get().locale).toBe('zh');

    await act(async () => {
      await harness.get().setLanguage('en');
    });

    expect(pushedUrls).toEqual(['/en/auth']);
    harness.unmount();
  });

  test('signed-in switch persists user_metadata.locale and refreshes without URL prefix navigation', async () => {
    mockUser = { id: 'user-1', user_metadata: { locale: 'en' } };
    mockPathname = '/workspaces/ws-1';
    mockActiveLocale = 'en';

    const harness = mountHookHarness();
    expect(harness.get().locale).toBe('en');

    await act(async () => {
      await harness.get().setLanguage('zh');
    });

    expect(updatedMetadata).toEqual([{ locale: 'zh' }]);
    expect(pushedUrls).toEqual([]);
    expect(refreshCount).toBe(1);
    expect(dispatchedEvents).toContainEqual({ type: LOCALE_CHANGE_EVENT, detail: 'zh' });
    harness.unmount();
  });
});
