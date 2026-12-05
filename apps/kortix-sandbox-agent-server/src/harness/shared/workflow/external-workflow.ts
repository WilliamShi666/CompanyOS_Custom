import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { WorkflowRunMetadata } from '@kortix/api-contract/kortix-tool-card'
import { WorkflowControlBodySchema } from '@kortix/api-contract/multi-agent'
import { SUBAGENT_NOTIFY_PARENT_KEY, type CompiledAgentSet } from '@kortix/api-contract/runtime-relay'
import { toV1, type SessionLog, type SessionLogPage } from '@kortix/api-contract/session-log'
import type { RuntimeQuestion, RuntimeQuestionRequest } from '@kortix/api-contract/transcript'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { kortixApiFetch, withWorkspaceRouteFallback } from '@/lib/kortix-api/workspace-routes'
import { logger } from '@/lib/log/logger'
import { compiledAgentConfigFromEnv } from '@/services/config-provider/compiled-agent-config'
import { KORTIX_TOOLS, PLATFORM_TOOLS } from '@/services/tools/host'
import {
  AGENT_INSTRUCTIONS_CONTEXT_KEY,
  DEFAULT_MAX_CLOUD_AGENT_DEPTH,
  DEFAULT_MAX_LIVE_CLOUD_AGENTS,
  PARENT_MODEL_CONTEXT_KEY,
  resolveCloudTeamContext,
  SUBAGENT_DEPTH_KEY,
  SUBAGENT_TOOLS_KEY,
  type CloudTeamBridgeOptions,
  type CloudTeamContext,
} from '../cloud-team-bridge'
import type { ExternalAskBroker } from '../external-asks'
import { externalPromptOrigin } from '../external-turn-guards'
import { WORKSPACE_CORE_TOOLS } from '../mcp-bridge'
import { relayQuestion, type RelayedAsk } from '../turn-relay'
import { BUNDLED_WORKFLOWS } from './bundled-workflows'
import {
  describeWorkflow,
  detectWorkflowPromptOrigin,
  executeWorkflow,
  isWorkflowRunner,
  modeOfWorkflow,
  WORKFLOW_SUBAGENT_PROMPT,
  WorkflowRuns,
  type WorkflowHost,
  type WorkflowLimits,
  type WorkflowParams,
  type WorkflowPromptOrigin,
  type WorkflowRunnerReport,
  type WorkflowScriptSandboxFactory,
  type WorkflowSpawnInput,
  type WorkflowSpawnResult,
  type WorkflowSubagentType,
  type WorkflowUpdate,
} from './engine'
import { listCheckout } from './workflow-store'

const DEFAULT_WORKFLOW_MAX_AGENTS = 50
const DEFAULT_WORKFLOW_MAX_CONCURRENT = 8
const WAIT_CEILING_MS = 30 * 60_000
const POLL_INTERVAL_MS = 2_000
const STALL_CHECK_MS = 60_000
const PROGRESS_MESSAGES = 3
const READ_BACK_MESSAGES = 20
const TOOL_DETAILS_MESSAGES = 40
const REPORT_MAX_CHARS = 16_000
const INITIAL_CONTEXT_MAX_CHARS = 8_192
const RUNTIME_CONTEXT_STRING_MAX = 4_096
const RUNTIME_CONTEXT_MAX_BYTES = 16 * 1024
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/
const CLOUD_UNMAPPABLE_AGENTS = new Set(['general', 'explore', 'inline'])

export type WorkflowRunView = WorkflowRunMetadata

export type ExternalRelayQuestionFn = (
  request: RuntimeQuestionRequest,
  ask: { parkable: boolean },
) => Promise<RelayedAsk | null | void>

export interface ExternalWorkflowExecuteContext {
  toolCallId?: string
  turnMessageId?: string
  onUpdate?: (update: WorkflowUpdate) => void
}

export interface ExternalWorkflowExecuteResult {
  text: string
  details?: Record<string, unknown>
  isError?: boolean
}

export type ExternalWorkflowControlResult =
  | { ok: true; run: WorkflowRunView | null; paused: boolean }
  | { ok: false; status: number; error: string; code?: string; runnerSessionId?: string; body?: Record<string, unknown> }

export interface ExternalWorkflowSavedCommand {
  name: string
  description: string
  source: 'workflow'
}

export interface ExternalWorkflowControllerOptions {
  sessionId?: string
  directory?: string
  stateDir?: string
  env?: Record<string, string | undefined>
  compiledConfig?: Partial<CompiledAgentSet> | null
  getCompiledConfig?: () => Partial<CompiledAgentSet> | null
  getAgentName?: () => string | undefined
  getAllowedTools?: () => readonly string[] | undefined
  getToolNames?: () => string[]
  cloudTeam?: CloudTeamBridgeOptions | false
  asks?: ExternalAskBroker | null
  relayQuestion?: ExternalRelayQuestionFn | null
  onAskStateChanged?: (() => void) | null
  onUpdate?: (run: WorkflowRunMetadata) => void
  maxAgents?: number
  maxConcurrent?: number
  maxLive?: number
  maxDepth?: number
  getTurnOrigin?: () => WorkflowPromptOrigin
  getTurnPrompt?: () => string
  getTurnId?: () => string | null
  isFirstTurnPrompt?: () => boolean
  onTurnFailure?: (failure: { name: string; message: string } | null) => void
  scriptSandbox?: WorkflowScriptSandboxFactory
  spawnSession?: (input: WorkflowSpawnInput) => Promise<WorkflowSpawnResult>
  /** Optional poll interval override (ms) for cloud child settlement checks. */
  pollIntervalMs?: number
}

export interface ExternalWorkflowController {
  readonly runs: WorkflowRuns
  execute(
    params: Record<string, unknown>,
    signal?: AbortSignal,
    context?: ExternalWorkflowExecuteContext,
  ): Promise<ExternalWorkflowExecuteResult>
  listRuns(): WorkflowRunView[]
  refresh(): Promise<void>
  controlRun(runId: string, body: Record<string, unknown>): Promise<ExternalWorkflowControlResult>
  savedCommands(): Promise<ExternalWorkflowSavedCommand[]>
  toolDescription(): string
  turnStarted(prompt: string): { name: string; message: string } | null
  attachAskBroker(
    asks: ExternalAskBroker | null,
    relayQuestionFn?: ExternalRelayQuestionFn | null,
    onAskStateChanged?: (() => void) | null,
  ): void
  dispose(): void
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : fallback
}

function parseJsonObject(raw: string | undefined): Record<string, unknown> {
  if (!raw?.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function parseCompiledFromEnv(env: Record<string, string | undefined>): Partial<CompiledAgentSet> | null {
  const raw = compiledAgentConfigFromEnv(env as NodeJS.ProcessEnv)
  if (!raw?.trim()) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Partial<CompiledAgentSet>) : null
  } catch {
    return null
  }
}

function apiOrigin(apiUrl: string): string {
  const trimmed = apiUrl.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/v1') ? trimmed.slice(0, -'/v1'.length) : trimmed
}

function splitModel(ref: string | undefined): { providerID: string; modelID: string } {
  if (!ref) return { providerID: 'kortix', modelID: 'default' }
  const slash = ref.indexOf('/')
  return slash < 0 ? { providerID: 'kortix', modelID: ref } : { providerID: ref.slice(0, slash), modelID: ref.slice(slash + 1) }
}

function durationText(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (err && typeof err === 'object') {
    const record = err as Record<string, unknown>
    const data = record.data as Record<string, unknown> | undefined
    const message = data?.message ?? record.message ?? record.name
    if (typeof message === 'string') return message
    return JSON.stringify(err).slice(0, 300)
  }
  return String(err)
}

function childToolAllowlist(own: readonly string[] | undefined, requested: string[] | undefined): string[] | undefined {
  if (!own) return requested
  if (!requested) return [...own]
  return requested.filter((name) => own.includes(name))
}

interface HttpClient {
  fetchImpl: typeof fetch
  origin: string
  headers: Record<string, string>
  projectId: string
}

interface SessionRow {
  session_id?: string
  name?: string | null
  status?: string
  parent_session_id?: string | null
  metadata?: Record<string, unknown> | null
  working?: { state?: string; since?: string | null; pending_delivery?: boolean }
}

function makeHttp(ctx: CloudTeamContext): HttpClient {
  return {
    fetchImpl: withWorkspaceRouteFallback(ctx.fetchImpl ?? kortixApiFetch),
    origin: apiOrigin(ctx.apiUrl),
    headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' },
    projectId: ctx.projectId,
  }
}

function sessionUrl(http: HttpClient, childId: string, suffix = ''): string {
  return `${http.origin}/v1/workspaces/${encodeURIComponent(http.projectId)}/sessions/${encodeURIComponent(childId)}${suffix}`
}

async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

type LogMessage = SessionLogPage['messages'][number]
type LogTail = { ok: true; messages: LogMessage[] } | { ok: false; status: number }

async function readLogTail(http: HttpClient, childId: string, limit: number): Promise<LogTail> {
  const res = await http.fetchImpl(sessionUrl(http, childId, `/log?limit=${limit}`), { headers: http.headers })
  if (res.status === 404) {
    const body = (await res.json().catch(() => null)) as { code?: unknown } | null
    return body?.code === 'session_log_missing' ? { ok: true, messages: [] } : { ok: false, status: 404 }
  }
  if (res.status !== 200) return { ok: false, status: res.status }
  const page = (await res.json().catch(() => null)) as SessionLogPage | null
  return { ok: true, messages: Array.isArray(page?.messages) ? page.messages : [] }
}

function reportText(message: LogMessage): string {
  const blocks = message.blocks.flatMap((b) => (b.type === 'text' && !b.synthetic && b.text ? [b] : []))
  const text = blocks.map((b) => b.text).join('\n').trim()
  if (!text) return ''
  const stored = blocks.reduce((n, b) => n + (b.ref !== undefined ? (b.bytes ?? 0) : 0), 0)
  if (stored > 0) return `${text.slice(0, REPORT_MAX_CHARS)}…[truncated: ${Math.min(text.length, REPORT_MAX_CHARS)} chars of a stored text of ${stored} bytes]`
  return text.length <= REPORT_MAX_CHARS ? text : `${text.slice(0, REPORT_MAX_CHARS)}…[truncated: ${REPORT_MAX_CHARS} of ${text.length} chars]`
}

async function readFinalText(http: HttpClient, childId: string): Promise<{ text: string; error?: string; aborted?: true }> {
  const pointer = `The subagent ran as the Kortix child session ${childId}; its transcript is that session.`
  let tail: LogTail
  try {
    tail = await readLogTail(http, childId, READ_BACK_MESSAGES)
  } catch (err) {
    logger.warn('[external-workflow] child read-back failed', { childId, err: errorText(err) })
    return { text: `${pointer} Its final report could not be read back: ${errorText(err)}.` }
  }
  if (!tail.ok) return { text: `${pointer} Its final report could not be read back: the API answered ${tail.status}.` }
  const messages = tail.messages.filter((m) => m.kind === 'turn' && (m.role === 'user' || m.role === 'assistant'))
  const turn = messages.slice(messages.findLastIndex((m) => m.role === 'user') + 1)
  const assistants = turn.filter((m) => m.role === 'assistant')
  const last = assistants.at(-1)
  if (last && (last.status === 'aborted' || last.finish === 'aborted')) return { text: '', aborted: true }
  if (last?.error) return { text: '', error: `the subagent's last turn failed: ${last.error.message || last.error.code}` }
  const report = [...assistants].reverse().map(reportText).find((text) => text !== '')
  if (report) return { text: report }
  return { text: `${pointer} It finished without a text report.` }
}

async function readLastTurnEnd(http: HttpClient, childId: string): Promise<WorkflowRunnerReport['lastEnd']> {
  try {
    const res = await http.fetchImpl(sessionUrl(http, childId, '/turn'), { headers: http.headers })
    if (res.status !== 200) return undefined
    const body = (await res.json().catch(() => null)) as {
      last_ended?: { end_reason?: string | null; error?: { name?: string | null; message?: string | null } }
    } | null
    const reason = body?.last_ended?.end_reason
    if (!reason) return undefined
    const error = body?.last_ended?.error?.message
    const name = body?.last_ended?.error?.name
    return { reason, ...(error ? { error } : {}), ...(name ? { name } : {}) }
  } catch {
    return undefined
  }
}

async function stoppedByPerson(http: HttpClient, childId: string): Promise<boolean> {
  return (await readLastTurnEnd(http, childId))?.name === 'UserStop'
}

async function stopChildSession(http: HttpClient, childId: string): Promise<void> {
  try {
    await http.fetchImpl(sessionUrl(http, childId, '/stop'), { method: 'POST', headers: http.headers, body: '{}' })
  } catch (err) {
    logger.warn('[external-workflow] child stop failed', { childId, err: errorText(err) })
  }
}

async function progressProbe(http: HttpClient, childId: string): Promise<{ signature: string; tool: { id: string; startedAt?: number } | null } | null> {
  try {
    const tail = await readLogTail(http, childId, PROGRESS_MESSAGES)
    if (!tail.ok) return null
    const calls = (m: LogMessage | undefined) => (m?.blocks ?? []).flatMap((b) => (b.type === 'tool_call' ? [b] : []))
    const written = (m: LogMessage) => m.blocks.reduce((n, b) => n + (b.type === 'text' || b.type === 'reasoning' ? (b.text?.length ?? 0) : 0), 0)
    const running = calls(tail.messages.at(-1)).find((call) => call.status === 'running' || call.status === 'pending')
    const startedAt = running?.started_at ? Date.parse(running.started_at) : NaN
    return {
      signature: JSON.stringify(tail.messages.map((m) => [m.message_id, m.status, m.blocks.length, written(m), calls(m).map((c) => c.status)])),
      tool: running ? { id: running.call_id ?? running.id, ...(Number.isFinite(startedAt) ? { startedAt } : {}) } : null,
    }
  } catch {
    return null
  }
}

async function waitForIdle(
  http: HttpClient,
  childId: string,
  baseline: string | null,
  signal: AbortSignal | undefined,
  waitCeilingMs: number,
  pollIntervalMs: number,
  watch: { stallMs?: number; toolTimeoutMs?: number; onQuiet?: (since: number) => void },
): Promise<{ status: 'completed' | 'error' | 'aborted' | 'timeout' | 'stalled'; error?: string }> {
  const deadline = Date.now() + waitCeilingMs
  let everWorked = false
  const stallMs = watch.stallMs
  const toolTimeoutMs = watch.toolTimeoutMs && watch.toolTimeoutMs > 0 ? watch.toolTimeoutMs : undefined
  const stall =
    stallMs && stallMs > 0
      ? { lastProgress: Date.now(), lastOutput: Date.now(), lastCheck: Date.now(), signature: undefined as string | undefined, toolSeen: new Map<string, number>() }
      : null
  const checkEvery = stallMs ? Math.min(STALL_CHECK_MS, stallMs, toolTimeoutMs ?? Infinity) : Infinity

  for (;;) {
    if (signal?.aborted) return { status: 'aborted' }
    if (Date.now() > deadline) return { status: 'timeout', error: `child session did not settle within ${Math.round(waitCeilingMs / 60_000)} min` }

    let res: Response
    try {
      res = await http.fetchImpl(sessionUrl(http, childId), { headers: http.headers })
    } catch (err) {
      logger.warn('[external-workflow] child poll failed, retrying', { childId, err: errorText(err) })
      await delay(pollIntervalMs, signal)
      continue
    }

    if (res.status === 200) {
      const row = (await res.json().catch(() => null)) as SessionRow | null
      if (row) {
        if (row.status === 'failed') return { status: 'error', error: 'child session failed' }
        if (row.status === 'stopped') return { status: 'aborted' }
        const working = row.working
        if (working?.state === 'working' || working?.pending_delivery) everWorked = true
        const idle = working?.state === 'idle' && !working.pending_delivery
        const newTurnEnded = idle && !!working?.since && working.since !== baseline
        if ((idle && (everWorked || newTurnEnded)) || row.status === 'completed') return { status: 'completed' }
      }
    } else if (res.status === 404) {
      return { status: 'error', error: 'child session disappeared' }
    }

    if (stall && stallMs && Date.now() - stall.lastCheck >= checkEvery) {
      stall.lastCheck = Date.now()
      const probe = await progressProbe(http, childId)
      if (probe) {
        if (stall.signature !== undefined && probe.signature !== stall.signature) stall.lastOutput = stall.lastProgress = Date.now()
        stall.signature = probe.signature
        if (probe.tool) {
          if (!stall.toolSeen.has(probe.tool.id)) stall.toolSeen.set(probe.tool.id, Date.now())
          const age = Date.now() - (probe.tool.startedAt ?? stall.toolSeen.get(probe.tool.id)!)
          if (toolTimeoutMs && age > toolTimeoutMs) {
            return { status: 'stalled', error: `agent stalled: one tool call ran longer than ${durationText(toolTimeoutMs)} (toolTimeoutMs)` }
          }
          stall.lastProgress = Date.now()
        }
        watch.onQuiet?.(stall.lastOutput)
      }
      if (Date.now() - stall.lastProgress > stallMs) {
        return { status: 'stalled', error: `agent stalled: no new output for ${Math.round(stallMs / 60_000)} min` }
      }
    }
    await delay(pollIntervalMs, signal)
  }
}

async function settleAndRead(
  http: HttpClient,
  childId: string,
  baseline: string | null,
  input: WorkflowSpawnInput,
  model: { providerID: string; modelID: string },
  pollIntervalMs: number,
): Promise<WorkflowSpawnResult> {
  const signal = input.signal
  const settled = await waitForIdle(http, childId, baseline, signal, input.waitMs ?? WAIT_CEILING_MS, pollIntervalMs, {
    ...(input.stallMs ? { stallMs: input.stallMs } : {}),
    ...(input.toolTimeoutMs ? { toolTimeoutMs: input.toolTimeoutMs } : {}),
    ...(input.onQuiet ? { onQuiet: input.onQuiet } : {}),
  })
  if (settled.status === 'stalled') {
    await stopChildSession(http, childId)
    return { sessionId: childId, status: 'error', text: '', error: settled.error, model, stalled: true }
  }
  if (settled.status === 'aborted') {
    if (signal?.aborted) {
      await stopChildSession(http, childId)
      return { sessionId: childId, status: 'aborted', text: '', model }
    }
    return { sessionId: childId, status: 'aborted', text: '', model, ...((await stoppedByPerson(http, childId)) ? { stoppedBy: 'person' as const } : {}) }
  }
  if (settled.status === 'timeout') {
    await stopChildSession(http, childId)
    return { sessionId: childId, status: 'error', text: '', error: `${settled.error}; the child session was stopped`, model }
  }
  if (settled.status === 'error') return { sessionId: childId, status: 'error', text: '', error: settled.error, model }
  const report = await readFinalText(http, childId)
  if (report.aborted) {
    return { sessionId: childId, status: 'aborted', text: '', model, ...((await stoppedByPerson(http, childId)) ? { stoppedBy: 'person' as const } : {}) }
  }
  if (report.error) return { sessionId: childId, status: 'error', text: '', error: report.error, model }
  return { sessionId: childId, status: 'completed', text: report.text, model }
}

async function spawnCloudWorkflowSession(ctx: CloudTeamContext, input: WorkflowSpawnInput, pollIntervalMs: number): Promise<WorkflowSpawnResult> {
  const model = splitModel(input.model)
  const http = makeHttp(ctx)

  if (input.sessionId) {
    const childId = input.sessionId
    const res = await http.fetchImpl(sessionUrl(http, childId), { headers: http.headers })
    if (res.status !== 200) throw new Error(`task_id ${childId} could not be read: the API answered ${res.status}`)
    const row = (await res.json().catch(() => null)) as SessionRow | null
    if (!row || (ctx.sessionId && row.parent_session_id && row.parent_session_id !== ctx.sessionId)) {
      throw new Error(`task_id ${childId} is not a subagent session of this session`)
    }
    if (row.working?.state === 'working') throw new Error(`task_id ${childId} is already running`)
    const baseline = row.working?.since ?? null
    const background = row.metadata?.[SUBAGENT_NOTIFY_PARENT_KEY] === true

    ctx.live.count += 1
    try {
      const sent = await http.fetchImpl(sessionUrl(http, childId, '/prompts'), {
        method: 'POST',
        headers: http.headers,
        body: JSON.stringify({
          client_message_id: randomUUID(),
          parts: [{ type: 'text', text: input.prompt }],
          client_sent_at_ms: Date.now(),
        }),
      })
      if (sent.status !== 200 && sent.status !== 202) {
        const body = (await sent.text().catch(() => '')).slice(0, 500)
        return { sessionId: childId, status: 'error', text: '', error: `follow-up prompt answered ${sent.status}: ${body}`, model }
      }
      input.onSession?.({ sessionId: childId, model })
      if (background) return { sessionId: childId, status: 'started', text: '', model }
      return await settleAndRead(http, childId, baseline, input, model, pollIntervalMs)
    } finally {
      ctx.live.count -= 1
    }
  }

  if (ctx.depth >= ctx.maxDepth) {
    throw new Error(`Separate subagent sessions nest at most ${ctx.maxDepth} levels and this session is level ${ctx.depth}.`)
  }
  if (ctx.live.count >= ctx.maxLive) {
    throw new Error(`At most ${ctx.maxLive} separate subagent sessions run at once for one session, and ${ctx.live.count} are running.`)
  }

  const named = input.agent && !CLOUD_UNMAPPABLE_AGENTS.has(input.agent) ? input.agent : undefined
  const liveParentRaw = ctx.getAgentName?.() ?? ctx.parentAgent
  const liveParentAgent = liveParentRaw && liveParentRaw.trim() && liveParentRaw.trim() !== 'default' ? liveParentRaw.trim() : undefined
  const liveParentModel = ctx.getParentModel?.()?.trim() || ctx.parentModel?.trim() || undefined
  const liveAllowedTools = ctx.getAllowedTools?.() ?? ctx.toolAllowlist
  const agentName = named ?? liveParentAgent
  const spec = named ? '' : input.systemPrompt.trim()
  const ownPrompt = input.ownPrompt === true || ctx.coordinator === true ? spec : ''
  const note = ownPrompt ? '' : spec
  if (ownPrompt.length > RUNTIME_CONTEXT_STRING_MAX) {
    throw new Error(`Inline agent instructions are ${ownPrompt.length} characters; a separate subagent session takes at most ${RUNTIME_CONTEXT_STRING_MAX}.`)
  }

  const tools = childToolAllowlist(liveAllowedTools, input.tools)
  const invalid = (tools ?? []).filter((name) => !TOOL_NAME.test(name))
  if (invalid.length > 0) throw new Error(`Invalid tool names for a separate subagent session: ${invalid.join(', ')}.`)
  const toolsValue = tools?.join(',')
  if (toolsValue && toolsValue.length > RUNTIME_CONTEXT_STRING_MAX) {
    throw new Error(`The tool list for a separate subagent session is longer than ${RUNTIME_CONTEXT_STRING_MAX} characters.`)
  }
  if (note.length > INITIAL_CONTEXT_MAX_CHARS) {
    throw new Error(`Subagent instructions are ${note.length} characters; a separate subagent session takes at most ${INITIAL_CONTEXT_MAX_CHARS}.`)
  }

  const runtimeContext: Record<string, string | number | boolean> = {
    ...input.runtimeContext,
    [SUBAGENT_DEPTH_KEY]: ctx.depth + 1,
    ...(tools ? { [SUBAGENT_TOOLS_KEY]: toolsValue ?? '' } : {}),
    ...(ownPrompt ? { [AGENT_INSTRUCTIONS_CONTEXT_KEY]: ownPrompt } : {}),
    ...(!input.model && liveParentModel ? { [PARENT_MODEL_CONTEXT_KEY]: liveParentModel } : {}),
  }
  const bytes = new TextEncoder().encode(JSON.stringify(runtimeContext)).byteLength
  if (bytes > RUNTIME_CONTEXT_MAX_BYTES) {
    throw new Error(`The context of a separate subagent session is ${bytes} bytes; the API takes at most ${RUNTIME_CONTEXT_MAX_BYTES}.`)
  }
  const metadata: Record<string, unknown> = {
    ...(input.background ? { [SUBAGENT_NOTIFY_PARENT_KEY]: true } : {}),
  }

  const createBody: Record<string, unknown> = {
    initial_prompt: input.prompt,
    name: input.title,
    ...(agentName ? { agent_name: agentName } : {}),
    ...(ctx.currentHarness ? { harness: ctx.currentHarness } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(note ? { initial_context: note } : {}),
    ...(Object.keys(metadata).length ? { metadata } : {}),
    runtime_context: runtimeContext,
  }

  ctx.live.count += 1
  try {
    let created: Response
    try {
      created = await http.fetchImpl(`${http.origin}/v1/workspaces/${encodeURIComponent(ctx.projectId)}/sessions`, {
        method: 'POST',
        headers: http.headers,
        body: JSON.stringify(createBody),
      })
    } catch (err) {
      return { sessionId: '', status: 'error', text: '', error: `child session create failed: ${errorText(err)}`, model }
    }
    if (created.status !== 201 && created.status !== 202) {
      const body = (await created.text().catch(() => '')).slice(0, 500)
      return { sessionId: '', status: 'error', text: '', error: `child session create answered ${created.status}: ${body}`, model }
    }
    const createdJson = (await created.json().catch(() => null)) as { session_id?: string; sessionId?: string } | null
    const childId = createdJson?.session_id ?? createdJson?.sessionId ?? ''
    if (!childId) {
      return { sessionId: '', status: 'error', text: '', error: 'child session create returned no session_id', model }
    }
    input.onSession?.({ sessionId: childId, model })
    if (input.background) return { sessionId: childId, status: 'started', text: '', model }
    return await settleAndRead(http, childId, null, input, model, pollIntervalMs)
  } finally {
    ctx.live.count -= 1
  }
}

async function readCloudRunnerReport(ctx: CloudTeamContext, childId: string): Promise<WorkflowRunnerReport> {
  const http = makeHttp(ctx)
  try {
    const res = await http.fetchImpl(sessionUrl(http, childId), { headers: http.headers })
    const row = res.status === 200 ? ((await res.json().catch(() => null)) as SessionRow | null) : null
    if (!row || (ctx.sessionId && row.parent_session_id && row.parent_session_id !== ctx.sessionId)) return { state: 'missing', text: '' }
    if (row.status === 'failed') return { state: 'failed', text: '' }
    if (row.status === 'provisioning' || (row.status === 'running' && (row.working?.state === 'working' || row.working?.pending_delivery === true))) {
      return { state: 'working', text: '' }
    }
    const [report, lastEnd] = await Promise.all([readFinalText(http, childId), readLastTurnEnd(http, childId)])
    return { state: row.status === 'stopped' ? 'stopped' : 'settled', text: report.error ? '' : report.text, ...(lastEnd ? { lastEnd } : {}) }
  } catch (err) {
    logger.warn('[external-workflow] runner report read failed', { childId, err: errorText(err) })
    return { state: 'missing', text: '' }
  }
}

async function readCloudRunnerToolDetails(ctx: CloudTeamContext, childId: string): Promise<Array<Record<string, unknown>> | null> {
  const http = makeHttp(ctx)
  try {
    const row = await http.fetchImpl(sessionUrl(http, childId), { headers: http.headers })
    const session = row.status === 200 ? ((await row.json().catch(() => null)) as SessionRow | null) : null
    if (!session || (ctx.sessionId && session.parent_session_id && session.parent_session_id !== ctx.sessionId)) return null
    const res = await http.fetchImpl(sessionUrl(http, childId, `/log?limit=${TOOL_DETAILS_MESSAGES}`), { headers: http.headers })
    if (res.status !== 200) return null
    const page = (await res.json().catch(() => null)) as SessionLogPage | null
    if (!page || !Array.isArray(page.messages)) return null
    const thread = page.threads?.find((t) => t.thread_id === page.thread_id) ?? { thread_id: page.thread_id ?? childId, parent_thread_id: null }
    const v1 = toV1({ ...page.session, session_id: childId, threads: [{ ...thread, messages: page.messages }] } as unknown as SessionLog)
    const details: Array<Record<string, unknown>> = []
    for (const entry of v1.rows) {
      for (const part of Array.isArray(entry.parts) ? entry.parts : []) {
        const call = part as { type?: unknown; tool?: unknown; state?: { status?: unknown; metadata?: unknown } } | null
        if (call?.type !== 'tool' || typeof call.tool !== 'string') continue
        const toolName = call.tool.replace(/^oc-/, '').replace(/^mcp__[^_]+__/, '')
        if (toolName !== 'kortix_workflow' && toolName !== 'workflow') continue
        const metadata = call.state?.metadata
        if ((call.state?.status === 'completed' || call.state?.status === 'error') && metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
          details.push(metadata as Record<string, unknown>)
        }
      }
    }
    return details
  } catch (err) {
    logger.warn('[external-workflow] runner tool details read failed', { childId, err: errorText(err) })
    return null
  }
}

function subagentAllowedByCompiled(compiled: Partial<CompiledAgentSet> | null, currentAgent: string | undefined, targetName: string): boolean {
  const current = currentAgent ? compiled?.agent?.[currentAgent] : undefined
  const taskPerm = (current?.permission as Record<string, unknown> | undefined)?.task
  if (taskPerm === 'deny') return false
  if (taskPerm && typeof taskPerm === 'object' && !Array.isArray(taskPerm)) {
    const map = taskPerm as Record<string, unknown>
    if (Object.hasOwn(map, targetName)) return map[targetName] !== 'deny'
    if (map['*'] === 'deny') return false
  }
  return true
}

/**
 * Create a harness-neutral workflow controller for external harnesses
 * (`claude-code`, `codex`, `deepseek-harness`, `hermes`) backed by
 * `cloud-team-bridge`, `ExternalAskBroker`, `RunStore`, and `WorkflowRuns`.
 */
export function createExternalWorkflowController(options: ExternalWorkflowControllerOptions = {}): ExternalWorkflowController {
  const env = options.env ?? process.env
  const stateDir = () => options.stateDir ?? join(resolveKortixRuntimeStateDirectory(env as NodeJS.ProcessEnv), 'workflows')
  const directory = () => options.directory?.trim() || env.KORTIX_PROJECT_TARGET?.trim() || env.KORTIX_WORKSPACE?.trim() || '/workspace'

  let currentAsks: ExternalAskBroker | null = options.asks ?? null
  let currentRelayQuestion: ExternalRelayQuestionFn | null = options.relayQuestion ?? null
  let currentOnAskStateChanged: (() => void) | null = options.onAskStateChanged ?? null
  let activeTurnId: string | null = null
  let lastTurnPrompt = ''
  let lastTurnOrigin: WorkflowPromptOrigin = 'human'
  let turnCount = 0

  const resolveCloud = (): CloudTeamContext | null => {
    if (options.cloudTeam === false) return null
    const ctx = resolveCloudTeamContext({
      ...(options.cloudTeam ?? {}),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.maxLive !== undefined ? { maxLive: options.maxLive } : {}),
      ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
      ...(options.getAgentName ? { getAgentName: options.getAgentName } : {}),
      ...(options.getAllowedTools ? { getAllowedTools: options.getAllowedTools } : {}),
      env,
    })
    return ctx
  }

  const maxAgents = options.maxAgents ?? parsePositiveInt(env.KORTIX_WORKFLOW_MAX_AGENTS, DEFAULT_WORKFLOW_MAX_AGENTS)
  const maxConcurrent = options.maxConcurrent ?? parsePositiveInt(env.KORTIX_WORKFLOW_MAX_CONCURRENT, DEFAULT_WORKFLOW_MAX_CONCURRENT)
  const fallbackMaxLive = options.maxLive ?? parsePositiveInt(env.KORTIX_PI_CLOUD_SUBAGENTS_MAX, DEFAULT_MAX_LIVE_CLOUD_AGENTS)
  const fallbackMaxDepth = options.maxDepth ?? parseNonNegativeInt(env.KORTIX_PI_CLOUD_SUBAGENTS_MAX_DEPTH, DEFAULT_MAX_CLOUD_AGENT_DEPTH)
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS

  const compiledConfig = (): Partial<CompiledAgentSet> | null =>
    options.getCompiledConfig?.() ?? (options.compiledConfig !== undefined ? options.compiledConfig : parseCompiledFromEnv(env))

  const runs = new WorkflowRuns(
    stateDir,
    (sessionId) => {
      const cloud = resolveCloud()
      return cloud ? readCloudRunnerReport(cloud, sessionId) : Promise.resolve({ state: 'missing' as const, text: '' })
    },
    () => isWorkflowRunner(env.KORTIX_SESSION_CONTEXT),
    (sessionId) => {
      const cloud = resolveCloud()
      return cloud ? readCloudRunnerToolDetails(cloud, sessionId) : Promise.resolve(null)
    },
  )

  const sessionContext = (): Record<string, unknown> => parseJsonObject(env.KORTIX_SESSION_CONTEXT)

  const subagentTypesMap = (): Map<string, WorkflowSubagentType> => {
    const compiled = compiledConfig()
    const currentAgent = options.getAgentName?.() ?? (options.cloudTeam && typeof options.cloudTeam === 'object' ? options.cloudTeam.parentAgent : undefined)
    const types = new Map<string, WorkflowSubagentType>()
    for (const [name, agent] of Object.entries(compiled?.agent ?? {})) {
      if (!agent || agent.disable === true || (agent.mode !== 'subagent' && agent.mode !== 'all')) continue
      if (!subagentAllowedByCompiled(compiled, currentAgent, name)) continue
      types.set(name, {
        description: agent.description ?? `The ${name} agent.`,
        prompt: agent.prompt?.trim() || WORKFLOW_SUBAGENT_PROMPT,
        ...(agent.model ? { model: agent.model } : {}),
        ...(agent.variant ? { variant: agent.variant } : {}),
        ...(agent.permission !== undefined ? { permission: agent.permission } : {}),
      })
    }
    return types
  }

  const workflowLimits = (): WorkflowLimits => {
    const cloud = resolveCloud()
    const ctxJson = sessionContext()
    const rawDepth = typeof ctxJson[SUBAGENT_DEPTH_KEY] === 'number' ? ctxJson[SUBAGENT_DEPTH_KEY] : 0
    const depth = cloud?.depth ?? (Number.isInteger(rawDepth) && rawDepth > 0 ? rawDepth : 0)
    const maxDepth = cloud?.maxDepth ?? fallbackMaxDepth
    const liveCap = cloud?.maxLive ?? fallbackMaxLive
    const limits: WorkflowLimits = {
      maxParallel: Math.min(maxConcurrent, liveCap),
      maxAgents,
      depth,
      maxDepth,
      controlPlane: cloud !== null,
    }
    if (cloud && cloud.depth >= cloud.maxDepth) {
      return {
        ...limits,
        maxParallel: 0,
        refusal: `Separate subagent sessions nest at most ${cloud.maxDepth} levels and this session is level ${cloud.depth}, so it cannot run a workflow. Do the work here, or use kortix_agent with session: "same".`,
      }
    }
    return limits
  }

  const knownToolNames = (): string[] => {
    if (options.getToolNames) return options.getToolNames()
    const allowed = options.getAllowedTools?.()
    if (allowed) return [...allowed]
    const compiled = compiledConfig()
    return [
      ...WORKSPACE_CORE_TOOLS,
      ...Object.keys(KORTIX_TOOLS),
      ...Object.keys(PLATFORM_TOOLS),
      ...Object.keys(compiled?.project_tools ?? {}),
      'kortix_agent',
      'kortix_task_stop',
      'kortix_send_message',
      'kortix_list_agents',
      'kortix_task_create',
      'kortix_task_list',
      'kortix_task_get',
      'kortix_task_update',
      'kortix_question',
      'kortix_workflow',
    ]
  }

  const projectCheckout = (): string | null => {
    if (env.KORTIX_META_AGENT === '1') return null
    const root = directory()
    return existsSync(join(root, '.git')) ? root : null
  }

  const host: WorkflowHost = {
    turnOrigin: () => options.getTurnOrigin?.() ?? lastTurnOrigin,
    promptOrigin: (text) => detectWorkflowPromptOrigin(text),
    turnPrompt: () => options.getTurnPrompt?.() ?? lastTurnPrompt,
    turnId: () => activeTurnId ?? options.getTurnId?.() ?? null,
    turnIsFirstPrompt: () => options.isFirstTurnPrompt?.() ?? (turnCount <= 1),
    failTurn: (failure) => options.onTurnFailure?.(failure),
    workflowRuns: () => runs,
    subagentTypes: () => subagentTypesMap(),
    anyProjectAgent: () => {
      const cloud = resolveCloud()
      return cloud ? cloud.anyProjectAgent === true : env.KORTIX_META_AGENT === '1'
    },
    currentAgentName: () => options.getAgentName?.() ?? (options.cloudTeam && typeof options.cloudTeam === 'object' ? options.cloudTeam.parentAgent : undefined) ?? 'default',
    toolNames: () => knownToolNames(),
    spawnSession: async (input) => {
      if (options.spawnSession) return options.spawnSession(input)
      const cloud = resolveCloud()
      if (!cloud) {
        throw new Error('No Kortix control plane is configured in this sandbox; cannot spawn separate cloud sessions.')
      }
      return spawnCloudWorkflowSession(cloud, input, pollIntervalMs)
    },
    workflowLimits,
    ask: async (questions: RuntimeQuestion[], toolCallId: string, signal?: AbortSignal) => {
      if (!currentAsks) return null
      const relayAdapter: typeof relayQuestion = currentRelayQuestion
        ? async (req, ask = { parkable: false }) => (await currentRelayQuestion!(req as RuntimeQuestionRequest, ask)) ?? null
        : relayQuestion
      const sessionID = options.sessionId ?? resolveCloud()?.sessionId ?? env.KORTIX_SESSION_ID?.trim() ?? 'session-local'
      const messageID = activeTurnId ?? options.getTurnId?.() ?? undefined
      return currentAsks.askQuestions(
        {
          id: `que_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          sessionID,
          questions,
          callID: toolCallId,
          ...(messageID ? { messageID } : {}),
          ...(signal ? { signal } : {}),
          ...(currentOnAskStateChanged ? { onStateChanged: currentOnAskStateChanged } : {}),
        },
        relayAdapter,
        { parkable: false },
      )
    },
    sessionContext,
    workflowStateDir: stateDir,
    projectCheckout,
    projectApi: () => {
      const cloud = resolveCloud()
      return cloud ? { apiUrl: cloud.apiUrl, projectId: cloud.projectId, token: cloud.token } : null
    },
    ...(options.scriptSandbox ? { scriptSandbox: options.scriptSandbox } : {}),
  }

  return {
    runs,
    async execute(params, signal, context) {
      const toolCallId = context?.toolCallId ?? `wf_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      activeTurnId = context?.turnMessageId ?? options.getTurnId?.() ?? null
      try {
        const parsedParams: WorkflowParams = {
          script: typeof params.script === 'string' ? params.script : '',
          ...(typeof params.description === 'string' ? { description: params.description } : {}),
          ...(params.args !== undefined ? { args: params.args } : {}),
          ...(typeof params.max_agents === 'number' ? { max_agents: params.max_agents } : {}),
          ...(typeof params.resume_run_id === 'string' ? { resume_run_id: params.resume_run_id } : {}),
          ...(typeof params.fresh === 'boolean' ? { fresh: params.fresh } : {}),
          ...(typeof params.name === 'string' ? { name: params.name } : {}),
          ...(params.background !== undefined ? { background: params.background } : {}),
        }
        const update = await executeWorkflow(host, toolCallId, parsedParams, signal, (u) => {
          context?.onUpdate?.(u)
          if (u.details) options.onUpdate?.(u.details)
        })
        const text = update.content.map((c) => c.text).join('\n')
        const isError = update.details?.status === 'failed'
        return {
          text,
          ...(update.details ? { details: update.details as unknown as Record<string, unknown> } : {}),
          ...(isError ? { isError: true } : {}),
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return { text: message, isError: true }
      } finally {
        activeTurnId = null
      }
    },

    listRuns() {
      return runs.list()
    },

    async refresh() {
      await runs.refresh()
    },

    async controlRun(runId, body) {
      const parsed = WorkflowControlBodySchema.safeParse(body)
      if (!parsed.success) {
        return { ok: false, status: 400, error: 'Invalid workflow control body.' }
      }
      const res = runs.control(runId, parsed.data)
      if (res.status === 200) {
        const snapshot = runs.list().find((r) => r.runId === runId) ?? null
        return { ok: true, run: snapshot, paused: res.body.paused === true }
      }
      return {
        ok: false,
        status: res.status,
        error: typeof res.body.error === 'string' ? res.body.error : 'Workflow control failed.',
        ...(typeof res.body.code === 'string' ? { code: res.body.code } : {}),
        ...(typeof res.body.runner_session_id === 'string' ? { runnerSessionId: res.body.runner_session_id } : {}),
        body: res.body,
      }
    },

    async savedCommands() {
      const allowed = options.getAllowedTools?.()
      if (allowed && !allowed.includes('workflow') && !allowed.includes('kortix_workflow')) {
        return []
      }
      const checkout = projectCheckout()
      const saved = checkout ? listCheckout(checkout) : []
      return [
        ...saved.map((name) => ({ name, description: `Run the saved workflow ${name}`, source: 'workflow' as const })),
        ...Object.entries(BUNDLED_WORKFLOWS)
          .filter(([name]) => !saved.includes(name))
          .map(([name, bundled]) => ({ name, description: bundled.description, source: 'workflow' as const })),
      ]
    },

    toolDescription() {
      const checkout = projectCheckout()
      const limits = workflowLimits()
      const agentNames = host.anyProjectAgent?.() === true ? ['any agent of this project, by name (kortix_agents list)'] : [...subagentTypesMap().keys()]
      return describeWorkflow(agentNames, limits, checkout ? listCheckout(checkout) : [], modeOfWorkflow(host, limits), 'kortix_workflow')
    },

    turnStarted(prompt: string) {
      turnCount += 1
      lastTurnPrompt = prompt
      lastTurnOrigin = externalPromptOrigin(prompt)
      return runs.turnStarted(prompt)
    },

    attachAskBroker(asks, relayQuestionFn, onAskStateChanged) {
      currentAsks = asks
      if (relayQuestionFn !== undefined) currentRelayQuestion = relayQuestionFn
      if (onAskStateChanged !== undefined) currentOnAskStateChanged = onAskStateChanged
    },

    dispose() {
      runs.disposeAll()
    },
  }
}
