import { Band, Heading } from '@/features/marketing/kit/page-frame';
import { useTranslations } from '@/i18n/use-translations';
import {
  ArrowRightIcon,
  CheckIcon,
  CodeIcon,
  ShieldCheckIcon,
  UsersThreeIcon,
} from '@phosphor-icons/react/dist/ssr';
import Link from 'next/link';

/** The three pillars: each name is the cell's headline, its meaning under it. */
export function PillarsBand() {
  const tMarketing = useTranslations('hardcodedUi.i18nComplete');
  const t = useTranslations('homeLanding.pillars');
  const pillars = [
    {
      id: 'multiplayer',
      href: '/multiplayer',
      icon: UsersThreeIcon,
      name: t('multiplayer.name'),
      line: t('multiplayer.line'),
      body: tMarketing('textcdd1c348fade'),
      facts: [
        t('multiplayer.fact0'),
        t('multiplayer.fact1'),
        t('multiplayer.fact2'),
        t('multiplayer.fact3'),
      ],
    },
    {
      id: 'company-as-code',
      href: '/framework',
      icon: CodeIcon,
      name: tMarketing('text6007b5baf3f3'),
      line: t('code.line'),
      body: tMarketing('texte6a48bfb5ab1'),
      facts: [
        t('code.fact0'),
        t('code.fact1'),
        t('code.fact2'),
        t('code.fact3'),
      ],
    },
    {
      id: 'sovereign',
      href: '/sovereign',
      icon: ShieldCheckIcon,
      name: t('sovereign.name'),
      line: t('sovereign.line'),
      body: tMarketing('textc61528adb57c'),
      facts: [
        t('sovereign.fact0'),
        t('sovereign.fact1'),
        t('sovereign.fact2'),
        t('sovereign.fact3'),
      ],
    },
  ] as const;

  return (
    <section id="pillars" className="scroll-mt-16 py-14 lg:py-20">
      <Heading
        title={tMarketing('textbf8abe5b1667')}
        titleMuted={t('titleMuted')}
      />
      <Band className="mt-12">
        <ul className="bg-border grid grid-cols-1 gap-px lg:grid-cols-3">
          {pillars.map(({ id, href, icon: Icon, name, line, body, facts }) => (
            <li
              key={id}
              id={id}
              className="bg-background flex scroll-mt-16 flex-col gap-5 p-6 lg:p-11"
            >
              <Icon className="text-kortix-base size-6" aria-hidden />
              <h3 className="text-foreground text-2xl font-medium tracking-tight text-balance">
                {name}
                <span className="text-muted-foreground block text-lg">{line}</span>
              </h3>
              <p className="text-muted-foreground text-base text-pretty">{body}</p>
              <ul className="mt-auto flex flex-col gap-2 text-sm">
                {facts.map((fact) => (
                  <li key={fact} className="text-foreground flex items-start gap-2">
                    <CheckIcon className="text-kortix-base mt-0.5 size-4 shrink-0" aria-hidden />
                    {fact}
                  </li>
                ))}
              </ul>
              <Link
                href={href}
                className="text-foreground hover:text-muted-foreground outline-ring duration-normal inline-flex w-fit items-center gap-1.5 rounded-sm text-sm font-medium transition-colors ease-out focus-visible:outline-2 focus-visible:outline-offset-2"
              >
                {tMarketing('text1445799c033a')}
                <ArrowRightIcon className="size-3.5" aria-hidden />
                <span className="sr-only">
                  {tMarketing('texta4262e1c9bcb')} {name}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </Band>
    </section>
  );
}
