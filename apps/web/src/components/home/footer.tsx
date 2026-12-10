'use client';

import { LanguageSwitcher } from '@/components/language-switcher';
import { KortixLogo } from '@/components/sidebar/kortix-logo';
import Link from '@/components/site-link';
import { CtaSection, type CtaContent } from '@/features/marketing/landing/cta-section';
import { useTranslations } from '@/i18n/use-translations';
import { showsMarketingLink } from '@/lib/config';
import { cn } from '@kortix/ui';
import { localizeUiCatalog } from '@kortix/ui/i18n';
import { ThemeToggle } from './theme-toggle';
import type { ReactNode } from 'react';

type FooterLinkItem = {
  label: string;
  href: string;
  external?: boolean;
};

type FooterSection = {
  title: string;
  links: FooterLinkItem[];
};

const FOOTER_SECTIONS: FooterSection[] = [
  {
    title: 'Product',
    links: [
      { label: 'Security', href: '/security' },
      { label: 'Self-hosted', href: '/self-hosted' },
      { label: 'Enterprise', href: '/enterprise' },
      { label: 'Compliance', href: '/compliance' },
      { label: 'Pricing', href: '/pricing' },
      { label: 'Download', href: '/download' },
      { label: 'Mobile', href: '/mobile' },
    ],
  },
  {
    title: 'Developers',
    links: [
      // /docs/reference/cli 404s — there is no reference/ directory. The page
      // is content/docs/cli.mdx, routed at /docs/cli.
      { label: 'Guide', href: '/docs/guide' },
      { label: 'CLI', href: '/docs/cli' },
    ],
  },
  {
    title: 'Company',
    links: [
      { label: 'Services', href: '/services' },
      { label: 'About', href: '/about' },
      { label: 'Careers', href: '/careers' },
      { label: 'Blog', href: '/blog' },
      { label: 'Changelog', href: '/changelog' },
      { label: 'Use Cases', href: '/use-cases' },
      { label: 'Brand', href: '/design-system' },
    ],
  },
  {
    title: 'Connect',
    links: [
      { label: 'X', href: 'https://x.com/kortix', external: true },
      { label: 'LinkedIn', href: 'https://linkedin.com/company/kortix', external: true },
      { label: 'Discord', href: 'https://discord.com/invite/RvFhXUdZ9H', external: true },
      { label: 'Status', href: 'https://status.kortix.com', external: true },
      { label: 'Contact', href: '/contact' },
      { label: 'Terms', href: '/legal/terms' },
      { label: 'Privacy', href: '/legal?tab=privacy' },
    ],
  },
];

const FOOTER_NAV_KEYS: Readonly<Record<string, string>> = {
  Product: 'menu.product',
  Security: 'menu.security',
  'Self-hosted': 'menu.selfHosted',
  Enterprise: 'menu.enterprise',
  Compliance: 'menu.compliance',
  Pricing: 'footer.pricing',
  Download: 'menu.download',
  Mobile: 'menu.mobile',
  Developers: 'footer.developers',
  Guide: 'menu.guide',
  CLI: 'footer.cli',
  Company: 'menu.company',
  Services: 'footer.services',
  About: 'menu.about',
  Careers: 'menu.careers',
  Blog: 'menu.blog',
  Changelog: 'menu.changelog',
  'Use Cases': 'footer.useCasesTitle',
  Brand: 'footer.brand',
  Connect: 'footer.connect',
  X: 'footer.x',
  LinkedIn: 'footer.linkedIn',
  Discord: 'footer.discord',
  Status: 'footer.status',
  Contact: 'menu.contact',
  Terms: 'footer.terms',
  Privacy: 'footer.privacy',
};

function FooterLink({ label, href, external }: FooterLinkItem) {
  const className = cn(
    'text-foreground hover:text-muted-foreground flex w-full min-w-0 items-baseline py-1 text-sm whitespace-nowrap transition-colors duration-normal ease-out',
  );

  if (external) {
    return (
      <Link href={href} target="_blank" rel="noopener noreferrer" className={className}>
        <span className="min-w-0">{label}</span>
      </Link>
    );
  }

  return (
    <Link href={href} className={className}>
      <span className="min-w-0">{label}</span>
    </Link>
  );
}

/**
 * `cta` replaces the closing call to action's copy and actions (see `CtaSection`).
 * `linkOrigin` prefixes the mark and every internal link: a page served on
 * another host (loopmaxxing.sh) links to kortix.com instead of to paths that
 * host only redirects. `themeToggle` hides the theme switch on a page that is
 * always dark. `footerContent` replaces the footer grid below the closing CTA.
 */
const Footer = ({ cta, linkOrigin = '', themeToggle = true, footerContent }: { cta?: CtaContent; linkOrigin?: string; themeToggle?: boolean; footerContent?: ReactNode } = {}) => {
  const tI18nHardcoded = useTranslations('hardcodedUi');
  const tPublicNav = useTranslations('publicNav');
  const footerSections = localizeUiCatalog(FOOTER_SECTIONS, tPublicNav, FOOTER_NAV_KEYS);
  const currentYear = new Date().getFullYear();

  return (
    <section className="from-card to-background relative overflow-hidden border-t bg-linear-to-b from-30% to-90% pt-12">
      <CtaSection content={cta} />

      {/* Polar's layout: the mark top left, the copyright and theme switch
          pinned to the bottom of the same column; the link groups in a grid
          on the right. */}
      <footer id="site-footer" className="relative z-10">
        {footerContent ?? <div className="mx-auto grid max-w-7xl grid-cols-1 gap-12 px-6 pt-12 pb-16 lg:grid-cols-12">
          <div className="flex flex-col justify-between gap-12 lg:col-span-5">
            <Link
              href={linkOrigin || '/'}
              aria-label={tPublicNav('aria.home')}
              className="text-foreground outline-ring w-fit rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              <KortixLogo size={22} variant="logomark" />
            </Link>

            <div className="flex flex-wrap items-center gap-4">
              <small className="text-muted-foreground text-sm">
                {tI18nHardcoded.raw('autoComponentsHomeFooterJsxTextCopye99743e8')}
                {currentYear} {tI18nHardcoded.raw('i18nComplete.textab54cf5e1d9d')}
              </small>
              {themeToggle ? <ThemeToggle variant="compact" systemTheme={false} /> : null}
              <LanguageSwitcher align="start" />
            </div>
          </div>

          <nav aria-label={tPublicNav('aria.footer')} className="lg:col-span-7">
            <div className="grid grid-cols-2 gap-x-6 gap-y-12 md:grid-cols-4">
              {footerSections.map((section) => (
                <div key={section.title} className="min-w-0">
                  <h3 className="text-muted-foreground text-sm">{section.title}</h3>
                  <ul className="mt-4 flex flex-col gap-1">
                    {section.links.map((link) =>
                      (process.env.NEXT_PUBLIC_USE_CASES_ENABLED === 'false' &&
                        link.href === '/use-cases') ||
                      !showsMarketingLink(link.href) ? null : (
                        <li key={link.href}>
                          <FooterLink {...link} href={link.external ? link.href : `${linkOrigin}${link.href}`} />
                        </li>
                      ),
                    )}
                  </ul>
                </div>
              ))}
            </div>
          </nav>
        </div>}
      </footer>
    </section>
  );
};

export default Footer;
