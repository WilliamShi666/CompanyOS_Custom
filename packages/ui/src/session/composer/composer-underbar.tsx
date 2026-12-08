'use client';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { useUiHostConfig } from '../../providers/ui-provider';

import type { HarnessId, SessionLogMessage } from '@kortix/sdk';
import type { Agent, FlatModel, ProviderListResponse } from '@kortix/sdk/react';
import { PaperclipIcon as Paperclip } from '@phosphor-icons/react';

import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { ModelSelector, type ModelDefaultControls } from '../models/model-selector';
import { AgentSelector } from './agent-selector';
import { ComposerAttachMenu } from './composer-attach-menu';
import type { MentionCategoryId } from './menus/mention-categories';
import { ChatInputControl, type ChatInputControlProps } from './chat-input/chat-input-control';
import { NO_AGENT_ACCESS_MESSAGE } from './composer-agent-access';
import { HarnessSelector, type HarnessOptions } from './harness-selector';
import { ReasoningEffortSelector } from './reasoning-effort-selector';
import { TokenProgress } from './token-progress';
import { useUploadShortcut } from './use-upload-shortcut';
import { useRef } from 'react';

/** `AgentSelector.onSelect` is required, but a picker with no host handler
 *  never calls it. Module-level so the memoized selector isn't handed a fresh
 *  inline arrow on every keystroke in the editor above it. */
const NO_AGENT_SELECT = () => {};

/** Stable identity so the empty roster doesn't remount the picker per render. */
const EMPTY_AGENTS: Agent[] = [];
const EMPTY_VARIANTS: string[] = [];

/**
 * The row directly BELOW the composer card.
 *
 * What you BRING to the message — files, agent, harness, model, thinking
 * effort — sits left; what it COSTS — the context ring — sits hard right.
 * Extracted rather than inlined into `composer.tsx` for one concrete reason:
 * `Composer` cannot mount without an `AuthProvider` (`useRuntimeSessions`), so
 * the matrix-row-18 regression test — the ring must never be hidden at a
 * breakpoint — would have had nothing to render. See `composer-underbar.test.tsx`.
 */
export interface ComposerUnderbarProps {
  onAttachClick: () => void;
  /** Categories the `+` menu offers; empty keeps the plain attach button. */
  mentionCategories?: readonly MentionCategoryId[];
  /** Types `@files:` into the editor so the scoped `@` list opens. */
  onMentionCategory?: (id: MentionCategoryId) => void;
  /** No agent control: see `SessionChatInputProps.hideAgentPicker`. */
  hideAgentPicker?: boolean;

  /** Already filtered to non-hidden, non-subagent agents (`primaryAgents` in
   *  composer.tsx) — this component does no further filtering. */
  agents: Agent[];
  selectedAgent: string | null;
  /** The project's default agent: the picker keeps it beside the primary agents. */
  defaultAgent?: string | null;
  agentMenuOpen?: boolean;
  onAgentMenuOpenChange?: (open: boolean) => void;
  onAgentChange?: (agentName: string | null) => void;
  /**
   * The roster loaded and this user may run NOTHING here (deny-by-default
   * project agents). The picker is rendered anyway — disabled, saying so —
   * because hiding it is what made the empty case indistinguishable from a
   * normal composer right up to the server's 403.
   */
  noAccessibleAgents?: boolean;
  /** The agent is fixed (a DM): the picker names `selectedAgent` and offers no other. */
  agentLocked?: boolean;

  /** The agent runs a program (`run`), not a model: draws neither harness, model nor effort. */
  noModel?: boolean;
  disabled?: boolean;

  /** Selected execution harness for new sessions, or the active session's harness when locked. */
  harness?: HarnessId | null;
  onHarnessChange?: (harness: HarnessId) => void;
  harnessOptions?: HarnessOptions;
  onHarnessOptionsChange?: (options: HarnessOptions) => void;
  harnessLocked?: boolean;
  onStartNewWithHarness?: (harness: HarnessId) => void;

  messages: SessionLogMessage[] | undefined;
  models: FlatModel[];
  modelsLoading?: boolean;
  onRetryModels?: () => void;
  selectedModel: { providerID: string; modelID: string } | null;
  onModelChange?: (model: { providerID: string; modelID: string } | null) => void;
  modelDefaultControls?: ModelDefaultControls;
  providers?: ProviderListResponse;
  modelRequired?: boolean;
  modelMenuOpen?: boolean;
  onModelMenuOpenChange?: (open: boolean) => void;
  reasoningMenuOpen?: boolean;
  onReasoningMenuOpenChange?: (open: boolean) => void;
  variants?: string[];
  selectedVariant?: string | null;
  onVariantChange?: (variant: string | null) => void;
  projectId?: string;
  onContextClick?: () => void;
  /**
   * `'row'` (default) is the rail beneath the card: `justify-between`, so the
   * left cluster holds attachments/pickers and the right cluster holds the
   * context ring.
   *
   * `'inline'` is the same controls folded onto `ComposerToolbar`'s `leading`
   * slot inside compact inline composers (e.g. subagent dialog).
   */
  variant?: 'row' | 'inline';
  /** See `SessionChatInputProps.agentPickerCompact`. */
  agentPickerCompact?: boolean;
  toolbarSlot?: React.ReactNode;
  /** Right of the pickers: the session's agents line. Same row, no added height. */
  agentsSlot?: React.ReactNode;
  /**
   * The `chat_input` flag is on: one control for the agent, model, effort and
   * session overrides takes the agent picker's place. The underbar then omits
   * duplicate standalone model and effort pickers while keeping the harness selector.
   */
  chatInput?: Omit<ChatInputControlProps, 'agents' | 'selectedAgent' | 'onAgentChange' | 'unavailableHint' | 'agentLocked'>;
  /** A dictation take is running: keep the row's height, show nothing, take no input. */
  hidden?: boolean;
}

export function ComposerUnderbar({
  onAttachClick,
  mentionCategories,
  onMentionCategory,
  hideAgentPicker = false,
  agents,
  selectedAgent,
  defaultAgent,
  agentMenuOpen,
  onAgentMenuOpenChange,
  onAgentChange,
  noAccessibleAgents = false,
  agentLocked = false,
  noModel = false,
  disabled = false,
  harness,
  onHarnessChange,
  harnessOptions,
  onHarnessOptionsChange,
  harnessLocked = false,
  onStartNewWithHarness,
  messages,
  models,
  modelsLoading,
  onRetryModels,
  selectedModel,
  onModelChange,
  modelDefaultControls,
  providers,
  modelRequired = false,
  modelMenuOpen,
  onModelMenuOpenChange,
  reasoningMenuOpen,
  onReasoningMenuOpenChange,
  variants = EMPTY_VARIANTS,
  selectedVariant = null,
  onVariantChange,
  projectId,
  onContextClick,
  variant = 'row',
  agentPickerCompact = false,
  toolbarSlot,
  agentsSlot,
  chatInput,
  hidden = false,
}: ComposerUnderbarProps) {
  const t = useTranslations('threads');
  const { contextMeterEnabled, modelPickerEnabled } = useUiHostConfig();
  const showHarness =
    !noModel && (harness !== undefined || onHarnessChange !== undefined || harnessLocked);
  const showModel =
    !noModel && !chatInput && modelPickerEnabled && (models.length > 0 || modelRequired) && !!onModelChange;
  // Either `/` palette row opens the one merged popover.
  const pickerOpen =
    modelMenuOpen === undefined && reasoningMenuOpen === undefined
      ? undefined
      : !!(modelMenuOpen || reasoningMenuOpen);
  const onPickerOpenChange = (next: boolean) => {
    onModelMenuOpenChange?.(next);
    if (!next) onReasoningMenuOpenChange?.(false);
  };

  /*
    The agent picker is UNCONDITIONAL. It used to earn its slot
    (`agents.length > 0 && onAgentChange`), and that condition is exactly how
    a prompt went out with no agent on screen: the roster came back empty for a
    member with no grant, the control vanished,
    the composer looked entirely normal, and the server ran its manifest
    default. Nothing may send until the agent that will run is VISIBLE, so the
    control that shows it cannot be conditional. An empty roster renders it
    inert (see `AgentSelector`), never absent.
  */

  /*
    The horizontal padding here is an OPTICAL value, tuned by eye, not a
    derived one — leave it to whoever is looking at the screen. What it is
    fighting, for context: this row is a sibling of the card, so it measures
    from the card's BORDER, while the toolbar's controls measure from the
    card's content box (`composer.tsx`'s inner column `px-2`, plus whatever the
    toolbar row itself carries). The two rails therefore do not agree for free,
    and this padding is what reconciles them. If the composer's inner padding
    ever changes, this is the value that has to move with it.

    The one hard rule: no `hidden`/`sm:` display class on this row or anything
    between it and the ring. That exact regression removed the only route to
    the context modal on a phone, and `composer-underbar.test.tsx` asserts it.
    Same reason the gutter above (`COMPOSER_SHELL_CLASS`) may be trimmed by a
    breakpoint but never zeroed by one.
  */
  const inline = variant === 'inline';
  // ⌘U / Ctrl+U opens this composer's file picker (`use-upload-shortcut.ts`).
  const rowRef = useRef<HTMLDivElement>(null);
  useUploadShortcut(rowRef, onAttachClick, !hidden);

  return (
    // `kortix-composer-underbar` is not decoration — `styles/components.css` hangs the
    // coarse-pointer 40×40 minimum off it. Without the class this row's
    // buttons stayed 32px on touch while the identical controls inside
    // `.kortix-composer-toolbar` were 40px.
    <div
      ref={rowRef}
      // A dictation take hides the row but keeps its height, so the card does not move.
      inert={hidden}
      aria-hidden={hidden || undefined}
      className={cn(
        inline
          ? // `shrink-0`: the model name truncates first (`ModelSelector`), never the agent.
            'kortix-composer-underbar flex shrink-0 items-center gap-1 [&_button]:rounded-full'
          : 'kortix-composer-underbar flex items-center justify-between gap-2 px-px pt-1.5 pb-2 [&_button]:rounded-full',
        hidden && 'invisible',
      )}
    >
      <div className={cn('flex min-w-0 items-center gap-1', !inline && 'flex-1 flex-wrap')}>
        {mentionCategories?.length && onMentionCategory ? (
          <ComposerAttachMenu
            categories={mentionCategories}
            onAttachClick={onAttachClick}
            onPickCategory={onMentionCategory}
          />
        ) : (
        <Hint side="top" label={t('attachFiles')}>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onAttachClick}
            aria-label={t('attachFiles')}
          >
            <Paperclip className="size-4 shrink-0" />
          </Button>
        </Hint>
        )}

        {hideAgentPicker ? null : chatInput ? (
          <ChatInputControl
            {...chatInput}
            agents={noAccessibleAgents ? EMPTY_AGENTS : agents}
            selectedAgent={selectedAgent}
            onAgentChange={agentLocked ? undefined : onAgentChange}
            agentLocked={agentLocked}
            unavailableHint={noAccessibleAgents ? NO_AGENT_ACCESS_MESSAGE : undefined}
          />
        ) : (
          <AgentSelector
            compact={agentPickerCompact}
            // A fixed agent (a DM): the picker lists only it.
            agents={noAccessibleAgents ? EMPTY_AGENTS : agentLocked ? fixedAgentRoster(agents, selectedAgent) : agents}
            selectedAgent={selectedAgent}
            defaultAgent={defaultAgent}
            open={agentMenuOpen}
            onOpenChange={onAgentMenuOpenChange}
            onSelect={onAgentChange ?? NO_AGENT_SELECT}
            triggerLabelClassName="max-w-[7rem]"
            unavailableHint={noAccessibleAgents ? NO_AGENT_ACCESS_MESSAGE : undefined}
          />
        )}

        {showHarness && (
          <HarnessSelector
            harness={harness}
            onSelect={onHarnessChange}
            harnessOptions={harnessOptions}
            onHarnessOptionsChange={onHarnessOptionsChange}
            locked={harnessLocked}
            onStartNewWithHarness={onStartNewWithHarness}
            disabled={disabled}
          />
        )}

        {showModel && (
          <ModelSelector
            models={models}
            modelsLoading={modelsLoading}
            onRetryModels={onRetryModels}
            selectedModel={selectedModel}
            onSelect={onModelChange!}
            providers={providers}
            defaultControls={modelDefaultControls}
            triggerLabelClassName="max-w-[7rem]"
            projectId={projectId}
            offerProviderAccounts
            open={pickerOpen}
            onOpenChange={onPickerOpenChange}
            reasoning={{ variants, selectedVariant, onVariantChange }}
          />
        )}

        {!showModel && !noModel && !chatInput && modelPickerEnabled && variants.length > 0 && (
          <ReasoningEffortSelector
            variants={variants}
            selectedVariant={selectedVariant}
            onVariantChange={onVariantChange}
            open={reasoningMenuOpen}
            onOpenChange={onReasoningMenuOpenChange}
          />
        )}

        {agentsSlot}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {(inline && !messages) || !contextMeterEnabled ? null : (
          <TokenProgress
            messages={messages}
            models={models}
            selectedModel={selectedModel}
            onContextClick={onContextClick}
          />
        )}

        {toolbarSlot}
      </div>
    </div>
  );
}

/** A fixed agent's picker roster: only that agent, even when the caller's roster does not list it (a DM's agent without a grant). */
function fixedAgentRoster(agents: Agent[], selected: string | null): Agent[] {
  const own = agents.filter((agent) => agent.name === selected);
  return own.length > 0 || !selected ? own : [{ name: selected, mode: 'primary' } as unknown as Agent];
}
