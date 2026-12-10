import { useTranslations } from '@/i18n/use-translations';
// Sample data only: Northwind is the sample company, owners are numbers. One
// row carries the kortix-orange "needs attention" mark (color.md status table).
const PROPOSAL_DEFS = [
  { id: 'p1', nameKey: 'p1', ownerKey: 'owner1', stageKey: 'stageSigned', attention: false },
  { id: 'p2', nameKey: 'p2', ownerKey: 'owner2', stageKey: 'stageWaitingLegal', attention: true },
  { id: 'p3', nameKey: 'p3', ownerKey: 'owner3', stageKey: 'stageDraft', attention: false },
  { id: 'p4', nameKey: 'p4', ownerKey: 'owner1', stageKey: 'stageSent', attention: false },
  { id: 'p5', nameKey: 'p5', ownerKey: 'owner4', stageKey: 'stageSigned', attention: false },
] as const;

/** An internal App as an agent ships it: its URL, then a live table. */
export function StepApps() {
  const tMarketing = useTranslations('hardcodedUi.i18nComplete');
  const tApps = useTranslations('homeLanding.stepApps');

  return (
    <div className="bg-background flex h-full w-full flex-col overflow-hidden rounded-lg border">
      <div className="flex items-center gap-2 border-b px-4 py-3">
        <span className="bg-muted size-2 rounded-full" />
        <span className="bg-muted size-2 rounded-full" />
        <span className="bg-muted size-2 rounded-full" />
        <span className="text-muted-foreground ml-2 truncate font-mono text-xs">
          {tMarketing('textdef8f9061294')}
        </span>
      </div>
      <div className="flex items-baseline justify-between px-4 pt-4">
        <p className="text-foreground text-sm font-medium">{tMarketing('text23caaccd7b6e')}</p>
        <p className="text-muted-foreground text-xs">{tMarketing('text5ac2ceb659a9')}</p>
      </div>
      <ul className="mt-3 divide-y border-t">
        {PROPOSAL_DEFS.map((row) => (
          <li
            key={row.id}
            className="grid grid-cols-[1fr_auto] items-center gap-3 px-4 py-3 text-sm sm:grid-cols-[1fr_4.5rem_8rem]"
          >
            <span className="text-foreground truncate">{tApps(row.nameKey)}</span>
            <span className="text-muted-foreground hidden text-xs sm:block">{tApps(row.ownerKey)}</span>
            <span className="text-muted-foreground flex items-center gap-2 text-xs">
              {row.attention ? (
                <span
                  className="bg-kortix-orange size-1.5 rounded-full"
                  aria-label={tMarketing('textc1ebc7817870')}
                />
              ) : null}
              {tApps(row.stageKey)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
