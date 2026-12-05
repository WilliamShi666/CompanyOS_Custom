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
import { buildExternalSystemPrompt, parseExternalCompiledConfig } from './external-prompt'
import type { ExternalSessionLogAdapter } from './external-session-log'
import type { HarnessMcpBridge } from './mcp-bridge'
import { scheduleRuntimeProjectionPush } from './projection-relay'
import { sessionLogView } from './session-log-journal'

export interface ExternalRuntimeHandle {
  readonly rootId: string
  readonly harnessId: HarnessId
  readonly harnessVersion: string
  readonly sessionLog: ExternalSessionLogAdapter
  readonly asks: ExternalAskBroker
  readonly blobStore?: ExternalBlobStore
  readonly mcpBridge?: HarnessMcpBridge
  readonly env?: NodeJS.ProcessEnv
  getState(): HarnessState
  busy(): boolean
  pid(): number | null
  selectedModel(): string | null
  activeAgentName?: () => string
  onEnvironmentApplied?: () => Promise<void> | void
  deferReconfigure?: () => void
  admit(input: RuntimePromptInput): Promise<{ messageId: string; deduplicated?: boolean }>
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

export function createExternalTurnService(
  runtime: () => ExternalRuntimeHandle | null,
  options: { blobStore?: ExternalBlobStore } = {},
): HarnessTurnService {
  const notStarted = () => answer(503, { error: 'runtime is not started' })

  return {
    async prompt(runtimeSessionId, input) {
      const rt = runtime()
      if (!rt) return notStarted()
      if (runtimeSessionId !== rt.rootId) return answer(404, { error: 'unknown session' })
      if (!extractPromptText(input.parts)) return answer(400, { error: 'prompt text is required' })
      const res = await rt.admit(input)
      if (res.deduplicated) return answer(200, { deduplicated: true })
      return answer(202, { message_id: res.messageId })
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
      const text = body.arguments ? `/${body.name} ${body.arguments}` : `/${body.name}`
      const res = await rt.admit({
        messageId: body.message_id,
        parts: [{ type: 'text', text }],
        ...(body.agent ? { agent: body.agent } : {}),
        ...(options?.traceparent ? { traceparent: options.traceparent } : {}),
      })
      return res.deduplicated ? answer(200, { deduplicated: true }) : answer(202, { message_id: res.messageId })
    },
    async setGrants(runtimeSessionId, grants) {
      const rt = runtime()
      if (!rt) return notStarted()
      if (runtimeSessionId !== rt.rootId) return answer(404, { error: 'unknown session' })
      return answer(200, { grants: rt.asks.setGrants(grants) })
    },
    async commands() {
      return answer(200, { commands: [] })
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
      return answer(200, { runs: [] })
    },
    async controlWorkflow() {
      return answer(404, { error: 'unknown workflow run' })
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
