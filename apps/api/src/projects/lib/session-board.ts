/**
 * The board fields of a session row (`@kortix/api-contract/multi-agent`): the
 * state Claude Code's agent view groups sessions by, what the session waits
 * for from its person, and the multi-agent metadata (`agent_handle`,
 * `team_lead`, `inbound`).
 *
 * Batched over a page of sessions from what the API stores: the working state
 * the list already reads (`readSessionsWorking`), one read of the newest
 * ended turn per session, one of the open questions and one of the pending
 * approvals. No box is asked.
 *
 * `board_state`, first match wins:
 *   attention (a question or an approval)        needs_input
 *     (an approval: a connector call or a permission ask)
 *   a live turn, or a prompt on its way           working
 *   the session never started (status failed)     failed
 *   the newest turn ended by a requested stop     stopped
 *   the newest turn died (failed, runtime gone)   failed
 *   the newest turn completed with an answer      completed
 *   anything else                                 idle
 *
 * `work_state` is the same verdict in the words a script waits on: is the
 * work done. `working` and `needs_input` are `running`; the others keep
 * their name. `status` stays the stored row lifecycle and `runtime_status`
 * the computer: a child that answered keeps `status: running` and
 * `runtime_status: active` until its idle computer stops.
 */
import {
  AGENT_HANDLE_KEY,
  SESSION_INBOUND_KEY,
  SessionInboundSchema,
  TEAM_LEAD_KEY,
  type SessionAttention,
  type SessionBoardState,
  type SessionInbound,
  type SessionWorkState,
} from '@kortix/api-contract/multi-agent';
import { AGENT_LIVENESS_STATES, type AgentLivenessState } from '@kortix/api-contract/multi-agent-projection';
import type { SessionWorking } from '@kortix/api-contract';
import {
  connectorCalls,
  sessionColleagueAccess,
  sessionPendingPermissions,
  sessionPendingQuestions,
  sessionRuntimeProjections,
  sessionSandboxes,
  sessionTurns,
} from '@kortix/db';
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { approvalNotExpired } from '../../connectors/approval-expiry';
import { pendingAskNotExpired } from './session-asks';
import { db } from '../../shared/db';
import { isUuid } from '../../shared/validate';
import { isRequestedStopName } from '../session-turn-ledger';
import type { ProjectSessionRow } from './serializers';

/** Default silence threshold (3 minutes) before an active turn transitions to advisory `stalled`. */
export const DEFAULT_STALL_THRESHOLD_MS = 180_000;
/** Shell-tool silence threshold (5 minutes) before an active turn transitions to advisory `stalled`. */
export const SHELL_STALL_THRESHOLD_MS = 300_000;

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'terminal',
  'execute',
  'command',
  'pty_spawn',
  'pty_write',
  'pty_read',
]);

const OOM_ERROR_NAMES = new Set([
  'SandboxMemoryGuard',
  'oom_guard',
  'sandbox_oom',
  'oom_killed',
]);

/** Session metadata key: ≤ 280 characters of the last assistant text, stamped at turn end. */
export const RESULT_EXCERPT_KEY = 'result_excerpt' as const;

/** Markdown to one plain line: a board row and a notice show words, not `**` or backticks. */
export function plainExcerpt(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/(\*\*|\*|`|~~)(?=\S)([^\n]*?\S)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
}
export const RESULT_EXCERPT_MAX_CHARS = 280;

export interface SessionBoardFields {
  board_state: SessionBoardState;
  work_state: SessionWorkState;
  attention: SessionAttention;
  last_activity_at: string | null;
  result_excerpt: string | null;
  agent_handle: string | null;
  team_lead_session_id: string | null;
  inbound: SessionInbound;
  liveness: AgentLivenessState;
  current_action: string | null;
  current_tool: string | null;
  harness: string | null;
  error_code: string | null;
}

/** `work_state` of a board state. */
export function workStateOfBoard(state: SessionBoardState): SessionWorkState {
  return state === 'working' || state === 'needs_input' ? 'running' : state;
}

type BoardRow = Pick<ProjectSessionRow, 'sessionId' | 'status' | 'metadata'> & {
  harness?: string | null;
  updatedAt?: Date | null;
};

type LastEnded = {
  endReason: string | null;
  errorName: string | null;
  endedAt: Date | null;
  errorCode?: string | null;
  exitCode?: number | null;
  harnessId?: string | null;
};

export interface TurnBoardSnapshot {
  state?: string | null;
  startedAt?: Date | string | null;
  acceptedAt?: Date | string | null;
  endedAt?: Date | string | null;
  updatedAt?: Date | string | null;
  lastHeartbeatAt?: Date | string | null;
  endReason?: string | null;
  errorName?: string | null;
  errorCode?: string | null;
  exitCode?: number | null;
  harnessId?: string | null;
}

export interface RuntimeProjectionBoardSnapshot {
  capturedAt?: Date | string | null;
  updatedAt?: Date | string | null;
  harness?: string | null;
  currentAction?: string | null;
  currentTool?: string | null;
  lastActivityAt?: string | null;
  exitCode?: number | null;
  errorCode?: string | null;
  liveness?: AgentLivenessState | null;
  sandboxStatus?: string | null;
  sandboxHeartbeatAt?: Date | string | null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toValidIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function maxValidIso(candidates: Array<Date | string | null | undefined>): string | null {
  let bestIso: string | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    const iso = toValidIso(candidate);
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (ms >= bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso;
}

function isShellTool(tool: string | null | undefined): boolean {
  if (!tool) return false;
  const normalized = tool.trim().toLowerCase();
  return SHELL_TOOL_NAMES.has(normalized) || normalized.startsWith('pty_');
}

function isOomSignal(
  exitCode: number | null | undefined,
  errorName: string | null | undefined,
  errorCode: string | null | undefined,
): boolean {
  if (exitCode === 137) return true;
  if (errorName && OOM_ERROR_NAMES.has(errorName)) return true;
  if (errorCode && OOM_ERROR_NAMES.has(errorCode)) return true;
  return false;
}

export function metaString(metadata: unknown, key: string): string | null {
  const value = ((metadata ?? {}) as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value : null;
}

/** The `inbound` setting of a session; `accept` when unset or unreadable. */
export function sessionInbound(metadata: unknown): SessionInbound {
  const parsed = SessionInboundSchema.safeParse(((metadata ?? {}) as Record<string, unknown>)[SESSION_INBOUND_KEY]);
  return parsed.success ? parsed.data : 'accept';
}

export function sessionAgentHandle(metadata: unknown): string | null {
  return metaString(metadata, AGENT_HANDLE_KEY);
}

export function sessionTeamLead(metadata: unknown): string | null {
  return metaString(metadata, TEAM_LEAD_KEY);
}

/** Pure: the board fields of one session from what the batch read. Exported for tests. */
export function deriveSessionBoard(input: {
  row: BoardRow;
  working: SessionWorking | undefined;
  attention: SessionAttention;
  lastEnded: LastEnded | undefined;
  latestTurn?: TurnBoardSnapshot;
  runtimeProjection?: RuntimeProjectionBoardSnapshot;
  nowMs?: number;
  stallThresholdMs?: number;
}): SessionBoardFields {
  const { row, working, attention, lastEnded, latestTurn, runtimeProjection } = input;
  const excerpt = metaString(row.metadata, RESULT_EXCERPT_KEY);
  const isWorking = working?.state === 'working';
  let state: SessionBoardState;
  if (attention) state = 'needs_input';
  else if (isWorking) state = 'working';
  else if (row.status === 'failed') state = 'failed';
  else if (lastEnded && isRequestedStopName(lastEnded.errorName)) state = 'stopped';
  else if (lastEnded && (lastEnded.endReason === 'failed' || lastEnded.endReason === 'runtime_gone')) state = 'failed';
  else if (lastEnded?.endReason === 'completed' && excerpt) state = 'completed';
  else state = 'idle';

  const stamped = metaString(row.metadata, 'last_activity_at');
  const stampedHeartbeat = metaString(row.metadata, 'turn_heartbeat_at');
  // Dual-clock invariant: `last_activity_at` reads the newest progress signal
  // independently from `working_since` (`working.since`).
  const lastActivity = maxValidIso([
    isWorking ? working?.since ?? null : null,
    stamped,
    stampedHeartbeat,
    lastEnded?.endedAt ?? null,
    latestTurn?.lastHeartbeatAt ?? null,
    latestTurn?.acceptedAt ?? null,
    latestTurn?.startedAt ?? null,
    latestTurn?.updatedAt ?? null,
    latestTurn?.endedAt ?? null,
    runtimeProjection?.lastActivityAt ?? null,
    runtimeProjection?.capturedAt ?? null,
    runtimeProjection?.updatedAt ?? null,
    runtimeProjection?.sandboxHeartbeatAt ?? null,
    isWorking ? row.updatedAt ?? null : null,
  ]);

  const harness =
    asNonEmptyString(row.harness) ??
    asNonEmptyString(latestTurn?.harnessId) ??
    asNonEmptyString(runtimeProjection?.harness) ??
    null;

  const rawCurrentTool =
    asNonEmptyString(runtimeProjection?.currentTool) ??
    metaString(row.metadata, 'current_tool');
  const rawCurrentAction =
    asNonEmptyString(runtimeProjection?.currentAction) ??
    metaString(row.metadata, 'current_action');

  const isProvisioning =
    row.status === 'provisioning' || row.status === 'queued' || row.status === 'branching';
  const oomLive =
    isOomSignal(runtimeProjection?.exitCode, null, runtimeProjection?.errorCode) ||
    (latestTurn && latestTurn.state !== 'ended'
      ? isOomSignal(latestTurn.exitCode, latestTurn.errorName, latestTurn.errorCode)
      : false);
  const oomEnded =
    !isWorking &&
    (isOomSignal(lastEnded?.exitCode, lastEnded?.errorName, lastEnded?.errorCode) ||
      (latestTurn?.state === 'ended' &&
        isOomSignal(latestTurn.exitCode, latestTurn.errorName, latestTurn.errorCode)));
  const runtimeGoneEnded =
    !isWorking &&
    (lastEnded?.endReason === 'runtime_gone' ||
      (!lastEnded && latestTurn?.state === 'ended' && latestTurn.endReason === 'runtime_gone') ||
      runtimeProjection?.sandboxStatus === 'error');

  let liveness: AgentLivenessState;
  let errorCode: string | null = null;
  if (oomLive || oomEnded) {
    liveness = 'crashed';
    errorCode = 'oom_killed';
  } else if (runtimeGoneEnded) {
    liveness = 'crashed';
    errorCode =
      lastEnded?.endReason === 'runtime_gone' || latestTurn?.endReason === 'runtime_gone'
        ? 'runtime_gone'
        : (runtimeProjection?.errorCode ?? 'runtime_gone');
  } else if (runtimeProjection?.liveness === 'crashed') {
    liveness = 'crashed';
    errorCode = runtimeProjection.errorCode ?? metaString(row.metadata, 'error_code') ?? null;
  } else if (attention) {
    liveness = 'waiting_approval';
  } else if (isWorking) {
    if (isProvisioning && working?.pending_delivery && !latestTurn?.acceptedAt) {
      liveness = 'starting';
    } else {
      const nowMs = input.nowMs ?? Date.now();
      const thresholdMs =
        input.stallThresholdMs ??
        (isShellTool(rawCurrentTool) ? SHELL_STALL_THRESHOLD_MS : DEFAULT_STALL_THRESHOLD_MS);
      const activityMs = lastActivity ? Date.parse(lastActivity) : Number.NaN;
      liveness = Number.isFinite(activityMs) && nowMs - activityMs >= thresholdMs ? 'stalled' : 'working';
    }
  } else if (
    row.status === 'failed' ||
    (!isRequestedStopName(lastEnded?.errorName) && lastEnded?.endReason === 'failed') ||
    (!lastEnded && latestTurn?.state === 'ended' && !isRequestedStopName(latestTurn.errorName) && latestTurn.endReason === 'failed')
  ) {
    liveness = 'failed';
    errorCode =
      lastEnded?.errorCode ??
      latestTurn?.errorCode ??
      lastEnded?.errorName ??
      latestTurn?.errorName ??
      runtimeProjection?.errorCode ??
      metaString(row.metadata, 'error_code') ??
      null;
  } else if (
    lastEnded &&
    (isRequestedStopName(lastEnded.errorName) || lastEnded.endReason === 'completed')
  ) {
    liveness = 'completed';
  } else if (isProvisioning) {
    liveness = 'starting';
  } else {
    liveness = excerpt ? 'completed' : 'starting';
  }

  const activeForTools = liveness === 'working' || liveness === 'waiting_approval' || liveness === 'stalled';

  return {
    board_state: state,
    work_state: workStateOfBoard(state),
    attention,
    last_activity_at: lastActivity,
    result_excerpt: excerpt ? excerpt.slice(0, RESULT_EXCERPT_MAX_CHARS) : null,
    agent_handle: sessionAgentHandle(row.metadata),
    team_lead_session_id: sessionTeamLead(row.metadata),
    inbound: sessionInbound(row.metadata),
    liveness,
    current_action: activeForTools ? rawCurrentAction : null,
    current_tool: activeForTools ? rawCurrentTool : null,
    harness,
    error_code: errorCode,
  };
}

/** The open, unexpired asks of an ask table on these sessions, as the asker or the surface. */
function openAskRows(
  table: typeof sessionPendingQuestions | typeof sessionPendingPermissions | typeof sessionColleagueAccess,
  decided: typeof sessionPendingQuestions.answeredAt | typeof sessionPendingPermissions.decidedAt | typeof sessionColleagueAccess.decidedAt,
  sessionIds: string[],
) {
  return db.select({ sessionId: table.sessionId, surfaceSessionId: table.surfaceSessionId })
    .from(table)
    .where(and(
      or(inArray(table.sessionId, sessionIds), inArray(table.surfaceSessionId, sessionIds)),
      isNull(decided),
      pendingAskNotExpired(table.expiresAt),
    ));
}

/**
 * What each session waits for from its person: an open question first, else a
 * pending approval (a connector call, or a tool call the permission policy
 * asks about). A hidden worker's open ask counts on the session a person
 * opens for it too (`surface_session_id`, lib/session-asks.ts).
 */
async function readAttention(sessionIds: string[]): Promise<Map<string, SessionAttention>> {
  const out = new Map<string, SessionAttention>();
  const uuids = sessionIds.filter(isUuid);
  const [questions, permissions, approvals, colleagueAccess] = await Promise.all([
    openAskRows(sessionPendingQuestions, sessionPendingQuestions.answeredAt, sessionIds),
    openAskRows(sessionPendingPermissions, sessionPendingPermissions.decidedAt, sessionIds),
    uuids.length === 0
      ? Promise.resolve([] as { sessionId: string | null }[])
      : db.selectDistinct({ sessionId: connectorCalls.sessionId })
        .from(connectorCalls)
        .where(and(
          inArray(connectorCalls.sessionId, uuids),
          eq(connectorCalls.status, 'pending_approval'),
          isNull(connectorCalls.approvedBy),
          isNull(connectorCalls.resolvedAt),
          approvalNotExpired,
        )),
    openAskRows(sessionColleagueAccess, sessionColleagueAccess.decidedAt, sessionIds),
  ]);
  const mark = (ids: Array<string | null>, kind: SessionAttention) => {
    for (const id of ids) if (id && (kind === 'question' || !out.has(id))) out.set(id, kind);
  };
  for (const row of approvals) mark([row.sessionId ? String(row.sessionId) : null], 'approval');
  for (const row of permissions) mark([row.sessionId, row.surfaceSessionId], 'approval');
  for (const row of colleagueAccess) mark([row.sessionId, row.surfaceSessionId], 'approval');
  for (const row of questions) mark([row.sessionId, row.surfaceSessionId], 'question');
  return out;
}

function endErrorExtras(endError: unknown): { errorCode: string | null; exitCode: number | null } {
  const obj = asObject(endError);
  if (!obj) return { errorCode: null, exitCode: null };
  return {
    errorCode: asNonEmptyString(obj.error_code ?? obj.code),
    exitCode: asFiniteNumber(obj.exit_code ?? obj.exitCode),
  };
}

/** The newest ended turn of each session (`session_turns_session_idx`). */
async function readLastEnded(sessionIds: string[]): Promise<Map<string, LastEnded>> {
  const rows = await db.selectDistinctOn([sessionTurns.sessionId], {
    sessionId: sessionTurns.sessionId,
    endReason: sessionTurns.endReason,
    endError: sessionTurns.endError,
    endedAt: sessionTurns.endedAt,
    harnessId: sessionTurns.harnessId,
  }).from(sessionTurns)
    .where(and(inArray(sessionTurns.sessionId, sessionIds), eq(sessionTurns.state, 'ended')))
    .orderBy(sessionTurns.sessionId, desc(sessionTurns.startedAt));
  return new Map(rows.map((row) => {
    const extras = endErrorExtras(row.endError);
    return [row.sessionId, {
      endReason: row.endReason,
      errorName: row.endError?.name ?? null,
      endedAt: row.endedAt,
      errorCode: extras.errorCode,
      exitCode: extras.exitCode,
      harnessId: row.harnessId,
    }];
  }));
}

/** The newest turn (open or ended) per session, for dual-clock `last_activity_at` and harness fallback. */
async function readLatestTurns(sessionIds: string[]): Promise<Map<string, TurnBoardSnapshot>> {
  const rows = await db.selectDistinctOn([sessionTurns.sessionId], {
    sessionId: sessionTurns.sessionId,
    state: sessionTurns.state,
    endReason: sessionTurns.endReason,
    endError: sessionTurns.endError,
    startedAt: sessionTurns.startedAt,
    acceptedAt: sessionTurns.acceptedAt,
    endedAt: sessionTurns.endedAt,
    updatedAt: sessionTurns.updatedAt,
    harnessId: sessionTurns.harnessId,
  }).from(sessionTurns)
    .where(inArray(sessionTurns.sessionId, sessionIds))
    .orderBy(sessionTurns.sessionId, desc(sessionTurns.startedAt));
  return new Map(rows.map((row) => {
    const extras = endErrorExtras(row.endError);
    return [row.sessionId, {
      state: row.state,
      startedAt: row.startedAt,
      acceptedAt: row.acceptedAt,
      endedAt: row.endedAt,
      updatedAt: row.updatedAt,
      endReason: row.endReason,
      errorName: row.endError?.name ?? null,
      errorCode: extras.errorCode,
      exitCode: extras.exitCode,
      harnessId: row.harnessId,
    }];
  }));
}

const VALID_LIVENESS_STATES = new Set<string>(AGENT_LIVENESS_STATES);

const LIVENESS_URGENCY_RANK: Record<AgentLivenessState, number> = {
  crashed: 7,
  waiting_approval: 6,
  working: 5,
  stalled: 4,
  starting: 3,
  failed: 2,
  completed: 1,
};

function asAgentLiveness(value: unknown): AgentLivenessState | null {
  return typeof value === 'string' && VALID_LIVENESS_STATES.has(value)
    ? (value as AgentLivenessState)
    : null;
}

function agentMatchesId(agent: Record<string, unknown>, targetId: string): boolean {
  return (
    asNonEmptyString(agent.id) === targetId ||
    asNonEmptyString(agent.agent_id) === targetId ||
    asNonEmptyString(agent.child_session_id) === targetId ||
    asNonEmptyString(agent.thread_id) === targetId
  );
}

function agentUrgencyScore(agent: Record<string, unknown>): number {
  if (
    isOomSignal(
      asFiniteNumber(agent.exit_code),
      asNonEmptyString(agent.error_name),
      asNonEmptyString(agent.error_code),
    )
  ) {
    return LIVENESS_URGENCY_RANK.crashed;
  }
  const liveness = asAgentLiveness(agent.liveness);
  if (liveness) return LIVENESS_URGENCY_RANK[liveness];
  if (agent.turn_active === true) return LIVENESS_URGENCY_RANK.working;
  return 0;
}

function selectMultiAgentNode(
  sessionId: string,
  proj: Record<string, unknown> | null,
  multiAgent: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const rawAgents = multiAgent?.agents;
  if (!Array.isArray(rawAgents) || rawAgents.length === 0) return null;
  const agents = rawAgents.map(asObject).filter((a): a is Record<string, unknown> => a !== null);
  if (agents.length === 0) return null;

  const sessionMatch = agents.find((a) => agentMatchesId(a, sessionId));
  if (sessionMatch) return sessionMatch;

  const identity = asObject(proj?.identity);
  const runtimeSessionId = asNonEmptyString(identity?.runtime_session_id);
  if (runtimeSessionId) {
    const runtimeMatch = agents.find((a) => agentMatchesId(a, runtimeSessionId));
    if (runtimeMatch) return runtimeMatch;
  }

  const explicitLead = agents.find((a) => asNonEmptyString(a.role) === 'lead');
  if (explicitLead) return explicitLead;

  const implicitRoot = agents.find((a) => !asNonEmptyString(a.role) && !asNonEmptyString(a.parent_id));
  if (implicitRoot) return implicitRoot;

  let best = agents[0]!;
  let bestScore = agentUrgencyScore(best);
  let bestActivityMs = Date.parse(asNonEmptyString(best.last_activity_at) ?? '') || Number.NEGATIVE_INFINITY;
  for (let i = 1; i < agents.length; i += 1) {
    const candidate = agents[i]!;
    const score = agentUrgencyScore(candidate);
    const activityMs = Date.parse(asNonEmptyString(candidate.last_activity_at) ?? '') || Number.NEGATIVE_INFINITY;
    if (score > bestScore || (score === bestScore && activityMs > bestActivityMs)) {
      best = candidate;
      bestScore = score;
      bestActivityMs = activityMs;
    }
  }
  return best;
}

/** Parse flat or nested `multi_agent.agents` projection data into a board snapshot. */
export function extractRuntimeProjectionSnapshot(input: {
  sessionId: string;
  projRow?: {
    harness?: string | null;
    capturedAt?: Date | null;
    updatedAt?: Date | null;
    projection?: unknown;
  } | null;
  sbx?: {
    status?: string | null;
    metadata?: unknown;
  } | null;
}): RuntimeProjectionBoardSnapshot | null {
  const { sessionId, projRow, sbx } = input;
  if (!projRow && !sbx) return null;

  const proj = asObject(projRow?.projection);
  const multiAgent = asObject(proj?.multi_agent);
  const selectedAgent = selectMultiAgentNode(sessionId, proj, multiAgent);
  const activeTool = asObject(proj?.active_tool);
  const sbxMeta = asObject(sbx?.metadata);

  const currentTool =
    asNonEmptyString(proj?.current_tool) ??
    asNonEmptyString(multiAgent?.current_tool) ??
    asNonEmptyString(selectedAgent?.current_tool) ??
    asNonEmptyString(activeTool?.name) ??
    null;
  const currentAction =
    asNonEmptyString(proj?.current_action) ??
    asNonEmptyString(multiAgent?.current_action) ??
    asNonEmptyString(selectedAgent?.current_action) ??
    asNonEmptyString(activeTool?.title) ??
    null;
  const lastActivityAt =
    toValidIso(
      asNonEmptyString(proj?.last_activity_at) ??
        asNonEmptyString(multiAgent?.last_activity_at) ??
        asNonEmptyString(selectedAgent?.last_activity_at),
    ) ?? null;
  const exitCode =
    asFiniteNumber(proj?.exit_code) ??
    asFiniteNumber(multiAgent?.exit_code) ??
    asFiniteNumber(selectedAgent?.exit_code) ??
    asFiniteNumber(sbxMeta?.exit_code ?? sbxMeta?.exitCode) ??
    null;
  const errorCode =
    asNonEmptyString(proj?.error_code) ??
    asNonEmptyString(multiAgent?.error_code) ??
    asNonEmptyString(selectedAgent?.error_code) ??
    asNonEmptyString(sbxMeta?.error_code ?? sbxMeta?.errorCode) ??
    null;
  const liveness =
    asAgentLiveness(multiAgent?.liveness) ??
    asAgentLiveness(selectedAgent?.liveness) ??
    null;
  const sandboxHeartbeatAt = toValidIso(
    asNonEmptyString(sbxMeta?.last_heartbeat_at ?? sbxMeta?.lastHeartbeatAt),
  );

  return {
    capturedAt: projRow?.capturedAt ?? null,
    updatedAt: projRow?.updatedAt ?? null,
    harness: asNonEmptyString(projRow?.harness) ?? asNonEmptyString(selectedAgent?.harness) ?? null,
    currentAction,
    currentTool,
    lastActivityAt,
    exitCode,
    errorCode,
    liveness,
    sandboxStatus: sbx?.status ?? null,
    sandboxHeartbeatAt,
  };
}

/** Runtime projection & sandbox status snapshots for liveness, current tool/action, and `captured_at`. */
export async function readRuntimeSnapshots(sessionIds: string[]): Promise<Map<string, RuntimeProjectionBoardSnapshot>> {
  const [projections, sandboxes] = await Promise.all([
    db.select({
      sessionId: sessionRuntimeProjections.sessionId,
      harness: sessionRuntimeProjections.harness,
      capturedAt: sessionRuntimeProjections.capturedAt,
      updatedAt: sessionRuntimeProjections.updatedAt,
      projection: sessionRuntimeProjections.projection,
    }).from(sessionRuntimeProjections).where(inArray(sessionRuntimeProjections.sessionId, sessionIds)),
    db.select({
      sessionId: sessionSandboxes.sessionId,
      status: sessionSandboxes.status,
      metadata: sessionSandboxes.metadata,
    }).from(sessionSandboxes).where(inArray(sessionSandboxes.sessionId, sessionIds)),
  ]);

  const projBySession = new Map(projections.map((p) => [p.sessionId, p]));
  const sandboxBySession = new Map(sandboxes.map((s) => [s.sessionId, s]));
  const out = new Map<string, RuntimeProjectionBoardSnapshot>();

  for (const id of sessionIds) {
    const snapshot = extractRuntimeProjectionSnapshot({
      sessionId: id,
      projRow: projBySession.get(id),
      sbx: sandboxBySession.get(id),
    });
    if (snapshot) out.set(id, snapshot);
  }
  return out;
}

/**
 * The board fields of each row. Call only after visibility and pagination,
 * like `readSessionsWorking`; pass the working map the caller already read.
 */
export async function readSessionBoards(
  rows: readonly BoardRow[],
  working: ReadonlyMap<string, SessionWorking>,
): Promise<Map<string, SessionBoardFields>> {
  if (rows.length === 0) return new Map();
  const ids = rows.map((row) => row.sessionId);
  const [attention, lastEnded, latestTurns, runtimeSnapshots] = await Promise.all([
    readAttention(ids),
    readLastEnded(ids),
    readLatestTurns(ids),
    readRuntimeSnapshots(ids),
  ]);
  return new Map(rows.map((row) => [row.sessionId, deriveSessionBoard({
    row,
    working: working.get(row.sessionId),
    attention: attention.get(row.sessionId) ?? null,
    lastEnded: lastEnded.get(row.sessionId),
    latestTurn: latestTurns.get(row.sessionId),
    runtimeProjection: runtimeSnapshots.get(row.sessionId),
  })]));
}

/** The board fields of a row the caller may not open: nothing from its metadata. */
export const HIDDEN_SESSION_BOARD: SessionBoardFields = {
  board_state: 'idle',
  work_state: 'idle',
  attention: null,
  last_activity_at: null,
  result_excerpt: null,
  agent_handle: null,
  team_lead_session_id: null,
  inbound: 'accept',
  liveness: 'starting',
  current_action: null,
  current_tool: null,
  harness: null,
  error_code: null,
};
