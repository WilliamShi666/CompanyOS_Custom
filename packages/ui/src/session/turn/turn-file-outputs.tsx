'use client';

import type { SessionLogBlock, ToolCallBlock } from '@kortix/sdk';
import { memo, useMemo, useState } from 'react';
import { useTranslations } from '../../i18n';
import { useFilePreviewStore } from '../../internal/stores/file-preview-store';
import { deriveOutputs, type OutputItem } from '../panel/shared/derive-panels';
import { sortOutputs } from '../panel/shared/output-priority';
import { ActivityFileChip } from './activity-file-chips';

export const MAX_VISIBLE_TURN_FILES = 6;

export type TurnFileOutputItem = OutputItem & { kind: 'file'; path: string };

/**
 * Pure derivation of the settled file-backed outputs a turn created or updated
 * (excluding explicitly `show`n files, which already render inline in the turn).
 */
export function deriveTurnFileOutputs(blocks: ReadonlyArray<SessionLogBlock>): TurnFileOutputItem[] {
  const calls: ToolCallBlock[] = [];
  for (const block of blocks) {
    if (block.type === 'tool_call') calls.push(block);
  }
  if (calls.length === 0) return [];
  const fileOutputs = deriveOutputs(calls).filter(
    (item): item is TurnFileOutputItem =>
      item.kind === 'file' && typeof item.path === 'string' && item.path.length > 0 && !item.shown,
  );
  return sortOutputs(fileOutputs) as TurnFileOutputItem[];
}

/**
 * Compact inline file bar at the bottom of a settled assistant turn.
 *
 * Uses `useFilePreviewStore((s) => s.openPreview)` directly and deliberately
 * does NOT subscribe to `SessionPanelContext`, so memoized `SessionTurn` rows
 * never re-render when panel state changes.
 */
function TurnFileOutputsImpl({ blocks }: { blocks: ReadonlyArray<SessionLogBlock> }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tTurnFiles = useTranslations('turnFileOutputs' as never);
  const openPreview = useFilePreviewStore((s) => s.openPreview);
  const files = useMemo(() => deriveTurnFileOutputs(blocks), [blocks]);
  const [expanded, setExpanded] = useState(false);

  if (files.length === 0) return null;

  const hasOverflow = files.length > MAX_VISIBLE_TURN_FILES;
  const visible = expanded ? files : files.slice(0, MAX_VISIBLE_TURN_FILES);
  const hiddenCount = files.length - MAX_VISIBLE_TURN_FILES;
  const filesLabel = tI18nComplete.raw('textabc7e9892806');

  return (
    <section
      className="mt-3 space-y-2"
      data-testid="turn-file-outputs"
      aria-label={filesLabel}
    >
      <div className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
        <span>{filesLabel}</span>
        <span className="tabular-nums">{files.length}</span>
      </div>
      <ul className="flex flex-wrap items-center gap-2">
        {visible.map((file) => (
          <ActivityFileChip key={file.path} path={file.path} onOpen={openPreview} />
        ))}
        {hasOverflow && (
          <li>
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
              className="border-border bg-background text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:ring-ring/50 inline-flex h-[46px] cursor-pointer items-center rounded-md border px-3 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:outline-none"
            >
              {expanded
                ? tI18nComplete.raw('text94ea9b1d33a0')
                : tTurnFiles('moreCount' as never, { count: hiddenCount } as never)}
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}

export const TurnFileOutputs = memo(TurnFileOutputsImpl);
TurnFileOutputs.displayName = 'TurnFileOutputs';
