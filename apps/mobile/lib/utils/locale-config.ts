// Supported locales (must match web)
export const SUPPORTED_LOCALES = ['en', 'de', 'it', 'zh', 'ja', 'pt', 'fr', 'es'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: SupportedLocale = 'en';

/**
 * Whether users can pick a UI language. Enabled now that core mobile screens
 * (projects, session, composer, drawer, files, schedules, pages, review) are
 * wired to `locales/*.json`.
 */
export const LANGUAGE_PICKER_ENABLED = true;
