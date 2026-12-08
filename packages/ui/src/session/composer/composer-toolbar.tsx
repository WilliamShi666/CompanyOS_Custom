'use client';

import { useTranslations } from '../../i18n';
import { ArrowCounterClockwiseIcon } from '@phosphor-icons/react';

import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../primitives/hover-card';
import Loading from '../../primitives/loading';
import type { ComposerCall } from '../voice/composer-call';
import { SendStopControl } from './send-stop-control';

/**
 * The composer's bottom toolbar inside the card.
 *
 *  - LEFT: `{leading}` (populated only in `'inline'` underbar placement; `null`
 *    in `'below'` placement so the inside bottom-left stays empty).
 *  - RIGHT: rewind (when rewound), `toolbarSlot` (inline only), dictation, and send/stop.
 *
 * Attach, agent, harness, model, thinking effort, and token progress live in
 * `ComposerUnderbar` (below the card in `'below'` mode, or passed as `leading`
 * in `'inline'` mode). Do not re-add pickers here — they would render twice.
 */
export interface ComposerToolbarProps {
  /** One-row `inline` composer: the two halves become the row's outer columns. */
  collapsed?: boolean;

  /** Rendered in the right cluster, ahead of send/stop. The composer passes
   *  this only for the `'inline'` underbar placement — with the `'below'`
   *  placement the slot lives on `ComposerUnderbar` instead, and handing it to
   *  both would render it twice. */
  toolbarSlot?: React.ReactNode;
  /**
   * The session sits on a rewound path. A compact Restore control renders
   * beside send/stop because send is the action that commits the path — the
   * warning lives at the moment it matters, not in a banner above the card.
   */
  rewind?: { pending?: boolean; disabled?: boolean; onRestore: () => void };
  /** Rendered in the left cluster (`ComposerUnderbar variant="inline"` in `'inline'` mode, `null` in `'below'` mode). */
  leading?: React.ReactNode;

  isSending: boolean;
  isBusy: boolean;
  onStop?: () => void;
  stopDisabled: boolean;
  /** See `SendStopControl`. */
  canStop?: boolean;
  escCount: number;
  lockForQuestion: boolean;
  questionButtonLabel?: string | null;
  /** See `SendStopControl`. */
  submitLabel?: string | null;
  questionCanAct: boolean;
  hasText: boolean;
  canSubmit: boolean;
  submitDisabled: boolean;
  disabled: boolean;
  modelUnavailable: boolean;
  /** No agent is available to this user — the send is refused. See composer.tsx. */
  agentUnavailable?: boolean;
  /** A selected upload failed. See `SendStopControl`. */
  attachmentFailed?: boolean;
  /** Why the selected model cannot take the attachments, or null. See `SendStopControl`. */
  attachmentUnsupported?: string | null;
  /** The host's voice call, offered in Send's place on an empty composer. See `SendStopControl`. */
  call?: ComposerCall;
  /** The microphone (`DictationControl`), drawn right before Send. */
  dictation?: React.ReactNode;
  /**
   * A dictation take in progress (`DictationBar`). It replaces the whole row:
   * attach, pickers, the host slot and Send all step aside, and the take
   * spans the full width. Stop stays while a turn runs.
   */
  recordingBar?: React.ReactNode;
  onSubmit: () => void;
}

export function ComposerToolbar({
  collapsed = false,
  toolbarSlot,
  rewind,
  leading,
  isSending,
  isBusy,
  onStop,
  stopDisabled,
  canStop,
  escCount,
  lockForQuestion,
  questionButtonLabel,
  submitLabel,
  questionCanAct,
  hasText,
  canSubmit,
  submitDisabled,
  disabled,
  modelUnavailable,
  agentUnavailable = false,
  attachmentFailed = false,
  attachmentUnsupported = null,
  call,
  dictation,
  recordingBar,
  onSubmit,
}: ComposerToolbarProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');

  const sendStop = (
    <SendStopControl
      isSending={isSending}
      isBusy={isBusy}
      onStop={onStop}
      stopDisabled={stopDisabled}
      canStop={canStop}
      escCount={escCount}
      lockForQuestion={lockForQuestion}
      questionButtonLabel={questionButtonLabel}
      submitLabel={submitLabel}
      questionCanAct={questionCanAct}
      hasText={hasText}
      canSubmit={canSubmit}
      submitDisabled={submitDisabled}
      disabled={disabled}
      modelUnavailable={modelUnavailable}
      agentUnavailable={agentUnavailable}
      attachmentFailed={attachmentFailed}
      attachmentUnsupported={attachmentUnsupported}
      call={call}
      onSubmit={onSubmit}
    />
  );

  if (recordingBar) {
    return (
      <div className="kortix-composer-toolbar flex items-center gap-1.5 overflow-visible">
        {recordingBar}
        {/* Stop or nothing: Send, Submit and the question action step aside. */}
        <SendStopControl
          isSending={isSending}
          isBusy={isBusy}
          onStop={onStop}
          stopDisabled={stopDisabled}
          canStop={canStop}
          stopOnly
          escCount={escCount}
          lockForQuestion={lockForQuestion}
          questionCanAct={false}
          hasText={false}
          canSubmit={false}
          submitDisabled
          disabled={disabled}
          modelUnavailable={false}
          onSubmit={onSubmit}
        />
      </div>
    );
  }

  return (
    // Collapsed (`inline` composer, one row): the toolbar dissolves (`contents`) and its two halves
    // become the row's first and last columns, either side of the editor.
    <div className={cn('kortix-composer-toolbar overflow-visible [&_button]:rounded-full', collapsed ? 'contents' : 'flex items-center justify-between gap-1')}>
      <div className={cn('flex min-w-0 items-center gap-1 overflow-visible', collapsed && 'col-start-1 row-start-1')}>
        {leading}
      </div>

      <div className={cn('flex shrink-0 items-center gap-1.5', collapsed && 'col-start-3 row-start-1')}>
        {rewind && (
          <HoverCard openDelay={0} closeDelay={0}>
            <HoverCardTrigger asChild>
              {/* The span, not the button, carries the hover: the Button base
                  sets `disabled:pointer-events-none`, so a disabled trigger
                  would never open the card that explains WHY it is disabled. */}
              <span className="inline-flex">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={rewind.pending || rewind.disabled}
                  onClick={rewind.onRestore}
                  className="text-muted-foreground hover:text-foreground gap-1.5"
                >
                  {rewind.pending ? (
                    <Loading className="size-3.5 shrink-0" />
                  ) : (
                    <ArrowCounterClockwiseIcon className="size-3.5 shrink-0" />
                  )}
                  {tI18nComplete.raw('texta76e13b98392')}
                </Button>
              </span>
            </HoverCardTrigger>
            <HoverCardContent className="px-3 py-2 text-sm text-balance">
              {rewind.disabled && !rewind.pending
                ? tI18nComplete.raw('text98433e61649a')
                : tI18nComplete.raw('text4c25090df9ea')}
            </HoverCardContent>
          </HoverCard>
        )}

        {toolbarSlot}

        {dictation}

        {sendStop}
      </div>
    </div>
  );
}
