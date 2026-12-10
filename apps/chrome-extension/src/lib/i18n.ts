import enMessages from '../_locales/en/messages.json';

type CatalogEntry = { message: string };
type Catalog = Record<string, CatalogEntry>;

const fallbackCatalog = enMessages as Catalog;

function formatFallback(template: string, substitutions?: string | string[]): string {
  if (substitutions === undefined) return template;
  const list = Array.isArray(substitutions) ? substitutions : [substitutions];
  return template.replace(/\$(\d+)/g, (_match, index) => list[Number(index) - 1] ?? '');
}

/** Resolve a localized message via chrome.i18n with safe English fallback for tests. */
export function t(key: string, substitutions?: string | string[]): string {
  try {
    const i18n = (globalThis as { chrome?: typeof chrome }).chrome?.i18n;
    if (typeof i18n?.getMessage === 'function') {
      const value = i18n.getMessage(key, substitutions);
      if (value) return value;
    }
  } catch {
    /* fallback below */
  }
  const entry = fallbackCatalog[key];
  return entry ? formatFallback(entry.message, substitutions) : key;
}

/** Return Chrome's UI language tag, defaulting to 'en' outside the extension runtime. */
export function uiLocale(): string {
  try {
    const i18n = (globalThis as { chrome?: typeof chrome }).chrome?.i18n;
    if (typeof i18n?.getUILanguage === 'function') {
      return i18n.getUILanguage() || 'en';
    }
  } catch {
    /* fallback below */
  }
  return 'en';
}

/** Hydrate declarative data-i18n* attributes in extension HTML pages. */
export function hydrateI18n(
  root: ParentNode = document,
  translate: (key: string) => string = (key) => t(key),
  docEl: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null,
): void {
  if (docEl) {
    const lang = uiLocale();
    docEl.setAttribute('lang', /^zh/i.test(lang) ? 'zh-CN' : 'en');
  }
  for (const el of root.querySelectorAll('[data-i18n]')) {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = translate(key);
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    const key = el.getAttribute('data-i18n-title');
    if (key) el.setAttribute('title', translate(key));
  }
  for (const el of root.querySelectorAll('[data-i18n-aria-label]')) {
    const key = el.getAttribute('data-i18n-aria-label');
    if (key) el.setAttribute('aria-label', translate(key));
  }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    const key = el.getAttribute('data-i18n-placeholder');
    if (key) el.setAttribute('placeholder', translate(key));
  }
}
