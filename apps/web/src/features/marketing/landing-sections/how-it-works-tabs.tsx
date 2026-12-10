'use client';

import { StepComputer } from '@/features/marketing/how-it-work/step/step-computer';
import { StepConnectors } from '@/features/marketing/how-it-work/step/step-connectors';
import { StepApps } from '@/features/marketing/how-it-work/step/step-apps';
import { StepModels } from '@/features/marketing/how-it-work/step/step-models';
import { StepSourceOfTruth } from '@/features/marketing/how-it-work/step/step-source-of-truth';
import { useTranslations } from '@/i18n/use-translations';
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

const TAB_DEFS: {
  id: string;
  titleKey: string;
  descKey: string;
  panel: () => ReactNode;
  /** No frame: the panel paints the whole area and may overflow it. */
  bare?: boolean;
}[] = [
  {
    id: 'source',
    titleKey: 'tabs.sourceTitle',
    descKey: 'tabs.sourceDesc',
    panel: () => <StepSourceOfTruth />,
    bare: true,
  },
  {
    id: 'context',
    titleKey: 'tabs.contextTitle',
    descKey: 'tabs.contextDesc',
    panel: () => <StepConnectors />,
    bare: true,
  },
  {
    id: 'models',
    titleKey: 'tabs.modelsTitle',
    descKey: 'tabs.modelsDesc',
    panel: () => <StepModels />,
    bare: true,
  },
  {
    id: 'computer',
    titleKey: 'tabs.computerTitle',
    descKey: 'tabs.computerDesc',
    panel: () => <StepComputer />,
    bare: true,
  },
  {
    id: 'apps',
    titleKey: 'tabs.appsTitle',
    descKey: 'tabs.appsDesc',
    panel: () => <StepApps />,
    bare: true,
  },
];

/**
 * How it works, after Buio's DeveloperTabs: a two-tone heading and a list of
 * tabs on the left, the selected tab's product panel centred in a plain
 * rectangle on the right, inside a band whose top and bottom hairlines cross
 * the page. The panels are the existing how-it-work step visuals; each
 * plays once when it mounts in view.
 */
export function HowItWorksTabs() {
  const t = useTranslations('homeLanding.howItWorks');
  const [selected, setSelected] = useState(0);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // Arrow keys move along the tablist (WAI-ARIA tabs, automatic activation).
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = (selected + step + TAB_DEFS.length) % TAB_DEFS.length;
    setSelected(next);
    tabRefs.current[next]?.focus();
  };

  const tab = TAB_DEFS[selected];

  return (
    <section id="how-it-works" className="scroll-mt-16 py-14 lg:py-20">
      {/* Band row: hairlines across the whole page, like the hero band. */}
      <div className="kx-rail-fade relative border-y px-4 lg:px-17">
        <div className="grid grid-cols-1 lg:grid-cols-2">
          <div className="px-4 py-12 lg:px-11 lg:py-16 lg:pr-12">
            <h2 className="text-foreground text-xl font-medium tracking-tight text-balance md:text-2xl lg:text-3xl">
              {t('title')}
              <span className="text-muted-foreground block">
                {t('titleMuted')}
              </span>
            </h2>

            <div
              role="tablist"
              aria-label={t('tablistAriaLabel')}
              aria-orientation="vertical"
              onKeyDown={onKeyDown}
              className="mt-12 flex flex-col gap-8"
            >
              {TAB_DEFS.map((item, i) => (
                <button
                  key={item.id}
                  ref={(el) => {
                    tabRefs.current[i] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`how-tab-${item.id}`}
                  aria-controls="how-panel"
                  aria-selected={i === selected}
                  tabIndex={i === selected ? 0 : -1}
                  onClick={() => setSelected(i)}
                  className="outline-ring duration-moderate w-full rounded-sm text-left opacity-50 transition-opacity ease-out hover:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-4 aria-selected:opacity-100"
                >
                  <h3 className="text-foreground text-base font-medium text-pretty">
                    {t(item.titleKey)}
                  </h3>
                  <p className="text-muted-foreground mt-2 text-sm text-balance">
                    {t(item.descKey)}
                  </p>
                </button>
              ))}
            </div>
          </div>

          {/* A plain rectangle; the selected tab's panel sits in its centre.
              Keyed by tab so the panel remounts and plays from the start. */}
          <div
            role="tabpanel"
            id="how-panel"
            aria-labelledby={`how-tab-${tab.id}`}
            className="bg-card flex items-center justify-center border-t p-4 sm:p-8 lg:border-t-0 lg:border-l lg:p-12"
          >
            <div
              key={tab.id}
              className={
                tab.bare
                  ? 'relative flex h-96 w-full min-w-0 flex-col xl:h-112'
                  : 'bg-background flex h-96 w-full min-w-0 flex-col overflow-hidden rounded-lg border xl:h-112'
              }
            >
              {tab.panel()}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
