export const locales = /** @type {const} */ ([
  'en',
  'de',
  'it',
  'zh',
  'ja',
  'pt',
  'fr',
  'es',
  'sr',
]);

/**
 * Resolve a configured default locale against the supported `locales` list.
 * Invalid, unsupported, or unset values safely fall back to `'en'`.
 * @param {unknown} [value]
 * @returns {(typeof locales)[number]}
 */
export function resolveDefaultLocale(value) {
  if (typeof value !== 'string') return 'en';
  const candidate = value.trim().toLowerCase().split(/[-_]/)[0];
  return /** @type {(typeof locales)[number]} */ (
    /** @type {readonly string[]} */ (locales).includes(candidate) ? candidate : 'en'
  );
}

/**
 * Active deployment default locale (`NEXT_PUBLIC_DEFAULT_LOCALE` / `KORTIX_PUBLIC_DEFAULT_LOCALE`).
 * Reads runtime env when available (Node/Edge/tests), falling back to the
 * build-time inlined `process.env.NEXT_PUBLIC_DEFAULT_LOCALE`.
 * @param {unknown} [envValue]
 * @returns {(typeof locales)[number]}
 */
export function getDefaultLocale(envValue) {
  if (arguments.length > 0) return resolveDefaultLocale(envValue);
  const runtime =
    typeof process !== 'undefined' && process.env
      ? (Reflect.get(process.env, 'KORTIX_PUBLIC_DEFAULT_LOCALE') ??
        Reflect.get(process.env, 'NEXT_PUBLIC_DEFAULT_LOCALE'))
      : undefined;
  return resolveDefaultLocale(runtime ?? process.env.NEXT_PUBLIC_DEFAULT_LOCALE);
}

export const defaultLocale = getDefaultLocale();

export const localeNames = {
  en: 'English',
  de: 'Deutsch',
  it: 'Italiano',
  zh: '中文',
  ja: '日本語',
  pt: 'Português',
  fr: 'Français',
  es: 'Español',
  sr: 'Српски',
};
