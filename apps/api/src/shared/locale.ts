/**
 * Canonical 3-tier locale resolver for API-generated emails, push payloads,
 * default workspace names, and billing formatting.
 *
 * Precedence:
 *   1. Explicit locale / target user's `user_metadata.locale` / inviter's `user_metadata.locale`
 *   2. `process.env.KORTIX_DEFAULT_LOCALE` (validated, default `'en'`)
 *   3. `'en'`
 *
 * Pure module: no config/db imports so leaf unit tests stay dependency-free.
 */

export const SUPPORTED_LOCALES = ['en', 'zh'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

/**
 * Normalize a raw locale tag (`zh-CN`, `zh_Hans`, `en-US`, etc.) into a
 * supported API locale, or `null` if empty/unknown.
 */
export function normalizeLocale(value: unknown): SupportedLocale | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  const base = trimmed.split(/[-_]/)[0];
  if (base === 'zh' || base === 'zho') return 'zh';
  if (base === 'en' || base === 'eng') return 'en';
  return null;
}

/**
 * Resolve deployment default locale from `KORTIX_DEFAULT_LOCALE` (or an explicit
 * test value), falling back to `'en'` when unset or invalid.
 */
export function resolveDefaultLocale(envValue?: unknown): SupportedLocale {
  const raw = arguments.length > 0 ? envValue : process.env.KORTIX_DEFAULT_LOCALE;
  return normalizeLocale(raw) ?? 'en';
}

export interface ResolveUserLocaleInput {
  explicitLocale?: string | null;
  userLocale?: string | null;
  inviterLocale?: string | null;
}

/**
 * Resolve user-facing API locale following the 3-tier contract:
 * explicit -> user -> inviter -> `KORTIX_DEFAULT_LOCALE` -> `'en'`.
 */
export function resolveUserLocale(input: ResolveUserLocaleInput = {}): SupportedLocale {
  return (
    normalizeLocale(input.explicitLocale) ??
    normalizeLocale(input.userLocale) ??
    normalizeLocale(input.inviterLocale) ??
    resolveDefaultLocale()
  );
}
