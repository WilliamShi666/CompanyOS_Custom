'use client';

import { CaretRightIcon } from '@phosphor-icons/react';
import { formatDuration } from '@kortix/sdk';
import { createContext } from 'react';
import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';

/**
 * True over a turn's steps (`TurnToolBlocks`). Each run of steps keeps its own closed line,
 * worded as what it did ("Ran 9 commands, read 2 files"), so a turn reads like the agent's
 * narration with one line of work between sentences, the way Claude.ai draws it (KRTX-5238).
 */
export const WorkFoldContext = createContext(false);

/**
 * The "Worked for 2m 14s" line over a finished turn's work, when the reader turned on "Fold
 * finished work" in Appearance (`foldFinishedWork`). The line owns no content: `TurnToolBlocks`
 * keeps every segment in one keyed list and hides the folded ones while the line is closed, so
 * nothing remounts on a toggle and a run of steps the reader opened stays open.
 */
export function TurnWorkFold({
  durationMs,
  open,
  onToggle,
}: {
  /** `sessionTurnDurationMs(turn)`; `null` reads "Worked". */
  durationMs: number | null;
  open: boolean;
  onToggle: () => void;
}) {
  const t = useTranslations('thread');
  const duration = durationMs == null ? '' : formatDuration(durationMs);
  return (
    <button
      type="button"
      data-testid="turn-work-fold"
      aria-expanded={open}
      onClick={onToggle}
      className={cn(
        'group/work text-muted-foreground hover:text-foreground flex min-w-0 cursor-pointer items-center gap-2 self-start',
        'focus-visible:ring-ring/50 rounded-sm text-left text-sm transition-colors select-none focus-visible:ring-2 focus-visible:outline-none',
      )}
    >
      <span className="min-w-0 truncate tabular-nums">{duration ? t('workedFor', { duration }) : t('worked')}</span>
      <CaretRightIcon
        aria-hidden
        className={cn(
          'text-muted-foreground group-hover/work:text-foreground size-3.5 flex-none transition-[transform,color]',
          open && 'rotate-90',
        )}
      />
    </button>
  );
}
