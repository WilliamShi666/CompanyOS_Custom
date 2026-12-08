'use client';

import type { BotRun, BotRunStep } from '@kortix/sdk';
import { CircleDashedIcon, DotsThreeCircleIcon, XCircleIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { SolidCheckIcon } from '../../internal/icons/solid-check-icon';
import { cn } from '../../lib/utils';

/** A step as the screen shows it: a finished task has no step in progress. */
export type ShownStepState = 'done' | 'now' | 'todo' | 'stopped';

export interface ShownStep {
  title: string;
  state: ShownStepState;
}

/**
 * A task's plan as the screen shows it. While the task runs, each step keeps
 * the state its session wrote. Once it is done, the step it was on counts as
 * done; once it failed, that step is where it stopped. Pure.
 */
export function shownSteps(run: Pick<BotRun, 'status'> & { steps?: readonly BotRunStep[] }): ShownStep[] {
  return (run.steps ?? []).map((step) => {
    if (step.status === 'completed') return { title: step.title, state: 'done' };
    if (step.status === 'pending') return { title: step.title, state: 'todo' };
    if (run.status === 'done') return { title: step.title, state: 'done' };
    return { title: step.title, state: run.status === 'failed' ? 'stopped' : 'now' };
  });
}

/** Steps done out of all, for "2 of 4 steps". Pure. */
export function stepProgress(steps: readonly ShownStep[]): { done: number; total: number } {
  return { done: steps.filter((step) => step.state === 'done').length, total: steps.length };
}

/**
 * The running count of sessions a task started itself (a `child` run whose
 * parent is the task's session). They show on the step in progress, not as
 * tasks of their own. Pure.
 */
export function workingSubagents(run: Pick<BotRun, 'session_id'>, runs: readonly BotRun[]): number {
  return runs.filter((other) => other.parent_session_id === run.session_id && other.status === 'running').length;
}

const GLYPH: Record<ShownStepState, React.ReactNode> = {
  done: <SolidCheckIcon className="text-muted-foreground size-4" />,
  now: <DotsThreeCircleIcon className="text-foreground size-4" />,
  todo: <CircleDashedIcon className="text-muted-foreground/70 size-4" />,
  stopped: <XCircleIcon weight="fill" className="text-destructive size-4" />,
};

/**
 * A task's plan as a checklist: done steps checked and quiet, the step in
 * progress in full ink with what it waits on beneath it ("1 subagent
 * working"), steps to do behind a dashed circle. Each row keeps its place as
 * states change (keyed by position and title), so a step that finishes changes
 * its mark in place and nothing moves.
 */
export function BotTaskSteps({ steps, subagents = 0, className }: { steps: readonly ShownStep[]; subagents?: number; className?: string }) {
  const t = useTranslations('botPage.tasks');
  if (steps.length === 0) return null;
  return (
    <ol aria-label={t('stepsLabel', stepProgress(steps))} className={cn('flex flex-col gap-1', className)}>
      {steps.map((step, index) => (
        <li key={`${index}:${step.title}`} className="flex gap-2.5">
          <span role="img" aria-label={t(`step.${step.state}`)} className="flex h-6 w-4 shrink-0 items-center justify-center">
            {GLYPH[step.state]}
          </span>
          <div className="min-w-0 flex-1 py-0.5">
            <p
              className={cn(
                'truncate text-sm leading-5 transition-colors duration-(--duration-fast)',
                step.state === 'now' ? 'text-foreground' : 'text-muted-foreground',
              )}
              title={step.title}
            >
              {step.title}
            </p>
            {step.state === 'now' && subagents > 0 ? (
              <p className="text-foreground/80 text-xs leading-5 tabular-nums">{t('subagents', { count: subagents })}</p>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}
