'use client';

import { MarketingButton } from '@/features/marketing/kit/marketing-button';
import { Seal } from '@/features/marketing/kit/seal';
import { useTranslations } from '@/i18n/use-translations';
import {
  CpuIcon,
  HandPalmIcon,
  KeyIcon,
  ListChecksIcon,
  PlugsIcon,
  UsersThreeIcon,
} from '@phosphor-icons/react/dist/ssr';
import Link from 'next/link';

/**
 * Trust as one dark band in both themes (the `dark` class scopes the dark
 * tokens onto it), in the landing page's band style: square, filling the
 * column from rail to rail, its top and bottom hairlines crossing the page and
 * fading out past the rails (`kx-rail-fade`). Inside: the heading, six cells
 * of what a security review asks on one hairline grid, then the SOC 2 row and
 * the way into /security.
 */
export function TrustBand() {
  const t = useTranslations('homeLanding.trust');
  const cells = [
    { icon: UsersThreeIcon, k: t('cells.accessK'), v: t('cells.accessV') },
    { icon: HandPalmIcon, k: t('cells.guardrailsK'), v: t('cells.guardrailsV') },
    { icon: ListChecksIcon, k: t('cells.auditK'), v: t('cells.auditV') },
    { icon: CpuIcon, k: t('cells.isolatedK'), v: t('cells.isolatedV') },
    { icon: KeyIcon, k: t('cells.ssoK'), v: t('cells.ssoV') },
    { icon: PlugsIcon, k: t('cells.lockInK'), v: t('cells.lockInV') },
  ];

  return (
    <section id="trust" className="scroll-mt-16 py-14 lg:py-20">
      <div className="kx-rail-fade border-y px-4 lg:px-17">
        <div className="dark bg-muted text-foreground px-6 py-10 lg:px-11 lg:py-16">
          <h2 className="text-xl font-medium tracking-tight text-balance md:text-2xl lg:text-3xl">
            {t('title')}
            <span className="text-muted-foreground block">
              {t('titleMuted')}
            </span>
          </h2>

          <ul className="bg-border mt-10 grid grid-cols-1 gap-px border sm:grid-cols-2 lg:mt-12 lg:grid-cols-3">
            {cells.map(({ icon: Icon, k, v }) => (
              <li key={k} className="bg-muted flex flex-col gap-3 p-5 lg:p-6">
                <Icon className="size-7" aria-hidden />
                <h3 className="mt-1 text-base font-medium">{k}</h3>
                <p className="text-muted-foreground text-sm text-pretty">{v}</p>
              </li>
            ))}
            <li className="bg-muted flex flex-col items-start justify-between gap-6 p-5 sm:col-span-2 sm:flex-row sm:items-center lg:col-span-3 lg:p-6">
              <div className="flex items-center gap-5">
                <Seal
                  name="SOC 2"
                  detail="Type I"
                  note={t('sealNote')}
                  ornament="double"
                  className="text-foreground size-20 shrink-0"
                />
                <div>
                  <p className="text-base font-medium">{t('soc2Title')}</p>
                  <p className="text-muted-foreground mt-1 text-sm">
                    {t('soc2Subtitle')}
                  </p>
                </div>
              </div>
              <MarketingButton size="md" className="hit-area-y-1 shrink-0" asChild>
                <Link href="/security">{t('cta')}</Link>
              </MarketingButton>
            </li>
          </ul>
        </div>
      </div>
    </section>
  );
}
