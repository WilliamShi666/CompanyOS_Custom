'use client';

/**
 * Background tasks — the agents this session started that work beside it: its
 * subagents and, with `agent_teams`, its teammates.
 *
 * The section lists the agents still running (or waiting on you, or failed):
 * the agent's mark, its name and task, how long it has worked, and a stop
 * button. A done agent leaves the list; one last row, "N finished", opens the
 * whole set in the detail panel.
 *
 * The detail (`BackgroundTasksDetail`) reads the agents line itself, so its
 * timers tick and Stop works while it is open: a Running group, then a
 * collapsible Finished group, one card per agent. A card opens that agent's
 * session.
 *
 * The data is the composer's agents line (`useAgentsLine`): the same lists, the
 * same polling. Nothing renders while the session started no agent.
 */

import { defaultHarnessDisplayName, isHarnessId, type AgentLivenessState, type AgentNode, type HarnessId, type SessionLogThread } from '@kortix/sdk';
import { useMultiAgentProjection, useSessionLog } from '@kortix/sdk/react';
import { CaretDownIcon, CaretRightIcon, SquareIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import { Button } from '../../../primitives/button';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../../primitives/disclosure';
import Hint from '../../../primitives/hint';
import Loading from '../../../primitives/loading';
import { useKortixComputerStore } from '../../../internal/stores/kortix-computer-store';
import { SolidCheckIcon } from '../../../internal/icons/solid-check-icon';
import { HarnessIcon } from '../../../internal/icons/harness-icon';
import { AgentMarkGlyph } from '../../../internal/components/agent-mark';
import { agentSlug } from '../../agents/agent-surface';
import { shortElapsed, type AgentRow } from '../../agents/agent-model';
import { useAgentsLine } from '../../agents/agent-strip';
import { groupAgentsByUrgency, LivenessBadge } from '../../agents/liveness-badge';
import { MultiAgentDetailPanel } from '../../agents/multi-agent-detail-panel';
import { useOptionalSessionPanel } from '../session-panel-provider';
import type { Detail } from './detail-view';
import { PANEL_ROW, PANEL_ROW_ICON, PanelCard } from './panel-card';

/** A finished agent: the agents line calls both of these "done". */
export function isFinishedAgent(row: Pick<AgentRow, 'state'>): boolean {
  return row.state === 'completed' || row.state === 'idle';
}

/** Running first (oldest start first), then the rest by newest activity. */
function splitRows(rows: AgentRow[]) {
  const finished = rows.filter(isFinishedAgent).sort((a, b) => b.activityMs - a.activityMs);
  const active = rows.filter((row) => !isFinishedAgent(row));
  return { finished, active };
}

/** Now, ticking once a second while something runs: the elapsed times read live. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [ticking]);
  return now;
}

function elapsedOf(row: AgentRow, now: number): string | null {
  return row.state === 'working' && row.workingSinceMs !== null ? shortElapsed(now - row.workingSinceMs) : null;
}

function clockOf(ms: number): string | null {
  return ms ? new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : null;
}

function useOpenAgent() {
  const focusAgent = useKortixComputerStore((s) => s.focusAgent);
  return (row: AgentRow) =>
    focusAgent({
      sessionId: row.sessionId,
      title: row.handle,
      handle: row.handle,
      ...(row.harness ? { harness: row.harness } : {}),
      task: row.line ?? undefined,
    });
}

/** The agent's harness mark or pixel mark in a row's leading slot. */
function Mark({ handle, harness }: { handle: string; harness?: HarnessId | string | null }) {
  if (harness && isHarnessId(harness)) {
    return <HarnessIcon harness={harness} className="size-3.5" />;
  }
  return <AgentMarkGlyph slug={agentSlug(handle)} size={14} trim />;
}

function harnessBadgeLabel(harness: HarnessId | string | null | undefined, label: string): string | null {
  if (!harness || !isHarnessId(harness)) return null;
  const display = defaultHarnessDisplayName(harness);
  return label.toLowerCase().includes(display.toLowerCase()) ? null : display;
}

/** Stop for a running agent: a filled square, a spinner while it stops. */
function StopButton({ row, stopping, onStop }: { row: AgentRow; stopping: boolean; onStop: (row: AgentRow) => void }) {
  const t = useTranslations('multiAgent.strip');
  if (stopping) {
    return (
      <span className="flex size-6 shrink-0 items-center justify-center">
        <Loading className="text-muted-foreground size-3" />
      </span>
    );
  }
  if (row.state !== 'working' && row.state !== 'needs_input') return null;
  return (
    <Hint label={t('stopHint')} side="left">
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={t('stopAgent', { name: row.handle })}
        onClick={(event) => {
          event.stopPropagation();
          onStop(row);
        }}
        className="text-muted-foreground hover:text-foreground shrink-0"
      >
        <SquareIcon weight="fill" className="size-2.5" />
      </Button>
    </Hint>
  );
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function nodeDurationMs(node: AgentNode, now: number): number | null {
  if (node.liveness === 'stalled') {
    const quietSince = parseIsoMs(node.last_activity_at) ?? parseIsoMs(node.working_since);
    return quietSince !== null ? Math.max(0, now - quietSince) : null;
  }
  if (node.liveness === 'working' || node.liveness === 'starting') {
    const started = parseIsoMs(node.working_since) ?? parseIsoMs(node.last_activity_at);
    return started !== null ? Math.max(0, now - started) : null;
  }
  return null;
}

function isCloudExecutionKind(kind: string): boolean {
  return kind === 'cloud_session' || kind === 'cloud_team_member';
}

function livenessToStopRow(node: AgentNode): AgentRow | null {
  if (!isCloudExecutionKind(node.execution_kind)) return null;
  const childSessionId =
    node.child_session_id ?? (node.can_open_session ? node.id : null);
  if (!childSessionId) return null;
  const stateMap: Record<AgentLivenessState, AgentRow['state']> = {
    starting: 'working',
    working: 'working',
    waiting_approval: 'needs_input',
    stalled: 'working',
    completed: 'completed',
    failed: 'failed',
    crashed: 'failed',
  };
  return {
    sessionId: childSessionId,
    handle: node.handle ?? node.name,
    agent: null,
    named: true,
    state: stateMap[node.liveness],
    attention: node.liveness === 'waiting_approval' ? 'approval' : null,
    line: node.current_action ?? null,
    activityMs: parseIsoMs(node.last_activity_at) ?? 0,
    workingSinceMs: parseIsoMs(node.working_since),
  };
}

export function BackgroundTasksCard({
  projectId,
  sessionId,
  live,
  threads: threadsOverride,
  onOpenDetail,
}: {
  projectId: string | undefined;
  sessionId: string | undefined;
  /** The session works now: the lists poll every 5 s instead of every 30 s. */
  live: boolean;
  /** Optional pre-loaded session threads (falls back to `useSessionLog`). */
  threads?: readonly SessionLogThread[];
  /** Opens the full list in the detail panel. */
  onOpenDetail: (detail: Detail) => void;
}) {
  const t = useTranslations('sessionUi.panel');
  const tStrip = useTranslations('multiAgent.strip');
  const panel = useOptionalSessionPanel();
  const line = useAgentsLine(projectId, sessionId, { live });
  const sessionLog = useSessionLog({
    projectId: projectId ?? '',
    sessionId: sessionId ?? panel?.projectSessionId ?? '',
    runtimeSessionId: panel?.sessionId ?? null,
  });
  const threads = threadsOverride ?? sessionLog?.threads;
  const { projection } = useMultiAgentProjection(projectId, sessionId, {
    live,
    enabled: Boolean(projectId && sessionId),
    threads,
  });
  const openAgent = useOpenAgent();
  const rows = [...line.agents, ...line.team];
  const { finished, active } = splitRows(rows);
  const groupedNodes = groupAgentsByUrgency(projection.agents);
  const activeNodes = [...groupedNodes.needs_attention, ...groupedNodes.working];
  const completedNodes = groupedNodes.completed;
  const hasProjectionAgents = projection.agents.length > 0;
  const now = useNow(
    active.some((row) => row.state === 'working') ||
      activeNodes.some((node) => node.liveness === 'working' || node.liveness === 'starting' || node.liveness === 'stalled'),
  );
  if ((!line.ready || rows.length === 0) && !hasProjectionAgents) return null;

  const openTeamView = (initialAgentId?: string | null) => {
    if (!initialAgentId && panel?.openMultiAgent) {
      panel.openMultiAgent('agents');
      return;
    }
    onOpenDetail({
      key: initialAgentId ? `multi-agent:${initialAgentId}` : 'multi-agent',
      title: tStrip('team'),
      hideHeader: true,
      padded: false,
      body: (
        <MultiAgentDetailPanel
          projectId={projectId}
          sessionId={sessionId}
          live={live}
          threads={threads}
          initialAgentId={initialAgentId}
          onClose={panel?.closeDetail}
        />
      ),
    });
  };

  const openAll = () => {
    if (panel?.openMultiAgent) {
      panel.openMultiAgent('agents');
      return;
    }
    onOpenDetail({
      key: 'background-tasks',
      title: t('backgroundTasks'),
      body: <BackgroundTasksDetail projectId={projectId} sessionId={sessionId} live={live} threads={threads} />,
    });
  };

  return (
    <PanelCard
      title={t('backgroundTasks')}
      isEmpty={false}
      headerAction={
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="open-team-view-button"
          onClick={() => openTeamView(null)}
          className="text-muted-foreground hover:text-foreground h-6 px-1.5 text-xs"
        >
          {tStrip('openTeamView' as never)}
        </Button>
      }
    >
      <ul className="flex flex-col">
        {hasProjectionAgents
          ? activeNodes.map((node) => {
              const stopRow = livenessToStopRow(node);
              const harnessLabel = harnessBadgeLabel(node.harness, node.name);
              return (
                <li
                  key={node.id}
                  data-testid="background-task-node"
                  data-liveness={node.liveness}
                  className="mx-1 flex items-center rounded-md transition-colors duration-(--duration-fast) hover:bg-hover motion-reduce:transition-none"
                >
                  <button
                    type="button"
                    onClick={() => openTeamView(node.id)}
                    className="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2.5 px-2 text-left text-sm"
                  >
                    <span className={PANEL_ROW_ICON}>
                      <Mark handle={node.handle ?? node.name} harness={node.harness} />
                    </span>
                    <span className="text-foreground min-w-0 truncate">{node.name}</span>
                    {harnessLabel && <span className="text-muted-foreground shrink-0 text-xs">{harnessLabel}</span>}
                    {node.current_action && (
                      <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
                        {node.current_action}
                      </span>
                    )}
                    <LivenessBadge
                      state={node.liveness}
                      durationMs={nodeDurationMs(node, now)}
                      showLabel={node.liveness !== 'working'}
                      className="ml-auto shrink-0"
                    />
                  </button>
                  {stopRow && (
                    <span className="flex shrink-0 pr-1">
                      <StopButton
                        row={stopRow}
                        stopping={line.stopping.has(stopRow.sessionId)}
                        onStop={line.stop}
                      />
                    </span>
                  )}
                </li>
              );
            })
          : active.map((row) => {
              const elapsed = elapsedOf(row, now);
              const harnessLabel = harnessBadgeLabel(row.harness, row.handle);
              return (
                <li key={row.sessionId} className="mx-1 flex items-center rounded-md transition-colors duration-(--duration-fast) hover:bg-hover">
                  <button
                    type="button"
                    onClick={() => openAgent(row)}
                    className="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-3 px-2 text-left text-sm"
                  >
                    <span className={PANEL_ROW_ICON}>
                      <Mark handle={row.handle} harness={row.harness} />
                    </span>
                    <span className="text-foreground min-w-0 truncate">{row.handle}</span>
                    {harnessLabel && <span className="text-muted-foreground shrink-0 text-xs">{harnessLabel}</span>}
                    {row.line && <span className="text-muted-foreground min-w-0 flex-1 truncate">{row.line}</span>}
                    {elapsed && <span className="text-muted-foreground ml-auto shrink-0 text-xs tabular-nums">{elapsed}</span>}
                  </button>
                  <span className="flex shrink-0 pr-1">
                    <StopButton row={row} stopping={line.stopping.has(row.sessionId)} onStop={line.stop} />
                  </span>
                </li>
              );
            })}
        {(hasProjectionAgents ? completedNodes.length : finished.length) > 0 && (
          <li className="flex">
            <button type="button" onClick={openAll} className={cn(PANEL_ROW, 'text-muted-foreground hover:text-foreground cursor-pointer')}>
              <span className={PANEL_ROW_ICON}>
                <SolidCheckIcon className="size-3.5!" />
              </span>
              <span className="truncate">
                {t('finishedCount', { count: hasProjectionAgents ? completedNodes.length : finished.length })}
              </span>
            </button>
          </li>
        )}
      </ul>
    </PanelCard>
  );
}

/**
 * Every background task of the session, live: an active group, then a
 * collapsible Finished group. One card per agent: its mark and name (the card
 * opens it), its task below, `LivenessBadge` (or elapsed/clock fallback),
 * and Stop while it runs.
 */
export function BackgroundTasksDetail({
  projectId,
  sessionId,
  live,
  threads: threadsOverride,
}: {
  projectId: string | undefined;
  sessionId: string | undefined;
  live: boolean;
  threads?: readonly SessionLogThread[];
}) {
  const t = useTranslations('sessionUi.panel');
  const tStrip = useTranslations('multiAgent.strip');
  const panel = useOptionalSessionPanel();
  const line = useAgentsLine(projectId, sessionId, { live });
  const sessionLog = useSessionLog({
    projectId: projectId ?? '',
    sessionId: sessionId ?? panel?.projectSessionId ?? '',
    runtimeSessionId: panel?.sessionId ?? null,
  });
  const threads = threadsOverride ?? sessionLog?.threads;
  const { projection } = useMultiAgentProjection(projectId, sessionId, {
    live,
    enabled: Boolean(projectId && sessionId),
    threads,
  });
  const openAgent = useOpenAgent();
  const focusAgent = useKortixComputerStore((s) => s.focusAgent);
  const { finished, active } = splitRows([...line.agents, ...line.team]);
  const groupedNodes = groupAgentsByUrgency(projection.agents);
  const activeNodes = [...groupedNodes.needs_attention, ...groupedNodes.working];
  const completedNodes = groupedNodes.completed;
  const hasProjectionAgents = projection.agents.length > 0;
  const now = useNow(
    active.some((row) => row.state === 'working') ||
      activeNodes.some(
        (node) =>
          node.liveness === 'working' ||
          node.liveness === 'starting' ||
          node.liveness === 'stalled',
      ),
  );
  const [finishedOpen, setFinishedOpen] = useState(true);

  const openNode = (node: AgentNode) => {
    if (panel?.openDetail) {
      panel.openDetail({
        key: `multi-agent:${node.id}`,
        title: tStrip('team'),
        hideHeader: true,
        padded: false,
        body: (
          <MultiAgentDetailPanel
            projectId={projectId}
            sessionId={sessionId}
            live={live}
            threads={threads}
            initialAgentId={node.id}
            onClose={panel.closeDetail}
          />
        ),
      });
      return;
    }
    if (isCloudExecutionKind(node.execution_kind) && node.child_session_id) {
      focusAgent({
        sessionId: node.child_session_id,
        title: node.name,
        handle: node.handle ?? node.name,
        ...(node.harness && isHarnessId(node.harness) ? { harness: node.harness } : {}),
        task: node.current_action ?? undefined,
      });
    }
  };

  if (hasProjectionAgents) {
    return (
      <div className="flex flex-col gap-6">
        {activeNodes.length > 0 && (
          <section className="flex flex-col gap-2">
            <h3 className="text-muted-foreground flex gap-1.5 px-1 text-sm">
              {t('running')}
              <span className="tabular-nums">{activeNodes.length}</span>
            </h3>
            {activeNodes.map((node) => {
              const stopRow = livenessToStopRow(node);
              return (
                <NodeCard
                  key={node.id}
                  node={node}
                  durationMs={nodeDurationMs(node, now)}
                  onOpen={() => openNode(node)}
                  action={
                    stopRow ? (
                      <StopButton
                        row={stopRow}
                        stopping={line.stopping.has(stopRow.sessionId)}
                        onStop={line.stop}
                      />
                    ) : undefined
                  }
                />
              );
            })}
          </section>
        )}
        {completedNodes.length > 0 && (
          <Disclosure open={finishedOpen} onOpenChange={setFinishedOpen}>
            <DisclosureTrigger>
              <div className="text-muted-foreground hover:text-foreground duration-fast flex w-fit cursor-pointer items-center gap-1.5 px-1 text-sm transition-colors">
                <CaretDownIcon
                  className={cn(
                    'size-3.5 transition-transform motion-reduce:transition-none',
                    !finishedOpen && '-rotate-90',
                  )}
                />
                {t('finished')}
                <span className="tabular-nums">{completedNodes.length}</span>
              </div>
            </DisclosureTrigger>
            <DisclosureContent contentClassName="flex flex-col gap-2 pt-2">
              {completedNodes.map((node) => (
                <NodeCard
                  key={node.id}
                  node={node}
                  durationMs={nodeDurationMs(node, now)}
                  onOpen={() => openNode(node)}
                />
              ))}
            </DisclosureContent>
          </Disclosure>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {active.length > 0 && (
        <section className="flex flex-col gap-2">
          <h3 className="text-muted-foreground flex gap-1.5 px-1 text-sm">
            {t('running')}
            <span className="tabular-nums">{active.length}</span>
          </h3>
          {active.map((row) => (
            <TaskCard
              key={row.sessionId}
              row={row}
              time={elapsedOf(row, now)}
              onOpen={openAgent}
              action={<StopButton row={row} stopping={line.stopping.has(row.sessionId)} onStop={line.stop} />}
            />
          ))}
        </section>
      )}
      {finished.length > 0 && (
        <Disclosure open={finishedOpen} onOpenChange={setFinishedOpen}>
          <DisclosureTrigger>
            <div className="text-muted-foreground hover:text-foreground duration-fast flex w-fit cursor-pointer items-center gap-1.5 px-1 text-sm transition-colors">
              <CaretDownIcon className={cn('size-3.5 transition-transform motion-reduce:transition-none', !finishedOpen && '-rotate-90')} />
              {t('finished')}
              <span className="tabular-nums">{finished.length}</span>
            </div>
          </DisclosureTrigger>
          <DisclosureContent contentClassName="flex flex-col gap-2 pt-2">
            {finished.map((row) => (
              <TaskCard key={row.sessionId} row={row} time={clockOf(row.activityMs)} onOpen={openAgent} />
            ))}
          </DisclosureContent>
        </Disclosure>
      )}
    </div>
  );
}

function NodeCard({
  node,
  durationMs,
  onOpen,
  action,
}: {
  node: AgentNode;
  durationMs: number | null;
  onOpen: () => void;
  action?: React.ReactNode;
}) {
  const harnessLabel = harnessBadgeLabel(node.harness, node.name);
  return (
    <div
      data-testid="background-task-detail-node"
      data-liveness={node.liveness}
      className="bg-popover border-border hover:bg-hover flex items-start gap-2 rounded-md border pr-2 transition-colors duration-(--duration-fast)"
    >
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 py-2.5 pl-3 text-left text-sm"
      >
        <span className="flex h-[1lh] w-4 shrink-0 items-center justify-center">
          <Mark handle={node.handle ?? node.name} harness={node.harness} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1">
            <span className="text-foreground truncate">{node.name}</span>
            {harnessLabel && <span className="text-muted-foreground shrink-0 text-xs">{harnessLabel}</span>}
            <CaretRightIcon className="text-muted-foreground size-3.5 shrink-0" />
          </span>
          {node.current_action && (
            <span className="text-muted-foreground line-clamp-2">{node.current_action}</span>
          )}
        </span>
        <LivenessBadge
          state={node.liveness}
          durationMs={durationMs}
          className="flex h-[1lh] shrink-0 items-center"
        />
      </button>
      {action && <span className="mt-2.5 flex h-[1lh] shrink-0 items-center text-sm">{action}</span>}
    </div>
  );
}

function TaskCard({
  row,
  time,
  onOpen,
  action,
}: {
  row: AgentRow;
  time: string | null;
  onOpen: (row: AgentRow) => void;
  action?: React.ReactNode;
}) {
  const harnessLabel = harnessBadgeLabel(row.harness, row.handle);
  return (
    <div className="bg-popover border-border hover:bg-hover flex items-start gap-2 rounded-md border pr-2 transition-colors duration-(--duration-fast)">
      <button type="button" onClick={() => onOpen(row)} className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 py-2.5 pl-3 text-left text-sm">
        <span className="flex h-[1lh] w-4 shrink-0 items-center justify-center">
          <Mark handle={row.handle} harness={row.harness} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1">
            <span className="text-foreground truncate">{row.handle}</span>
            {harnessLabel && <span className="text-muted-foreground shrink-0 text-xs">{harnessLabel}</span>}
            <CaretRightIcon className="text-muted-foreground size-3.5 shrink-0" />
          </span>
          {row.line && <span className="text-muted-foreground line-clamp-2">{row.line}</span>}
        </span>
        {time && <span className="text-muted-foreground flex h-[1lh] shrink-0 items-center text-xs tabular-nums">{time}</span>}
      </button>
      {action && <span className="mt-2.5 flex h-[1lh] shrink-0 items-center text-sm">{action}</span>}
    </div>
  );
}
