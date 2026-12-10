'use client';

import { useLanguage } from '@/hooks/use-language';
import { localeNames, locales, type Locale } from '@/i18n/config';
import { useTranslations } from '@/i18n/use-translations';
import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { CaretDownIcon, CheckIcon, GlobeIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';

/** Put Simplified Chinese and English first for fast explicit switching, followed by all remaining locales. */
export const ORDERED_LOCALES: readonly Locale[] = [
  'zh',
  'en',
  ...locales.filter((l) => l !== 'zh' && l !== 'en'),
];

export interface LanguageSwitcherViewProps {
  locale: Locale;
  availableLocales?: readonly Locale[];
  onSelect: (locale: Locale) => void;
  disabled?: boolean;
  variant?: 'dropdown' | 'toggle';
  align?: 'start' | 'center' | 'end';
  ariaLabel?: string;
  className?: string;
}

/**
 * Pure presentational language switcher supporting both a compact 1-click toggle
 * and a full locale dropdown without assuming DOM globals at mount time.
 */
export function LanguageSwitcherView({
  locale,
  availableLocales = ORDERED_LOCALES,
  onSelect,
  disabled = false,
  variant = 'dropdown',
  align = 'end',
  ariaLabel = 'Language',
  className,
}: LanguageSwitcherViewProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  if (variant === 'toggle') {
    const nextLocale: Locale = locale === 'zh' ? 'en' : 'zh';
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={disabled}
        aria-label={ariaLabel}
        onClick={() => onSelect(nextLocale)}
        className={cn('text-muted-foreground hover:text-foreground gap-1.5', className)}
      >
        <GlobeIcon className="size-4 shrink-0" />
        <span>{localeNames[nextLocale]}</span>
      </Button>
    );
  }

  const alignClass =
    align === 'start'
      ? 'left-0'
      : align === 'center'
        ? 'left-1/2 -translate-x-1/2'
        : 'right-0';

  return (
    <div ref={containerRef} className={cn('relative inline-block', className)}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="text-muted-foreground hover:text-foreground gap-1.5"
      >
        <GlobeIcon className="size-4 shrink-0" />
        <span>{localeNames[locale] ?? locale}</span>
        <CaretDownIcon className="size-3 shrink-0 opacity-70" />
      </Button>
      {open ? (
        <div
          role="menu"
          aria-label={ariaLabel}
          className={cn(
            'bg-popover text-popover-foreground border-border absolute top-full z-50 mt-1 min-w-36 rounded-md border p-1 shadow-md',
            alignClass,
          )}
        >
          {availableLocales.map((itemLocale) => {
            const active = itemLocale === locale;
            return (
              <button
                key={itemLocale}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                onClick={() => {
                  setOpen(false);
                  onSelect(itemLocale);
                }}
                className="hover:bg-accent hover:text-accent-foreground flex w-full items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 text-left text-sm transition-colors"
              >
                <span>{localeNames[itemLocale] ?? itemLocale}</span>
                {active ? <CheckIcon className="size-3.5 shrink-0" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export interface LanguageSwitcherProps {
  variant?: 'dropdown' | 'toggle';
  align?: 'start' | 'center' | 'end';
  className?: string;
}

/** Connected explicit language switcher (signed-in updates `user_metadata.locale`; signed-out routes explicitly). */
export function LanguageSwitcher({
  variant = 'dropdown',
  align = 'end',
  className,
}: LanguageSwitcherProps) {
  const { locale, setLanguage, isChanging } = useLanguage();
  const tPrefs = useTranslations('settings.preferences');

  return (
    <LanguageSwitcherView
      locale={locale}
      availableLocales={ORDERED_LOCALES}
      onSelect={(next) => void setLanguage(next)}
      disabled={isChanging}
      variant={variant}
      align={align}
      ariaLabel={tPrefs('languageTitle')}
      className={className}
    />
  );
}
