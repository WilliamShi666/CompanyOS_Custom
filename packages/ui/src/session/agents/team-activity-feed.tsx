'use client';

import type { PeerHandoffEvent, PeerMessage, PeerMessageStatus } from '@kortix/sdk';
import {
  CheckCircleIcon,
  ClockIcon,
  PaperPlaneTiltIcon,
  ProhibitIcon,
  XCircleIcon,
} from '@phosphor-icons/react';
import { useState } from 'react';

import { cn } from '../../lib/utils';
import { EmptyState } from '../../primitives/empty-state';
import { STATUS_TEXT } from '../../primitives/status';
import { errorToast } from '../../primitives/toast';
import { AgentChip } from './agent-surface';
import { HeldMessageCard } from './held-messages';

export interface TeamActivityFeedProps {
  handoffs: readonly PeerHandoffEvent[];
  projectId?: string;
  onApproveHeld?: (handoff: PeerHandoffEvent) => void | Promise<void>;
  onRejectHeld?: (handoff: PeerHandoffEvent) => void | Promise<void>;
  className?: string;
}

function toPeerMessage(handoff: PeerHandoffEvent, projectId: string): PeerMessage {
  return {
    id: handoff.id,
    project_id: projectId,
    from_session_id: handoff.from_id,
    from_handle: handoff.from_handle,
    to_session_id: handoff.to_id,
    to_handle: handoff.to_handle,
    type: handoff.type,
    message: handoff.message,
    summary: handoff.summary,
    status: handoff.status,
    notify_when_idle: handoff.notify_when_idle,
    created_at: handoff.created_at,
    decided_at: handoff.decided_at,
  };
}

function statusLabel(status: PeerMessageStatus): string {
  switch (status) {
    case 'delivered':
      return 'Delivered';
    case 'held':
      return 'Waiting for approval';
    case 'denied':
      return 'Rejected';
    case 'refused':
      return 'Refused';
    case 'expired':
      return 'Expired';
    case 'dropped':
      return 'Dropped';
  }
}

function StatusGlyph({ status }: { status: PeerMessageStatus }) {
  if (status === 'delivered') {
    return <CheckCircleIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />;
  }
  if (status === 'denied' || status === 'refused') {
    return (
      <XCircleIcon
        className={cn('size-4 shrink-0', STATUS_TEXT.destructive)}
        aria-hidden
      />
    );
  }
  if (status === 'expired' || status === 'dropped') {
    return <ProhibitIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />;
  }
  if (status === 'held') {
    return <ClockIcon className={cn('size-4 shrink-0', STATUS_TEXT.warning)} aria-hidden />;
  }
  return <PaperPlaneTiltIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />;
}

function formatClock(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * Team Activity / Mailbox feed for peer handoffs:
 * - Pins `held` messages at the top inside `HeldMessageCard` with inline Approve / Reject actions.
 * - Immediately reflects optimistic `held` -> `delivered` / `denied` transitions without a full reload.
 */
export function TeamActivityFeed({
  handoffs,
  projectId = '',
  onApproveHeld,
  onRejectHeld,
  className,
}: TeamActivityFeedProps) {
  const [optimisticStatus, setOptimisticStatus] = useState<Record<string, PeerMessageStatus>>({});
  const [pendingById, setPendingById] = useState<Record<string, 'approve' | 'deny'>>({});

  if (handoffs.length === 0) {
    return (
      <div className={cn('p-6', className)}>
        <EmptyState
          size="sm"
          title="No team activity yet"
          description="Peer handoffs and mailbox approvals appear here."
        />
      </div>
    );
  }

  const effectiveEntries = handoffs.map((handoff) => ({
    handoff,
    status: optimisticStatus[handoff.id] ?? handoff.status,
  }));

  const heldEntries = effectiveEntries.filter((entry) => entry.status === 'held');
  const feedEntries = effectiveEntries.filter((entry) => entry.status !== 'held');

  const decideHeld = async (handoff: PeerHandoffEvent, decision: 'approve' | 'deny') => {
    const nextStatus: PeerMessageStatus = decision === 'approve' ? 'delivered' : 'denied';
    setOptimisticStatus((prev) => ({ ...prev, [handoff.id]: nextStatus }));
    setPendingById((prev) => ({ ...prev, [handoff.id]: decision }));
    try {
      if (decision === 'approve') {
        await onApproveHeld?.(handoff);
      } else {
        await onRejectHeld?.(handoff);
      }
    } catch (error) {
      setOptimisticStatus((prev) => {
        const next = { ...prev };
        delete next[handoff.id];
        return next;
      });
      errorToast(
        error instanceof Error
          ? error.message
          : decision === 'approve'
            ? 'Could not deliver the message'
            : 'Could not reject the message',
      );
    } finally {
      setPendingById((prev) => {
        const next = { ...prev };
        delete next[handoff.id];
        return next;
      });
    }
  };

  return (
    <div
      data-testid="team-activity-feed"
      className={cn('flex min-h-0 flex-col', className)}
    >
      {heldEntries.length > 0 && (
        <section
          aria-label="Messages waiting for approval"
          data-testid="held-messages-pinned"
          className="border-border flex flex-col gap-2 border-b p-3"
        >
          <span className="text-muted-foreground text-xs font-medium">
            Waiting for approval ({heldEntries.length})
          </span>
          {heldEntries.map(({ handoff }) => (
            <HeldMessageCard
              key={handoff.id}
              message={toPeerMessage(handoff, projectId)}
              pending={pendingById[handoff.id] ?? null}
              onApprove={() => void decideHeld(handoff, 'approve')}
              onDeny={() => void decideHeld(handoff, 'deny')}
            />
          ))}
        </section>
      )}

      {feedEntries.length > 0 && (
        <ul className="flex flex-col py-1">
          {feedEntries.map(({ handoff, status }) => {
            const preview = handoff.summary?.trim() || handoff.message.trim();
            const isRejected = status === 'denied' || status === 'refused';
            return (
              <li
                key={handoff.id}
                data-testid="activity-handoff-row"
                data-handoff-id={handoff.id}
                data-handoff-status={status}
                className="hover:bg-hover duration-fast flex min-h-11 items-start gap-3 px-3 py-2 transition-colors motion-reduce:transition-none"
              >
                <span className="flex w-5 shrink-0 justify-center pt-0.5">
                  <StatusGlyph status={status} />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
                    <AgentChip handle={handoff.from_handle} name={`@${handoff.from_handle}`} plain />
                    <span className="text-muted-foreground" aria-hidden>
                      →
                    </span>
                    <AgentChip handle={handoff.to_handle} name={`@${handoff.to_handle}`} plain />
                    <span
                      className={cn(
                        'ml-auto shrink-0',
                        isRejected ? 'text-foreground' : 'text-muted-foreground',
                      )}
                    >
                      {statusLabel(status)}
                    </span>
                  </div>
                  {preview && (
                    <p
                      className={cn(
                        'line-clamp-2 text-xs text-pretty',
                        isRejected ? 'text-foreground' : 'text-muted-foreground',
                      )}
                    >
                      {preview}
                    </p>
                  )}
                </div>
                <time
                  dateTime={handoff.decided_at ?? handoff.created_at}
                  className="text-muted-foreground w-14 shrink-0 pt-0.5 text-right text-xs tabular-nums"
                >
                  {formatClock(handoff.decided_at ?? handoff.created_at)}
                </time>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
