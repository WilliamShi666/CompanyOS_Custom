import {
  ArrowClockwiseIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CursorIcon,
  DotsThreeVerticalIcon,
  GlobeSimpleIcon,
  PlusIcon,
  PuzzlePieceIcon,
  SlidersHorizontalIcon,
  XIcon,
} from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { Kortix } from '../icons/kortix';
import { cn } from '../lib/utils';

/**
 * What the person sees while a session works in their Chrome. One Chrome
 * window, read top to bottom:
 *
 *   1. the tab strip, with the blue Kortix tab group and its tab;
 *   2. the toolbar, with the Kortix extension pinned beside the address;
 *   3. the page, where the Kortix cursor presses a button and the control bar
 *      offers Take over and Stop;
 *   4. the Kortix side panel, with what the person asked for.
 *
 * Static, decorative, built from tokens. Blue marks the agent only. The parts
 * follow the extension (`apps/chrome-extension/src/overlay.ts`,
 * `pages/sidepanel.html`). The side panel shows only where the picture is wide
 * enough for it.
 *
 * The strip is the gray surface and the active tab joins the toolbar on the
 * page surface, as in Chrome's light theme. Both come from tokens, so in dark
 * the strip is the lighter of the two.
 */
const MOCK_URL = 'shop.example.com/returns';
const STRIP = 'bg-muted';
const TOOLBAR = 'bg-background';
const WELL = 'bg-muted';

/** A line of placeholder text. */
function Bar({ className }: { className?: string }) {
  return <span className={cn('bg-muted block h-2 rounded-sm', className)} />;
}

export function ChromeMock({ className }: { className?: string }) {
  const t = useTranslations('appsModal.mock');
  // "Kortix · Return my order": the group carries the name, the side panel the request.
  const [name, task] = t('group').split(' · ');

  return (
    <div aria-hidden="true" className={cn('@container overflow-hidden rounded-lg border', className)}>
      <div className={cn('flex items-end gap-2 px-3 pt-2', STRIP)}>
        <span className="flex shrink-0 items-center gap-1.5 self-center pb-2">
          <span className="bg-border size-2.5 rounded-full" />
          <span className="bg-border size-2.5 rounded-full" />
          <span className="bg-border size-2.5 rounded-full" />
        </span>
        <span className="bg-kortix-base/15 mb-2 shrink-0 rounded-sm px-2 py-0.5 text-xs font-medium">{name}</span>
        <span className={cn('flex w-40 min-w-0 items-center gap-2 rounded-t-lg px-3 py-2', TOOLBAR)}>
          <GlobeSimpleIcon className="text-muted-foreground size-3.5 shrink-0" />
          <span className="bg-border block h-2 min-w-0 flex-1 rounded-sm" />
          <XIcon className="text-muted-foreground size-3 shrink-0" />
        </span>
        <PlusIcon className="text-muted-foreground mb-2.5 size-3.5 shrink-0" />
      </div>

      <div className={cn('flex items-center gap-2.5 border-b px-3 py-2', TOOLBAR)}>
        <ArrowLeftIcon className="text-muted-foreground size-4 shrink-0" />
        <ArrowRightIcon className="text-border size-4 shrink-0" />
        <ArrowClockwiseIcon className="text-muted-foreground size-4 shrink-0" />
        <span
          className={cn(
            'text-muted-foreground flex min-w-0 flex-1 items-center gap-2 rounded-full px-3 py-1.5 text-xs',
            WELL,
          )}
        >
          <SlidersHorizontalIcon className="size-3.5 shrink-0" />
          <span className="truncate">{MOCK_URL}</span>
        </span>
        <span className="bg-kortix-base/15 flex size-7 shrink-0 items-center justify-center rounded-full">
          <Kortix className="size-4" />
        </span>
        <PuzzlePieceIcon className="text-muted-foreground size-4 shrink-0" />
        <span className="bg-border size-5 shrink-0 rounded-full" />
        <DotsThreeVerticalIcon className="text-muted-foreground size-4 shrink-0" />
      </div>

      <div className="bg-background flex min-h-72">
        <div className="relative min-w-0 flex-1 space-y-4 p-5 pb-16">
          <Bar className="h-3 w-28" />
          <div className="flex items-center gap-3 rounded-md border p-3">
            <span className="bg-muted size-10 shrink-0 rounded-sm" />
            <span className="min-w-0 flex-1 space-y-2">
              <Bar className="w-24" />
              <Bar className="w-14" />
            </span>
            <span className="border-ring ring-ring/15 relative shrink-0 rounded-md border px-2.5 py-1 text-xs font-medium ring-3">
              {t('button')}
              {/* Under the button's right corner: the cursor never covers the label. */}
              <span className="absolute top-full right-1 -mt-0.5 flex flex-col items-end">
                <CursorIcon weight="fill" className="text-kortix-base size-4" />
                <span className="bg-popover -mt-0.5 rounded-full border px-1.5 py-0.5 text-xs font-normal">
                  Kortix
                </span>
              </span>
            </span>
          </div>
          <div className="flex items-center gap-3 rounded-md border p-3">
            <span className="bg-muted size-10 shrink-0 rounded-sm" />
            <span className="min-w-0 flex-1 space-y-2">
              <Bar className="w-32" />
              <Bar className="w-16" />
            </span>
          </div>
          <span className="absolute inset-x-4 bottom-4 flex justify-end">
            <span className="bg-popover flex max-w-full min-w-0 items-center gap-2 rounded-lg border py-1 pr-1 pl-3 text-xs">
              <span className="bg-kortix-base size-1.5 shrink-0 rounded-full" />
              <span className="truncate">{t('working')}</span>
              <span className="bg-muted shrink-0 rounded-sm px-2 py-1">{t('takeOver')}</span>
              <span className="bg-muted shrink-0 rounded-sm px-2 py-1">{t('stop')}</span>
            </span>
          </span>
        </div>

        <div className={cn('hidden w-52 shrink-0 flex-col border-l @lg:flex', TOOLBAR)}>
          <div className="flex items-center gap-2 border-b px-3 py-2.5 text-xs font-medium">
            <Kortix className="size-4 shrink-0" />
            <span className="flex-1">{name}</span>
            <XIcon className="text-muted-foreground size-3.5 shrink-0" />
          </div>
          <div className="flex flex-1 flex-col gap-4 p-3">
            <span className={cn('max-w-full self-end truncate rounded-lg px-2.5 py-1.5 text-xs', WELL)}>{task}</span>
            <span className="space-y-2">
              <span className="bg-border block h-2 w-32 rounded-sm" />
              <span className="bg-border block h-2 w-24 rounded-sm" />
            </span>
          </div>
          <div className="p-3 pt-0">
            <span className={cn('block h-8 rounded-lg', WELL)} />
          </div>
        </div>
      </div>
    </div>
  );
}
