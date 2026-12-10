'use client';

import { createInstance, type i18n as I18nType } from 'i18next';
import { translationsEn } from 'pptx-react-viewer/i18n';
import { initReactI18next } from 'react-i18next';
import { useLocale } from '../../i18n';
import translationsZh from './pptx-translations-zh.json';

/**
 * pptx-react-viewer renders every label through react-i18next's
 * `useTranslation()` but ships no i18n bootstrap of its own — the host must
 * provide an initialized instance, otherwise the UI shows raw keys like
 * `pptx.toolbar.undo`.
 *
 * We build a dedicated instance (never the global i18next singleton, which the
 * rest of the app doesn't use — it's on next-intl) scoped to the viewer via
 * `<I18nextProvider>`. `translationsEn` is a FLAT map whose keys contain dots,
 * so `keySeparator`/`nsSeparator` must be disabled or i18next would treat the
 * dots as a nested lookup path and miss every string.
 */
// Cache dedicated viewer instances per normalized language ('en' | 'zh').
const instances = new Map<'en' | 'zh', I18nType>();

// The viewer is read-only: it states no save state and no proofing language.
const READ_ONLY_STATUS_OVERRIDES = {
  'pptx.statusBar.allSaved': '',
  'pptx.statusBar.language': '',
} as const;

export function normalizePptxLocale(locale?: string): 'en' | 'zh' {
  return locale?.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export function getPptxI18n(locale?: string): I18nType {
  const lng = normalizePptxLocale(locale);
  const cached = instances.get(lng);
  if (cached) return cached;

  const i18n = createInstance();
  i18n.use(initReactI18next).init({
    resources: {
      en: { translation: { ...translationsEn, ...READ_ONLY_STATUS_OVERRIDES } },
      zh: {
        translation: {
          ...translationsEn,
          ...translationsZh,
          ...READ_ONLY_STATUS_OVERRIDES,
        },
      },
    },
    lng,
    fallbackLng: 'en',
    keySeparator: false,
    nsSeparator: false,
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
  instances.set(lng, i18n);
  return i18n;
}

export function usePptxI18n(): I18nType {
  const locale = useLocale();
  return getPptxI18n(locale);
}
