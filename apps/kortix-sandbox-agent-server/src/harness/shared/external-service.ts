import { createHash } from 'node:crypto'
import { COMPILED_AGENT_CONFIG_ENV } from '@kortix/api-contract/compiled-agent-config-env'
import type { HarnessId, SubagentIsolation } from '@kortix/api-contract/harness-registry'
import { KORTIX_RUNTIME_SCHEMA, RUNTIME_STABLE_MESSAGE_ID_CAPABILITY, type CompiledAgentSet, type RuntimeCapability } from '@kortix/api-contract/runtime-relay'
import { HARNESS_RUNTIME_CAPABILITIES, toV1 } from '@kortix/api-contract/session-log'
import type { Config } from '@/lib/config/config'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { readRepoInfo, refreshRepo } from '@/lib/git/git'
import { daemonLogFilePath, logger } from '@/lib/log/logger'
import { tailFile } from '@/lib/log/log-tail'
import { compiledAgentConfigFromEnv, setCompiledAgentConfigEnv } from '@/services/config-provider/compiled-agent-config'
import { syncEgressShim } from '@/services/egress-shim'
import { kortixEventBus } from '@/services/event-bus/kortix-event-bus'
import { llmProxyBaseUrl, setLlmProxyToken } from '@/services/llm-proxy/llm-proxy'
import { startResourceMonitor, type ResourceMonitor } from '@/services/resources/resources'
import { runtimeAssetsActivity, runtimeConvergenceReport, scheduleRuntimeAssetsReconcile } from '@/services/runtime-assets/runtime-assets'
import type { HarnessAssetsService } from '@/services/runtime-assets/port'
import { reconcileProjectEnv } from '@/services/sandbox-env/project-env'
import type { HarnessControlOperations, HarnessControlService, HarnessEnvironmentInput, HarnessRefreshInput } from '../contract/control'
import type { HarnessState } from '../contract/lifecycle-contract'
import type { HarnessDiagnosticsService, HarnessHealthReport } from '../contract/diagnostics'
import type { HarnessForwardInput, HarnessForwardResult, HarnessProxyService } from '../contract/proxy'
import type { HarnessQueryFactory } from '../contract/queries'
import type { HarnessTurnResponse, HarnessTurnService, RuntimePromptInput } from '../contract/turns'
import { writeAgentEnvFile } from './agent-env-file'
import type { ExternalAskBroker } from './external-asks'
import { createExternalBlobStore, type ExternalBlobStore } from './external-blob-store'
import type { ExternalBootState } from './external-boot'
import { listExternalCommands, resolveExternalCommandPrompt } from './external-commands'
import { buildExternalSystemPrompt, parseExternalCompiledConfig } from './external-prompt'
import type { ExternalSessionLogAdapter } from './external-session-log'
import {
  createExternalTurnGuardController,
  type ChatGoal,
  type ExternalTurnGuardController,
  type TurnGuardPrepareResult,
} from './external-turn-guards'
import type { HarnessMcpBridge } from './mcp-bridge'
import { scheduleRuntimeProjectionPush } from './projection-relay'
import { sessionLogView } from './session-log-journal'
import type { ExternalWorkflowController } from './workflow'

export type ExternalTurnOutcome = 'completed' | 'aborted' | 'error'

export interface ExternalRuntimeHandle {
  readonly rootId: string
  readonly harnessId: HarnessId
  readonly harnessVersion: string
  readonly sessionLog: ExternalSessionLogAdapter
  readonly asks: ExternalAskBroker
  readonly blobStore?: ExternalBlobStore
  readonly mcpBridge?: HarnessMcpBridge
  readonly workflows?: ExternalWorkflowController | null
  readonly workspace?: string
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  getState(): HarnessState
  busy(): boolean
  pid(): number | null
  selectedModel(): string | null
  activeAgentName?: () => string
  reloadSkills?: () => Promise<void>
  setToolGuardCheck?: (fn: ((input: unknown) => string | null) | null) => void
  onEnvironmentApplied?: () => Promise<void> | void
  deferReconfigure?: () => void
  admit(input: RuntimePromptInput): Promise<{ messageId: string; deduplicated?: boolean; done?: Promise<ExternalTurnOutcome> }>
  steer(input: RuntimePromptInput): Promise<'steered' | 'duplicate' | 'no_turn'>
  abort(): Promise<void>
  compact(): Promise<void>
  reconfigure(): Promise<void>
  stateDoc(): Record<string, unknown>
  stateEtag(doc: Record<string, unknown>): string
  turnProbe(messageId: string | null): { inFlight: boolean; end: string | null; orphanedPrompt: boolean }
  extraCapabilities?(): RuntimeCapability[]
}

export interface ExternalAgentListing {
  name: string
  description: string
  mode: string
  model?: { providerID: string; modelID: string }
}

/** Parse a `provider/model` string (split at the first slash; defaults providerID to `kortix`). */
export function parseExternalModelRef(raw: string | null | undefined): { providerID: string; modelID: string } | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const slash = trimmed.indexOf('/')
  if (slash > 0 && slash < trimmed.length - 1) {
    return { providerID: trimmed.slice(0, slash), modelID: trimmed.slice(slash + 1) }
  }
  return { providerID: 'kortix', modelID: trimmed }
}

/** List primary/all non-disabled compiled agents from env, falling back to a single `default` agent when none exist. */
export function listExternalAgents(
  harnessId: HarnessId,
  env: NodeJS.ProcessEnv = process.env,
): ExternalAgentListing[] {
  const compiled = parseExternalCompiledConfig(env)
  const compiledAgents: ExternalAgentListing[] = compiled?.agent
    ? Object.entries(compiled.agent)
        .filter(([, spec]) => Boolean(spec) && spec.disable !== true && spec.mode !== 'subagent')
        .map(([name, spec]) => {
          const modelRef = parseExternalModelRef(spec.model)
          return {
            name,
            description: spec.description ?? '',
            mode: spec.mode ?? 'primary',
            ...(modelRef ? { model: modelRef } : {}),
          }
        })
    : []
  if (compiledAgents.length > 0) return compiledAgents
  return [{ name: 'default', description: `${harnessId} native runtime`, mode: 'primary' }]
}

/** Validate a requested mid-session agent switch against `compiled.agent`, rejecting disabled or subagent entries. */
export function resolveExternalAgentSwitch(
  compiled: CompiledAgentSet | null,
  currentAgent: string,
  requestedAgent?: string | null,
): { agentName: string; changed: boolean } {
  const candidate = requestedAgent?.trim()
  if (!candidate) return { agentName: currentAgent, changed: false }
  const agents = compiled?.agent
  if (agents && Object.keys(agents).length > 0) {
    if (!Object.hasOwn(agents, candidate)) {
      return { agentName: currentAgent, changed: false }
    }
    const spec = agents[candidate]
    if (!spec || spec.disable === true || spec.mode === 'subagent') {
      return { agentName: currentAgent, changed: false }
    }
    return { agentName: candidate, changed: candidate !== currentAgent }
  }
  return { agentName: candidate, changed: candidate !== currentAgent }
}

/** Build a per-turn system instruction delta when the active agent changed since session/thread start. */
export function buildAgentSwitchSystemDelta(options: {
  agentName: string
  compiled: CompiledAgentSet | null
  cwd?: string
  env?: NodeJS.ProcessEnv
  subagentIsolation?: SubagentIsolation
}): string {
  const rebuilt = buildExternalSystemPrompt({
    cwd: options.cwd,
    env: options.env,
    compiled: options.compiled,
    agentName: options.agentName,
    subagentIsolation: options.subagentIsolation,
    skipProjectInstructions: true,
  })
  const identityPrompt = options.compiled?.agent?.[options.agentName]?.prompt?.trim()
  const header = `Active agent switched to "${options.agentName}". Follow these updated agent instructions:`
  if (identityPrompt && !rebuilt.includes(identityPrompt)) {
    return `${header}\n\n${identityPrompt}\n\n${rebuilt}`
  }
  return `${header}\n\n${rebuilt}`
}

const answer = (status: number, body: unknown): HarnessTurnResponse => ({ status, body })

function hasMyKortixAgentEntry(raw: string | null): boolean {
  if (!raw) return false
  try {
    const parsed = JSON.parse(raw) as { agent?: unknown } | null
    const agents = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.agent : null
    return Boolean(
      agents &&
        typeof agents === 'object' &&
        !Array.isArray(agents) &&
        Object.hasOwn(agents, 'mykortix') &&
        Boolean((agents as Record<string, unknown>).mykortix),
    )
  } catch {
    return false
  }
}

export function hashStateDoc(doc: Record<string, unknown>): string {
  const { built_at: _builtAt, seq: _seq, ...stable } = doc
  return `"${createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 16)}"`
}

export function extractPromptText(parts: Array<Record<string, unknown>>): string {
  return parts
    .filter((p) => p.type === 'text' && typeof p.text === 'string')
    .map((p) => String(p.text))
    .join('\n')
    .trim()
}

export function createExternalProxyService(
  runtime: () => ExternalRuntimeHandle | null,
  harnessId: HarnessId,
): HarnessProxyService {
  return {
    blockedPorts: () => [],
    async readiness({ bootState }) {
      const state = bootState as ExternalBootState
      const rt = runtime()
      const rtState = rt?.getState() ?? 'down'
      const phase = [
        state.timeline.at(-1)?.label ?? 'boot',
        `${harnessId}=${rtState}`,
        runtimeAssetsActivity() ?? '',
      ]
        .filter(Boolean)
        .join('|')

      if (state.initialRuntimeSessionError) {
        return {
          ready: false,
          phase: `${phase}|initial_session_failed`,
          details: { error: 'sandbox runtime not ready', reason: 'initial_runtime_session_failed', message: state.initialRuntimeSessionError },
        }
      }
      if (state.initialRuntimeSessionRequired && !state.initialRuntimeSessionId) {
        return {
          ready: false,
          phase: `${phase}|initial_session_pending`,
          details: { error: 'sandbox runtime not ready', reason: 'initial_runtime_session_pending' },
        }
      }
      if (state.runtimeStartError && rtState !== 'ok') {
        return {
          ready: false,
          phase: `${phase}|runtime_start_failed`,
          details: { error: 'sandbox runtime not ready', reason: 'runtime_start_failed', message: state.runtimeStartError },
        }
      }
      if (rtState !== 'ok') {
        return {
          ready: false,
          phase: `${phase}|runtime_not_ready`,
          details: { error: 'sandbox runtime not ready', reason: `${harnessId}_not_ready`, runtime: rtState },
        }
      }
      return { ready: true }
    },
    async forward(input: HarnessForwardInput): Promise<HarnessForwardResult> {
      const path = input.path.replace(/\/+$/, '') || '/'
      return {
        status: 404,
        statusText: 'Not Found',
        headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }),
        body: JSON.stringify({ error: `no ${harnessId} proxy handler for ${input.method.toUpperCase()} ${path}` }),
      }
    },
  }
}

export function createExternalControlService(runtime: () => ExternalRuntimeHandle | null): HarnessControlService {
  return {
    convergenceInFlight: () => false,
    bind({ cfg, projectEnv, agentEnvFile }): HarnessControlOperations {
      return {
        async applyEnvironment(body: HarnessEnvironmentInput) {
          if (!projectEnv) throw new Error('project env store is unavailable')
          const result = projectEnv.apply({ revision: body.revision, env: body.env as Record<string, unknown>, names: body.names })
          reconcileProjectEnv(process.env, projectEnv)

          const rt = runtime()
          const rtEnv = rt?.env && rt.env !== process.env ? rt.env : null
          if (rtEnv) {
            reconcileProjectEnv(rtEnv, projectEnv)
          }

          const changedRuntimeNames: string[] = []
          if (body.runtimeEnv && typeof body.runtimeEnv === 'object' && !Array.isArray(body.runtimeEnv)) {
            for (const [k, v] of Object.entries(body.runtimeEnv as Record<string, unknown>)) {
              const name = k.trim().toUpperCase()
              if (!name.startsWith('KORTIX_')) continue
              if (name === COMPILED_AGENT_CONFIG_ENV) {
                const nextValue = v === null ? null : typeof v === 'string' ? v : undefined
                if (nextValue === undefined) continue
                const isMetaAgent = process.env.KORTIX_META_AGENT === '1' || rtEnv?.KORTIX_META_AGENT === '1'
                if (isMetaAgent && !hasMyKortixAgentEntry(nextValue)) {
                  logger.warn('[env] ignoring KORTIX_COMPILED_AGENT_CONFIG without mykortix entry in meta-agent session')
                  continue
                }
                let changed = false
                if (compiledAgentConfigFromEnv(process.env) !== (nextValue ?? undefined)) {
                  setCompiledAgentConfigEnv(process.env, nextValue)
                  changed = true
                }
                if (rtEnv && compiledAgentConfigFromEnv(rtEnv) !== (nextValue ?? undefined)) {
                  setCompiledAgentConfigEnv(rtEnv, nextValue)
                  changed = true
                }
                if (changed) changedRuntimeNames.push(name)
                continue
              }
              if (v === null) {
                let deleted = false
                if (process.env[name] !== undefined) {
                  delete process.env[name]
                  deleted = true
                }
                if (rtEnv && rtEnv[name] !== undefined) {
                  delete rtEnv[name]
                  deleted = true
                }
                if (deleted) changedRuntimeNames.push(name)
              } else if (typeof v === 'string') {
                let updated = false
                if (process.env[name] !== v) {
                  process.env[name] = v
                  updated = true
                }
                if (rtEnv && rtEnv[name] !== v) {
                  rtEnv[name] = v
                  updated = true
                }
                if (updated) changedRuntimeNames.push(name)
              }
            }
          }

          if (body.llmGatewayEnabled === true && typeof body.llmGatewayBaseUrl === 'string' && body.llmGatewayBaseUrl.trim()) {
            const token = process.env.KORTIX_TOKEN
            if (!token) throw new Error('KORTIX_TOKEN is unavailable')
            const proxyUrl = llmProxyBaseUrl()
            if (proxyUrl && process.env.KORTIX_LLM_PROXY_DISABLE !== '1') {
              setLlmProxyToken(token, body.llmGatewayBaseUrl)
              process.env.KORTIX_LLM_PROXY_URL = proxyUrl
              if (rtEnv) rtEnv.KORTIX_LLM_PROXY_URL = proxyUrl
            }
            process.env.KORTIX_LLM_BASE_URL = body.llmGatewayBaseUrl
            if (rtEnv) rtEnv.KORTIX_LLM_BASE_URL = body.llmGatewayBaseUrl
            changedRuntimeNames.push('KORTIX_LLM_BASE_URL')
          }

          const egressShim = await syncEgressShim().catch((err) => {
            logger.error('[env] egress shim sync failed', err)
            return { outcome: 'failed' as const, hosts: [] as readonly string[] }
          })
          const agentEnvWritten = writeAgentEnvFile(projectEnv, { sh: agentEnvFile, includeKortixToken: false })
          if (!agentEnvWritten) throw new Error('failed to write live agent env file')

          let reload: 'restarted' | 'kept-old' | null = null
          if (rt && (result.changed || changedRuntimeNames.length > 0)) {
            if (rt.mcpBridge) {
              const targetEnv = rt.env ?? process.env
              await rt.mcpBridge.reconfigure({
                compiledConfig: parseExternalCompiledConfig(targetEnv),
                agentName: rt.activeAgentName?.() ?? rt.mcpBridge.agentName,
                env: targetEnv,
              })
            }
            await rt.reloadSkills?.()
            await rt.onEnvironmentApplied?.()
            if (rt.busy()) {
              rt.deferReconfigure?.()
              reload = 'kept-old'
            } else {
              await rt.reconfigure()
              reload = 'restarted'
            }
          }
          scheduleRuntimeProjectionPush('kortix-env-applied')

          const applied = projectEnv.snapshot()
          const exported = Object.keys(applied.env).length
          return {
            ok: true,
            changed: result.changed,
            revision: result.revision,
            names: result.names,
            exported,
            managed: applied.knownNames.length,
            withheld: Math.max(0, applied.knownNames.length - exported),
            agent_env_written: agentEnvWritten,
            egress_shim: egressShim.outcome,
            egress_shim_hosts: egressShim.hosts,
            runtime_env_changed: changedRuntimeNames.length > 0,
            runtime_env_names: [...new Set(changedRuntimeNames)].sort(),
            runtime: rt?.getState() ?? 'down',
            runtime_pid: rt?.pid() ?? null,
            runtime_reload: reload,
            runtime_turn_ended: reload ? false : null,
          }
        },
        async refresh({ skipRepo }: HarnessRefreshInput) {
          const info = skipRepo ? await readRepoInfo(cfg.projectTarget) : null
          const repo = skipRepo ? { before: info, after: info } : await refreshRepo(cfg)
          const rt = runtime()
          if (rt?.getState() === 'ok') scheduleRuntimeAssetsReconcile()
          return {
            ok: true,
            repo: { before: repo.before, after: repo.after },
            runtime: rt?.getState() ?? 'down',
            runtime_pid: rt?.pid() ?? null,
          }
        },
        async abort() {
          const rt = runtime()
          if (!rt) return { outcome: 'not-pinned', body: { ok: false, error: 'runtime is not started' } }
          await rt.abort()
          return { outcome: 'aborted', body: { ok: true, runtime_session_id: rt.rootId } }
        },
      }
    },
  }
}

export function createExternalDiagnosticsService(
  runtime: () => ExternalRuntimeHandle | null,
  startError: () => string | null,
  harnessId: HarnessId,
  harnessVersion: string,
): HarnessDiagnosticsService {
  return {
    async capabilities() {
      const rt = runtime()
      const base = HARNESS_RUNTIME_CAPABILITIES[harnessId]
      const extra = rt?.extraCapabilities?.() ?? []
      return [...new Set([...base, RUNTIME_STABLE_MESSAGE_ID_CAPABILITY, ...extra])]
    },
    async health(context, query): Promise<HarnessHealthReport> {
      const bootState = context.bootState as ExternalBootState
      const rt = runtime()
      const state = rt?.getState() ?? 'down'
      const initialSessionReady = !bootState.initialRuntimeSessionRequired || !!bootState.initialRuntimeSessionId
      const error = bootState.initialRuntimeSessionError ?? startError() ?? bootState.auditRelayError ?? null
      const probe = query.turn !== undefined && rt ? rt.turnProbe(query.turn.messageId || null) : null
      return {
        harness: {
          id: harnessId,
          version: rt?.harnessVersion ?? harnessVersion,
          state,
          ready: !error && state === 'ok' && initialSessionReady,
          error,
          session: {
            id: bootState.initialRuntimeSessionId ?? rt?.rootId ?? null,
            required: !!bootState.initialRuntimeSessionRequired,
            root_thread_id: state === 'ok' && rt ? rt.rootId : null,
          },
          turn: probe ? { in_flight: probe.inFlight, end: probe.end, orphaned_prompt: probe.orphanedPrompt } : null,
          details: {
            model: rt?.selectedModel() ?? null,
            pid: rt?.pid() ?? null,
          },
        },
      }
    },
    async report(context, tail) {
      const bootState = context.bootState as ExternalBootState
      const monitor = context.resources()
      const rt = runtime()
      const [resources, convergence] = await Promise.all([
        monitor ? monitor.tick('diag').catch(() => null) : Promise.resolve(null),
        runtimeConvergenceReport().catch((err) => ({ error: err instanceof Error ? err.message : String(err) })),
      ])
      const daemonLog = daemonLogFilePath()
      return {
        at: new Date().toISOString(),
        daemon: {
          pid: process.pid,
          bun: typeof Bun !== 'undefined' ? Bun.version : null,
          uptime_s: Math.floor((Date.now() - context.bootTime) / 1000),
          workspace: context.cfg.workspace,
          service_port: context.cfg.servicePort,
          daemon_log_file: daemonLog,
        },
        [harnessId]: {
          state: rt?.getState() ?? 'down',
          root_id: rt?.rootId ?? null,
          model: rt?.selectedModel() ?? null,
          busy: rt?.busy() ?? false,
          pid: rt?.pid() ?? null,
          start_error: startError(),
        },
        boot: {
          initial_session_error: bootState.initialRuntimeSessionError ?? null,
          timeline: bootState.timeline,
        },
        resources,
        resources_previous: monitor?.latest() ?? null,
        runtime: convergence,
        logs: { tail, daemon: daemonLog ? tailFile(daemonLog, tail) : null },
      }
    },
    logSources: () => ['daemon'],
    readLog(source, lines) {
      if (source !== 'daemon') throw new Error(`Unknown log source: ${source}`)
      const file = daemonLogFilePath()
      return { label: file ? `daemon (${file})` : 'daemon', text: file ? tailFile(file, lines) : null }
    },
  }
}

export function createExternalQueryService(
  runtime: () => ExternalRuntimeHandle | null,
  harnessId: HarnessId,
  harnessVersion: string,
): HarnessQueryFactory {
  const recovery = ['GET /kortix/runtime/state', 'GET /kortix/runtime/messages/:sessionId?limit=20']
  return {
    bind(): ReturnType<HarnessQueryFactory['bind']> {
      return {
        async readState() {
          const rt = runtime()
          const t0 = performance.now()
          if (!rt) {
            const doc = {
              schema: KORTIX_RUNTIME_SCHEMA,
              epoch: kortixEventBus().epoch,
              seq: kortixEventBus().headSeq,
              built_at: new Date().toISOString(),
              identity: { harness: harnessId, runtime_session_id: null, harness_version: harnessVersion },
            }
            return { doc, etag: `"${harnessId}-down"`, readMs: performance.now() - t0 }
          }
          const doc = rt.stateDoc()
          return { doc, etag: rt.stateEtag(doc), readMs: performance.now() - t0 }
        },
        async readMessages({ sessionId, limit }) {
          const rt = runtime()
          const t0 = performance.now()
          if (!rt) return { ok: false, body: { error: `${harnessId} runtime is not started` } }
          const log = rt.sessionLog.buildSnapshotLog()
          const thread = log.threads.find((t) => t.thread_id === sessionId)
          const scopedLog = { ...log, threads: thread ? [thread] : [] }
          const messages = toV1(scopedLog).rows.slice(-limit)
          const bus = kortixEventBus()
          return {
            ok: true,
            source: harnessId,
            readMs: performance.now() - t0,
            body: {
              session_id: sessionId,
              epoch: bus.epoch,
              seq: bus.headSeq,
              head_seq: null,
              source: harnessId,
              count: messages.length,
              has_more: false,
              first_message_id: messages[0]?.info.id ?? null,
              last_message_id: messages[messages.length - 1]?.info.id ?? null,
              dropped: 0,
              attachments_referenced: 0,
              attachment_bytes_saved: 0,
              tool_outputs_truncated: 0,
              messages,
            },
          }
        },
        events: {
          get epoch() {
            return kortixEventBus().epoch
          },
          get headSeq() {
            return kortixEventBus().headSeq
          },
          get firstSeq() {
            return kortixEventBus().firstSeq
          },
          subscribe: (listener, options) => kortixEventBus().subscribe(listener, { ...options, recover: recovery }),
        },
        attachments: {
          async read() {
            return { kind: 'error', reason: 'not-found', body: { error: 'attachment not held by daemon' } }
          },
        },
      }
    },
  }
}

function isChildSessionFromEnv(env: NodeJS.ProcessEnv): boolean {
  if (env.KORTIX_PARENT_SESSION_ID?.trim()) return true
  const raw = env.KORTIX_SESSION_CONTEXT?.trim()
  if (!raw) return false
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    const depth = parsed && typeof parsed === 'object' ? parsed['kortix.subagent.depth'] : undefined
    return typeof depth === 'number' && depth > 0
  } catch {
    return false
  }
}

function runtimeWorkspace(rt: ExternalRuntimeHandle, env: NodeJS.ProcessEnv): string {
  return rt.workspace ?? rt.cwd ?? env.KORTIX_PROJECT_TARGET?.trim() ?? env.KORTIX_WORKSPACE?.trim() ?? '/workspace'
}

function runtimeWorkflows(rt: ExternalRuntimeHandle): ExternalWorkflowController | null {
  return rt.workflows ?? rt.mcpBridge?.currentWorkflows ?? null
}

function mergeSystemPrompts(baseSystem: string | undefined, extraSystem: string | null | undefined): string | undefined {
  const merged = [baseSystem?.trim(), extraSystem?.trim()].filter(Boolean).join('\n\n')
  return merged || undefined
}

interface RuntimeTurnCoordinator {
  guards: ExternalTurnGuardController
  visibleTurnGeneration: number
  pendingUserTurns: number
  tailDone: Promise<ExternalTurnOutcome> | null
  admitQueue: Promise<void>
}

export function createExternalTurnService(
  runtime: () => ExternalRuntimeHandle | null,
  options: {
    blobStore?: ExternalBlobStore
    fetchGoals?: () => Promise<ChatGoal[] | null>
    hasActiveReminder?: () => Promise<boolean>
  } = {},
): HarnessTurnService {
  const notStarted = () => answer(503, { error: 'runtime is not started' })
  const coordinators = new WeakMap<ExternalRuntimeHandle, RuntimeTurnCoordinator>()

  const getCoordinator = (rt: ExternalRuntimeHandle): RuntimeTurnCoordinator => {
    let coord = coordinators.get(rt)
    if (!coord) {
      const env = rt.env ?? process.env
      const sessionId = env.KORTIX_SESSION_ID?.trim() || rt.rootId
      const guards = createExternalTurnGuardController({
        env,
        sessionId,
        isChildSession: isChildSessionFromEnv(env),
        ...(options.fetchGoals ? { fetchGoals: options.fetchGoals } : {}),
        ...(options.hasActiveReminder ? { hasActiveReminder: options.hasActiveReminder } : {}),
      })
      coord = {
        guards,
        visibleTurnGeneration: 0,
        pendingUserTurns: 0,
        tailDone: null,
        admitQueue: Promise.resolve(),
      }
      coordinators.set(rt, coord)
    }
    rt.setToolGuardCheck?.((toolInput) => coord.guards.checkToolCall(toolInput))
    return coord
  }

  const trackTailDone = (coord: RuntimeTurnCoordinator, done: Promise<ExternalTurnOutcome>): void => {
    coord.tailDone = done
    void done
      .catch(() => {})
      .finally(() => {
        if (coord.tailDone === done) coord.tailDone = null
      })
  }

  const runPostTurnGuardLoop = async (
    coord: RuntimeTurnCoordinator,
    rt: ExternalRuntimeHandle,
    myGeneration: number,
    originalInput: RuntimePromptInput,
    prep: TurnGuardPrepareResult,
    anchorId: string,
    initialDone: Promise<ExternalTurnOutcome>,
  ): Promise<void> => {
    try {
      const initialOutcome = await initialDone
      if (initialOutcome !== 'completed') return
      if (coord.visibleTurnGeneration !== myGeneration || coord.pendingUserTurns > 0 || rt.busy()) return

      const runState = coord.guards.createRunState({
        isPersonTurn: prep.isPersonTurn,
        origin: prep.origin,
        hasTriggerTag: prep.hasTriggerTag,
      })
      for (;;) {
        if (coord.visibleTurnGeneration !== myGeneration || coord.pendingUserTurns > 0 || rt.busy()) break
        const runMsgs = rt.sessionLog.getTurnMessagesSince(anchorId)
        const next = await coord.guards.evaluateAfterTurn(runMsgs, runState)
        if (!next) break
        if (coord.visibleTurnGeneration !== myGeneration || coord.pendingUserTurns > 0 || rt.busy()) break

        const extraSystem = coord.guards.currentGoalExtraSystem(prep.isPersonTurn) ?? prep.extraSystem
        const effectiveSystem = mergeSystemPrompts(originalInput.system, extraSystem)
        coord.guards.setActiveTurnIsPerson(prep.isPersonTurn)
        const nudgeAdmitted = await rt.admit({
          parts: [{ type: 'text', text: next.prompt }],
          hiddenNoteType: next.hiddenNoteType,
          ...(originalInput.agent ? { agent: originalInput.agent } : {}),
          ...(originalInput.model ? { model: originalInput.model } : {}),
          ...(originalInput.variant ? { variant: originalInput.variant } : {}),
          ...(effectiveSystem ? { system: effectiveSystem } : {}),
        })
        if (!nudgeAdmitted.done) break
        trackTailDone(coord, nudgeAdmitted.done)
        const nudgeOutcome = await nudgeAdmitted.done
        if (nudgeOutcome !== 'completed') break
      }
    } catch (err) {
      logger.warn('[external-service] post-turn guard loop failed', {
        sessionId: rt.rootId,
        err: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const admitWithGuards = async (rt: ExternalRuntimeHandle, input: RuntimePromptInput): Promise<HarnessTurnResponse> => {
    const promptText = extractPromptText(input.parts)
    if (!promptText) return answer(400, { error: 'prompt text is required' })

    const normalizedMessageId = input.messageId?.trim() || input.messageID?.trim() || undefined
    const normalizedInput: RuntimePromptInput = normalizedMessageId
      ? { ...input, messageId: normalizedMessageId }
      : input

    const coord = getCoordinator(rt)
    if (input.noReply || input.hiddenNoteType) {
      const res = await rt.admit(normalizedInput)
      if (res.done) trackTailDone(coord, res.done)
      if (res.deduplicated) return answer(200, { deduplicated: true })
      return answer(202, { message_id: res.messageId })
    }

    if (normalizedMessageId && rt.sessionLog.getMessage(normalizedMessageId)) {
      const dup = await rt.admit(normalizedInput)
      if (dup.deduplicated) return answer(200, { deduplicated: true })
      if (dup.done) trackTailDone(coord, dup.done)
      return answer(202, { message_id: dup.messageId })
    }

    coord.visibleTurnGeneration += 1
    const myGeneration = coord.visibleTurnGeneration
    coord.pendingUserTurns += 1

    const runAdmission = async (): Promise<HarnessTurnResponse> => {
      try {
        const prevTail = coord.tailDone
        const wasBusy = rt.busy() || prevTail !== null
        runtimeWorkflows(rt)?.turnStarted(promptText)
        const prep = await coord.guards.prepareTurn(promptText, { activate: !wasBusy })
        const effectiveSystem = mergeSystemPrompts(normalizedInput.system, prep.extraSystem)
        const admitted = await rt.admit({
          ...normalizedInput,
          ...(effectiveSystem !== undefined ? { system: effectiveSystem } : {}),
        })
        if (admitted.deduplicated) return answer(200, { deduplicated: true })
        if (admitted.done) {
          trackTailDone(coord, admitted.done)
          if (wasBusy && prevTail) {
            void prevTail.finally(() => {
              coord.guards.setActiveTurnIsPerson(prep.isPersonTurn)
            })
          } else {
            coord.guards.setActiveTurnIsPerson(prep.isPersonTurn)
          }
          if (coord.guards.goalModeEnabled || coord.guards.followThroughEnabled) {
            void runPostTurnGuardLoop(coord, rt, myGeneration, normalizedInput, prep, admitted.messageId, admitted.done)
          }
        } else if (!wasBusy) {
          coord.guards.setActiveTurnIsPerson(prep.isPersonTurn)
        }
        return answer(202, { message_id: admitted.messageId })
      } finally {
        coord.pendingUserTurns -= 1
      }
    }

    const resultPromise = coord.admitQueue.then(runAdmission, runAdmission)
    coord.admitQueue = resultPromise.then(
      () => undefined,
      () => undefined,
    )
    return resultPromise
  }

  return {
    async prompt(runtimeSessionId, input) {
      const rt = runtime()
      if (!rt) return notStarted()
      if (runtimeSessionId !== rt.rootId) return answer(404, { error: 'unknown session' })
      return admitWithGuards(rt, input)
    },
    async steer(runtimeSessionId, input) {
      const rt = runtime()
      if (!rt) return notStarted()
      if (runtimeSessionId !== rt.rootId) return answer(404, { error: 'unknown session' })
      if (!input.messageId) return answer(400, { error: 'message_id is required' })
      const outcome = await rt.steer(input)
      if (outcome === 'duplicate') return answer(200, { deduplicated: true })
      if (outcome === 'no_turn') return answer(409, { code: 'STEER_NO_ACTIVE_TURN' })
      return answer(202, { message_id: input.messageId, steered: true })
    },
    async abort(runtimeSessionId) {
      const rt = runtime()
      if (!rt) return notStarted()
      if (runtimeSessionId !== rt.rootId) return answer(404, { error: 'unknown session' })
      await rt.abort()
      return answer(200, true)
    },
    async retractMessage() {
      return answer(409, { code: 'MESSAGE_ALREADY_READ', error: 'message already admitted by external runtime' })
    },
    async agents() {
      const rt = runtime()
      if (!rt) return notStarted()
      return answer(200, {
        agents: listExternalAgents(rt.harnessId, rt.env ?? process.env),
      })
    },
    async replyPermission(requestId, body) {
      const rt = runtime()
      if (!rt) return notStarted()
      return rt.asks.replyPermission(requestId, body.reply) ? answer(200, { ok: true }) : answer(404, { error: 'no such permission request' })
    },
    async replyQuestion(requestId, answers) {
      const rt = runtime()
      if (!rt) return notStarted()
      return rt.asks.replyQuestion(requestId, answers) ? answer(200, { ok: true }) : answer(404, { error: 'no such question' })
    },
    async rejectQuestion(requestId) {
      const rt = runtime()
      if (!rt) return notStarted()
      return rt.asks.rejectQuestion(requestId) ? answer(200, { ok: true }) : answer(404, { error: 'no such question' })
    },
    async parkAsks() {
      const rt = runtime()
      if (!rt) return answer(200, { parked: 0 })
      return answer(200, { parked: rt.asks.parkAll() })
    },
    async compact(runtimeSessionId) {
      const rt = runtime()
      if (!rt) return notStarted()
      if (runtimeSessionId !== rt.rootId) return answer(404, { error: 'unknown session' })
      await rt.compact()
      return answer(202, { ok: true })
    },
    async command(runtimeSessionId, body, options) {
      const rt = runtime()
      if (!rt) return notStarted()
      if (runtimeSessionId !== rt.rootId) return answer(404, { error: 'unknown session' })
      const env = rt.env ?? process.env
      const compiled = parseExternalCompiledConfig(env)
      const agentName = resolveExternalAgentSwitch(compiled, rt.activeAgentName?.() ?? 'default', body.agent).agentName
      const commandName = body.name.trim()
      const compiledCmd = compiled?.commands?.[commandName]
      if (compiledCmd && Array.isArray(compiledCmd.agents) && !compiledCmd.agents.includes(agentName)) {
        return answer(403, { error: 'command_not_enabled', command: body.name, agent: agentName })
      }
      const workspace = runtimeWorkspace(rt, env)
      const wf = runtimeWorkflows(rt)
      const workflowCommands = wf ? await wf.savedCommands() : undefined
      const expanded = await resolveExternalCommandPrompt({
        name: body.name,
        argumentsText: body.arguments ?? '',
        compiled,
        agentName,
        workspace,
        env,
        workflowCommands,
      })
      const text = expanded ?? (body.arguments ? `/${body.name} ${body.arguments}` : `/${body.name}`)
      const model = body.model ? parseExternalModelRef(body.model) : undefined
      const extra = body as typeof body & { files?: Array<Record<string, unknown>>; system?: string }
      const extraParts = Array.isArray(extra.files) ? extra.files : []
      return admitWithGuards(rt, {
        ...(body.message_id ? { messageId: body.message_id } : {}),
        parts: [{ type: 'text', text }, ...extraParts],
        ...(body.agent ? { agent: body.agent } : {}),
        ...(model ? { model } : {}),
        ...(body.variant ? { variant: body.variant } : {}),
        ...(typeof extra.system === 'string' ? { system: extra.system } : {}),
        ...(options?.traceparent ? { traceparent: options.traceparent } : {}),
      })
    },
    async setGrants(runtimeSessionId, grants) {
      const rt = runtime()
      if (!rt) return notStarted()
      if (runtimeSessionId !== rt.rootId) return answer(404, { error: 'unknown session' })
      return answer(200, { grants: rt.asks.setGrants(grants) })
    },
    async commands() {
      const rt = runtime()
      if (!rt) return notStarted()
      const env = rt.env ?? process.env
      const compiled = parseExternalCompiledConfig(env)
      const agentName = rt.activeAgentName?.() ?? 'default'
      const workspace = runtimeWorkspace(rt, env)
      const wf = runtimeWorkflows(rt)
      const commands = await listExternalCommands({
        compiled,
        agentName,
        workspace,
        env,
        workflowCommands: wf ? await wf.savedCommands() : undefined,
      })
      return answer(200, { commands })
    },
    async pending() {
      const rt = runtime()
      if (!rt) return notStarted()
      const status = rt.sessionLog.getThreadStatus(rt.rootId)
      return answer(200, {
        statuses: { [rt.rootId]: { type: status } },
        permissions: rt.asks.listPermissions(),
        questions: rt.asks.listQuestions(),
      })
    },
    async readLog(query) {
      const rt = runtime()
      if (!rt) return notStarted()
      const page = rt.sessionLog.readPage(query)
      if (!page) return answer(404, { error: 'unknown thread' })
      return answer(200, page)
    },
    async readLogMessage(messageId) {
      const rt = runtime()
      if (!rt) return notStarted()
      if (rt.sessionLog.isHiddenMessage(messageId)) return answer(404, { error: 'unknown message' })
      const msg = rt.sessionLog.getMessage(messageId)
      if (!msg) return answer(404, { error: 'unknown message' })
      return answer(200, sessionLogView().message(msg))
    },
    async readBlob(blobId) {
      const rt = runtime()
      if (!rt) return null
      const store =
        options.blobStore ??
        rt.blobStore ??
        createExternalBlobStore({ runtimeStateDir: resolveKortixRuntimeStateDirectory() })
      const blob = await store.get(blobId)
      if (!blob) return null
      return { bytes: blob.bytes, mime: blob.mime }
    },
    async workflows() {
      const rt = runtime()
      if (!rt) return notStarted()
      const wf = runtimeWorkflows(rt)
      if (!wf) return answer(200, { runs: [] })
      await wf.refresh()
      return answer(200, { runs: wf.listRuns() })
    },
    async controlWorkflow(runId, body) {
      const rt = runtime()
      if (!rt) return notStarted()
      const wf = runtimeWorkflows(rt)
      if (!wf) return answer(404, { error: 'unknown workflow run' })
      const res = await wf.controlRun(runId, body as unknown as Record<string, unknown>)
      if (res.ok) {
        return answer(200, { ok: true, run: res.run, paused: res.paused })
      }
      return answer(res.status, res.body ?? { error: res.error, ...(res.code ? { code: res.code } : {}) })
    },
  }
}

export function createExternalBackgroundMonitor(runtime: () => ExternalRuntimeHandle | null, cfg: Config): ResourceMonitor {
  return startResourceMonitor({
    runtimePid: () => runtime()?.pid() ?? process.pid,
    runtimeState: () => runtime()?.getState() ?? 'down',
    runtimeProcessNames: ['claude', 'codex', 'dsh', 'hermes'],
    diskPaths: [cfg.workspace, '/opt/kortix', '/tmp'],
    diskCleanup: { workspaceRoot: cfg.workspace },
  })
}

export function createExternalAssetsService(
  harnessId: HarnessId,
  version: string,
): HarnessAssetsService {
  return {
    harness: harnessId,
    componentNames: [],
    bakedVersion: async () => version,
    reconcile: async () => ({ components: {}, reasons: {}, state: { [harnessId]: 'bundled' }, version }),
  }
}
