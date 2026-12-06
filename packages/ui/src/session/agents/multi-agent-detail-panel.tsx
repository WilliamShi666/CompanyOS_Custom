'use client';

import {
  approvePeerMessage,
  defaultHarnessDisplayName,
  denyPeerMessage,
  isHarnessId,
  stopProjectSession,
  type AgentExecutionKind,
  type AgentLivenessState,
  type AgentNode,
  type MultiAgentProjection,
  type PeerHandoffEvent,
  type SessionLogBlock,
  type SessionLogMessage,
  type SessionLogThread,
  type SessionTask,
  type TaskNode,
  type ToolCallBlock,
} from '@kortix/sdk';
import { qk, useMultiAgentProjection, useNow, useSessionLog } from '@kortix/sdk/react';
import {
  ArrowLeftIcon,
  CaretDownIcon,
  EyeIcon,
  SquareIcon,
  XIcon,
} from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { HarnessIcon } from '../../internal/icons/harness-icon';
import { SESSION_BAR_CLASS } from '../../internal/layout/panel-chrome';
import { useKortixComputerStore } from '../../internal/stores/kortix-computer-store';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ButtonGroup } from '../../primitives/button-group';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import { EmptyState } from '../../primitives/empty-state';
import Hint from '../../primitives/hint';
import { Input } from '../../primitives/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../primitives/tabs';
import { errorToast } from '../../primitives/toast';
import { useOptionalSessionPanel } from '../panel/session-panel-provider';
import { AgentFace } from './agent-surface';
import {
  groupAgentsByUrgency,
  LIVENESS_URGENCY_ORDER,
  LivenessBadge,
  type LivenessUrgencyGroup,
} from './liveness-badge';
import { SubagentPanel } from './subagent-view';
import { TaskDagGraph } from './task-dag-graph';
import { TasksPanel } from './tasks-panel';
import { TeamActivityFeed } from './team-activity-feed';

export type MultiAgentPanelTab = 'agents' | 'tasks' | 'activity';

export interface MultiAgentExtraTab {
  id: Exclude<MultiAgentPanelTab, 'agents'>;
  label: string;
  badge?: number;
  content: ReactNode;
}

export interface MultiAgentDetailPanelProps {
  projectId?: string;
  sessionId?: string;
  live?: boolean;
  /** Optional pre-built projection (used by tests or parent wrappers). */
  projection?: MultiAgentProjection;
  /** Optional pre-loaded session threads (falls back to `useSessionLog` when omitted). */
  threads?: readonly SessionLogThread[];
  /** Conditional slots reserved for Phase 3 (`Task Graph`, `Activity`). */
  extraTabs?: readonly MultiAgentExtraTab[];
  initialTab?: MultiAgentPanelTab;
  initialAgentId?: string | null;
  leading?: ReactNode;
  onStopAgent?: (agent: AgentNode) => void | Promise<void>;
  onSteerAgent?: (agent: AgentNode, message: string) => void | Promise<void>;
  onApproveHeld?: (handoff: PeerHandoffEvent) => void | Promise<void>;
  onRejectHeld?: (handoff: PeerHandoffEvent) => void | Promise<void>;
  onWideSplitChange?: (wide: boolean) => void;
  onClose?: () => void;
}

function toSessionTasks(tasks: readonly TaskNode[], leadSessionId: string): SessionTask[] {
  return tasks.map((task) => ({
    seq: task.seq,
    lead_session_id: leadSessionId,
    subject: task.subject,
    description: task.description,
    status: task.raw_status,
    owner_handle: task.owner_handle,
    owner_session_id: task.owner_session_id,
    blocked_by: task.depends_on,
    blocked: task.status === 'blocked',
    summary: task.summary ?? null,
    created_by_session_id: null,
    created_at: task.created_at,
    updated_at: task.updated_at,
  }));
}

type WidenedExecutionKind = AgentExecutionKind | 'cloud_team_member' | 'external_worker';

const EXECUTION_KIND_LABELS: Record<WidenedExecutionKind, string> = {
  cloud_session: 'Cloud sandbox',
  cloud_team_member: 'Cloud teammate',
  in_process_thread: 'In-process',
  local_subagent: 'Local subagent',
  external_worker: 'External worker',
};

export function executionKindLabel(kind: AgentExecutionKind | string): string {
  return EXECUTION_KIND_LABELS[kind as WidenedExecutionKind] ?? kind;
}

function translatedExecutionKind(
  kind: AgentExecutionKind | string,
  t: ReturnType<typeof useTranslations<'multiAgent.detail'>>,
): string {
  return kind in EXECUTION_KIND_LABELS
    ? t(`executionKind.${kind as WidenedExecutionKind}`)
    : kind;
}

function isCloudExecutionKind(kind: AgentExecutionKind | string): boolean {
  return kind === 'cloud_session' || kind === 'cloud_team_member';
}

function isStoppableLiveness(state: AgentLivenessState): boolean {
  return (
    state === 'working' ||
    state === 'starting' ||
    state === 'waiting_approval' ||
    state === 'stalled'
  );
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function nodeChildSessionId(node: AgentNode): string | null {
  if (!isCloudExecutionKind(node.execution_kind)) return null;
  const candidate = node.child_session_id ?? (node.can_open_session ? node.id : null);
  return candidate && candidate.trim().length > 0 ? candidate : null;
}

function agentDurationMs(node: AgentNode, now: number): number | null {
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

function summarizeMessageBlocks(blocks: readonly SessionLogBlock[]): string[] {
  const lines: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && block.text.trim()) {
      lines.push(block.text.trim());
    } else if (block.type === 'tool_call') {
      const tc = block as ToolCallBlock;
      const label = tc.title?.trim() || tc.name;
      lines.push(`${label} (${tc.status})`);
    }
  }
  return lines;
}

function messagePreviewLines(message: SessionLogMessage): string[] {
  return summarizeMessageBlocks(message.blocks);
}

function SubagentDetailHeader({
  agent,
  backLabel,
  onBack,
  onClose,
  leading,
}: {
  agent: AgentNode;
  backLabel?: string;
  onBack: () => void;
  onClose?: () => void;
  leading?: ReactNode;
}) {
  const t = useTranslations('multiAgent.detail');
  const resolvedBackLabel = backLabel ?? t('team');
  return (
    <header className={cn(SESSION_BAR_CLASS, 'gap-2 px-3')}>
      {leading}
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid="subagent-back-to-team"
        onClick={onBack}
        className="text-muted-foreground hover:text-foreground -ml-1 gap-1 px-1.5"
      >
        <ArrowLeftIcon className="size-3.5 shrink-0" aria-hidden />
        <span>{resolvedBackLabel}</span>
      </Button>
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <AgentFace handle={agent.handle ?? agent.name} harness={agent.harness} />
        <span className="text-foreground truncate text-sm font-medium">{agent.name}</span>
        {agent.harness && isHarnessId(agent.harness) && (
          <span data-slot="subagent-header-harness" className="text-muted-foreground shrink-0 text-xs">
            {defaultHarnessDisplayName(agent.harness)}
          </span>
        )}
      </div>
      {onClose && (
        <Hint label={t('close')} side="bottom">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('close')}
            onClick={onClose}
            className="text-muted-foreground hover:text-foreground shrink-0"
          >
            <XIcon className="size-4" aria-hidden />
          </Button>
        </Hint>
      )}
    </header>
  );
}

function LocalSubagentView({
  agent,
  thread,
  now,
  backLabel,
  onBack,
  onClose,
  onSteer,
  leading,
}: {
  agent: AgentNode;
  thread: SessionLogThread | null;
  now: number;
  backLabel?: string;
  onBack: () => void;
  onClose?: () => void;
  onSteer?: (agent: AgentNode, message: string) => void | Promise<void>;
  leading?: ReactNode;
}) {
  const t = useTranslations('multiAgent.detail');
  const duration = agentDurationMs(agent, now);
  const [steerInput, setSteerInput] = useState('');
  const [steering, setSteering] = useState(false);

  const recentMessages = (thread?.messages ?? [])
    .map((msg) => ({ msg, lines: messagePreviewLines(msg) }))
    .filter((entry) => entry.lines.length > 0)
    .slice(-12);

  const submitSteer = async (event: React.FormEvent) => {
    event.preventDefault();
    const text = steerInput.trim();
    if (!text || !onSteer || steering) return;
    setSteering(true);
    try {
      await onSteer(agent, text);
      setSteerInput('');
    } catch (error) {
      errorToast(error instanceof Error ? error.message : t('steerFailed', { name: agent.name }));
    } finally {
      setSteering(false);
    }
  };

  return (
    <section
      data-testid="local-subagent-view"
      aria-label={agent.name}
      className="flex h-full min-h-0 min-w-0 flex-col"
    >
      <SubagentDetailHeader agent={agent} backLabel={backLabel} onBack={onBack} onClose={onClose} leading={leading} />
      <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4 text-sm">
        <div className="border-border flex items-center justify-between gap-2 border-b pb-3">
          <LivenessBadge state={agent.liveness} durationMs={duration} />
          <span className="text-muted-foreground text-xs">
            {translatedExecutionKind(agent.execution_kind, t)}
          </span>
        </div>
        {(agent.harness || agent.model) && (
          <div className="text-muted-foreground flex flex-wrap items-center gap-1.5 text-xs">
            {agent.harness && isHarnessId(agent.harness) && (
              <HarnessIcon harness={agent.harness} className="size-3.5" />
            )}
            {agent.harness && (
              <span>
                {isHarnessId(agent.harness)
                  ? defaultHarnessDisplayName(agent.harness)
                  : agent.harness}
              </span>
            )}
            {agent.harness && agent.model && <span aria-hidden>·</span>}
            {agent.model && <span className="font-mono">{agent.model}</span>}
          </div>
        )}
        {agent.current_action && (
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground text-xs">{t('currentAction')}</span>
            <p className="text-foreground text-sm text-pretty">{agent.current_action}</p>
          </div>
        )}
        {agent.current_tool && (
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground text-xs">{t('currentTool')}</span>
            <p className="text-muted-foreground font-mono text-xs">{agent.current_tool}</p>
          </div>
        )}
        {agent.summary && (
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground text-xs">{t('summary')}</span>
            <p className="text-foreground text-sm text-pretty">{agent.summary}</p>
          </div>
        )}
        {(agent.error_message || agent.error_code) && (
          <div className="border-border flex flex-col gap-1 border-t pt-3">
            <span className="text-muted-foreground text-xs">{t('error')}</span>
            <p className="text-foreground text-xs text-pretty">
              {[agent.error_code, agent.error_message].filter(Boolean).join(': ')}
            </p>
          </div>
        )}
        {recentMessages.length > 0 && (
          <div className="border-border flex flex-col gap-2 border-t pt-3">
            <span className="text-muted-foreground text-xs font-medium">{t('threadActivity')}</span>
            <ul className="flex flex-col gap-2">
              {recentMessages.map(({ msg, lines }) => (
                <li key={msg.message_id} className="flex flex-col gap-0.5 text-xs">
                  <span className="text-muted-foreground capitalize">{msg.role}</span>
                  <p className="text-foreground line-clamp-4 whitespace-pre-wrap text-pretty">
                    {lines.join('\n')}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="border-border mt-auto border-t pt-3">
          {onSteer && agent.can_steer ? (
            <form onSubmit={(e) => void submitSteer(e)} className="flex items-center gap-2">
              <Input
                size="xs"
                value={steerInput}
                disabled={steering}
                placeholder={t('steerPlaceholder', { name: agent.name })}
                aria-label={t('steerLabel', { name: agent.name })}
                onChange={(e) => setSteerInput(e.target.value)}
              />
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                disabled={steering || !steerInput.trim()}
              >
                {t('steer')}
              </Button>
            </form>
          ) : (
            <p className="text-muted-foreground text-xs text-pretty">
              {agent.can_steer
                ? t('inProcessSteerHint')
                : t('inProcessInactive')}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

function ExternalWorkerView({
  agent,
  now,
  backLabel,
  onBack,
  onClose,
  leading,
}: {
  agent: AgentNode;
  now: number;
  backLabel?: string;
  onBack: () => void;
  onClose?: () => void;
  leading?: ReactNode;
}) {
  const t = useTranslations('multiAgent.detail');
  const duration = agentDurationMs(agent, now);
  return (
    <section
      data-testid="external-worker-view"
      aria-label={agent.name}
      className="flex h-full min-h-0 min-w-0 flex-col"
    >
      <SubagentDetailHeader agent={agent} backLabel={backLabel} onBack={onBack} onClose={onClose} leading={leading} />
      <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4 text-sm">
        <div className="border-border flex items-center justify-between gap-2 border-b pb-3">
          <LivenessBadge state={agent.liveness} durationMs={duration} />
          <span className="text-muted-foreground text-xs">
            {translatedExecutionKind(agent.execution_kind, t)}
          </span>
        </div>
        {agent.current_action && (
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground text-xs">{t('currentAction')}</span>
            <p className="text-foreground text-sm text-pretty">{agent.current_action}</p>
          </div>
        )}
        {(agent.error_message || agent.error_code) && (
          <div className="border-border flex flex-col gap-1 border-t pt-3">
            <span className="text-muted-foreground text-xs">{t('error')}</span>
            <p className="text-foreground text-xs text-pretty">
              {[agent.error_code, agent.error_message].filter(Boolean).join(': ')}
            </p>
          </div>
        )}
        <p className="text-muted-foreground text-xs text-pretty">
          {t('externalWorkerHint')}
        </p>
      </div>
    </section>
  );
}

function AgentRosterRow({
  agent,
  now,
  stopping,
  onInspect,
  onStop,
}: {
  agent: AgentNode;
  now: number;
  stopping: boolean;
  onInspect: () => void;
  onStop?: () => void;
}) {
  const t = useTranslations('multiAgent.detail');
  const duration = agentDurationMs(agent, now);
  const targetSessionId = nodeChildSessionId(agent);
  const canStop =
    Boolean(onStop) &&
    (agent.can_stop || isStoppableLiveness(agent.liveness)) &&
    Boolean(targetSessionId);

  return (
    <li
      data-testid="multi-agent-row"
      data-agent-id={agent.id}
      data-liveness={agent.liveness}
      className="flex items-start justify-between gap-2 px-3 py-2"
    >
      <button
        type="button"
        onClick={onInspect}
        className="focus-visible:ring-ring hover:bg-hover duration-fast -mx-1.5 flex min-w-0 flex-1 items-start gap-2.5 rounded-md px-1.5 py-0.5 text-left transition-colors outline-none motion-reduce:transition-none focus-visible:ring-2"
      >
        <span className="mt-0.5 shrink-0">
          <AgentFace handle={agent.handle ?? agent.name} harness={agent.harness} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="text-foreground truncate text-sm font-normal">{agent.name}</span>
              {agent.harness && isHarnessId(agent.harness) && (
                <span data-slot="agent-roster-harness" className="text-muted-foreground shrink-0 text-xs">
                  {defaultHarnessDisplayName(agent.harness)}
                </span>
              )}
            </span>
            <LivenessBadge state={agent.liveness} durationMs={duration} className="shrink-0" />
          </span>
          <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
            <span className="shrink-0">{translatedExecutionKind(agent.execution_kind, t)}</span>
            {agent.current_action ? (
              <>
                <span aria-hidden>·</span>
                <span className="min-w-0 flex-1 truncate">{agent.current_action}</span>
              </>
            ) : null}
          </span>
        </span>
      </button>

      <div className="flex shrink-0 items-center pt-0.5">
        {canStop ? (
          <ButtonGroup>
            <Hint label={t('inspectAgent', { name: agent.name })} side="top">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('inspectAgent', { name: agent.name })}
                onClick={onInspect}
                className="text-muted-foreground hover:text-foreground"
              >
                <EyeIcon className="size-3.5" aria-hidden />
              </Button>
            </Hint>
            <Hint label={t('stopAgent', { name: agent.name })} side="top">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={stopping}
                aria-label={t('stopAgent', { name: agent.name })}
                onClick={onStop}
                className="text-muted-foreground hover:text-foreground"
              >
                <SquareIcon weight="fill" className="size-3" aria-hidden />
              </Button>
            </Hint>
          </ButtonGroup>
        ) : (
          <Hint label={t('inspectAgent', { name: agent.name })} side="top">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('inspectAgent', { name: agent.name })}
              onClick={onInspect}
              className="text-muted-foreground hover:text-foreground"
            >
              <EyeIcon className="size-3.5" aria-hidden />
            </Button>
          </Hint>
        )}
      </div>
    </li>
  );
}

/**
 * Right-panel Team / Multi-Agent surface:
 * - Tab 1: `Agents`, grouped by urgency (Needs attention -> Working -> Completed collapsible)
 * - Tab 2: `Task Graph` (progressive disclosure when tasks exist; defaults to Graph when DAG edges exist, with [Graph | List] toggle)
 * - Tab 3: `Activity` (progressive disclosure when peer handoffs exist, with pinned HeldMessageCard approvals)
 * - Click-to-drill-in into `SubagentPanel` (cloud), `LocalSubagentView` (in-process), or `ExternalWorkerView` preserving `← Team` / `← Task Graph`
 */
export function MultiAgentDetailPanel({
  projectId,
  sessionId,
  live = false,
  projection: projectionOverride,
  threads: threadsOverride,
  extraTabs = [],
  initialTab = 'agents',
  initialAgentId = null,
  leading,
  onStopAgent,
  onSteerAgent,
  onApproveHeld,
  onRejectHeld,
  onWideSplitChange,
  onClose,
}: MultiAgentDetailPanelProps) {
  const t = useTranslations('multiAgent.detail');
  const queryClient = useQueryClient();
  const panel = useOptionalSessionPanel();
  const resolvedSessionId = sessionId ?? panel?.projectSessionId;
  const sessionLog = useSessionLog({
    projectId: projectId ?? '',
    sessionId: (!projectionOverride ? resolvedSessionId : '') ?? '',
    runtimeSessionId: !projectionOverride ? (panel?.sessionId ?? null) : null,
  });
  const threads = threadsOverride ?? sessionLog?.threads;
  const hookResult = useMultiAgentProjection(projectId, resolvedSessionId, {
    live,
    enabled: !projectionOverride && Boolean(projectId && resolvedSessionId),
    threads,
  });
  const projection = projectionOverride ?? hookResult.projection;
  const [activeTab, setActiveTab] = useState<MultiAgentPanelTab>(initialTab);
  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);
  const [taskViewOverride, setTaskViewOverride] = useState<'graph' | 'list' | null>(null);
  const [selectedAgentState, setSelectedAgentState] = useState<{
    id: string;
    backLabel: string;
  } | null>(() => (initialAgentId ? { id: initialAgentId, backLabel: t('team') } : null));
  const [completedOpen, setCompletedOpen] = useState(false);
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set());

  const handoffs: readonly PeerHandoffEvent[] =
    projection.handoffs ??
    (projection as { peer_handoffs?: readonly PeerHandoffEvent[] }).peer_handoffs ??
    [];
  const extraById = new Map(extraTabs.map((tab) => [tab.id, tab]));
  const showTasksTab =
    !extraById.has('tasks') &&
    (projection.capabilities.has_tasks === true || projection.tasks.length > 0);
  const hasDagEdges =
    projection.capabilities.has_dag_edges === true ||
    projection.tasks.some((task) => task.depends_on.length > 0);
  const showActivityTab = !extraById.has('activity') && handoffs.length > 0;
  const taskView: 'graph' | 'list' = taskViewOverride ?? (hasDagEdges ? 'graph' : 'list');

  const resolvedActiveTab: MultiAgentPanelTab =
    activeTab === 'tasks' && !showTasksTab && !extraById.has('tasks')
      ? 'agents'
      : activeTab === 'activity' && !showActivityTab && !extraById.has('activity')
        ? 'agents'
        : activeTab;

  const anyActive = projection.agents.some(
    (node) => node.liveness === 'working' || node.liveness === 'starting' || node.liveness === 'stalled',
  );
  const now = useNow(1_000, anyActive);

  const selectedAgent = selectedAgentState
    ? projection.agents.find(
        (node) =>
          node.id === selectedAgentState.id ||
          node.child_session_id === selectedAgentState.id ||
          node.handle === selectedAgentState.id ||
          node.name === selectedAgentState.id,
      ) ?? null
    : null;

  const isWideSplit =
    !selectedAgent && resolvedActiveTab === 'tasks' && showTasksTab && taskView === 'graph';

  useEffect(() => {
    onWideSplitChange?.(isWideSplit);
    if (!panel) return undefined;
    useKortixComputerStore.getState().setPanelSplit(isWideSplit ? 70 : null);
    if (!isWideSplit) return undefined;
    return () => {
      useKortixComputerStore.getState().setPanelSplit(null);
    };
  }, [isWideSplit, onWideSplitChange, panel]);

  const handleStop = async (node: AgentNode) => {
    const targetSessionId = nodeChildSessionId(node);
    setStoppingIds((prev) => new Set(prev).add(node.id));
    try {
      if (onStopAgent) {
        await onStopAgent(node);
      } else if (projectId && targetSessionId) {
        await stopProjectSession(projectId, targetSessionId);
        await queryClient.invalidateQueries({ queryKey: qk.project.sessionsScope(projectId) });
      }
    } catch (error) {
      errorToast(error instanceof Error ? error.message : t('stopFailed', { name: node.name }));
    } finally {
      setStoppingIds((prev) => {
        const next = new Set(prev);
        next.delete(node.id);
        return next;
      });
    }
  };

  const decideHeldMessage = async (handoff: PeerHandoffEvent, decision: 'approve' | 'deny') => {
    if (decision === 'approve' && onApproveHeld) {
      await onApproveHeld(handoff);
      return;
    }
    if (decision === 'deny' && onRejectHeld) {
      await onRejectHeld(handoff);
      return;
    }
    const targetSessionId = handoff.to_id?.trim() || resolvedSessionId;
    if (!projectId || !targetSessionId) return;
    if (decision === 'approve') {
      await approvePeerMessage(projectId, targetSessionId, handoff.id);
    } else {
      await denyPeerMessage(projectId, targetSessionId, handoff.id);
    }
    await queryClient.invalidateQueries({
      queryKey: qk.project.sessionAgents(projectId, targetSessionId),
    });
    if (resolvedSessionId && resolvedSessionId !== targetSessionId) {
      await queryClient.invalidateQueries({
        queryKey: qk.project.sessionAgents(projectId, resolvedSessionId),
      });
    }
  };

  if (selectedAgent && selectedAgentState) {
    if ((selectedAgent.execution_kind as string) === 'external_worker') {
      return (
        <ExternalWorkerView
          agent={selectedAgent}
          now={now}
          backLabel={selectedAgentState.backLabel}
          onBack={() => setSelectedAgentState(null)}
          onClose={onClose}
          leading={leading}
        />
      );
    }

    const cloudSessionId =
      isCloudExecutionKind(selectedAgent.execution_kind) && selectedAgent.child_session_id
        ? selectedAgent.child_session_id
        : null;

    if (!cloudSessionId) {
      const matchedThread =
        threads?.find((t) => t.thread_id === (selectedAgent.thread_id ?? selectedAgent.id)) ??
        null;
      return (
        <LocalSubagentView
          agent={selectedAgent}
          thread={matchedThread}
          now={now}
          backLabel={selectedAgentState.backLabel}
          onBack={() => setSelectedAgentState(null)}
          onClose={onClose}
          onSteer={onSteerAgent}
          leading={leading}
        />
      );
    }

    return (
      <SubagentPanel
        sessionId={cloudSessionId}
        projectId={projectId}
        title={selectedAgent.name}
        handle={selectedAgent.handle ?? selectedAgent.name}
        harness={selectedAgent.harness && isHarnessId(selectedAgent.harness) ? selectedAgent.harness : null}
        task={selectedAgent.current_action ?? undefined}
        failure={selectedAgent.error_message ?? undefined}
        onClose={onClose ?? (() => setSelectedAgentState(null))}
        onBackToTeam={() => setSelectedAgentState(null)}
        teamBackLabel={selectedAgentState.backLabel}
        leading={leading}
      />
    );
  }

  const grouped = groupAgentsByUrgency(projection.agents);

  const renderGroup = (bucket: LivenessUrgencyGroup) => {
    const items = grouped[bucket];
    if (items.length === 0) return null;

    if (bucket === 'completed') {
      return (
        <Disclosure key={bucket} open={completedOpen} onOpenChange={setCompletedOpen}>
          <div className="border-border border-t">
            <DisclosureTrigger className="w-full">
              <div className="text-muted-foreground hover:text-foreground duration-fast flex w-full cursor-pointer items-center justify-between px-3 py-2 text-xs font-medium transition-colors motion-reduce:transition-none">
                <span className="flex items-center gap-1.5">
                  <CaretDownIcon
                    className={cn(
                      'size-3.5 shrink-0 transition-transform motion-reduce:transition-none',
                      !completedOpen && '-rotate-90',
                    )}
                    aria-hidden
                  />
                  <span>{t(`urgency.${bucket}`)}</span>
                </span>
                <span className="tabular-nums">{items.length}</span>
              </div>
            </DisclosureTrigger>
            <DisclosureContent>
              <ul className="flex flex-col">
                {items.map((agent) => (
                  <AgentRosterRow
                    key={agent.id}
                    agent={agent}
                    now={now}
                    stopping={stoppingIds.has(agent.id)}
                    onInspect={() => setSelectedAgentState({ id: agent.id, backLabel: t('team') })}
                  />
                ))}
              </ul>
            </DisclosureContent>
          </div>
        </Disclosure>
      );
    }

    return (
      <section key={bucket} aria-label={t(`urgency.${bucket}`)} className="border-border border-b last:border-b-0">
        <div className="text-muted-foreground flex items-center justify-between px-3 pt-3 pb-1 text-xs font-medium">
          <span>{t(`urgency.${bucket}`)}</span>
          <span className="tabular-nums">{items.length}</span>
        </div>
        <ul className="flex flex-col">
          {items.map((agent) => (
            <AgentRosterRow
              key={agent.id}
              agent={agent}
              now={now}
              stopping={stoppingIds.has(agent.id)}
              onInspect={() => setSelectedAgentState({ id: agent.id, backLabel: t('team') })}
              onStop={() => void handleStop(agent)}
            />
          ))}
        </ul>
      </section>
    );
  };

  return (
    <section
      data-testid="multi-agent-detail-panel"
      data-wide-split={isWideSplit ? 'true' : 'false'}
      aria-label={t('team')}
      className="flex h-full min-h-0 min-w-0 flex-col"
    >
      <header className={cn(SESSION_BAR_CLASS, 'justify-between gap-2 px-3')}>
        <div className="flex min-w-0 items-center gap-2">
          {leading}
          <h2 className="text-foreground truncate text-sm font-medium">{t('team')}</h2>
        </div>
        {onClose && (
          <Hint label={t('close')} side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('close')}
              onClick={onClose}
              className="text-muted-foreground hover:text-foreground shrink-0"
            >
              <XIcon className="size-4" aria-hidden />
            </Button>
          </Hint>
        )}
      </header>

      <Tabs
        value={resolvedActiveTab}
        onValueChange={(value) => setActiveTab(value as MultiAgentPanelTab)}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <div className="border-border shrink-0 border-b px-3">
          <TabsList type="underline" underlineSize="md" className="w-full justify-start">
            <TabsTrigger value="agents" size="sm" className="gap-1.5">
              <span>{t('tabs.agents')}</span>
              {projection.agents.length > 0 && (
                <span className="text-muted-foreground text-xs tabular-nums">
                  {projection.agents.length}
                </span>
              )}
            </TabsTrigger>
            {showTasksTab && (
              <TabsTrigger value="tasks" size="sm" className="gap-1.5">
                <span>{t('tabs.tasks')}</span>
                {projection.tasks.length > 0 && (
                  <span className="text-muted-foreground text-xs tabular-nums">
                    {projection.tasks.length}
                  </span>
                )}
              </TabsTrigger>
            )}
            {showActivityTab && (
              <TabsTrigger value="activity" size="sm" className="gap-1.5">
                <span>{t('tabs.activity')}</span>
                <span className="text-muted-foreground text-xs tabular-nums">
                  {handoffs.length}
                </span>
              </TabsTrigger>
            )}
            {extraTabs.map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id} size="sm" className="gap-1.5">
                <span>{tab.label}</span>
                {tab.badge !== undefined && tab.badge > 0 && (
                  <span className="text-muted-foreground text-xs tabular-nums">{tab.badge}</span>
                )}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>

        <TabsContent value="agents" className="mt-0 min-h-0 flex-1 overflow-y-auto">
          {projection.agents.length === 0 ? (
            <div className="p-6">
              <EmptyState
                size="sm"
                title={t('emptyAgentsTitle')}
                description={t('emptyAgentsDescription')}
              />
            </div>
          ) : (
            <div className="flex flex-col">
              {LIVENESS_URGENCY_ORDER.map((bucket) => renderGroup(bucket))}
            </div>
          )}
        </TabsContent>

        {showTasksTab && (
          <TabsContent value="tasks" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="border-border flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5">
              <span className="text-muted-foreground text-xs">
                {taskView === 'graph' ? t('dependencyGraph') : t('taskList')}
              </span>
              <ButtonGroup>
                <Button
                  type="button"
                  size="xs"
                  variant={taskView === 'graph' ? 'secondary' : 'ghost'}
                  aria-pressed={taskView === 'graph'}
                  data-testid="tasks-view-graph"
                  onClick={() => setTaskViewOverride('graph')}
                >
                  {t('viewGraph')}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={taskView === 'list' ? 'secondary' : 'ghost'}
                  aria-pressed={taskView === 'list'}
                  data-testid="tasks-view-list"
                  onClick={() => setTaskViewOverride('list')}
                >
                  {t('viewList')}
                </Button>
              </ButtonGroup>
            </div>
            {taskView === 'graph' ? (
              <TaskDagGraph
                tasks={projection.tasks}
                agents={projection.agents}
                onSelectAgent={(agentId, opts) =>
                  setSelectedAgentState({
                    id: agentId,
                    backLabel: opts?.backLabel ?? t('tabs.tasks'),
                  })
                }
              />
            ) : (
              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                <TasksPanel
                  tasks={toSessionTasks(
                    projection.tasks,
                    projection.session_id || resolvedSessionId || '',
                  )}
                />
              </div>
            )}
          </TabsContent>
        )}

        {showActivityTab && (
          <TabsContent value="activity" className="mt-0 min-h-0 flex-1 overflow-y-auto">
            <TeamActivityFeed
              handoffs={handoffs}
              projectId={projectId}
              onApproveHeld={(handoff) => decideHeldMessage(handoff, 'approve')}
              onRejectHeld={(handoff) => decideHeldMessage(handoff, 'deny')}
            />
          </TabsContent>
        )}

        {extraTabs.map((tab) => (
          <TabsContent key={tab.id} value={tab.id} className="mt-0 min-h-0 flex-1 overflow-y-auto">
            {tab.content}
          </TabsContent>
        ))}
      </Tabs>
    </section>
  );
}
