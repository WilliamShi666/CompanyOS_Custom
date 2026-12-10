import { locales } from './catalog.mjs';

export type Locale = (typeof locales)[number];
export {
  defaultLocale,
  getDefaultLocale,
  localeNames,
  locales,
  resolveDefaultLocale,
} from './catalog.mjs';
