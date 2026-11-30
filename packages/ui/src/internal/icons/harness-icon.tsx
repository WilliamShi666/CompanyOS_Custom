'use client';

import type { HarnessId } from '@kortix/sdk';
import type { ComponentType } from 'react';

import { cn } from '../lib/utils';
import { ClaudeCode } from './claude-code';
import { Codex } from './codex';
import { DeepSeek } from './deepseek';
import { Hermes } from './hermes';
import { Kortix } from './kortix';
import { PiHarness } from './pi-harness';

const HARNESS_ICON_MAP: Record<HarnessId, ComponentType<{ className?: string }>> = {
  pi: Kortix,
  'pi-minimal': PiHarness,
  'claude-code': ClaudeCode,
  codex: Codex,
  'deepseek-harness': DeepSeek,
  hermes: Hermes,
};

/** Renders the official brand mark for a canonical runtime harness (`HarnessId`). */
export function HarnessIcon({
  harness,
  className,
}: {
  harness: HarnessId;
  className?: string;
}) {
  const Icon = HARNESS_ICON_MAP[harness];
  return (
    <span
      data-harness-icon={harness}
      className="inline-flex shrink-0 items-center justify-center"
      aria-hidden="true"
    >
      <Icon className={cn('size-3.5 shrink-0', className)} />
    </span>
  );
}
