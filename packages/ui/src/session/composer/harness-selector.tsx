'use client';

import {
  defaultHarnessDisplayName,
  HARNESS_IDS,
  HARNESS_REGISTRY,
  isHarnessId,
  isModelCompatibleWithHarness,
  type HarnessId,
  type SubagentIsolation,
  type WireDialect,
} from '@kortix/sdk';
import type { FlatModel } from '@kortix/sdk/react';
import {
  ArrowSquareOutIcon,
  CaretDownIcon,
  CheckIcon,
  LockSimpleIcon,
  SlidersHorizontalIcon,
} from '@phosphor-icons/react';
import { useState } from 'react';

import { HarnessIcon } from '../../internal/icons/harness-icon';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/popover';

export type CodexReasoningEffort = 'low' | 'medium' | 'high';
export type CodexSandboxMode = 'workspace-write' | 'danger-full-access';
export type ClaudePermissionMode = 'default' | 'acceptEdits' | 'plan';
export type DeepSeekMode = 'standard' | 'code' | 'minimal' | 'creator';
export type DeepSeekPlugin = 'dsh-agent-teams' | 'billion-context';

export interface HarnessOptions extends Record<string, unknown> {
  subagent_isolation?: SubagentIsolation;
  reasoning_effort?: CodexReasoningEffort;
  sandbox_mode?: CodexSandboxMode;
  permission_mode?: ClaudePermissionMode;
  mode?: DeepSeekMode;
  plugins?: DeepSeekPlugin[];
}

export interface HarnessChoiceMeta {
  id: HarnessId;
  displayName: string;
  subtitle: string;
}

export const LOCKED_HARNESS_TOOLTIP = 'Start a new session to switch harness';

const HARNESS_SUBTITLES: Record<HarnessId, string> = {
  pi: 'Full-stack cloud agent with tools',
  'pi-minimal': 'Lightweight coding loop',
  'claude-code': 'Anthropic agentic coding CLI',
  codex: 'OpenAI reasoning and sandbox CLI',
  'deepseek-harness': 'DeepSeek chat and reasoner loop',
  hermes: 'Open-weight generalist runtime',
};

export const HARNESS_CHOICES: readonly HarnessChoiceMeta[] = HARNESS_IDS.map((id) => ({
  id,
  displayName: HARNESS_REGISTRY[id].displayName,
  subtitle: HARNESS_SUBTITLES[id],
}));

const SUBAGENT_ISOLATION_CHOICES: ReadonlyArray<{ value: SubagentIsolation; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'separate', label: 'Separate sandboxes' },
  { value: 'same', label: 'Same sandbox' },
];

const CODEX_EFFORT_CHOICES: ReadonlyArray<{ value: CodexReasoningEffort; label: string }> = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

const CODEX_SANDBOX_CHOICES: ReadonlyArray<{ value: CodexSandboxMode; label: string }> = [
  { value: 'workspace-write', label: 'Workspace write' },
  { value: 'danger-full-access', label: 'Full access' },
];

const CLAUDE_PERMISSION_CHOICES: ReadonlyArray<{ value: ClaudePermissionMode; label: string }> = [
  { value: 'default', label: 'Default' },
  { value: 'acceptEdits', label: 'Accept edits' },
  { value: 'plan', label: 'Plan' },
];

const DEEPSEEK_MODE_CHOICES: ReadonlyArray<{ value: DeepSeekMode; label: string }> = [
  { value: 'standard', label: 'Standard' },
  { value: 'code', label: 'Code' },
  { value: 'minimal', label: 'Minimal' },
  { value: 'creator', label: 'Creator' },
];

const DEEPSEEK_PLUGIN_CHOICES: ReadonlyArray<{ value: DeepSeekPlugin; label: string }> = [
  { value: 'dsh-agent-teams', label: 'Agent Teams' },
  { value: 'billion-context', label: 'Billion Context' },
];

/** Read `wire_apis` (or `wireApis`) from a model object when the catalog provides it. */
export function getModelWireApis(model: unknown): readonly WireDialect[] | undefined {
  if (!model || typeof model !== 'object') return undefined;
  const record = model as {
    wire_apis?: unknown;
    wireApis?: unknown;
    capabilities?: { wire_apis?: unknown; wireApis?: unknown } | null;
  };
  const candidate =
    record.wire_apis ??
    record.wireApis ??
    record.capabilities?.wire_apis ??
    record.capabilities?.wireApis;
  if (!Array.isArray(candidate) || candidate.length === 0) return undefined;
  const dialects = candidate.filter((item): item is WireDialect => typeof item === 'string');
  return dialects.length > 0 ? dialects : undefined;
}

/**
 * Filter a model list to models compatible with `harness`.
 * When a model omits `wire_apis`, it stays compatible as a fallback.
 */
export function filterModelsForHarness<T extends { providerID: string; modelID: string }>(
  models: readonly T[],
  harness: HarnessId | null | undefined,
): T[] {
  if (!harness || !isHarnessId(harness)) return [...models];
  return models.filter((model) => {
    const wireApis = getModelWireApis(model);
    if (!wireApis || wireApis.length === 0) return true;
    return isModelCompatibleWithHarness(harness, wireApis);
  });
}

/**
 * Pick a compatible model for `harness`.
 * Keeps `current` when still compatible; otherwise selects the first runnable compatible model.
 */
export function pickCompatibleModelForHarness<
  T extends { providerID: string; modelID: string; enabled?: boolean; available?: boolean },
>(
  models: readonly T[],
  current: { providerID: string; modelID: string } | null | undefined,
  harness: HarnessId | null | undefined,
): { providerID: string; modelID: string } | null {
  const compatible = filterModelsForHarness(models, harness);
  if (compatible.length === 0) return null;
  if (
    current &&
    compatible.some(
      (model) => model.providerID === current.providerID && model.modelID === current.modelID,
    )
  ) {
    return current;
  }
  const runnable = compatible.find((m) => m.enabled !== false && m.available !== false);
  return runnable ? { providerID: runnable.providerID, modelID: runnable.modelID } : null;
}

/** Count explicit non-default options currently set on `harnessOptions`. */
export function countActiveHarnessOptions(
  harness: HarnessId,
  options: HarnessOptions | undefined,
): number {
  if (!options) return 0;
  let count = 0;
  if (options.subagent_isolation && options.subagent_isolation !== 'auto') count += 1;
  if (harness === 'codex') {
    if (options.reasoning_effort) count += 1;
    if (options.sandbox_mode) count += 1;
  } else if (harness === 'claude-code') {
    if (options.permission_mode && options.permission_mode !== 'default') count += 1;
  } else if (harness === 'deepseek-harness') {
    if (options.mode && options.mode !== 'standard') count += 1;
    if (options.plugins?.length) count += options.plugins.length;
  }
  return count;
}

/** Remove unset values before sending `harness_options` on session creation. */
export function compactHarnessOptions(
  options: HarnessOptions | undefined,
): Record<string, unknown> | undefined {
  if (!options) return undefined;
  const entries = Object.entries(options).filter(([, value]) => {
    if (value === undefined || value === null || value === '') return false;
    if (Array.isArray(value) && value.length === 0) return false;
    return true;
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function OptionChipGroup<V extends string>({
  label,
  value,
  choices,
  onSelect,
  disabled,
}: {
  label: string;
  value: V | undefined;
  choices: ReadonlyArray<{ value: V; label: string }>;
  onSelect: (next: V) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-muted-foreground text-xs">{label}</span>
      <div className="flex flex-wrap gap-1" role="group" aria-label={label}>
        {choices.map((choice) => {
          const active = value === choice.value;
          return (
            <button
              key={choice.value}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              onClick={() => onSelect(choice.value)}
              className={cn(
                'border-border duration-fast rounded-md border px-2 py-0.5 text-xs transition-colors motion-reduce:transition-none',
                'focus-visible:ring-ring outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50',
                active
                  ? 'bg-active text-foreground font-medium'
                  : 'text-muted-foreground hover:bg-hover hover:text-foreground bg-transparent',
              )}
            >
              {choice.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface HarnessOptionsPopoverProps {
  harness: HarnessId;
  options: HarnessOptions;
  onChange: (next: HarnessOptions) => void;
  disabled?: boolean;
}

/**
 * Compact `harness_options` controls shared by the unlocked selector and standalone callers.
 */
export function HarnessOptionsPopover({
  harness,
  options,
  onChange,
  disabled = false,
}: HarnessOptionsPopoverProps) {
  const isolation = options.subagent_isolation ?? 'auto';
  const patch = (partial: Partial<HarnessOptions>) => onChange({ ...options, ...partial });

  return (
    <div data-testid="harness-options-panel" className="flex flex-col gap-2.5">
      <OptionChipGroup
        label="Subagent isolation"
        value={isolation}
        choices={SUBAGENT_ISOLATION_CHOICES}
        onSelect={(next) => patch({ subagent_isolation: next })}
        disabled={disabled}
      />

      {harness === 'codex' && (
        <>
          <OptionChipGroup
            label="Reasoning effort"
            value={options.reasoning_effort ?? 'medium'}
            choices={CODEX_EFFORT_CHOICES}
            onSelect={(next) => patch({ reasoning_effort: next })}
            disabled={disabled}
          />
          <OptionChipGroup
            label="Sandbox mode"
            value={options.sandbox_mode ?? 'workspace-write'}
            choices={CODEX_SANDBOX_CHOICES}
            onSelect={(next) => patch({ sandbox_mode: next })}
            disabled={disabled}
          />
        </>
      )}

      {harness === 'claude-code' && (
        <OptionChipGroup
          label="Permission mode"
          value={options.permission_mode ?? 'default'}
          choices={CLAUDE_PERMISSION_CHOICES}
          onSelect={(next) => patch({ permission_mode: next })}
          disabled={disabled}
        />
      )}

      {harness === 'deepseek-harness' && (
        <>
          <OptionChipGroup
            label="Mode"
            value={options.mode ?? 'standard'}
            choices={DEEPSEEK_MODE_CHOICES}
            onSelect={(next) => patch({ mode: next })}
            disabled={disabled}
          />
          <div className="flex flex-col gap-1.5">
            <span className="text-muted-foreground text-xs">Plugins</span>
            <div className="flex flex-wrap gap-1" role="group" aria-label="Plugins">
              {DEEPSEEK_PLUGIN_CHOICES.map((plugin) => {
                const active = Boolean(options.plugins?.includes(plugin.value));
                return (
                  <button
                    key={plugin.value}
                    type="button"
                    disabled={disabled}
                    aria-pressed={active}
                    data-deepseek-plugin={plugin.value}
                    onClick={() => {
                      const current = options.plugins ?? [];
                      const next = active
                        ? current.filter((item) => item !== plugin.value)
                        : [...current, plugin.value];
                      patch({ plugins: next.length > 0 ? next : undefined });
                    }}
                    className={cn(
                      'border-border duration-fast rounded-md border px-2 py-0.5 text-xs transition-colors motion-reduce:transition-none',
                      'focus-visible:ring-ring outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50',
                      active
                        ? 'bg-active text-foreground font-medium'
                        : 'text-muted-foreground hover:bg-hover hover:text-foreground bg-transparent',
                    )}
                  >
                    {plugin.label}
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export interface HarnessSelectorProps {
  harness?: HarnessId | null;
  onSelect?: (harness: HarnessId) => void;
  harnessOptions?: HarnessOptions;
  onHarnessOptionsChange?: (next: HarnessOptions) => void;
  /** True on existing sessions where the runtime harness is fixed for the session's lifetime. */
  locked?: boolean;
  /** Optional one-click action inside locked state to launch a new session with another harness. */
  onStartNewWithHarness?: (harness: HarnessId) => void;
  disabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

/**
 * Dual-selector companion to `ModelSelector` on the composer toolbar.
 * Lists all 6 canonical harnesses + compact `harness_options`, or renders a read-only pill when locked.
 */
export function HarnessSelector({
  harness,
  onSelect,
  harnessOptions = {},
  onHarnessOptionsChange,
  locked = false,
  onStartNewWithHarness,
  disabled = false,
  open: controlledOpen,
  onOpenChange,
  className,
}: HarnessSelectorProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
    if (!next) setOptionsOpen(false);
  };

  const activeHarness: HarnessId = harness && isHarnessId(harness) ? harness : 'pi';
  const displayName = defaultHarnessDisplayName(activeHarness);
  const activeOptionCount = countActiveHarnessOptions(activeHarness, harnessOptions);

  if (locked) {
    const pill = (
      <span
        data-testid="harness-selector-locked"
        data-harness={activeHarness}
        data-harness-locked="true"
        aria-label={`${displayName} (${LOCKED_HARNESS_TOOLTIP})`}
        className={cn(
          'text-muted-foreground border-border inline-flex h-7 max-w-40 shrink-0 items-center gap-1 rounded-lg border px-2 text-xs select-none',
          onStartNewWithHarness && 'hover:bg-hover hover:text-foreground duration-fast cursor-pointer transition-colors motion-reduce:transition-none',
          className,
        )}
      >
        <HarnessIcon harness={activeHarness} className="size-3.5" />
        <span className="truncate">{displayName}</span>
        <LockSimpleIcon className="size-3 shrink-0" aria-hidden />
      </span>
    );

    if (!onStartNewWithHarness) {
      return (
        <Hint label={LOCKED_HARNESS_TOOLTIP} side="top" sideOffset={6}>
          {pill}
        </Hint>
      );
    }

    return (
      <Popover open={disabled ? false : open} onOpenChange={(next) => !disabled && setOpen(next)}>
        <Hint label={LOCKED_HARNESS_TOOLTIP} side="top" sideOffset={6}>
          <PopoverTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              data-testid="harness-selector-locked"
              data-harness={activeHarness}
              data-harness-locked="true"
              aria-label={`${displayName}. ${LOCKED_HARNESS_TOOLTIP}`}
              className={cn(
                'text-muted-foreground border-border hover:bg-hover hover:text-foreground duration-fast inline-flex h-7 max-w-40 shrink-0 items-center gap-1 rounded-lg border px-2 text-xs transition-colors outline-none motion-reduce:transition-none focus-visible:ring-ring focus-visible:ring-2',
                className,
              )}
            >
              <HarnessIcon harness={activeHarness} className="size-3.5" />
              <span className="truncate">{displayName}</span>
              <LockSimpleIcon className="size-3 shrink-0" aria-hidden />
            </button>
          </PopoverTrigger>
        </Hint>
        <PopoverContent
          side="top"
          align="start"
          sideOffset={8}
          className="border-border bg-popover w-64 border p-1.5"
        >
          <p className="text-muted-foreground px-2 py-1 text-xs">{LOCKED_HARNESS_TOOLTIP}</p>
          <div className="border-border my-1 border-t" />
          <p className="text-muted-foreground px-2 py-1 text-xs font-medium">
            Start new session with
          </p>
          <div className="flex flex-col gap-0.5">
            {HARNESS_CHOICES.map((choice) => (
              <button
                key={choice.id}
                type="button"
                onClick={() => {
                  setOpen(false);
                  onStartNewWithHarness(choice.id);
                }}
                className="hover:bg-hover text-foreground focus-visible:ring-ring flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs outline-none focus-visible:ring-2"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <HarnessIcon harness={choice.id} className="size-3.5" />
                  <span className="min-w-0 truncate">{choice.displayName}</span>
                </span>
                <ArrowSquareOutIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
              </button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    );
  }

  return (
    <Popover open={disabled ? false : open} onOpenChange={(next) => !disabled && setOpen(next)}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          data-testid="harness-selector-trigger"
          data-harness={activeHarness}
          aria-label={`Harness: ${displayName}`}
          className={cn(
            'text-muted-foreground hover:text-foreground min-w-0 shrink rounded-lg hit-area-y-3 gap-1.5 px-2',
            className,
          )}
        >
          <HarnessIcon harness={activeHarness} className="size-3.5" />
          <span className="max-w-28 truncate">{displayName}</span>
          {activeOptionCount > 0 && (
            <span
              className="text-muted-foreground text-xs tabular-nums"
              aria-label={`${activeOptionCount} options customized`}
            >
              +{activeOptionCount}
            </span>
          )}
          <CaretDownIcon
            className={cn(
              'duration-moderate size-3 shrink-0 transition-transform ease-out motion-reduce:transition-none',
              open && 'rotate-180',
            )}
            aria-hidden
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        className="border-border bg-popover w-[min(22rem,calc(100vw-1.5rem))] border p-1.5"
      >
        <div className="flex flex-col gap-0.5" role="listbox" aria-label="Harness">
          {HARNESS_CHOICES.map((choice) => {
            const selected = choice.id === activeHarness;
            return (
              <button
                key={choice.id}
                type="button"
                role="option"
                aria-selected={selected}
                data-harness-option={choice.id}
                onClick={() => {
                  onSelect?.(choice.id);
                  if (!onHarnessOptionsChange) setOpen(false);
                }}
                className={cn(
                  'focus-visible:ring-ring flex w-full items-start justify-between gap-2 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2',
                  selected ? 'bg-active' : 'hover:bg-hover',
                )}
              >
                <span className="flex min-w-0 flex-1 items-start gap-2">
                  <HarnessIcon harness={choice.id} className="mt-0.5 size-4" />
                  <span className="min-w-0 flex-1">
                    <span className="text-foreground block truncate text-sm font-normal">
                      {choice.displayName}
                    </span>
                    <span className="text-muted-foreground block truncate text-xs">
                      {choice.subtitle}
                    </span>
                  </span>
                </span>
                {selected && (
                  <CheckIcon className="text-foreground mt-0.5 size-4 shrink-0" aria-hidden />
                )}
              </button>
            );
          })}
        </div>

        {onHarnessOptionsChange && (
          <div className="border-border mt-1.5 border-t pt-1.5">
            <button
              type="button"
              aria-expanded={optionsOpen}
              data-testid="harness-options-toggle"
              onClick={() => setOptionsOpen((prev) => !prev)}
              className="text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:ring-ring flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-xs outline-none focus-visible:ring-2"
            >
              <span className="flex items-center gap-1.5">
                <SlidersHorizontalIcon className="size-3.5 shrink-0" aria-hidden />
                <span>Harness options</span>
              </span>
              <span className="tabular-nums">
                {activeOptionCount > 0 ? `${activeOptionCount} set` : 'Default'}
              </span>
            </button>
            {optionsOpen && (
              <div className="border-border mt-1.5 border-t px-2 pt-2 pb-1">
                <HarnessOptionsPopover
                  harness={activeHarness}
                  options={harnessOptions}
                  onChange={onHarnessOptionsChange}
                  disabled={disabled}
                />
              </div>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Re-exported type helper for model compatibility checks in UI callers. */
export type HarnessCompatibleModel = FlatModel;
