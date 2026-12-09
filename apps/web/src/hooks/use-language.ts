'use client';

import { useAuth } from '@/features/providers/auth-provider';
import { getDefaultLocale, locales, type Locale } from '@/i18n/config';
import { getUserLocale, LOCALE_CHANGE_EVENT, normalizeLocale } from '@/i18n/locale';
import { buildExplicitLocaleUrl } from '@/i18n/routing';
import { useLocale } from '@/i18n/use-translations';
import { updateProfileMetadata } from '@/lib/auth/update-profile';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';

export function useLanguage() {
  // Use AuthProvider's user to avoid unnecessary getUser calls
  const { user } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const routeLocale = normalizeLocale(useLocale()) ?? getDefaultLocale();
  const resolvedLocale = user ? (getUserLocale(user) ?? routeLocale) : routeLocale;

  const [locale, setLocale] = useState<Locale>(resolvedLocale);
  const [isChanging, setIsChanging] = useState(false);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    setLocale(resolvedLocale);
    setIsLoading(false);
  }, [resolvedLocale]);

  // Listen for locale changes from other components
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;

    const handleLocaleChange = (e: CustomEvent<Locale>) => {
      const newLocale = e.detail;
      if (newLocale !== locale) {
        setLocale(newLocale);
        setIsChanging(false);
      }
    };

    window.addEventListener(LOCALE_CHANGE_EVENT as any, handleLocaleChange as EventListener);

    return () => {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener(LOCALE_CHANGE_EVENT as any, handleLocaleChange as EventListener);
      }
    };
  }, [locale]);

  const setLanguage = useCallback(
    async (newLocale: Locale) => {
      if (newLocale === locale) return;

      setIsChanging(true);

      if (!user) {
        // Scheme A (signed out): explicit URL prefix navigation with zero
        // cookie, localStorage, or browser-header inference.
        const search = typeof window !== 'undefined' ? window.location.search : '';
        const targetUrl = buildExplicitLocaleUrl(
          pathname || '/',
          newLocale,
          search,
          getDefaultLocale(),
        );
        setLocale(newLocale);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent(LOCALE_CHANGE_EVENT, { detail: newLocale }));
        }
        router.push(targetUrl);
        setIsChanging(false);
        return;
      }

      try {
        await updateProfileMetadata({ locale: newLocale });
      } catch (error) {
        console.warn('Error saving locale to user profile:', error);
        setIsChanging(false);
        return;
      }

      // Update local state immediately
      setLocale(newLocale);

      // Dispatch custom event to notify I18nProvider and other components
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(LOCALE_CHANGE_EVENT, { detail: newLocale }));
      }
      router.refresh();

      // Reset changing state after a brief delay
      setTimeout(() => {
        setIsChanging(false);
      }, 100);
    },
    [locale, pathname, router, user],
  );

  return {
    locale,
    setLanguage,
    availableLanguages: locales,
    isChanging,
    isLoading,
  };
}
