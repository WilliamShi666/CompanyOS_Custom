import { defaultHarnessDisplayName, HarnessIdSchema, type HarnessId, type SubagentIsolation } from '@kortix/api-contract/harness-registry'
import { kortixFailureTitle, type KortixCardRow, type KortixToolCard, type KortixToolError } from '@kortix/api-contract/kortix-tool-card'
import {
  AGENT_HANDLE_KEY,
  PEER_MESSAGE_MAX_CHARS,
  PEER_MESSAGE_SUMMARY_MAX_CHARS,
  SESSION_TASK_BLOCKED_CODE,
  SESSION_TASK_TAKEN_CODE,
  TEAM_LEAD_KEY,
  type PeerMessageAmbiguous,
  type PeerMessageSendBody,
  type PeerMessageSendResult,
  type ReachableAgent,
  type ReachableAgents,
  type SessionTask,
  type SessionTaskCreateBody,
  type SessionTaskStatus,
  type SessionTaskUpdateBody,
} from '@kortix/api-contract/multi-agent'
import { SUBAGENT_NOTIFY_PARENT_KEY } from '@kortix/api-contract/runtime-relay'
import { toV1, type SessionLog, type SessionLogPage } from '@kortix/api-contract/session-log'
import { sandboxRelayContext } from '@/lib/kortix-api/relay-context'
import { kortixApiFetch, withWorkspaceRouteFallback } from '@/lib/kortix-api/workspace-routes'
import { logger } from '@/lib/log/logger'

export const SUBAGENT_DEPTH_KEY = 'kortix.subagent.depth'
export const SUBAGENT_TOOLS_KEY = 'kortix.subagent.tools'
export const AGENT_HANDLE_CONTEXT_KEY = 'kortix.agent.handle'
export const TEAM_LEAD_CONTEXT_KEY = 'kortix.team.lead'
export const PARENT_MODEL_CONTEXT_KEY = 'kortix.parent_model'
export const AGENT_INSTRUCTIONS_CONTEXT_KEY = 'kortix.agent.instructions'
export const MAX_INLINE_INSTRUCTIONS_CHARS = 4096
export const MAX_INITIAL_CONTEXT_CHARS = 8192
export const AGENT_HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/

const SUBAGENT_DEFAULT_PROMPT =
  'You are a subagent working inside a Kortix sandbox. Another agent delegated one task to you. Complete the task end to end with the tools you have.'
const FORK_DEFAULT_PROMPT =
  'You are a fork of this conversation continuing on your own. Complete the task end to end and return your final result as your report.'

export const DEFAULT_MAX_LIVE_CLOUD_AGENTS = 4
export const DEFAULT_MAX_CLOUD_AGENT_DEPTH = 2
const CONTROL_PLANE_CALL_TIMEOUT_MS = 10_000
const DEFAULT_WAIT_CEILING_MS = 30 * 60_000
const DEFAULT_POLL_INTERVAL_MS = 2_000
const REPORT_MAX_CHARS = 16_000
const READ_BACK_MESSAGES = 20

/**
 * Concise runtime instruction injected into external harness prompts/contexts
 * so the model respects `harness_options.subagent_isolation` (ADR-9).
 */
export function subagentIsolationInstruction(mode: SubagentIsolation = 'auto'): string {
  switch (mode) {
    case 'separate':
      return [
        '[Kortix Subagent Policy: separate]',
        'Always spawn subagents and teammates with `kortix_agent` (`session: "separate"`, or `team: true` with `name`) so each worker runs in its own isolated cloud sandbox.',
        'Do not use native in-process subagent or collab tools (`Agent`, `Task`, `spawn_agent`, `resume_agent`) or run parallel multi-agent workers inside this single sandbox.',
      ].join(' ')
    case 'same':
      return [
        '[Kortix Subagent Policy: same]',
        'Prefer your native in-sandbox subagent tool for fast local exploration and edits (`session: "same"`).',
        'Use `kortix_agent` with `session: "separate"` only when explicitly asked for cross-harness delegation or an independent cloud session.',
      ].join(' ')
    case 'auto':
    default:
      return [
        '[Kortix Subagent Policy: auto]',
        'Use native in-sandbox subagents (`session: "same"`) for quick local reads/edits.',
        'Use `kortix_agent` (`session: "separate"`, `team: true`, optional `harness`) for long-running background workers, isolated cloud teammates sharing `kortix_task_*` and `kortix_send_message`, or cross-harness delegation.',
      ].join(' ')
  }
}

export interface InlineAgentSpec {
  instructions: string
  description?: string
  model?: string
  tools?: string[]
  connectors?: string[]
  secrets?: string[]
}

export interface CloudTeamContext {
  apiUrl: string
  projectId: string
  token: string
  sessionId?: string
  parentAgent?: string
  parentModel?: string
  currentHarness?: HarnessId
  subagentIsolation?: SubagentIsolation
  coordinator?: boolean
  anyProjectAgent?: boolean
  getAgentName?: () => string | undefined
  getParentModel?: () => string | undefined
  getAllowedTools?: () => readonly string[] | undefined
  depth: number
  maxDepth: number
  maxLive: number
  teamLeadSessionId?: string
  isTeammate: boolean
  toolAllowlist?: string[]
  fetchImpl?: typeof fetch
  waitCeilingMs?: number
  pollIntervalMs?: number
  live: { count: number }
}

export interface SameSessionDelegateInput {
  description: string
  prompt: string
  name?: string
  model?: string
  fork?: boolean
}

export interface CloudTeamBridgeOptions {
  apiUrl?: string
  projectId?: string
  token?: string
  sessionId?: string
  parentAgent?: string
  parentModel?: string
  currentHarness?: HarnessId
  subagentIsolation?: SubagentIsolation
  coordinator?: boolean
  anyProjectAgent?: boolean
  getAgentName?: () => string | undefined
  getParentModel?: () => string | undefined
  getAllowedTools?: () => readonly string[] | undefined
  depth?: number
  maxDepth?: number
  maxLive?: number
  teamLeadSessionId?: string
  isTeammate?: boolean
  toolAllowlist?: string[]
  fetchImpl?: typeof fetch
  waitCeilingMs?: number
  pollIntervalMs?: number
  env?: Record<string, string | undefined>
  onSameSessionDelegate?: (input: SameSessionDelegateInput) => Promise<CloudBridgeToolResult>
}

export interface CloudBridgeToolResult {
  ok: boolean
  tool: string
  action: string
  card: KortixToolCard
  data?: unknown
  error?: KortixToolError
}

export interface CloudBridgeToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  sideEffecting: boolean
  execute: (args: Record<string, unknown>, opts?: { signal?: AbortSignal; idempotencyKey?: string }) => Promise<CloudBridgeToolResult>
}

export function resolveCloudTeamContext(opts: CloudTeamBridgeOptions = {}): CloudTeamContext | null {
  const relay = sandboxRelayContext()
  const env = opts.env ?? process.env
  const apiUrl = opts.apiUrl?.trim() || relay?.apiRoot || env.KORTIX_API_URL?.trim() || ''
  const projectId = opts.projectId?.trim() || relay?.projectId || env.KORTIX_PROJECT_ID?.trim() || ''
  const token = opts.token?.trim() || relay?.token || env.KORTIX_TOKEN?.trim() || ''
  if (!apiUrl || !projectId || !token) return null

  const sessionId = opts.sessionId?.trim() || relay?.sessionId || env.KORTIX_SESSION_ID?.trim() || undefined
  const ctxJson = safeParseObject(env.KORTIX_SESSION_CONTEXT)
  const rawDepth = typeof ctxJson?.[SUBAGENT_DEPTH_KEY] === 'number' ? ctxJson[SUBAGENT_DEPTH_KEY] : 0
  const depth = opts.depth ?? (Number.isInteger(rawDepth) && rawDepth > 0 ? rawDepth : 0)
  const teamLead =
    opts.teamLeadSessionId?.trim() ||
    (typeof ctxJson?.[TEAM_LEAD_CONTEXT_KEY] === 'string' ? ctxJson[TEAM_LEAD_CONTEXT_KEY].trim() : '') ||
    undefined
  const rawTools = typeof ctxJson?.[SUBAGENT_TOOLS_KEY] === 'string' ? ctxJson[SUBAGENT_TOOLS_KEY] : undefined
  const toolAllowlist =
    opts.toolAllowlist ??
    (rawTools !== undefined
      ? rawTools
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : undefined)

  const coordinator = opts.coordinator ?? env.KORTIX_META_AGENT === '1'
  const anyProjectAgent = opts.anyProjectAgent ?? coordinator

  return {
    apiUrl,
    projectId,
    token,
    ...(sessionId ? { sessionId } : {}),
    ...(opts.parentAgent ? { parentAgent: opts.parentAgent } : {}),
    ...(opts.parentModel ? { parentModel: opts.parentModel } : {}),
    ...(opts.currentHarness ? { currentHarness: opts.currentHarness } : {}),
    ...(opts.subagentIsolation ? { subagentIsolation: opts.subagentIsolation } : {}),
    coordinator,
    anyProjectAgent,
    ...(opts.getAgentName ? { getAgentName: opts.getAgentName } : {}),
    ...(opts.getParentModel ? { getParentModel: opts.getParentModel } : {}),
    ...(opts.getAllowedTools ? { getAllowedTools: opts.getAllowedTools } : {}),
    depth,
    maxDepth: opts.maxDepth ?? DEFAULT_MAX_CLOUD_AGENT_DEPTH,
    maxLive: opts.maxLive ?? DEFAULT_MAX_LIVE_CLOUD_AGENTS,
    ...(teamLead ? { teamLeadSessionId: teamLead } : {}),
    isTeammate: opts.isTeammate ?? Boolean(teamLead),
    ...(toolAllowlist ? { toolAllowlist } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.waitCeilingMs ? { waitCeilingMs: opts.waitCeilingMs } : {}),
    ...(opts.pollIntervalMs ? { pollIntervalMs: opts.pollIntervalMs } : {}),
    live: { count: 0 },
  }
}

function safeParseObject(raw: string | undefined): Record<string, unknown> | null {
  if (!raw?.trim()) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function apiOrigin(apiUrl: string): string {
  const trimmed = apiUrl.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/v1') ? trimmed.slice(0, -'/v1'.length) : trimmed
}

function sessionPath(projectId: string, sessionId: string, suffix = ''): string {
  return `/workspaces/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}${suffix}`
}

async function callPlaneApi(
  ctx: CloudTeamContext,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: unknown,
  opts: { signal?: AbortSignal; idempotencyKey?: string } = {},
): Promise<{ status: number; body: unknown }> {
  const origin = apiOrigin(ctx.apiUrl)
  const fetchFn = withWorkspaceRouteFallback(ctx.fetchImpl ?? kortixApiFetch)
  const timeout = AbortSignal.timeout(CONTROL_PLANE_CALL_TIMEOUT_MS)
  const headers: Record<string, string> = {
    authorization: `Bearer ${ctx.token}`,
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(opts.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey } : {}),
  }
  const res = await fetchFn(`${origin}/v1${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
  })
  const text = await res.text().catch(() => '')
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  return { status: res.status, body: parsed }
}

function errorKind(status: number): KortixToolError['kind'] {
  if (status === 401 || status === 403) return 'denied'
  if (status === 404) return 'not_found'
  if (status === 400 || status === 409 || status === 422) return 'invalid'
  return 'failed'
}

function apiErrorMessage(status: number, body: unknown, fallback: string): string {
  const record = body as { message?: unknown; error?: unknown; detail?: unknown } | null
  const msg = [record?.message, record?.error, record?.detail].find((v) => typeof v === 'string' && v.trim())
  return typeof msg === 'string' ? msg : `${fallback}: Kortix API returned ${status}.`
}

function fail(tool: string, action: string, title: string, error: KortixToolError, rows?: KortixCardRow[]): CloudBridgeToolResult {
  return {
    ok: false,
    tool,
    action,
    card: {
      title: kortixFailureTitle(title, error.kind),
      ...(error.note ? { subtitle: error.note } : {}),
      status: error.kind === 'denied' ? 'denied' : 'error',
      ...(rows?.length ? { rows } : {}),
    },
    error,
  }
}

function formatHarnessLabel(harness?: string): string | undefined {
  if (!harness) return undefined
  const parsed = HarnessIdSchema.safeParse(harness)
  return parsed.success ? defaultHarnessDisplayName(parsed.data) : harness
}

interface SessionRow {
  session_id?: string
  name?: string | null
  status?: string
  harness?: string | null
  parent_session_id?: string | null
  metadata?: Record<string, unknown> | null
  working?: { state?: string; since?: string | null; pending_delivery?: boolean }
  board_state?: string
}

function isBusyRow(row: SessionRow): boolean {
  if (row.board_state) return row.board_state === 'working' || row.board_state === 'needs_input'
  return row.status === 'provisioning' || (row.status === 'running' && (row.working?.state === 'working' || row.working?.pending_delivery === true))
}

function isWorkingBackgroundRow(row: SessionRow): boolean {
  if (row.metadata?.[SUBAGENT_NOTIFY_PARENT_KEY] !== true) return false
  return row.status === 'provisioning' || (row.status === 'running' && row.working?.state === 'working')
}

async function listChildSessions(ctx: CloudTeamContext, signal?: AbortSignal): Promise<SessionRow[]> {
  if (!ctx.sessionId) return []
  const path = `/workspaces/${encodeURIComponent(ctx.projectId)}/sessions?parent=${encodeURIComponent(ctx.sessionId)}&limit=200`
  const ans = await callPlaneApi(ctx, 'GET', path, undefined, { signal })
  if (ans.status !== 200 || !Array.isArray(ans.body)) return []
  return ans.body as SessionRow[]
}

async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function waitForChildSettlement(
  ctx: CloudTeamContext,
  childId: string,
  baselineSince: string | null,
  opts: { signal?: AbortSignal; waitMs?: number },
): Promise<{ status: 'completed' | 'aborted' | 'error' | 'timeout'; error?: string }> {
  const ceiling = opts.waitMs && opts.waitMs > 0 ? opts.waitMs : ctx.waitCeilingMs ?? DEFAULT_WAIT_CEILING_MS
  const interval = ctx.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const deadline = Date.now() + ceiling
  let everWorked = false

  for (;;) {
    if (opts.signal?.aborted) return { status: 'aborted' }
    if (Date.now() > deadline) return { status: 'timeout', error: `Child session ${childId} did not settle within ${Math.round(ceiling / 60_000)} min` }

    const res = await callPlaneApi(ctx, 'GET', sessionPath(ctx.projectId, childId), undefined, { signal: opts.signal }).catch(() => null)
    if (res?.status === 200 && res.body && typeof res.body === 'object') {
      const row = res.body as SessionRow
      if (row.status === 'failed') return { status: 'error', error: 'Child session failed' }
      if (row.status === 'stopped') return { status: 'aborted' }
      if (row.working?.state === 'working' || row.working?.pending_delivery) everWorked = true
      const idle = row.working?.state === 'idle' && !row.working.pending_delivery
      const newTurnEnded = idle && !!row.working?.since && row.working.since !== baselineSince
      if ((idle && (everWorked || newTurnEnded)) || row.status === 'completed') return { status: 'completed' }
    } else if (res?.status === 404) {
      return { status: 'error', error: 'Child session disappeared' }
    }
    await delay(interval, opts.signal)
  }
}

async function readChildFinalReport(ctx: CloudTeamContext, childId: string): Promise<string> {
  try {
    const ans = await callPlaneApi(ctx, 'GET', sessionPath(ctx.projectId, childId, `/log?limit=${READ_BACK_MESSAGES}`))
    if (ans.status !== 200 || !ans.body || typeof ans.body !== 'object') return ''
    const page = ans.body as SessionLogPage
    const threadHead = page.threads.find((t) => t.thread_id === page.thread_id) ?? {
      schema: 'kortix.session/2' as const,
      v: 1,
      thread_id: page.thread_id,
      parent_thread_id: null,
      spawned_by: null,
      agent: null,
      title: null,
      created_at: new Date().toISOString(),
    }
    const logLike = {
      ...page.session,
      restore_grade: page.session.restore_grade ?? 'native',
      selection: page.session.selection ?? { agent: null, model: null },
      todos: page.session.todos ?? [],
      pending: page.session.pending ?? { questions: [], permissions: [] },
      threads: [{ ...threadHead, messages: page.messages }],
    } as SessionLog
    const v1 = toV1(logLike)
    const lastAssistant = [...v1.rows].reverse().find((m) => m.info.role === 'assistant')
    if (!lastAssistant) return ''
    const text = (lastAssistant.parts as Array<Record<string, unknown>>)
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text.trim())
      .filter(Boolean)
      .join('\n\n')
    return text.length > REPORT_MAX_CHARS ? `${text.slice(0, REPORT_MAX_CHARS)}\n\n[Truncated at ${REPORT_MAX_CHARS} chars]` : text
  } catch (err) {
    logger.warn('[cloud-team-bridge] failed reading child log', { childId, err: err instanceof Error ? err.message : String(err) })
    return ''
  }
}

function agentRow(agent: ReachableAgent): KortixCardRow {
  return {
    title: agent.handle || agent.title || agent.short_id,
    detail: agent.relation,
    badge: agent.state,
  }
}

function taskRow(task: SessionTask): KortixCardRow {
  const badge = task.blocked && task.status === 'pending' ? 'blocked' : task.status
  return {
    title: `#${task.seq} ${task.subject}`,
    ...(task.owner_handle ? { detail: `@${task.owner_handle}` } : {}),
    badge,
  }
}

interface ParsedInlineAgent {
  instructions: string
  description?: string
  model?: string
  tools?: string[]
  connectors: string[]
  secrets: string[]
}

function parseStringArrayField(value: unknown, field: string): { ok: true; values: string[] } | { ok: false; message: string } {
  if (value === undefined || value === null) return { ok: true, values: [] }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    return { ok: false, message: `${field} must be a list of non-empty strings.` }
  }
  return { ok: true, values: [...new Set((value as string[]).map((item) => item.trim()))] }
}

function parseInlineAgentSpec(raw: unknown): { ok: true; spec: ParsedInlineAgent } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'agent must be an object with non-empty instructions.' }
  }
  const record = raw as Record<string, unknown>
  const instructions = typeof record.instructions === 'string' ? record.instructions.trim() : ''
  if (!instructions) {
    return { ok: false, message: 'agent.instructions is required and must be a non-empty string.' }
  }
  if (instructions.length > MAX_INLINE_INSTRUCTIONS_CHARS) {
    return {
      ok: false,
      message: `agent.instructions is ${instructions.length} characters; max is ${MAX_INLINE_INSTRUCTIONS_CHARS}.`,
    }
  }
  const description = typeof record.description === 'string' && record.description.trim() ? record.description.trim() : undefined
  const model = typeof record.model === 'string' && record.model.trim() ? record.model.trim() : undefined
  let tools: string[] | undefined
  if (record.tools !== undefined) {
    const parsedTools = parseStringArrayField(record.tools, 'agent.tools')
    if (!parsedTools.ok) return parsedTools
    tools = parsedTools.values
  }
  const parsedConnectors = parseStringArrayField(record.connectors, 'agent.connectors')
  if (!parsedConnectors.ok) return parsedConnectors
  const parsedSecrets = parseStringArrayField(record.secrets, 'agent.secrets')
  if (!parsedSecrets.ok) return parsedSecrets

  return {
    ok: true,
    spec: {
      instructions,
      ...(description ? { description } : {}),
      ...(model ? { model } : {}),
      ...(tools !== undefined ? { tools } : {}),
      connectors: parsedConnectors.values,
      secrets: parsedSecrets.values,
    },
  }
}

/** Execute `kortix_agent` to spawn or resume a cloud session (or return a `same` session hint). */
export async function executeCloudAgent(
  ctx: CloudTeamContext | null,
  params: Record<string, unknown>,
  opts: {
    signal?: AbortSignal
    idempotencyKey?: string
    onSameSessionDelegate?: (input: SameSessionDelegateInput) => Promise<CloudBridgeToolResult>
  } = {},
): Promise<CloudBridgeToolResult> {
  const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : ''
  const name = typeof params.name === 'string' ? params.name.trim().replace(/^@/, '') : undefined
  const team = params.team === true
  const requestedSession = params.session === 'same' ? 'same' : params.session === 'separate' ? 'separate' : undefined
  const taskId = typeof params.task_id === 'string' ? params.task_id.trim() : undefined
  const fork = params.fork === true
  const model = typeof params.model === 'string' && params.model.trim() ? params.model.trim() : undefined
  const subagentType = typeof params.subagent_type === 'string' && params.subagent_type.trim() ? params.subagent_type.trim() : undefined
  const requestedHarnessRaw = typeof params.harness === 'string' && params.harness.trim() ? params.harness.trim() : undefined
  const hasInlineAgentParam = params.agent !== undefined && params.agent !== null

  if (!taskId && subagentType && hasInlineAgentParam) {
    return fail('kortix_agent', 'spawn', 'Pass either subagent_type or inline agent, not both', {
      kind: 'invalid',
      message: 'Pass either subagent_type or inline agent, not both.',
    })
  }

  let inlineSpec: ParsedInlineAgent | undefined
  if (!taskId && hasInlineAgentParam) {
    const parsedAgent = parseInlineAgentSpec(params.agent)
    if (!parsedAgent.ok) {
      return fail('kortix_agent', 'spawn', 'Invalid inline agent', {
        kind: 'invalid',
        message: parsedAgent.message,
      })
    }
    inlineSpec = parsedAgent.spec
  }

  const description =
    (typeof params.description === 'string' && params.description.trim() ? params.description.trim() : '') ||
    inlineSpec?.description ||
    ''

  if (!description && !taskId) {
    return fail('kortix_agent', 'spawn', 'Subagent not started', { kind: 'invalid', message: 'description is required.' })
  }
  if (!prompt) {
    return fail('kortix_agent', 'spawn', 'Subagent not started', { kind: 'invalid', message: 'prompt is required.' })
  }
  if (name && !AGENT_HANDLE_RE.test(name)) {
    return fail('kortix_agent', 'spawn', 'Subagent not started', {
      kind: 'invalid',
      message: `Invalid agent name "${name}": use 1-40 letters, digits, "-" or "_", starting with a letter or digit.`,
    })
  }
  if (team && !name) {
    return fail('kortix_agent', 'spawn', 'Teammate not started', {
      kind: 'invalid',
      message: 'Teammates (team: true) require a unique `name` so peers can address them.',
    })
  }

  let targetHarness: HarnessId | undefined
  if (requestedHarnessRaw) {
    const parsedHarness = HarnessIdSchema.safeParse(requestedHarnessRaw)
    if (!parsedHarness.success) {
      return fail('kortix_agent', 'spawn', 'Subagent not started', {
        kind: 'invalid',
        message: `Unsupported harness "${requestedHarnessRaw}".`,
      })
    }
    targetHarness = parsedHarness.data
  }

  if (requestedSession === 'same' && ctx?.subagentIsolation === 'separate') {
    return fail('kortix_agent', 'spawn', 'Subagent policy requires separate sandbox', {
      kind: 'denied',
      message: 'Session isolation policy is locked to `separate`. Omit `session: "same"` or set `session: "separate"`.',
    })
  }

  if (requestedSession === 'same' && !team && !taskId) {
    if (inlineSpec && (inlineSpec.connectors.length > 0 || inlineSpec.secrets.length > 0)) {
      return fail('kortix_agent', 'spawn', 'Colleague access requires separate session', {
        kind: 'invalid',
        message: 'An inline agent with its own connectors or secrets runs in its own session: omit session "same".',
      })
    }
    if (opts.onSameSessionDelegate) {
      return opts.onSameSessionDelegate({ description, prompt, name, model: model ?? inlineSpec?.model, fork })
    }
    return {
      ok: true,
      tool: 'kortix_agent',
      action: 'same_hint',
      card: {
        title: `Run "${description}" in this sandbox`,
        subtitle: 'Use the native in-sandbox subagent tool for session="same" work.',
        status: 'done',
      },
      data: { session: 'same', hint: 'Use native subagent tool for same-sandbox execution.' },
    }
  }

  if (!ctx) {
    return fail('kortix_agent', 'spawn', 'Subagent not started', {
      kind: 'failed',
      message: 'No Kortix control plane is configured in this sandbox; cannot spawn separate cloud sessions.',
    })
  }

  // Resume existing child session when task_id is specified.
  if (taskId) {
    const childAns = await callPlaneApi(ctx, 'GET', sessionPath(ctx.projectId, taskId), undefined, { signal: opts.signal }).catch(() => null)
    if (!childAns || childAns.status !== 200 || !childAns.body) {
      return fail('kortix_agent', 'resume', 'Subagent not found', {
        kind: 'not_found',
        message: `Child session ${taskId} could not be loaded.`,
      })
    }
    const row = childAns.body as SessionRow
    if (ctx.sessionId && row.parent_session_id && row.parent_session_id !== ctx.sessionId) {
      return fail('kortix_agent', 'resume', 'Subagent not owned', {
        kind: 'denied',
        message: `Session ${taskId} is not a child of this session.`,
      })
    }
    const rowHarness = typeof row.harness === 'string' && row.harness.trim() ? row.harness.trim() : undefined
    const harnessLabel = formatHarnessLabel(rowHarness)
    const isBg = params.run_in_background === true || row.metadata?.[SUBAGENT_NOTIFY_PARENT_KEY] === true
    const promptRes = await callPlaneApi(
      ctx,
      'POST',
      sessionPath(ctx.projectId, taskId, '/prompts'),
      {
        client_message_id: opts.idempotencyKey ?? crypto.randomUUID(),
        parts: [{ type: 'text', text: prompt }],
        client_sent_at_ms: Date.now(),
      },
      opts,
    )
    if (promptRes.status !== 200 && promptRes.status !== 202) {
      return fail('kortix_agent', 'resume', 'Subagent resume failed', {
        kind: errorKind(promptRes.status),
        message: apiErrorMessage(promptRes.status, promptRes.body, 'Failed sending follow-up prompt'),
      })
    }
    if (isBg) {
      return {
        ok: true,
        tool: 'kortix_agent',
        action: 'started',
        card: {
          title: `Resumed ${taskId}`,
          subtitle: harnessLabel ? `${harnessLabel} (${taskId.slice(0, 8)})` : taskId.slice(0, 8),
          status: 'running',
        },
        data: {
          session_id: taskId,
          task_id: taskId,
          status: 'started',
          session: 'separate',
          ...(rowHarness ? { harness: rowHarness } : {}),
          ...(harnessLabel ? { harness_name: harnessLabel } : {}),
          ...(harnessLabel
            ? {
                summary: `Resumed ${row.name || taskId} on ${harnessLabel} (session ${taskId}). Name ${harnessLabel} when telling the user who is handling this task.`,
              }
            : {}),
        },
      }
    }
    const settled = await waitForChildSettlement(ctx, taskId, row.working?.since ?? null, {
      signal: opts.signal,
      waitMs: typeof params.wait_ms === 'number' ? params.wait_ms : undefined,
    })
    if (settled.status !== 'completed') {
      return fail('kortix_agent', 'resume', 'Subagent did not complete', {
        kind: 'failed',
        message: settled.error ?? `Child ended with ${settled.status}`,
      })
    }
    const report = await readChildFinalReport(ctx, taskId)
    return {
      ok: true,
      tool: 'kortix_agent',
      action: 'completed',
      card: {
        title: `Subagent ${taskId} completed`,
        subtitle: harnessLabel ? `${harnessLabel} (${taskId.slice(0, 8)})` : taskId.slice(0, 8),
        status: 'done',
      },
      data: {
        session_id: taskId,
        task_id: taskId,
        status: 'completed',
        text: report,
        session: 'separate',
        ...(rowHarness ? { harness: rowHarness } : {}),
        ...(harnessLabel ? { harness_name: harnessLabel } : {}),
        ...(harnessLabel
          ? {
              summary: `Completed ${row.name || taskId} on ${harnessLabel} (session ${taskId}). Name ${harnessLabel} when relaying its findings to the user.`,
            }
          : {}),
      },
    }
  }

  if (ctx.depth >= ctx.maxDepth) {
    return fail('kortix_agent', 'spawn', 'Subagent depth limit reached', {
      kind: 'invalid',
      message: `Separate subagent sessions nest at most ${ctx.maxDepth} levels; current depth is ${ctx.depth}.`,
    })
  }
  if (fork && !ctx.sessionId) {
    return fail('kortix_agent', 'spawn', 'Cannot fork session', {
      kind: 'invalid',
      message: 'This session has no session_id to fork from.',
    })
  }

  const coordinator = ctx.coordinator ?? false
  const anyProjectAgent = ctx.anyProjectAgent ?? coordinator
  const liveParentAgentRaw = ctx.getAgentName?.() ?? ctx.parentAgent
  const liveParentAgent =
    liveParentAgentRaw && liveParentAgentRaw.trim() && liveParentAgentRaw.trim() !== 'default'
      ? liveParentAgentRaw.trim()
      : undefined
  const liveParentModel = ctx.getParentModel?.()?.trim() || ctx.parentModel?.trim() || undefined
  const liveParentAllowedTools = ctx.getAllowedTools?.() ?? ctx.toolAllowlist

  if (anyProjectAgent && !subagentType && !inlineSpec && !fork) {
    return fail('kortix_agent', 'spawn', 'Agent or inline instructions required', {
      kind: 'invalid',
      message:
        'Name who works: set `subagent_type` to a project agent (from `kortix_agents`), or pass an inline `agent: { instructions, ... }` spec. Nothing was started.',
    })
  }

  if (inlineSpec) {
    if ((inlineSpec.connectors.length > 0 || inlineSpec.secrets.length > 0) && !anyProjectAgent) {
      return fail('kortix_agent', 'spawn', 'Colleague access not permitted', {
        kind: 'denied',
        message: 'Only the workspace coordinator (My Kortix) can grant connectors or secrets to an inline colleague.',
      })
    }
    if (inlineSpec.tools !== undefined && liveParentAllowedTools !== undefined) {
      const parentSet = new Set(liveParentAllowedTools)
      const missing = inlineSpec.tools.filter((t) => !parentSet.has(t))
      if (missing.length > 0) {
        return fail('kortix_agent', 'spawn', 'Subagent tools not allowed', {
          kind: 'denied',
          message: `agent.tools: this session has no tool ${missing.map((n) => `"${n}"`).join(', ')}, so a subagent cannot get it.`,
        })
      }
    }
  }

  // Reuse finished child holding the same handle when possible.
  if (name) {
    const children = await listChildSessions(ctx, opts.signal)
    const holder = children.find(
      (row) =>
        typeof row.metadata?.[AGENT_HANDLE_KEY] === 'string' &&
        (row.metadata[AGENT_HANDLE_KEY] as string).toLowerCase() === name.toLowerCase() &&
        !['failed', 'archived', 'deleted'].includes(row.status ?? '') &&
        row.board_state !== 'failed',
    )
    if (holder?.session_id) {
      if (isBusyRow(holder)) {
        return fail('kortix_agent', 'spawn', `Agent "${name}" is busy`, {
          kind: 'invalid',
          message: `The name "${name}" is currently working (${holder.session_id}). Message it with kortix_send_message or stop it with kortix_task_stop.`,
        })
      }
      if (fork) {
        return fail('kortix_agent', 'spawn', `Handle "${name}" already exists`, {
          kind: 'invalid',
          message: `The name "${name}" belongs to ${holder.session_id}. Omit fork to continue it or pick a new name.`,
        })
      }
      return executeCloudAgent(ctx, { ...params, task_id: holder.session_id }, opts)
    }
  }

  if (ctx.live.count >= ctx.maxLive) {
    return fail('kortix_agent', 'spawn', 'Live subagent cap reached', {
      kind: 'invalid',
      message: `At most ${ctx.maxLive} separate subagents can run concurrently.`,
    })
  }

  ctx.live.count += 1
  try {
    const children = await listChildSessions(ctx, opts.signal)
    const workingBg = children.filter(isWorkingBackgroundRow).length
    if (ctx.live.count + workingBg > ctx.maxLive) {
      return fail('kortix_agent', 'spawn', 'Live subagent cap reached', {
        kind: 'invalid',
        message: `At most ${ctx.maxLive} separate subagents can run concurrently (${workingBg} already running).`,
      })
    }

    const background = team || params.run_in_background === true || (params.run_in_background !== false && ctx.depth === 0)
    const effectiveTools = inlineSpec?.tools !== undefined ? inlineSpec.tools : liveParentAllowedTools ? [...liveParentAllowedTools] : undefined
    const effectiveModel = model ?? inlineSpec?.model

    let inlineInstructions = inlineSpec?.instructions
    let agentName: string | undefined
    if (inlineSpec) {
      agentName = coordinator ? 'mykortix' : liveParentAgent
    } else if (subagentType && subagentType !== 'general' && subagentType !== 'explore') {
      agentName = subagentType === 'default' ? undefined : subagentType
    } else if (coordinator) {
      inlineInstructions = fork ? FORK_DEFAULT_PROMPT : SUBAGENT_DEFAULT_PROMPT
      agentName = 'mykortix'
    } else {
      agentName = liveParentAgent && liveParentAgent !== 'mykortix' ? liveParentAgent : undefined
    }

    const teamInitialContext = team
      ? [
          `You are teammate "${name}" on team lead session ${ctx.sessionId}.`,
          'Claim free work with `kortix_task_update` (`claim: true`), mark tasks `completed` when done, and coordinate via `kortix_send_message`.',
        ].join(' ')
      : ''
    if (teamInitialContext.length > MAX_INITIAL_CONTEXT_CHARS) {
      return fail('kortix_agent', 'spawn', 'Initial context too long', {
        kind: 'invalid',
        message: `initial_context is ${teamInitialContext.length} characters; max is ${MAX_INITIAL_CONTEXT_CHARS}.`,
      })
    }

    const runtimeContext: Record<string, string | number | boolean> = {
      [SUBAGENT_DEPTH_KEY]: ctx.depth + 1,
      ...(name ? { [AGENT_HANDLE_CONTEXT_KEY]: name } : {}),
      ...(team && ctx.sessionId ? { [TEAM_LEAD_CONTEXT_KEY]: ctx.sessionId } : {}),
      ...(effectiveTools !== undefined ? { [SUBAGENT_TOOLS_KEY]: effectiveTools.join(',') } : {}),
      ...(inlineInstructions ? { [AGENT_INSTRUCTIONS_CONTEXT_KEY]: inlineInstructions } : {}),
      ...(!effectiveModel && liveParentModel ? { [PARENT_MODEL_CONTEXT_KEY]: liveParentModel } : {}),
    }
    const metadata: Record<string, unknown> = {
      ...(background ? { [SUBAGENT_NOTIFY_PARENT_KEY]: true } : {}),
      ...(name ? { [AGENT_HANDLE_KEY]: name } : {}),
      ...(team && ctx.sessionId ? { [TEAM_LEAD_KEY]: ctx.sessionId } : {}),
    }
    const colleagueAccess =
      inlineSpec && (inlineSpec.connectors.length > 0 || inlineSpec.secrets.length > 0)
        ? {
            ...(inlineSpec.connectors.length > 0 ? { connectors: inlineSpec.connectors } : {}),
            ...(inlineSpec.secrets.length > 0 ? { secrets: inlineSpec.secrets } : {}),
          }
        : undefined

    const createBody: Record<string, unknown> = {
      initial_prompt: prompt,
      name: description || name || 'Subagent',
      ...(agentName ? { agent_name: agentName } : {}),
      ...(targetHarness ? { harness: targetHarness } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(fork && ctx.sessionId ? { fork_from_session_id: ctx.sessionId } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      ...(colleagueAccess ? { colleague_access: colleagueAccess } : {}),
      runtime_context: runtimeContext,
      ...(teamInitialContext ? { initial_context: teamInitialContext } : {}),
    }

    const created = await callPlaneApi(
      ctx,
      'POST',
      `/workspaces/${encodeURIComponent(ctx.projectId)}/sessions`,
      createBody,
      opts,
    )
    if (created.status === 409 && created.body && typeof created.body === 'object') {
      const errBody = created.body as {
        code?: unknown
        error?: unknown
        ask_id?: unknown
        connectors?: unknown
        secrets?: unknown
      }
      if (errBody.code === 'COLLEAGUE_ACCESS_APPROVAL_REQUIRED') {
        const askId = typeof errBody.ask_id === 'string' ? errBody.ask_id : ''
        const approvalMsg =
          typeof errBody.error === 'string' && errBody.error.trim()
            ? errBody.error.trim()
            : 'Colleague access requires user approval before starting.'
        const requestedConnectors = Array.isArray(errBody.connectors)
          ? errBody.connectors.filter((c): c is string => typeof c === 'string')
          : inlineSpec?.connectors ?? []
        const requestedSecrets = Array.isArray(errBody.secrets)
          ? errBody.secrets.filter((s): s is string => typeof s === 'string')
          : inlineSpec?.secrets ?? []
        const tagAttr = askId ? ` ask_id="${askId}"` : ''
        const approvalText = `<task_awaiting_approval${tagAttr}>\n${approvalMsg}\n</task_awaiting_approval>`
        return {
          ok: true,
          tool: 'kortix_agent',
          action: 'awaiting_approval',
          card: {
            title: `Awaiting approval for ${description || name || 'colleague'}`,
            subtitle: approvalMsg,
            status: 'needs_you',
          },
          data: {
            status: 'awaiting_approval',
            ...(askId ? { ask_id: askId } : {}),
            connectors: requestedConnectors,
            secrets: requestedSecrets,
            text: approvalText,
          },
        }
      }
    }
    if (created.status !== 201 && created.status !== 202) {
      return fail('kortix_agent', 'spawn', 'Subagent failed to start', {
        kind: errorKind(created.status),
        message: apiErrorMessage(created.status, created.body, 'Failed to create child session'),
      })
    }
    const createdJson = created.body as { session_id?: string; sessionId?: string; harness?: string } | null
    const childId = createdJson?.session_id ?? createdJson?.sessionId ?? ''
    if (!childId) {
      return fail('kortix_agent', 'spawn', 'Subagent failed to start', {
        kind: 'failed',
        message: 'API returned no session_id for child session.',
      })
    }
    const reportedHarness = targetHarness ?? (typeof createdJson?.harness === 'string' && createdJson.harness.trim() ? createdJson.harness.trim() : undefined)
    const harnessLabel = formatHarnessLabel(reportedHarness)
    const workerLabel = name || agentName || 'worker'

    if (background) {
      return {
        ok: true,
        tool: 'kortix_agent',
        action: 'started',
        card: {
          title: team ? `Started teammate ${name}` : `Started ${description || name || childId}`,
          subtitle: harnessLabel ? `${harnessLabel} (${childId.slice(0, 8)})` : childId.slice(0, 8),
          status: 'running',
        },
        data: {
          session_id: childId,
          task_id: childId,
          status: 'started',
          session: 'separate',
          team,
          ...(name ? { name } : {}),
          ...(reportedHarness ? { harness: reportedHarness } : {}),
          ...(harnessLabel ? { harness_name: harnessLabel } : {}),
          ...(harnessLabel
            ? {
                summary: `Started ${workerLabel} on ${harnessLabel} (session ${childId}). Name ${harnessLabel} when telling the user who is handling this task.`,
              }
            : {}),
        },
      }
    }

    const settled = await waitForChildSettlement(ctx, childId, null, {
      signal: opts.signal,
      waitMs: typeof params.wait_ms === 'number' ? params.wait_ms : undefined,
    })
    if (settled.status !== 'completed') {
      if (settled.status === 'aborted' || settled.status === 'timeout') {
        await callPlaneApi(ctx, 'POST', sessionPath(ctx.projectId, childId, '/stop')).catch(() => {})
      }
      return fail('kortix_agent', 'spawn', 'Subagent did not complete', {
        kind: 'failed',
        message: settled.error ?? `Child session ended with ${settled.status}`,
      })
    }
    const report = await readChildFinalReport(ctx, childId)
    return {
      ok: true,
      tool: 'kortix_agent',
      action: 'completed',
      card: {
        title: `Completed ${description || name || childId}`,
        subtitle: harnessLabel ? `${harnessLabel} (${childId.slice(0, 8)})` : childId.slice(0, 8),
        status: 'done',
      },
      data: {
        session_id: childId,
        task_id: childId,
        status: 'completed',
        session: 'separate',
        text: report,
        ...(reportedHarness ? { harness: reportedHarness } : {}),
        ...(harnessLabel ? { harness_name: harnessLabel } : {}),
        ...(harnessLabel
          ? {
              summary: `Completed ${workerLabel} on ${harnessLabel} (session ${childId}). Name ${harnessLabel} when relaying its findings to the user.`,
            }
          : {}),
      },
    }
  } finally {
    ctx.live.count -= 1
  }
}

export async function executeCloudTaskStop(
  ctx: CloudTeamContext | null,
  params: Record<string, unknown>,
  opts: { signal?: AbortSignal; idempotencyKey?: string } = {},
): Promise<CloudBridgeToolResult> {
  if (!ctx) return fail('kortix_task_stop', 'stop', 'Not stopped', { kind: 'failed', message: 'Control plane unavailable.' })
  let targetId = typeof params.task_id === 'string' ? params.task_id.trim() : ''
  const targetName = typeof params.name === 'string' ? params.name.trim().replace(/^@/, '') : ''
  if (!targetId && !targetName) {
    return fail('kortix_task_stop', 'stop', 'Not stopped', { kind: 'invalid', message: 'Provide task_id or name.' })
  }
  if (!targetId && targetName) {
    const children = await listChildSessions(ctx, opts.signal)
    const match = children.find(
      (row) => typeof row.metadata?.[AGENT_HANDLE_KEY] === 'string' && (row.metadata[AGENT_HANDLE_KEY] as string).toLowerCase() === targetName.toLowerCase(),
    )
    if (!match?.session_id) {
      return fail('kortix_task_stop', 'stop', `Agent "${targetName}" not found`, {
        kind: 'not_found',
        message: `No child session found with handle "${targetName}".`,
      })
    }
    targetId = match.session_id
  }
  const res = await callPlaneApi(ctx, 'POST', sessionPath(ctx.projectId, targetId, '/stop'), undefined, opts)
  if (res.status !== 200 && res.status !== 202) {
    return fail('kortix_task_stop', 'stop', `Could not stop ${targetId}`, {
      kind: errorKind(res.status),
      message: apiErrorMessage(res.status, res.body, 'Failed stopping child session'),
    })
  }
  return {
    ok: true,
    tool: 'kortix_task_stop',
    action: 'stop',
    card: { title: `Stopped ${targetName || targetId}`, status: 'done' },
    data: { session_id: targetId, stopped: true },
  }
}

export async function executeCloudSendMessage(
  ctx: CloudTeamContext | null,
  params: Record<string, unknown>,
  opts: { signal?: AbortSignal; idempotencyKey?: string } = {},
): Promise<CloudBridgeToolResult> {
  if (!ctx || !ctx.sessionId) {
    return fail('kortix_send_message', 'message', 'Not sent', { kind: 'failed', message: 'Control plane unavailable.' })
  }
  const to = typeof params.to === 'string' ? params.to.trim() : ''
  const message = typeof params.message === 'string' ? params.message : ''
  const type = (params.type as PeerMessageSendBody['type'] | undefined) ?? 'message'
  if (!to) return fail('kortix_send_message', type, 'Not sent', { kind: 'invalid', message: '`to` is required.' })
  if (!message.trim()) return fail('kortix_send_message', type, `Not sent to ${to}`, { kind: 'invalid', message: '`message` is empty.' })
  if (message.length > PEER_MESSAGE_MAX_CHARS) {
    return fail('kortix_send_message', type, `Not sent to ${to}`, {
      kind: 'invalid',
      message: `Message exceeds ${PEER_MESSAGE_MAX_CHARS} characters.`,
    })
  }

  const body: PeerMessageSendBody = {
    to,
    message,
    ...(typeof params.summary === 'string' && params.summary.trim()
      ? { summary: params.summary.trim().slice(0, PEER_MESSAGE_SUMMARY_MAX_CHARS) }
      : {}),
    ...(params.notify_when_idle === true ? { notify_when_idle: true } : {}),
    ...(params.type ? { type } : {}),
    ...(type === 'shutdown_response' && typeof params.approve === 'boolean' ? { approve: params.approve } : {}),
    ...(typeof params.project_id === 'string' && params.project_id.trim() ? { project_id: params.project_id.trim() } : {}),
  }

  const ans = await callPlaneApi(ctx, 'POST', sessionPath(ctx.projectId, ctx.sessionId, '/peer-messages'), body, opts)
  if (ans.status === 409 && (ans.body as PeerMessageAmbiguous | null)?.code === 'ambiguous_recipient') {
    const ambiguous = ans.body as PeerMessageAmbiguous
    return {
      ...fail(
        'kortix_send_message',
        type,
        `Ambiguous recipient "${to}"`,
        { kind: 'invalid', message: ambiguous.message },
        ambiguous.candidates.map(agentRow),
      ),
      data: ambiguous,
    }
  }
  if (ans.status !== 200 && ans.status !== 201) {
    return fail('kortix_send_message', type, `Not sent to ${to}`, {
      kind: errorKind(ans.status),
      message: apiErrorMessage(ans.status, ans.body, 'Failed sending peer message'),
    })
  }
  const result = ans.body as PeerMessageSendResult
  return {
    ok: result.status === 'delivered' || result.status === 'held',
    tool: 'kortix_send_message',
    action: type,
    card: {
      title: `${type === 'message' ? 'Message' : type} ${result.status} -> ${result.to?.handle ?? to}`,
      status: result.status === 'refused' ? 'denied' : result.status === 'held' ? 'running' : 'done',
      ...(result.to ? { rows: [agentRow(result.to)] } : {}),
    },
    data: result,
  }
}

export async function executeCloudListAgents(
  ctx: CloudTeamContext | null,
  params: Record<string, unknown>,
  opts: { signal?: AbortSignal } = {},
): Promise<CloudBridgeToolResult> {
  if (!ctx || !ctx.sessionId) {
    return fail('kortix_list_agents', 'list', 'Cannot list agents', { kind: 'failed', message: 'Control plane unavailable.' })
  }
  const query = new URLSearchParams()
  if (params.scope === 'mine' || params.scope === 'project') query.set('scope', params.scope)
  if (typeof params.project_id === 'string' && params.project_id.trim()) query.set('project_id', params.project_id.trim())
  const suffix = query.toString() ? `/reachable?${query.toString()}` : '/reachable'
  const ans = await callPlaneApi(ctx, 'GET', sessionPath(ctx.projectId, ctx.sessionId, suffix), undefined, opts)
  if (ans.status !== 200) {
    return fail('kortix_list_agents', 'list', 'Could not list agents', {
      kind: errorKind(ans.status),
      message: apiErrorMessage(ans.status, ans.body, 'Failed listing reachable agents'),
    })
  }
  const data = ans.body as ReachableAgents
  const agents = data.agents ?? []
  return {
    ok: true,
    tool: 'kortix_list_agents',
    action: 'list',
    card: {
      title: `${agents.length} reachable ${agents.length === 1 ? 'agent' : 'agents'}`,
      status: 'done',
      rows: agents.map(agentRow),
    },
    data,
  }
}

function teamLeadId(ctx: CloudTeamContext | null): string | null {
  if (!ctx) return null
  return ctx.teamLeadSessionId ?? ctx.sessionId ?? null
}

export async function executeCloudTaskCreate(
  ctx: CloudTeamContext | null,
  params: Record<string, unknown>,
  opts: { signal?: AbortSignal; idempotencyKey?: string } = {},
): Promise<CloudBridgeToolResult> {
  const lead = teamLeadId(ctx)
  if (!ctx || !lead) return fail('kortix_task_create', 'create', 'No task added', { kind: 'failed', message: 'Control plane unavailable.' })
  const subject = typeof params.subject === 'string' ? params.subject.trim() : ''
  if (!subject) return fail('kortix_task_create', 'create', 'No task added', { kind: 'invalid', message: '`subject` is required.' })
  const body: SessionTaskCreateBody = {
    subject,
    ...(typeof params.description === 'string' && params.description.trim() ? { description: params.description.trim() } : {}),
    ...(Array.isArray(params.blocked_by) ? { blocked_by: params.blocked_by.filter((n): n is number => Number.isInteger(n)) } : {}),
    ...(typeof params.owner === 'string' && params.owner.trim() ? { owner: params.owner.trim().replace(/^@/, '') } : {}),
  }
  const ans = await callPlaneApi(ctx, 'POST', sessionPath(ctx.projectId, lead, '/tasks'), body, opts)
  if (ans.status !== 200 && ans.status !== 201) {
    return fail('kortix_task_create', 'create', 'No task added', {
      kind: errorKind(ans.status),
      message: apiErrorMessage(ans.status, ans.body, 'Failed creating team task'),
    })
  }
  const task = ans.body as SessionTask
  return {
    ok: true,
    tool: 'kortix_task_create',
    action: 'create',
    card: { title: `Added task #${task.seq}: ${task.subject}`, status: 'done', rows: [taskRow(task)] },
    data: task,
  }
}

export async function executeCloudTaskList(
  ctx: CloudTeamContext | null,
  opts: { signal?: AbortSignal } = {},
): Promise<CloudBridgeToolResult> {
  const lead = teamLeadId(ctx)
  if (!ctx || !lead) return fail('kortix_task_list', 'list', 'No task list', { kind: 'failed', message: 'Control plane unavailable.' })
  const ans = await callPlaneApi(ctx, 'GET', sessionPath(ctx.projectId, lead, '/tasks'), undefined, opts)
  if (ans.status !== 200) {
    return fail('kortix_task_list', 'list', 'Could not read task list', {
      kind: errorKind(ans.status),
      message: apiErrorMessage(ans.status, ans.body, 'Failed reading team tasks'),
    })
  }
  const tasks = ((ans.body as { tasks?: SessionTask[] } | null)?.tasks ?? []).slice().sort((a, b) => a.seq - b.seq)
  return {
    ok: true,
    tool: 'kortix_task_list',
    action: 'list',
    card: {
      title: `${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'}`,
      status: 'done',
      rows: tasks.map(taskRow),
    },
    data: { tasks },
  }
}

export async function executeCloudTaskGet(
  ctx: CloudTeamContext | null,
  params: Record<string, unknown>,
  opts: { signal?: AbortSignal } = {},
): Promise<CloudBridgeToolResult> {
  const seq = typeof params.seq === 'number' ? params.seq : Number(params.seq)
  if (!Number.isInteger(seq) || seq < 1) {
    return fail('kortix_task_get', 'get', 'Invalid task number', { kind: 'invalid', message: '`seq` must be a positive integer.' })
  }
  const listed = await executeCloudTaskList(ctx, opts)
  if (!listed.ok) return { ...listed, tool: 'kortix_task_get', action: 'get' }
  const tasks = (listed.data as { tasks: SessionTask[] }).tasks
  const task = tasks.find((t) => t.seq === seq)
  if (!task) return fail('kortix_task_get', 'get', `Task #${seq} not found`, { kind: 'not_found', message: `No task #${seq} exists.` })
  return {
    ok: true,
    tool: 'kortix_task_get',
    action: 'get',
    card: { title: `Task #${task.seq}: ${task.subject}`, ...(task.description ? { subtitle: task.description } : {}), status: 'done', rows: [taskRow(task)] },
    data: task,
  }
}

export async function executeCloudTaskUpdate(
  ctx: CloudTeamContext | null,
  params: Record<string, unknown>,
  opts: { signal?: AbortSignal; idempotencyKey?: string } = {},
): Promise<CloudBridgeToolResult> {
  const lead = teamLeadId(ctx)
  const seq = typeof params.seq === 'number' ? params.seq : Number(params.seq)
  const action = params.claim === true ? 'claim' : typeof params.status === 'string' ? params.status : 'update'
  if (!ctx || !lead) return fail('kortix_task_update', action, 'Task unchanged', { kind: 'failed', message: 'Control plane unavailable.' })
  if (!Number.isInteger(seq) || seq < 1) {
    return fail('kortix_task_update', action, 'Task unchanged', { kind: 'invalid', message: '`seq` must be a positive integer.' })
  }
  const body: SessionTaskUpdateBody & { summary?: string | null } = {
    ...(params.claim === true ? { claim: true } : {}),
    ...(typeof params.status === 'string' ? { status: params.status as SessionTaskStatus } : {}),
    ...(params.owner === null ? { owner: null } : typeof params.owner === 'string' && params.owner.trim() ? { owner: params.owner.trim().replace(/^@/, '') } : {}),
    ...(typeof params.subject === 'string' && params.subject.trim() ? { subject: params.subject.trim() } : {}),
    ...(typeof params.description === 'string' ? { description: params.description } : {}),
    ...(typeof params.summary === 'string' ? { summary: params.summary } : {}),
    ...(Array.isArray(params.add_blocked_by)
      ? { add_blocked_by: params.add_blocked_by.filter((n): n is number => Number.isInteger(n)) }
      : {}),
  }
  if (Object.keys(body).length === 0) {
    return fail('kortix_task_update', action, `Task #${seq} unchanged`, { kind: 'invalid', message: 'No task fields provided to update.' })
  }

  const ans = await callPlaneApi(ctx, 'PATCH', sessionPath(ctx.projectId, lead, `/tasks/${seq}`), body, opts)
  if (ans.status === 409) {
    const code = (ans.body as { code?: string } | null)?.code
    const message =
      code === SESSION_TASK_TAKEN_CODE
        ? `Task #${seq} is already taken.`
        : code === SESSION_TASK_BLOCKED_CODE
          ? `Task #${seq} is blocked by incomplete dependencies.`
          : apiErrorMessage(ans.status, ans.body, `Task #${seq} conflict`)
    return { ...fail('kortix_task_update', action, `Task #${seq} conflict`, { kind: 'invalid', message }), data: ans.body }
  }
  if (ans.status !== 200) {
    return fail('kortix_task_update', action, `Task #${seq} unchanged`, {
      kind: errorKind(ans.status),
      message: apiErrorMessage(ans.status, ans.body, `Failed updating task #${seq}`),
    })
  }
  const task = ans.body as SessionTask
  return {
    ok: true,
    tool: 'kortix_task_update',
    action,
    card: { title: `Updated task #${task.seq}: ${task.subject}`, status: 'done', rows: [taskRow(task)] },
    data: task,
  }
}

/** Build the harness-agnostic ADR-9 cloud multi-sandbox & team bridge toolset. */
export function createCloudTeamBridgeTools(options: CloudTeamBridgeOptions = {}): CloudBridgeToolDefinition[] {
  const ctx = resolveCloudTeamContext(options)
  return [
    {
      name: 'kortix_agent',
      description:
        'Spawn or resume a child agent session in an isolated cloud sandbox (`session: "separate"`, default) or delegate locally (`session: "same"`). Supports `team: true` for cloud Agent Teams and cross-harness `harness` selection.',
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'Short 3-5 word title for the subagent session.' },
          prompt: { type: 'string', description: 'Complete instructions for the subagent.' },
          subagent_type: { type: 'string', description: 'Named project agent type (mutually exclusive with `agent`).' },
          agent: {
            type: 'object',
            description: 'Inline ephemeral agent spec defined here instead of a named `subagent_type` (mutually exclusive with `subagent_type`).',
            properties: {
              instructions: {
                type: 'string',
                description: `System prompt for this ephemeral agent (1-${MAX_INLINE_INSTRUCTIONS_CHARS} chars).`,
              },
              description: { type: 'string', description: 'Short description of this ephemeral agent.' },
              model: { type: 'string', description: 'Optional provider/model ref; defaults to parent model.' },
              tools: {
                type: 'array',
                items: { type: 'string' },
                description: 'Workspace tool names this ephemeral agent may use (must be held by the parent).',
              },
              connectors: {
                type: 'array',
                items: { type: 'string' },
                description: 'Platform coordinator only: connector slugs beyond your own access (requires user approval).',
              },
              secrets: {
                type: 'array',
                items: { type: 'string' },
                description: 'Platform coordinator only: project secret names beyond your own access (requires user approval).',
              },
            },
            required: ['instructions'],
          },
          name: { type: 'string', description: 'Unique handle for messaging and team coordination.' },
          team: { type: 'boolean', description: 'true starts a background teammate sharing this team task DAG.' },
          session: { type: 'string', enum: ['separate', 'same'], description: 'Cloud isolated sandbox ("separate") or same-sandbox delegation ("same").' },
          harness: { type: 'string', enum: ['pi', 'pi-minimal', 'claude-code', 'codex', 'deepseek-harness', 'hermes'], description: 'Optional target harness for cross-harness delegation.' },
          model: { type: 'string', description: 'Optional model override (`provider/model`).' },
          run_in_background: { type: 'boolean', description: 'Run asynchronously and report completion back as a message.' },
          fork: { type: 'boolean', description: 'Fork from the current session history.' },
          task_id: { type: 'string', description: 'Existing child session_id to resume.' },
          wait_ms: { type: 'number', description: 'Optional foreground wait ceiling in ms.' },
        },
        required: ['prompt'],
      },
      sideEffecting: true,
      execute: (args, execOpts) => executeCloudAgent(ctx, args, { ...execOpts, onSameSessionDelegate: options.onSameSessionDelegate }),
    },
    {
      name: 'kortix_task_stop',
      description: 'Stop a running cloud child session by `task_id` or `name`.',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Child session id to stop.' },
          name: { type: 'string', description: 'Child agent handle to stop.' },
        },
      },
      sideEffecting: true,
      execute: (args, execOpts) => executeCloudTaskStop(ctx, args, execOpts),
    },
    {
      name: 'kortix_send_message',
      description: 'Send a peer message or shutdown request/response to another Kortix session (subagent, teammate, parent, or workspace session).',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Recipient handle, "parent", or session id.' },
          message: { type: 'string', description: 'Plain text message body.' },
          summary: { type: 'string', description: 'Short one-line preview.' },
          notify_when_idle: { type: 'boolean', description: 'Receive notice when recipient finishes its turn.' },
          type: { type: 'string', enum: ['message', 'shutdown_request', 'shutdown_response'] },
          approve: { type: 'boolean', description: 'For shutdown_response only.' },
          project_id: { type: 'string', description: 'Optional target project id.' },
        },
        required: ['to', 'message'],
      },
      sideEffecting: true,
      execute: (args, execOpts) => executeCloudSendMessage(ctx, args, execOpts),
    },
    {
      name: 'kortix_list_agents',
      description: 'List reachable Kortix child sessions, teammates, parent, and workspace sessions.',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['mine', 'project'] },
          project_id: { type: 'string' },
        },
      },
      sideEffecting: false,
      execute: (args, execOpts) => executeCloudListAgents(ctx, args, execOpts),
    },
    {
      name: 'kortix_task_create',
      description: 'Create a shared task in the team task DAG.',
      parameters: {
        type: 'object',
        properties: {
          subject: { type: 'string', description: 'Short imperative title.' },
          description: { type: 'string', description: 'Acceptance criteria and details.' },
          blocked_by: { type: 'array', items: { type: 'integer' } },
          owner: { type: 'string', description: 'Optional teammate handle.' },
        },
        required: ['subject'],
      },
      sideEffecting: true,
      execute: (args, execOpts) => executeCloudTaskCreate(ctx, args, execOpts),
    },
    {
      name: 'kortix_task_list',
      description: 'List all tasks in the team shared task DAG.',
      parameters: { type: 'object', properties: {} },
      sideEffecting: false,
      execute: (_args, execOpts) => executeCloudTaskList(ctx, execOpts),
    },
    {
      name: 'kortix_task_get',
      description: 'Read a single team task by `seq` number.',
      parameters: {
        type: 'object',
        properties: { seq: { type: 'integer', minimum: 1 } },
        required: ['seq'],
      },
      sideEffecting: false,
      execute: (args, execOpts) => executeCloudTaskGet(ctx, args, execOpts),
    },
    {
      name: 'kortix_task_update',
      description: 'Claim (`claim: true`), update status, assign owner, add a summary, or add dependencies to a team task.',
      parameters: {
        type: 'object',
        properties: {
          seq: { type: 'integer', minimum: 1 },
          claim: { type: 'boolean' },
          status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'failed'] },
          owner: { type: ['string', 'null'] },
          subject: { type: 'string' },
          description: { type: 'string' },
          summary: { type: 'string', description: 'Optional short completion, progress, or failure summary.' },
          add_blocked_by: { type: 'array', items: { type: 'integer' } },
        },
        required: ['seq'],
      },
      sideEffecting: true,
      execute: (args, execOpts) => executeCloudTaskUpdate(ctx, args, execOpts),
    },
  ]
}
