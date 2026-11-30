/**
 * Unified multi-agent projection (`kortix.multi_agent.v1`) and 7-state
 * anti-false-kill SubAgent liveness derivation.
 *
 * Pure and framework-free: zero imports of `@kortix/api-contract`, React,
 * DOM, `zustand`, `@tanstack/react-query`, or `node:*`.
 */

import type { HarnessId } from '../harness-registry';
import type {
  PeerMessage,
  PeerMessageStatus,
  PeerMessageType,
  ReachableAgent,
  ReachableAgents,
  SessionTask,
  SessionTaskStatus,
  WorkflowRunAgent,
  WorkflowRunMetadata,
} from '../rest/projects-client/multi-agent';
import type { ProjectSession } from '../rest/projects-client/sessions';
import type { SessionLogThread, ToolCallBlock } from '../session-log/types';

export const MULTI_AGENT_PROJECTION_SCHEMA_VERSION = 'kortix.multi_agent.v1' as const;

/** Default silence threshold (3 minutes) before a live turn transitions to advisory `stalled`. */
export const DEFAULT_AGENT_STALL_THRESHOLD_MS = 180_000;

export const AGENT_LIVENESS_STATES = [
  'starting',
  'working',
  'waiting_approval',
  'stalled',
  'completed',
  'failed',
  'crashed',
] as const;
export type AgentLivenessState = (typeof AGENT_LIVENESS_STATES)[number];

export const AGENT_EXECUTION_KINDS = [
  'cloud_session',
  'in_process_thread',
  'local_subagent',
] as const;
export type AgentExecutionKind = (typeof AGENT_EXECUTION_KINDS)[number];

export const AGENT_ROLE_KINDS = [
  'lead',
  'subagent',
  'teammate',
  'workflow_agent',
] as const;
export type AgentRoleKind = (typeof AGENT_ROLE_KINDS)[number];

export type AgentAttentionKind = 'question' | 'approval' | 'held_message';

export interface AgentNode {
  id: string;
  name: string;
  handle?: string | null;
  role: AgentRoleKind;
  execution_kind: AgentExecutionKind;
  harness?: HarnessId | (string & {}) | null;
  model?: string | null;
  liveness: AgentLivenessState;
  working_since?: string | null;
  last_activity_at?: string | null;
  current_action?: string | null;
  current_tool?: string | null;
  summary?: string | null;
  error_code?: string | null;
  error_message?: string | null;
  child_session_id?: string | null;
  thread_id?: string | null;
  parent_id?: string | null;
  team_lead_session_id?: string | null;
  workflow_run_id?: string | null;
  attention?: AgentAttentionKind | null;
  can_steer: boolean;
  can_stop: boolean;
  can_open_session: boolean;
}

export const TASK_NODE_STATUSES = [
  'pending',
  'ready',
  'in_progress',
  'blocked',
  'completed',
  'failed',
] as const;
export type TaskNodeStatus = (typeof TASK_NODE_STATUSES)[number];

export interface TaskNode {
  id: string;
  seq: number;
  subject: string;
  description: string;
  status: TaskNodeStatus;
  raw_status: SessionTaskStatus;
  owner_handle: string | null;
  owner_session_id: string | null;
  depends_on: number[];
  blocks: number[];
  summary?: string | null;
  created_at: string;
  updated_at: string;
}

export interface PeerHandoffEvent {
  id: string;
  from_id: string;
  from_handle: string;
  to_id: string;
  to_handle: string;
  type: PeerMessageType;
  status: PeerMessageStatus;
  summary: string | null;
  message: string;
  notify_when_idle: boolean;
  requires_approval: boolean;
  created_at: string;
  decided_at: string | null;
}

export interface MultiAgentCapabilities {
  has_agents: boolean;
  has_tasks: boolean;
  has_dag_edges: boolean;
  has_mailboxes: boolean;
}

export interface MultiAgentCounts {
  total_agents: number;
  active_agents: number;
  waiting_approval: number;
  stalled_agents: number;
  crashed_agents: number;
  completed_agents: number;
  failed_agents: number;
  pending_approvals: number;
  total_tasks: number;
  completed_tasks: number;
}

export interface MultiAgentProjection {
  schema: typeof MULTI_AGENT_PROJECTION_SCHEMA_VERSION;
  session_id: string;
  project_id: string;
  generated_at: string;
  agents: AgentNode[];
  tasks: TaskNode[];
  handoffs: PeerHandoffEvent[];
  capabilities: MultiAgentCapabilities;
  counts: MultiAgentCounts;
}

export interface DeriveAgentLivenessInput {
  turnActive: boolean;
  sandboxStatus?: string | null;
  runtimeStatus?: string | null;
  boardState?: string | null;
  workState?: string | null;
  endReason?: string | null;
  exitCode?: number | null;
  attention?: AgentAttentionKind | null;
  workingSince?: string | null;
  lastActivityAt?: string | null;
  stallThresholdMs?: number;
  nowMs?: number;
}

/**
 * Dual-clock anti-false-kill SubAgent liveness derivation.
 *
 * Clock 1 (`workingSince`) is for UI elapsed-time display only and never kills
 * or stalls an active agent. Clock 2 (`lastActivityAt`) tracks recent token,
 * tool, stdout/IO, or task progress; any progress within `stallThresholdMs`
 * keeps the agent in `working` regardless of total runtime duration.
 */
export function deriveAgentLiveness(input: DeriveAgentLivenessInput): AgentLivenessState {
  if (
    input.exitCode === 137 ||
    input.endReason === 'runtime_gone' ||
    input.sandboxStatus === 'error' ||
    input.runtimeStatus === 'error'
  ) {
    return 'crashed';
  }
  if (input.endReason === 'failed' || (!input.turnActive && (input.boardState === 'failed' || input.workState === 'failed'))) {
    return 'failed';
  }
  if (input.attention) {
    return 'waiting_approval';
  }
  if (!input.turnActive) {
    if (input.boardState === 'completed' || input.workState === 'completed' || input.workingSince) {
      return 'completed';
    }
    return 'starting';
  }

  const nowMs = input.nowMs ?? Date.now();
  const thresholdMs = input.stallThresholdMs ?? DEFAULT_AGENT_STALL_THRESHOLD_MS;
  const activityIso = input.lastActivityAt ?? input.workingSince;
  if (!activityIso) return 'working';
  const activityMs = Date.parse(activityIso);
  if (!Number.isFinite(activityMs)) return 'working';
  return nowMs - activityMs >= thresholdMs ? 'stalled' : 'working';
}

export interface RuntimeMultiAgentNode {
  id: string;
  name?: string | null;
  handle?: string | null;
  role?: AgentRoleKind;
  execution_kind?: AgentExecutionKind;
  harness?: string | null;
  model?: string | null;
  liveness?: AgentLivenessState;
  turn_active?: boolean;
  working_since?: string | null;
  last_activity_at?: string | null;
  current_action?: string | null;
  current_tool?: string | null;
  summary?: string | null;
  error_code?: string | null;
  error_message?: string | null;
  exit_code?: number | null;
  end_reason?: string | null;
  child_session_id?: string | null;
  thread_id?: string | null;
  parent_id?: string | null;
  attention?: AgentAttentionKind | null;
  can_steer?: boolean;
  can_stop?: boolean;
}

export interface RuntimeMultiAgentTask {
  id?: string;
  task_id?: string;
  seq?: number;
  subject?: string;
  title?: string;
  description?: string;
  status?: TaskNodeStatus | SessionTaskStatus;
  raw_status?: SessionTaskStatus;
  owner?: string | null;
  owner_agent_id?: string | null;
  owner_handle?: string | null;
  owner_session_id?: string | null;
  depends_on?: readonly number[];
  blocked_by?: readonly number[];
  blocks?: readonly number[];
  summary?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface RuntimeMultiAgentHandoff {
  id: string;
  from_id?: string;
  from_agent_id?: string;
  from_handle?: string;
  to_id?: string;
  to_agent_id?: string;
  to_handle?: string;
  type?: PeerMessageType;
  status?: PeerMessageStatus;
  summary?: string | null;
  body?: string | null;
  message?: string | null;
  notify_when_idle?: boolean;
  requires_approval?: boolean;
  created_at?: string;
  decided_at?: string | null;
}

export interface RuntimeMultiAgentProjection {
  agents?: readonly RuntimeMultiAgentNode[];
  tasks?: readonly RuntimeMultiAgentTask[];
  peer_handoffs?: readonly RuntimeMultiAgentHandoff[];
}

export interface BuildMultiAgentProjectionInput {
  projectId: string;
  sessionId: string;
  children?: readonly ProjectSession[];
  teammates?: readonly ProjectSession[];
  boardAgents?: readonly ProjectSession[];
  reachableAgents?: ReachableAgents | readonly ReachableAgent[] | null;
  threads?: readonly SessionLogThread[];
  runtimeProjection?: RuntimeMultiAgentProjection | null;
  tasks?: readonly SessionTask[];
  peerMessages?: readonly PeerMessage[];
  workflows?: readonly WorkflowRunMetadata[];
  stallThresholdMs?: number;
  nowMs?: number;
}

function isSteerableLiveness(liveness: AgentLivenessState): boolean {
  return liveness === 'working' || liveness === 'stalled' || liveness === 'waiting_approval';
}

function isStoppableLiveness(liveness: AgentLivenessState): boolean {
  return (
    liveness === 'starting' ||
    liveness === 'working' ||
    liveness === 'stalled' ||
    liveness === 'waiting_approval'
  );
}

function deriveErrorCode(exitCode?: number | null, endReason?: string | null, existing?: string | null): string | null {
  if (existing) return existing;
  if (exitCode === 137) return 'oom_killed';
  if (endReason === 'runtime_gone') return 'runtime_gone';
  return null;
}

function sessionToAgentNode(
  session: ProjectSession,
  isTeammate: boolean,
  nowMs: number,
  stallThresholdMs: number,
): AgentNode {
  const turnActive =
    session.working?.state === 'working' ||
    session.board_state === 'working' ||
    session.work_state === 'running';
  const workingSince = session.working?.since ?? (turnActive ? session.created_at : null);
  const lastActivityAt = session.last_activity_at ?? session.working?.since ?? session.updated_at;
  const endReason =
    session.board_state === 'failed' || session.work_state === 'failed' || session.status === 'failed'
      ? 'failed'
      : session.board_state === 'completed' || session.work_state === 'completed' || session.status === 'completed'
        ? 'completed'
        : session.board_state === 'stopped' || session.work_state === 'stopped' || session.status === 'stopped'
          ? (session.error ? 'failed' : 'completed')
          : null;

  const liveness: AgentLivenessState =
    session.liveness ??
    (session.status === 'queued' || session.status === 'branching' || session.status === 'provisioning'
      ? 'starting'
      : deriveAgentLiveness({
          turnActive,
          runtimeStatus: session.runtime_status,
          boardState: session.board_state,
          workState: session.work_state,
          endReason,
          attention: session.attention,
          workingSince,
          lastActivityAt,
          stallThresholdMs,
          nowMs,
        }));

  const role: AgentRoleKind = isTeammate || session.team_lead_session_id ? 'teammate' : 'subagent';
  const name = session.agent_handle || session.custom_name || session.name || session.agent_name || session.session_id.slice(0, 8);
  return {
    id: session.session_id,
    name,
    handle: session.agent_handle ?? null,
    role,
    execution_kind: 'cloud_session',
    harness: session.harness ?? null,
    model: session.model ?? null,
    liveness,
    working_since: workingSince,
    last_activity_at: lastActivityAt,
    current_action: session.current_action ?? null,
    current_tool: session.current_tool ?? null,
    summary: session.result_excerpt ?? null,
    error_code: session.error_code ?? null,
    error_message: session.error ?? null,
    child_session_id: session.session_id,
    thread_id: session.runtime_session_id ?? null,
    parent_id: session.parent_session_id ?? null,
    team_lead_session_id: session.team_lead_session_id ?? null,
    workflow_run_id: null,
    attention: session.attention ?? null,
    can_steer: isSteerableLiveness(liveness),
    can_stop: isStoppableLiveness(liveness),
    can_open_session: true,
  };
}

function activeToolInThread(thread: SessionLogThread): { tool: string | null; action: string | null } {
  for (let i = thread.messages.length - 1; i >= 0; i -= 1) {
    const msg = thread.messages[i]!;
    for (let j = msg.blocks.length - 1; j >= 0; j -= 1) {
      const block = msg.blocks[j]!;
      if (block.type === 'tool_call') {
        const tc = block as ToolCallBlock;
        if (tc.status === 'running' || tc.status === 'pending') {
          return { tool: tc.name, action: tc.title ?? tc.name };
        }
      }
    }
  }
  return { tool: null, action: null };
}

function reachableAgentToAgentNode(
  agent: ReachableAgent,
  nowMs: number,
  stallThresholdMs: number,
): AgentNode {
  const turnActive = agent.state === 'working';
  const endReason =
    agent.state === 'failed'
      ? 'failed'
      : agent.state === 'completed' || agent.state === 'stopped'
        ? 'completed'
        : null;
  const liveness =
    agent.liveness ??
    deriveAgentLiveness({
      turnActive,
      boardState: agent.state,
      endReason,
      attention: agent.state === 'needs_input' ? 'approval' : null,
      lastActivityAt: agent.last_activity_at,
      stallThresholdMs,
      nowMs,
    });
  const role: AgentRoleKind =
    agent.relation === 'teammate' ? 'teammate' : agent.relation === 'lead' ? 'lead' : 'subagent';
  const name = agent.title || agent.agent_name || agent.handle || agent.short_id || agent.session_id.slice(0, 8);
  return {
    id: agent.session_id,
    name,
    handle: agent.handle || null,
    role,
    execution_kind: 'cloud_session',
    harness: agent.harness ?? null,
    model: null,
    liveness,
    working_since: null,
    last_activity_at: agent.last_activity_at ?? null,
    current_action: agent.current_action ?? null,
    current_tool: agent.current_tool ?? null,
    summary: null,
    error_code: agent.error_code ?? null,
    error_message: null,
    child_session_id: agent.session_id,
    thread_id: null,
    parent_id: null,
    team_lead_session_id: null,
    workflow_run_id: null,
    attention: agent.state === 'needs_input' ? 'approval' : null,
    can_steer: isSteerableLiveness(liveness),
    can_stop: isStoppableLiveness(liveness),
    can_open_session: true,
  };
}

function threadToAgentNode(
  thread: SessionLogThread,
  nowMs: number,
  stallThresholdMs: number,
): AgentNode {
  const lastMsg = thread.messages[thread.messages.length - 1];
  const turnActive = lastMsg?.status === 'streaming';
  const endReason =
    lastMsg?.status === 'error' ? 'failed' : lastMsg && !turnActive ? 'completed' : null;
  const lastActivityAt = lastMsg?.completed_at ?? lastMsg?.created_at ?? thread.created_at;
  const workingSince = thread.created_at;
  const liveness = deriveAgentLiveness({
    turnActive,
    endReason,
    workingSince,
    lastActivityAt,
    stallThresholdMs,
    nowMs,
  });
  const activeTool = activeToolInThread(thread);
  const model = lastMsg?.model ? `${lastMsg.model.provider}/${lastMsg.model.model}` : null;
  const name = thread.nickname || thread.title || thread.agent || thread.thread_id.slice(0, 8);

  return {
    id: thread.thread_id,
    name,
    handle: thread.nickname ?? null,
    role: 'subagent',
    execution_kind: 'in_process_thread',
    harness: lastMsg?.producer?.harness ?? null,
    model,
    liveness,
    working_since: workingSince,
    last_activity_at: lastActivityAt,
    current_action: activeTool.action,
    current_tool: activeTool.tool,
    summary: null,
    error_code: lastMsg?.error?.code ?? null,
    error_message: lastMsg?.error?.message ?? null,
    child_session_id: null,
    thread_id: thread.thread_id,
    parent_id: thread.parent_thread_id,
    team_lead_session_id: null,
    workflow_run_id: null,
    attention: null,
    can_steer: isSteerableLiveness(liveness),
    can_stop: isStoppableLiveness(liveness),
    can_open_session: false,
  };
}

function runtimeNodeToAgentNode(
  node: RuntimeMultiAgentNode,
  nowMs: number,
  stallThresholdMs: number,
): AgentNode {
  const liveness =
    node.liveness ??
    deriveAgentLiveness({
      turnActive: node.turn_active ?? false,
      exitCode: node.exit_code,
      endReason: node.end_reason,
      attention: node.attention,
      workingSince: node.working_since,
      lastActivityAt: node.last_activity_at,
      stallThresholdMs,
      nowMs,
    });
  const executionKind: AgentExecutionKind =
    node.execution_kind ??
    (node.child_session_id ? 'cloud_session' : node.thread_id ? 'in_process_thread' : 'local_subagent');

  return {
    id: node.id,
    name: node.name || node.handle || node.id.slice(0, 8),
    handle: node.handle ?? null,
    role: node.role ?? 'subagent',
    execution_kind: executionKind,
    harness: node.harness ?? null,
    model: node.model ?? null,
    liveness,
    working_since: node.working_since ?? null,
    last_activity_at: node.last_activity_at ?? null,
    current_action: node.current_action ?? null,
    current_tool: node.current_tool ?? null,
    summary: node.summary ?? null,
    error_code: deriveErrorCode(node.exit_code, node.end_reason, node.error_code),
    error_message: node.error_message ?? null,
    child_session_id: node.child_session_id ?? null,
    thread_id: node.thread_id ?? null,
    parent_id: node.parent_id ?? null,
    team_lead_session_id: null,
    workflow_run_id: null,
    attention: node.attention ?? null,
    can_steer: node.can_steer ?? isSteerableLiveness(liveness),
    can_stop: node.can_stop ?? isStoppableLiveness(liveness),
    can_open_session: Boolean(node.child_session_id),
  };
}

function workflowAgentToNode(
  wfAgent: WorkflowRunAgent,
  runId: string,
  nowMs: number,
  stallThresholdMs: number,
): AgentNode {
  const turnActive = wfAgent.status === 'running' || wfAgent.status === 'starting';
  const workingSince = wfAgent.startedAt ? new Date(wfAgent.startedAt).toISOString() : null;
  const lastActivityAt = wfAgent.quietSince
    ? new Date(wfAgent.quietSince).toISOString()
    : wfAgent.endedAt
      ? new Date(wfAgent.endedAt).toISOString()
      : workingSince;
  const liveness =
    wfAgent.status === 'starting'
      ? 'starting'
      : deriveAgentLiveness({
          turnActive,
          endReason: wfAgent.status === 'failed' ? 'failed' : wfAgent.status === 'done' || wfAgent.status === 'stopped' ? 'completed' : null,
          workingSince,
          lastActivityAt,
          stallThresholdMs,
          nowMs,
        });

  return {
    id: wfAgent.sessionId ?? `${runId}:${wfAgent.id}`,
    name: wfAgent.label,
    handle: wfAgent.agent ?? null,
    role: 'workflow_agent',
    execution_kind: wfAgent.sessionId ? 'cloud_session' : 'local_subagent',
    harness: null,
    model: wfAgent.model ?? null,
    liveness,
    working_since: workingSince,
    last_activity_at: lastActivityAt,
    current_action: wfAgent.phase ?? null,
    current_tool: null,
    summary: wfAgent.summary ?? null,
    error_code: null,
    error_message: null,
    child_session_id: wfAgent.sessionId ?? null,
    thread_id: null,
    parent_id: null,
    team_lead_session_id: null,
    workflow_run_id: runId,
    attention: null,
    can_steer: isSteerableLiveness(liveness),
    can_stop: isStoppableLiveness(liveness),
    can_open_session: Boolean(wfAgent.sessionId),
  };
}

function mergeOverlay(base: AgentNode, overlay: AgentNode): AgentNode {
  return {
    ...base,
    name: overlay.name || base.name,
    handle: overlay.handle ?? base.handle,
    harness: overlay.harness ?? base.harness,
    model: overlay.model ?? base.model,
    liveness: overlay.liveness,
    working_since: overlay.working_since ?? base.working_since,
    last_activity_at: overlay.last_activity_at ?? base.last_activity_at,
    current_action: overlay.current_action ?? base.current_action,
    current_tool: overlay.current_tool ?? base.current_tool,
    summary: overlay.summary ?? base.summary,
    error_code: overlay.error_code ?? base.error_code,
    error_message: overlay.error_message ?? base.error_message,
    child_session_id: overlay.child_session_id ?? base.child_session_id,
    thread_id: overlay.thread_id ?? base.thread_id,
    workflow_run_id: overlay.workflow_run_id ?? base.workflow_run_id,
    attention: overlay.attention ?? base.attention,
    can_steer: overlay.can_steer,
    can_stop: overlay.can_stop,
    can_open_session: base.can_open_session || overlay.can_open_session,
  };
}

interface NormalizedTaskInput {
  id: string;
  seq: number;
  subject: string;
  description: string;
  explicitStatus: TaskNodeStatus | SessionTaskStatus;
  rawStatus: SessionTaskStatus;
  blocked: boolean;
  ownerHandle: string | null;
  ownerSessionId: string | null;
  dependsOn: number[];
  explicitBlocks: number[];
  summary: string | null;
  createdAt: string;
  updatedAt: string;
}

function toNumericDeps(raw: readonly unknown[] | undefined): number[] {
  if (!raw) return [];
  const deps: number[] = [];
  for (const item of raw) {
    if (typeof item === 'number' && Number.isInteger(item) && item >= 0) {
      deps.push(item);
    } else if (typeof item === 'string') {
      const m = item.match(/(\d+)$/);
      if (m) deps.push(Number(m[1]));
    }
  }
  return [...new Set(deps)].sort((a, b) => a - b);
}

function resolveRuntimeTaskSeq(id: string, seqRaw: number | undefined, fallbackSeq: number): number {
  if (typeof seqRaw === 'number' && Number.isInteger(seqRaw) && seqRaw >= 0) return seqRaw;
  const m = id.match(/(\d+)$/);
  if (m) return Number(m[1]);
  return fallbackSeq;
}

function toRawTaskStatus(status: TaskNodeStatus | SessionTaskStatus | undefined, rawStatus?: SessionTaskStatus): SessionTaskStatus {
  if (rawStatus) return rawStatus;
  if (status === 'completed' || status === 'failed' || status === 'in_progress') return status;
  return 'pending';
}

function buildTaskNodes(
  restTasks: readonly SessionTask[],
  runtimeTasks: readonly RuntimeMultiAgentTask[],
  nowIso: string,
): TaskNode[] {
  const byId = new Map<string, NormalizedTaskInput>();
  let maxSeq = 0;

  for (const task of restTasks) {
    const id = String(task.seq);
    if (task.seq > maxSeq) maxSeq = task.seq;
    byId.set(id, {
      id,
      seq: task.seq,
      subject: task.subject,
      description: task.description,
      explicitStatus: task.status,
      rawStatus: task.status,
      blocked: task.blocked,
      ownerHandle: task.owner_handle,
      ownerSessionId: task.owner_session_id,
      dependsOn: [...new Set(task.blocked_by)].sort((a, b) => a - b),
      explicitBlocks: [],
      summary: task.summary ?? null,
      createdAt: task.created_at,
      updatedAt: task.updated_at,
    });
  }

  for (const rt of runtimeTasks) {
    const candidateId = rt.id ?? rt.task_id ?? (rt.seq !== undefined ? String(rt.seq) : '');
    if (candidateId && byId.has(candidateId)) continue;
    const seq = resolveRuntimeTaskSeq(candidateId, rt.seq, maxSeq + 1);
    if (seq > maxSeq) maxSeq = seq;
    const id = candidateId || String(seq);
    if (byId.has(id)) continue;

    const explicitStatus = rt.status ?? 'pending';
    byId.set(id, {
      id,
      seq,
      subject: rt.subject ?? rt.title ?? `Task #${seq}`,
      description: rt.description ?? '',
      explicitStatus,
      rawStatus: toRawTaskStatus(explicitStatus, rt.raw_status),
      blocked: explicitStatus === 'blocked',
      ownerHandle: rt.owner_handle ?? rt.owner ?? rt.owner_agent_id ?? null,
      ownerSessionId: rt.owner_session_id ?? null,
      dependsOn: toNumericDeps(rt.depends_on ?? rt.blocked_by),
      explicitBlocks: toNumericDeps(rt.blocks),
      summary: rt.summary ?? null,
      createdAt: rt.created_at ?? nowIso,
      updatedAt: rt.updated_at ?? rt.created_at ?? nowIso,
    });
  }

  const merged = [...byId.values()];
  const blocksMap = new Map<number, Set<number>>();
  const statusBySeq = new Map<number, TaskNodeStatus | SessionTaskStatus>();

  for (const task of merged) {
    if (!statusBySeq.has(task.seq)) {
      statusBySeq.set(task.seq, task.explicitStatus);
    }
    if (task.explicitBlocks.length > 0) {
      let set = blocksMap.get(task.seq);
      if (!set) {
        set = new Set<number>();
        blocksMap.set(task.seq, set);
      }
      for (const b of task.explicitBlocks) set.add(b);
    }
    for (const dep of task.dependsOn) {
      let set = blocksMap.get(dep);
      if (!set) {
        set = new Set<number>();
        blocksMap.set(dep, set);
      }
      set.add(task.seq);
    }
  }

  return merged
    .sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id))
    .map((task) => {
      const blocks = [...(blocksMap.get(task.seq) ?? [])].sort((a, b) => a - b);
      let status: TaskNodeStatus;
      if (task.explicitStatus === 'completed') status = 'completed';
      else if (task.explicitStatus === 'failed') status = 'failed';
      else if (task.explicitStatus === 'in_progress') status = 'in_progress';
      else if (task.explicitStatus === 'blocked') status = 'blocked';
      else if (task.explicitStatus === 'ready') status = 'ready';
      else {
        const hasOpenDep =
          task.blocked || task.dependsOn.some((depSeq) => statusBySeq.get(depSeq) !== 'completed');
        status = hasOpenDep ? 'blocked' : 'ready';
      }
      return {
        id: task.id,
        seq: task.seq,
        subject: task.subject,
        description: task.description,
        status,
        raw_status: task.rawStatus,
        owner_handle: task.ownerHandle,
        owner_session_id: task.ownerSessionId,
        depends_on: task.dependsOn,
        blocks,
        summary: task.summary,
        created_at: task.createdAt,
        updated_at: task.updatedAt,
      };
    });
}

function buildPeerHandoffs(
  restMessages: readonly PeerMessage[],
  runtimeHandoffs: readonly RuntimeMultiAgentHandoff[],
  nowIso: string,
): PeerHandoffEvent[] {
  const seen = new Set<string>();
  const out: PeerHandoffEvent[] = [];
  for (const msg of restMessages) {
    if (seen.has(msg.id)) continue;
    seen.add(msg.id);
    out.push({
      id: msg.id,
      from_id: msg.from_session_id,
      from_handle: msg.from_handle,
      to_id: msg.to_session_id,
      to_handle: msg.to_handle,
      type: msg.type,
      status: msg.status,
      summary: msg.summary,
      message: msg.message,
      notify_when_idle: msg.notify_when_idle,
      requires_approval: msg.status === 'held',
      created_at: msg.created_at,
      decided_at: msg.decided_at,
    });
  }
  for (const handoff of runtimeHandoffs) {
    if (seen.has(handoff.id)) continue;
    seen.add(handoff.id);
    const status: PeerMessageStatus = handoff.status ?? 'delivered';
    const fromId = handoff.from_id ?? handoff.from_agent_id ?? '';
    const toId = handoff.to_id ?? handoff.to_agent_id ?? '';
    const createdAt = handoff.created_at ?? nowIso;
    out.push({
      id: handoff.id,
      from_id: fromId,
      from_handle: handoff.from_handle ?? fromId,
      to_id: toId,
      to_handle: handoff.to_handle ?? toId,
      type: handoff.type ?? 'message',
      status,
      summary: handoff.summary ?? null,
      message: handoff.message ?? handoff.body ?? '',
      notify_when_idle: handoff.notify_when_idle ?? false,
      requires_approval: handoff.requires_approval ?? status === 'held',
      created_at: createdAt,
      decided_at:
        handoff.decided_at !== undefined
          ? handoff.decided_at
          : status === 'held'
            ? null
            : createdAt,
    });
  }
  return out;
}

/**
 * Normalizes cloud child sessions, cross-harness teammates, in-process
 * `SessionLogThread`s, daemon `runtime_projection.multi_agent`, shared team
 * tasks, workflows, and peer messages into one deduplicated `kortix.multi_agent.v1`
 * projection.
 */
export function buildMultiAgentProjection(
  input: BuildMultiAgentProjectionInput,
): MultiAgentProjection {
  const nowMs = input.nowMs ?? Date.now();
  const stallThresholdMs = input.stallThresholdMs ?? DEFAULT_AGENT_STALL_THRESHOLD_MS;

  const agents: AgentNode[] = [];
  const byChildSession = new Map<string, number>();
  const byThread = new Map<string, number>();
  const byId = new Map<string, number>();

  const findMatchIndex = (node: AgentNode): number | undefined => {
    if (node.child_session_id && byChildSession.has(node.child_session_id)) {
      return byChildSession.get(node.child_session_id);
    }
    if (node.thread_id && byThread.has(node.thread_id)) {
      return byThread.get(node.thread_id);
    }
    return byId.get(node.id);
  };

  const registerKeys = (node: AgentNode, index: number) => {
    byId.set(node.id, index);
    if (node.child_session_id) byChildSession.set(node.child_session_id, index);
    if (node.thread_id) byThread.set(node.thread_id, index);
  };

  const upsertAgent = (node: AgentNode, overlayOnMatch: boolean) => {
    const existingIdx = findMatchIndex(node);
    if (existingIdx !== undefined) {
      if (overlayOnMatch) {
        const merged = mergeOverlay(agents[existingIdx]!, node);
        agents[existingIdx] = merged;
        registerKeys(merged, existingIdx);
      }
      return;
    }
    const nextIdx = agents.length;
    agents.push(node);
    registerKeys(node, nextIdx);
  };

  const teammateIds = new Set((input.teammates ?? []).map((s) => s.session_id));

  // 1. Cloud child sessions, teammates, and board agents (teammates first so role='teammate' wins)
  for (const session of [...(input.teammates ?? []), ...(input.children ?? []), ...(input.boardAgents ?? [])]) {
    if (session.session_id === input.sessionId) continue;
    upsertAgent(
      sessionToAgentNode(
        session,
        teammateIds.has(session.session_id) || Boolean(session.team_lead_session_id),
        nowMs,
        stallThresholdMs,
      ),
      false,
    );
  }

  // 1b. Reachable agents (deduped against cloud sessions above)
  const reachableList: readonly ReachableAgent[] = !input.reachableAgents
    ? []
    : 'agents' in input.reachableAgents
      ? input.reachableAgents.agents
      : input.reachableAgents;
  for (const agent of reachableList) {
    if (agent.session_id === input.sessionId || agent.relation === 'self' || agent.relation === 'parent') {
      continue;
    }
    upsertAgent(reachableAgentToAgentNode(agent, nowMs, stallThresholdMs), false);
  }

  // 2. In-process SessionLogThreads (skip root conversation thread)
  for (const thread of input.threads ?? []) {
    if (thread.parent_thread_id === null) continue;
    upsertAgent(threadToAgentNode(thread, nowMs, stallThresholdMs), false);
  }

  // 3. Daemon runtime_projection.multi_agent (overlays freshest liveness/tool state)
  for (const runtimeNode of input.runtimeProjection?.agents ?? []) {
    upsertAgent(runtimeNodeToAgentNode(runtimeNode, nowMs, stallThresholdMs), true);
  }

  // 4. Workflow runs (enrich matching child sessions or add workflow-only agents)
  for (const run of input.workflows ?? []) {
    for (const wfAgent of run.agents) {
      const wfNode = workflowAgentToNode(wfAgent, run.runId, nowMs, stallThresholdMs);
      const existingIdx = findMatchIndex(wfNode);
      if (existingIdx !== undefined) {
        const current = agents[existingIdx]!;
        agents[existingIdx] = {
          ...current,
          workflow_run_id: current.workflow_run_id ?? run.runId,
          summary: current.summary ?? wfNode.summary,
        };
      } else {
        upsertAgent(wfNode, false);
      }
    }
  }

  const nowIso = new Date(nowMs).toISOString();
  const tasks = buildTaskNodes(input.tasks ?? [], input.runtimeProjection?.tasks ?? [], nowIso);
  const handoffs = buildPeerHandoffs(input.peerMessages ?? [], input.runtimeProjection?.peer_handoffs ?? [], nowIso);

  const capabilities: MultiAgentCapabilities = {
    has_agents: agents.length > 0,
    has_tasks: tasks.length > 0,
    has_dag_edges: tasks.some((t) => t.depends_on.length > 0),
    has_mailboxes: handoffs.length > 0 || agents.some((a) => a.role === 'teammate'),
  };

  const pendingApprovals =
    handoffs.filter((h) => h.requires_approval).length +
    agents.filter((a) => a.liveness === 'waiting_approval').length;

  const counts: MultiAgentCounts = {
    total_agents: agents.length,
    active_agents: agents.filter((a) => a.liveness === 'working' || a.liveness === 'starting').length,
    waiting_approval: agents.filter((a) => a.liveness === 'waiting_approval').length,
    stalled_agents: agents.filter((a) => a.liveness === 'stalled').length,
    crashed_agents: agents.filter((a) => a.liveness === 'crashed').length,
    completed_agents: agents.filter((a) => a.liveness === 'completed').length,
    failed_agents: agents.filter((a) => a.liveness === 'failed').length,
    pending_approvals: pendingApprovals,
    total_tasks: tasks.length,
    completed_tasks: tasks.filter((t) => t.status === 'completed').length,
  };

  return {
    schema: MULTI_AGENT_PROJECTION_SCHEMA_VERSION,
    session_id: input.sessionId,
    project_id: input.projectId,
    generated_at: new Date(nowMs).toISOString(),
    agents,
    tasks,
    handoffs,
    capabilities,
    counts,
  };
}
