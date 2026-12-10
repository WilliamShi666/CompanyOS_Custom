'use client';

import type { AgentLivenessState } from '@kortix/sdk';
import {
  CheckCircleIcon,
  ClockIcon,
  WarningCircleIcon,
  WarningIcon,
  XCircleIcon,
} from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { STATUS_DOT, STATUS_TEXT, type StatusTone } from '../../primitives/status';
import { SessionStatusMark } from '../list/session-status-mark';

export type LivenessUrgencyGroup = 'needs_attention' | 'working' | 'completed';

export const LIVENESS_URGENCY_ORDER: readonly LivenessUrgencyGroup[] = [
  'needs_attention',
  'working',
  'completed',
];

export const LIVENESS_URGENCY_LABELS: Record<LivenessUrgencyGroup, string> = {
  needs_attention: 'Needs attention',
  working: 'Working',
  completed: 'Completed',
};

export interface LivenessDisplayMeta {
  state: AgentLivenessState;
  labelKey: string;
  tone: Extract<StatusTone, 'success' | 'warning' | 'destructive' | 'neutral'>;
  urgency: LivenessUrgencyGroup;
  textClass: string;
  dotClass: string;
  pulse: boolean;
}

export const LIVENESS_DISPLAY: Record<AgentLivenessState, LivenessDisplayMeta> = {
  starting: {
    state: 'starting',
    labelKey: 'starting',
    tone: 'neutral',
    urgency: 'working',
    textClass: STATUS_TEXT.neutral,
    dotClass: STATUS_DOT.neutral,
    pulse: true,
  },
  working: {
    state: 'working',
    labelKey: 'working',
    tone: 'success',
    urgency: 'working',
    textClass: STATUS_TEXT.success,
    dotClass: STATUS_DOT.success,
    pulse: true,
  },
  waiting_approval: {
    state: 'waiting_approval',
    labelKey: 'waitingApproval',
    tone: 'warning',
    urgency: 'needs_attention',
    textClass: STATUS_TEXT.warning,
    dotClass: STATUS_DOT.warning,
    pulse: false,
  },
  stalled: {
    state: 'stalled',
    labelKey: 'stalled',
    tone: 'warning',
    urgency: 'needs_attention',
    textClass: STATUS_TEXT.warning,
    dotClass: STATUS_DOT.warning,
    pulse: false,
  },
  crashed: {
    state: 'crashed',
    labelKey: 'crashed',
    tone: 'destructive',
    urgency: 'needs_attention',
    textClass: STATUS_TEXT.destructive,
    dotClass: STATUS_DOT.destructive,
    pulse: false,
  },
  failed: {
    state: 'failed',
    labelKey: 'failed',
    tone: 'destructive',
    urgency: 'needs_attention',
    textClass: STATUS_TEXT.destructive,
    dotClass: STATUS_DOT.destructive,
    pulse: false,
  },
  completed: {
    state: 'completed',
    labelKey: 'completed',
    tone: 'neutral',
    urgency: 'completed',
    textClass: STATUS_TEXT.neutral,
    dotClass: STATUS_DOT.neutral,
    pulse: false,
  },
};

export function livenessDisplayMeta(state: AgentLivenessState): LivenessDisplayMeta {
  return LIVENESS_DISPLAY[state];
}

export function livenessUrgencyGroup(state: AgentLivenessState): LivenessUrgencyGroup {
  return LIVENESS_DISPLAY[state].urgency;
}

const URGENCY_WITHIN_ORDER: Record<AgentLivenessState, number> = {
  waiting_approval: 0,
  stalled: 1,
  crashed: 2,
  failed: 3,
  working: 0,
  starting: 1,
  completed: 0,
};

/**
 * Group agents into urgency buckets (`needs_attention` -> `working` -> `completed`)
 * and sort deterministically inside each bucket.
 */
export function groupAgentsByUrgency<T extends { liveness: AgentLivenessState }>(
  agents: readonly T[],
): Record<LivenessUrgencyGroup, T[]> {
  const groups: Record<LivenessUrgencyGroup, T[]> = {
    needs_attention: [],
    working: [],
    completed: [],
  };
  for (const agent of agents) {
    groups[livenessUrgencyGroup(agent.liveness)].push(agent);
  }
  for (const bucket of LIVENESS_URGENCY_ORDER) {
    groups[bucket].sort(
      (a, b) => URGENCY_WITHIN_ORDER[a.liveness] - URGENCY_WITHIN_ORDER[b.liveness],
    );
  }
  return groups;
}

/** Format an elapsed/quiet millisecond duration as compact `12s`, `4m`, `1h 05m`. */
export function formatLivenessDuration(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${String(remMinutes).padStart(2, '0')}m` : `${hours}h`;
}

export function LivenessGlyph({
  state,
  className,
}: {
  state: AgentLivenessState;
  className?: string;
}) {
  const meta = livenessDisplayMeta(state);
  if (state === 'working') {
    return (
      <span
        data-liveness-glyph={state}
        aria-hidden
        className={cn('inline-flex size-4 shrink-0 items-center justify-center', className)}
      >
        <SessionStatusMark status="running" />
      </span>
    );
  }
  if (state === 'starting') {
    return (
      <ClockIcon
        data-liveness-glyph={state}
        className={cn('size-3.5 shrink-0', meta.textClass, className)}
        aria-hidden
      />
    );
  }
  if (state === 'waiting_approval') {
    return (
      <WarningCircleIcon
        data-liveness-glyph={state}
        weight="fill"
        className={cn('size-3.5 shrink-0', meta.textClass, className)}
        aria-hidden
      />
    );
  }
  if (state === 'stalled') {
    return (
      <WarningIcon
        data-liveness-glyph={state}
        weight="fill"
        className={cn('size-3.5 shrink-0', meta.textClass, className)}
        aria-hidden
      />
    );
  }
  if (state === 'crashed' || state === 'failed') {
    return (
      <XCircleIcon
        data-liveness-glyph={state}
        weight="fill"
        className={cn('size-3.5 shrink-0', meta.textClass, className)}
        aria-hidden
      />
    );
  }
  return (
    <CheckCircleIcon
      data-liveness-glyph={state}
      className={cn('size-3.5 shrink-0', meta.textClass, className)}
      aria-hidden
    />
  );
}

export interface LivenessBadgeProps {
  state: AgentLivenessState;
  /** Elapsed time in ms (shown on `working` / `starting`), or quiet time in ms (shown on `stalled`). */
  durationMs?: number | null;
  /** Optional explicit hint suffix replacing auto-formatted duration. */
  hint?: string | null;
  showLabel?: boolean;
  className?: string;
}

/**
 * Canonical 7-state liveness indicator: state glyph colored strictly via `@kortix/ui/status`,
 * foreground/meta ink label, and `tabular-nums` elapsed/quiet hint.
 */
export function LivenessBadge({
  state,
  durationMs,
  hint,
  showLabel = true,
  className,
}: LivenessBadgeProps) {
  const t = useTranslations('liveness' as never);
  const meta = livenessDisplayMeta(state);
  const labelText = t(meta.labelKey as never);
  const formatted = hint ?? formatLivenessDuration(durationMs);
  const timingLabel =
    formatted && state === 'stalled'
      ? t('quietDuration' as never, { duration: formatted } as never)
      : formatted;

  return (
    <span
      data-testid="liveness-badge"
      data-liveness={state}
      data-tone={meta.tone}
      className={cn('inline-flex min-w-0 items-center gap-1.5 text-xs', className)}
    >
      <span className="inline-flex shrink-0 items-center justify-center">
        <LivenessGlyph state={state} />
      </span>
      {showLabel && (
        <span
          className={cn(
            'truncate',
            meta.urgency === 'completed' || state === 'starting'
              ? 'text-muted-foreground'
              : 'text-foreground',
          )}
        >
          {labelText}
        </span>
      )}
      {timingLabel && (
        <span className="text-muted-foreground shrink-0 tabular-nums">
          {timingLabel}
        </span>
      )}
    </span>
  );
}
