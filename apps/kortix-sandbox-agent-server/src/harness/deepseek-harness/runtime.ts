import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type { RuntimeCapability } from '@kortix/api-contract/runtime-relay'
import { mintWireMessageId } from '@kortix/sdk/wire-message-id'
import type { Config } from '@/lib/config/config'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { logger } from '@/lib/log/logger'
import { egressShimEnv } from '@/services/egress-shim'
import { kortixEventBus } from '@/services/event-bus/kortix-event-bus'
import { subagentIsolationInstruction } from '../shared/cloud-team-bridge'
import { ExternalAskBroker } from '../shared/external-asks'
import {
  createExternalBlobStore,
  type ExternalBlobRemoteUploadHook,
  type ExternalBlobStore,
} from '../shared/external-blob-store'
import { buildExternalHarnessEnv, DEFAULT_MCP_TOKEN_ENV } from '../shared/external-env'
import { ExternalSessionLogAdapter } from '../shared/external-session-log'
import { extractPromptText, hashStateDoc, type ExternalRuntimeHandle } from '../shared/external-service'
import type { HarnessMcpBridge } from '../shared/mcp-bridge'
import { scheduleRuntimeProjectionPush } from '../shared/projection-relay'
import { createTurnTraceContext, runWithTurnTrace } from '../shared/request-trace'
import { getDaemonSupervisor, KORTIX_SUPERVISOR_TOKEN_ENV, type HarnessSupervisor } from '../shared/supervisor'
import { relayTurnBegin, relayTurnEnd, turnEndAfterBegin } from '../shared/turn-relay'
import type { HarnessState } from '../contract/lifecycle-contract'
import type { RuntimePromptInput } from '../contract/turns'
import { DEEPSEEK_HARNESS_ADAPTER_VERSION, loadDeepSeekHarnessEnvironment, type DeepSeekHarnessConfig } from './config'
import { buildDshCliArgs, writeDshConfigYaml, type DshProfileConfig } from './profile-config'
import {
  DeepSeekEventMapper,
  type DeepSeekTurnCompletedOutcome,
  type DshJsonRpcServerRequest,
  type DshNdjsonEvent,
  type DshOffloadBlobFn,
} from './mapper'

export interface DshTransport {
  readonly pid: number | null
  sendRequest(method: string, params?: Record<string, unknown>): Promise<unknown>
  sendNotification(method: string, params?: Record<string, unknown>): Promise<void>
  sendResponse(id: number | string, result: unknown): Promise<void>
  onEvent(handler: (event: DshNdjsonEvent) => void): void
  onServerRequest(handler: (request: DshJsonRpcServerRequest) => void): void
  onExit(handler: (info: { exitCode: number | null; signal: string | null }) => void): void
  close(): Promise<void>
}

export interface DeepSeekRuntimeHooks {
  createTransport?: (opts: {
    binaryPath: string
    args: string[]
    cwd: string
    env: Record<string, string>
    supervisor: HarnessSupervisor
    profileConfig: DshProfileConfig
  }) => Promise<DshTransport>
  offloadBlob?: DshOffloadBlobFn
  uploadRemoteBlob?: ExternalBlobRemoteUploadHook
  onTurnBegin?: typeof relayTurnBegin
  onTurnEnd?: typeof relayTurnEnd
  onProjectionChanged?: (reason: string) => void
}

async function createStdioCordisTransport(opts: {
  binaryPath: string
  args: string[]
  cwd: string
  env: Record<string, string>
  supervisor: HarnessSupervisor
}): Promise<DshTransport> {
  const child = opts.supervisor.spawn([opts.binaryPath, ...opts.args], {
    cwd: opts.cwd,
    harnessId: 'deepseek-harness',
    env: opts.env,
    replaceEnv: true,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>()
  const eventHandlers: Array<(e: DshNdjsonEvent) => void> = []
  const reqHandlers: Array<(r: DshJsonRpcServerRequest) => void> = []
  const exitHandlers: Array<(info: { exitCode: number | null; signal: string | null }) => void> = []
  let nextId = 1
  const stdin = child.stdin
  const pgid = child.pid

  const writeLine = async (payload: unknown) => {
    if (!stdin || typeof stdin === 'number') throw new Error('DeepSeek Harness stdin is not writable')
    stdin.write(`${JSON.stringify(payload)}\n`)
  }

  if (child.stdout && typeof child.stdout !== 'number') {
    const reader = child.stdout.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let nl = buffer.indexOf('\n')
          while (nl !== -1) {
            const line = buffer.slice(0, nl).trim()
            buffer = buffer.slice(nl + 1)
            if (line) {
              try {
                const msg = JSON.parse(line) as {
                  id?: number | string
                  method?: string
                  type?: string
                  params?: Record<string, unknown>
                  result?: unknown
                  error?: { message?: string }
                }
                if (msg.method && msg.id !== undefined) {
                  for (const h of reqHandlers) h({ id: msg.id, method: msg.method, params: msg.params })
                } else if (msg.method || msg.type) {
                  for (const h of eventHandlers) h(msg)
                } else if (typeof msg.id === 'number' && pending.has(msg.id)) {
                  const p = pending.get(msg.id)!
                  pending.delete(msg.id)
                  if (msg.error) p.reject(new Error(msg.error.message || 'DeepSeek Harness JSON-RPC error'))
                  else p.resolve(msg.result)
                }
              } catch (parseErr) {
                logger.warn('[deepseek-harness] invalid NDJSON line', { line: line.slice(0, 200), err: String(parseErr) })
              }
            }
            nl = buffer.indexOf('\n')
          }
        }
      } catch (err) {
        logger.warn('[deepseek-harness] stdout stream error', { err: String(err) })
      }
    })()
  }

  void child.exited.then((exitCode) => {
    for (const [, p] of pending) p.reject(new Error(`DeepSeek Harness exited (${exitCode})`))
    pending.clear()
    for (const h of exitHandlers) h({ exitCode, signal: null })
  })

  return {
    pid: pgid,
    async sendRequest(method, params) {
      const id = nextId++
      const promise = new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject })
      })
      await writeLine({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })
      return promise
    },
    async sendNotification(method, params) {
      await writeLine({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })
    },
    async sendResponse(id, result) {
      await writeLine({ jsonrpc: '2.0', id, result })
    },
    onEvent(handler) {
      eventHandlers.push(handler)
    },
    onServerRequest(handler) {
      reqHandlers.push(handler)
    },
    onExit(handler) {
      exitHandlers.push(handler)
    },
    async close() {
      await opts.supervisor.stopGroup(pgid)
    },
  }
}

/**
 * Full-featured DeepSeek Harness (Cordis) adapter runtime:
 * writes isolated `config.yml`, enforces prebaked plugins & ADR-7/ADR-9 policies,
 * spawns `dsh` via `HarnessSupervisor` (`replaceEnv: true`), and normalizes
 * Cordis streams, team DAG tasks, mailbox handoffs, and `billion-context` offloads.
 */
export class DeepSeekHarnessRuntime implements ExternalRuntimeHandle {
  readonly harnessId = 'deepseek-harness' as const
  readonly harnessVersion = DEEPSEEK_HARNESS_ADAPTER_VERSION
  readonly rootId: string
  readonly sessionId: string
  readonly sessionLog: ExternalSessionLogAdapter
  readonly asks = new ExternalAskBroker()
  readonly blobStore: ExternalBlobStore

  private state: HarnessState = 'down'
  private lastError: string | null = null
  private dshCfg: DeepSeekHarnessConfig
  private lastProfileConfig: DshProfileConfig | null = null
  private transport: DshTransport | null = null
  private nativeSessionId: string | null = null
  private activeTurn: {
    messageId: string
    resolve: (outcome: DeepSeekTurnCompletedOutcome) => void
    reject: (err: Error) => void
    done: Promise<void>
  } | null = null
  private turnQueue: Array<() => Promise<void>> = []
  private queueRunning = false
  private lastExitIsOom = false
  private readonly admittedMessageIds = new Set<string>()
  private readonly mapper: DeepSeekEventMapper
  private readonly turnOrder = turnEndAfterBegin()
  private lastEndedTurn: { message_id: string | null; status: 'idle' | 'error'; error?: { message: string } } | null = null
  private llmProxyPort: number
  private readonly mcpBridge?: HarnessMcpBridge
  private readonly supervisor: HarnessSupervisor
  private readonly hooks: DeepSeekRuntimeHooks
  private readonly cfg: Config
  private readonly env: NodeJS.ProcessEnv

  constructor(options: {
    cfg: Config
    sessionId: string
    llmProxyPort?: number
    mcpBridge?: HarnessMcpBridge
    supervisor?: HarnessSupervisor
    blobStore?: ExternalBlobStore
    hooks?: DeepSeekRuntimeHooks
    env?: NodeJS.ProcessEnv
  }) {
    this.cfg = options.cfg
    this.env = options.env ?? process.env
    this.sessionId = options.sessionId
    this.rootId = options.sessionId
    this.llmProxyPort = options.llmProxyPort ?? (Number(this.env.KORTIX_LLM_PROXY_PORT) || 4319)
    this.mcpBridge = options.mcpBridge
    this.supervisor = options.supervisor ?? getDaemonSupervisor()
    this.hooks = options.hooks ?? {}
    this.dshCfg = loadDeepSeekHarnessEnvironment(this.env)
    this.blobStore =
      options.blobStore ??
      createExternalBlobStore({
        runtimeStateDir: resolveKortixRuntimeStateDirectory(this.env),
        uploadRemote: this.hooks.uploadRemoteBlob,
      })

    const notifyProjection = (reason: string) => {
      ;(this.hooks.onProjectionChanged ?? scheduleRuntimeProjectionPush)(reason)
    }

    this.sessionLog = new ExternalSessionLogAdapter({
      sessionId: this.sessionId,
      rootThreadId: this.rootId,
      harness: 'deepseek-harness',
      harnessVersion: DEEPSEEK_HARNESS_ADAPTER_VERSION,
      adapterVersion: DEEPSEEK_HARNESS_ADAPTER_VERSION,
      onProjectionChanged: notifyProjection,
    })
    const defaultOffloadBlob: DshOffloadBlobFn = async (bytes, meta) => {
      const stored = await this.blobStore.put(bytes, {
        sessionId: meta.sessionId,
        checkpointId: meta.checkpointId,
        contentType: meta.contentType,
        sha256: meta.sha256,
      })
      return stored.ref
    }
    this.mapper = new DeepSeekEventMapper(this.sessionLog, {
      onProjectionUpdate: notifyProjection,
      offloadBlob: this.hooks.offloadBlob ?? defaultOffloadBlob,
    })
    if (this.dshCfg.dshModel) this.mapper.setModel(this.dshCfg.dshModel)
  }

  get lastStartError(): string | null {
    return this.lastError
  }

  get profileConfig(): DshProfileConfig | null {
    return this.lastProfileConfig
  }

  getState(): HarnessState {
    return this.state
  }

  busy(): boolean {
    return this.activeTurn !== null || this.turnQueue.length > 0
  }

  pid(): number | null {
    return this.transport?.pid ?? null
  }

  selectedModel(): string | null {
    return this.mapper.selectedModelName ?? this.dshCfg.dshModel
  }

  extraCapabilities(): RuntimeCapability[] {
    const caps: RuntimeCapability[] = []
    if (this.env.KORTIX_API_URL && this.env.KORTIX_TOKEN) {
      caps.push('session.messaging', 'session.team_tasks')
    }
    return caps
  }

  buildSubprocessEnv(traceparent?: string): Record<string, string> {
    return buildExternalHarnessEnv({
      harnessId: 'deepseek-harness',
      runtimeStateDir: this.env.KORTIX_RUNTIME_STATE_DIR,
      llmProxyPort: this.llmProxyPort,
      supervisorToken: randomUUID(),
      traceparent,
      mcpTokenEnv: DEFAULT_MCP_TOKEN_ENV,
      mcpToken: this.mcpBridge?.token,
      baseEnv: this.env,
      extraAllowlistedEnv: {
        ...egressShimEnv(),
        DSH_HOME: this.dshCfg.dshStateDir,
        DSH_STATE_DIR: this.dshCfg.dshStateDir,
        DSH_CONFIG_PATH: this.dshCfg.dshConfigPath,
      },
    })
  }

  writeConfig(): { path: string; config: DshProfileConfig; yaml: string } {
    const opts = this.dshCfg.dshHarnessOptions
    const written = writeDshConfigYaml(this.dshCfg.dshStateDir, {
      mode: opts.mode,
      plugins: opts.plugins,
      subagentIsolation: opts.subagent_isolation,
      llmProxyPort: this.llmProxyPort,
      model: this.dshCfg.dshModel,
      mcpUrl: this.mcpBridge?.url,
      mcpTokenEnv: DEFAULT_MCP_TOKEN_ENV,
      billionContextCacheDir: this.dshCfg.dshBillionContextCacheDir,
    })
    this.lastProfileConfig = written.config
    return written
  }

  async start(): Promise<void> {
    this.dshCfg = loadDeepSeekHarnessEnvironment(this.env)
    mkdirSync(this.dshCfg.dshStateDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.dshCfg.dshBillionContextCacheDir, { recursive: true, mode: 0o700 })
    const written = this.writeConfig()

    const binaryPath = this.dshCfg.dshExecutablePath
    if (!binaryPath) {
      this.state = 'down'
      this.lastError = 'DeepSeek Harness (dsh) binary not found'
      throw new Error(this.lastError)
    }

    const cwd = this.cfg.projectTarget || this.cfg.workspace || '/workspace'
    const subprocessEnv = this.buildSubprocessEnv()
    const args = buildDshCliArgs({ configPath: written.path, profileConfig: written.config })

    const transport = this.hooks.createTransport
      ? await this.hooks.createTransport({
          binaryPath,
          args,
          cwd,
          env: subprocessEnv,
          supervisor: this.supervisor,
          profileConfig: written.config,
        })
      : await createStdioCordisTransport({
          binaryPath,
          args,
          cwd,
          env: subprocessEnv,
          supervisor: this.supervisor,
        })

    this.transport = transport
    this.lastExitIsOom = false
    transport.onEvent((ev) => {
      this.mapper.handleEventSync(
        ev,
        (outcome) => {
          this.activeTurn?.resolve(outcome)
        },
        (err) => {
          this.activeTurn?.reject(err)
        },
      )
    })
    transport.onServerRequest((req) => {
      void this.handleServerRequest(req)
    })
    transport.onExit(({ exitCode, signal }) => {
      const isOom = exitCode === 137 || signal === 'SIGKILL'
      this.lastExitIsOom = isOom
      this.mapper.noteProcessExited(exitCode, signal)
      if (this.activeTurn) {
        this.activeTurn.reject(new Error(`DeepSeek Harness exited (${exitCode ?? signal ?? 'unknown'})`))
      }
      this.transport = null
      this.state = 'down'
    })

    const initResp = (await transport.sendRequest('initialize', {
      clientInfo: { name: 'kortix-sandbox-agent-server', version: DEEPSEEK_HARNESS_ADAPTER_VERSION },
      mode: written.config.mode,
      plugins: written.config.plugins,
      disableAutoCompact: written.config.disableAutoCompact,
      subagentIsolation: written.config.agentTeams.subagentIsolation,
      disableInProcessWorkers: written.config.agentTeams.disableInProcessWorkers,
    })) as { session_id?: string; sessionId?: string } | undefined

    const startedSession = (await transport.sendRequest('session/start', {
      cwd,
      mode: written.config.mode,
      model: this.dshCfg.dshModel ?? undefined,
      configPath: written.path,
      developerInstructions: subagentIsolationInstruction(written.config.agentTeams.subagentIsolation),
    })) as { session_id?: string; sessionId?: string } | undefined

    this.nativeSessionId =
      startedSession?.session_id ??
      startedSession?.sessionId ??
      initResp?.session_id ??
      initResp?.sessionId ??
      this.mapper.nativeSessionId ??
      this.rootId
    this.state = 'ok'
    this.lastError = null
  }

  async stop(): Promise<void> {
    this.turnQueue = []
    this.asks.parkAll()
    if (this.transport) {
      await this.transport.close().catch(() => {})
      this.transport = null
    }
    await this.mcpBridge?.stop().catch(() => {})
    this.state = 'down'
  }

  async restart(): Promise<void> {
    await this.stop()
    await this.start()
  }

  async reconfigure(): Promise<void> {
    this.dshCfg = loadDeepSeekHarnessEnvironment(this.env)
    this.llmProxyPort = Number(this.env.KORTIX_LLM_PROXY_PORT) || this.llmProxyPort
    if (this.state === 'ok') {
      await this.restart()
    } else {
      this.writeConfig()
    }
  }

  private async handleServerRequest(req: DshJsonRpcServerRequest): Promise<void> {
    const transport = this.transport
    if (!transport) return
    const params = req.params ?? {}
    if (req.method === 'tool/requestApproval' || req.method === 'permission/request') {
      const toolName = typeof params.tool === 'string' ? params.tool : 'tool'
      this.sessionLog.updateAgentActivity({
        id: this.rootId,
        attention: 'approval',
        liveness: 'waiting_approval',
        currentTool: toolName,
        currentAction: `Waiting for approval: ${toolName}`,
        turnActive: true,
      })
      const reply = await this.asks.requestPermission({
        id: String(req.id),
        sessionID: this.rootId,
        permission: toolName,
        patterns: typeof params.command === 'string' ? [params.command] : [],
        callID: typeof params.call_id === 'string' ? params.call_id : undefined,
        tool: toolName,
        args: params,
        onStateChanged: () => scheduleRuntimeProjectionPush('dsh-approval'),
      })
      this.sessionLog.updateAgentActivity({
        id: this.rootId,
        attention: null,
        liveness: 'working',
        currentAction: reply === 'reject' ? `Declined ${toolName}` : `Approved ${toolName}`,
        turnActive: true,
      })
      const decision = reply === 'always' ? 'acceptForSession' : reply === 'once' ? 'accept' : 'decline'
      await transport.sendResponse(req.id, { decision }).catch(() => {})
      return
    }
    await transport.sendResponse(req.id, {}).catch(() => {})
  }

  async admit(input: RuntimePromptInput): Promise<{ messageId: string; deduplicated?: boolean }> {
    if (this.state !== 'ok' || !this.transport) {
      await this.start()
    }
    const text = extractPromptText(input.parts)
    if (!text) throw new Error('prompt text is required')

    const existingIds =
      this.sessionLog.listThreads().find((t) => t.thread_id === this.rootId)?.messages.map((m) => m.message_id) ?? []
    const messageId =
      input.messageId?.trim() ||
      mintWireMessageId({
        after: existingIds,
      })

    if (this.admittedMessageIds.has(messageId) || this.sessionLog.getMessage(messageId)) {
      return { messageId, deduplicated: true }
    }
    this.admittedMessageIds.add(messageId)

    const modelRef = input.model
      ? { provider: input.model.providerID, model: input.model.modelID, api: 'openai-chat' }
      : null
    this.sessionLog.recordUserPrompt({
      threadId: this.rootId,
      messageId,
      text,
      origin: 'prompt',
      agent: input.agent ?? null,
      model: modelRef,
    })

    if (input.noReply) {
      return { messageId }
    }

    const executeTurn = async () => {
      const assistantMessageId = mintWireMessageId({ after: [messageId] })
      const trace = createTurnTraceContext({
        inboundTraceparent: input.traceparent,
        harnessId: 'deepseek-harness',
        sessionId: this.sessionId,
        messageId,
      })

      this.mapper.beginTurn(assistantMessageId, messageId, modelRef)
      const beginFn = this.hooks.onTurnBegin ?? relayTurnBegin
      const endFn = this.hooks.onTurnEnd ?? relayTurnEnd
      this.turnOrder.begin(messageId, beginFn(this.rootId, messageId))

      let resolveOutcome!: (outcome: DeepSeekTurnCompletedOutcome) => void
      let rejectOutcome!: (err: Error) => void
      const outcomePromise = new Promise<DeepSeekTurnCompletedOutcome>((resolve, reject) => {
        resolveOutcome = resolve
        rejectOutcome = reject
      })
      let markDone!: () => void
      const done = new Promise<void>((resolve) => {
        markDone = resolve
      })
      this.activeTurn = {
        messageId,
        resolve: resolveOutcome,
        reject: rejectOutcome,
        done,
      }
      this.mcpBridge?.setActiveTurnMessageId(messageId)

      await runWithTurnTrace(trace, async () => {
        let finalText = ''
        let turnStatus: 'idle' | 'error' = 'idle'
        let turnError: { name?: string; message?: string } | undefined
        let interrupted = false

        try {
          const transport = this.transport
          if (!transport) throw new Error('DeepSeek Harness transport is unavailable')
          await transport.sendRequest('turn/start', {
            sessionId: this.nativeSessionId ?? this.rootId,
            prompt: text,
            mode: this.lastProfileConfig?.mode ?? this.dshCfg.dshHarnessOptions.mode ?? 'standard',
            ...(input.model ? { model: input.model.modelID } : {}),
            ...(input.system ? { system: input.system } : {}),
          })
          const outcome = await outcomePromise
          await this.mapper.flushPendingOffloads()
          finalText = outcome.finalText
          if (outcome.status === 'interrupted') {
            interrupted = true
          } else if (outcome.status === 'failed') {
            turnStatus = 'error'
            turnError = { name: 'DeepSeekHarnessError', message: outcome.errorMessage ?? 'DeepSeek Harness turn failed' }
          }
        } catch (err) {
          await this.mapper.flushPendingOffloads()
          const msg = err instanceof Error ? err.message : String(err)
          if (!this.lastExitIsOom && this.sessionLog.getMessage(assistantMessageId)?.status === 'streaming') {
            this.sessionLog.completeAssistantMessage(this.rootId, assistantMessageId, {
              status: 'error',
              finish: 'error',
              error: { code: 'dsh_error', message: msg },
            })
          }
          turnStatus = 'error'
          turnError = { name: err instanceof Error ? err.name : 'Error', message: msg }
        } finally {
          try {
            const maybeOpen = this.sessionLog.getMessage(assistantMessageId)
            if (maybeOpen?.status === 'streaming') {
              this.sessionLog.completeAssistantMessage(this.rootId, assistantMessageId, {
                status: interrupted ? 'aborted' : turnStatus === 'error' ? 'error' : 'complete',
                finish: interrupted ? 'aborted' : turnStatus === 'error' ? 'error' : 'stop',
                ...(this.lastExitIsOom ? { error: { code: 'oom_killed', message: 'DeepSeek Harness killed by OOM' } } : {}),
              })
            }
            this.mapper.clearCurrentTurn()
            this.mcpBridge?.setActiveTurnMessageId(null)
            this.lastEndedTurn = {
              message_id: messageId,
              status: turnStatus,
              ...(turnError?.message ? { error: { message: turnError.message } } : {}),
            }
            kortixEventBus().publishDaemon(
              'kortix.turn',
              { runtime_session_id: this.rootId, verdict: turnStatus, error: turnError ?? null },
              this.rootId,
            )
            await this.turnOrder.end(messageId)
            await endFn({
              runtimeSessionId: this.rootId,
              messageId,
              status: turnStatus,
              ...(turnError ? { error: turnError } : {}),
              ...(finalText ? { finalText } : {}),
            })
          } finally {
            this.activeTurn = null
            markDone()
          }
        }
      })
    }

    this.turnQueue.push(executeTurn)
    void this.drainQueue()
    return { messageId }
  }

  private async drainQueue(): Promise<void> {
    if (this.queueRunning) return
    this.queueRunning = true
    try {
      while (this.turnQueue.length > 0) {
        const next = this.turnQueue.shift()!
        await next()
      }
    } catch (err) {
      logger.warn('[deepseek-harness] queued turn failed', { err: err instanceof Error ? err.message : String(err) })
    } finally {
      this.queueRunning = false
    }
  }

  async steer(input: RuntimePromptInput): Promise<'steered' | 'duplicate' | 'no_turn'> {
    if (!this.activeTurn || !this.transport) return 'no_turn'
    const text = extractPromptText(input.parts)
    if (!text) return 'no_turn'
    const messageId = input.messageId?.trim() || mintWireMessageId()
    if (this.admittedMessageIds.has(messageId)) return 'duplicate'
    this.admittedMessageIds.add(messageId)
    await this.transport.sendRequest('turn/steer', {
      sessionId: this.nativeSessionId ?? this.rootId,
      prompt: text,
    })
    return 'steered'
  }

  async abort(): Promise<void> {
    this.turnQueue = []
    this.asks.parkAll()
    const current = this.activeTurn
    if (!current) return
    if (this.transport) {
      await this.transport.sendRequest('turn/interrupt', { sessionId: this.nativeSessionId ?? this.rootId }).catch(() => {})
    }
    current.resolve({ turnId: null, status: 'interrupted', finalText: '' })
    await Promise.race([current.done, Bun.sleep(2_000)])
  }

  async compact(): Promise<void> {
    if (this.transport) {
      await this.transport.sendRequest('session/compact', { sessionId: this.nativeSessionId ?? this.rootId })
    }
  }

  turnProbe(messageId: string | null) {
    const inFlight = this.busy()
    const matched =
      this.lastEndedTurn && (!messageId || this.lastEndedTurn.message_id === messageId)
        ? this.lastEndedTurn
        : null
    const end = matched ? (matched.error?.message ?? matched.status) : null
    const orphanedPrompt = Boolean(
      messageId &&
        !inFlight &&
        this.sessionLog.getMessage(messageId)?.role === 'user' &&
        matched?.message_id !== messageId,
    )
    return { inFlight, end, orphanedPrompt }
  }

  stateDoc(): Record<string, unknown> {
    const bus = kortixEventBus()
    const threads = this.sessionLog.listThreads()
    return {
      schema: 'kortix.runtime.v1',
      epoch: bus.epoch,
      seq: bus.headSeq,
      built_at: new Date().toISOString(),
      identity: {
        harness: this.harnessId,
        runtime_session_id: this.rootId,
        harness_version: this.harnessVersion,
        native_session_id: this.nativeSessionId,
        daemon_build: null,
        agent_config_etag: this.env.KORTIX_COMPILED_AGENT_CONFIG_ETAG || null,
        head_seq: null,
      },
      agents: {
        known: true,
        value: [{ name: 'default', description: 'DeepSeek Harness native agent', mode: 'primary' }],
      },
      config: {
        known: true,
        value: {
          model: this.selectedModel(),
          harness_options: this.dshCfg.dshHarnessOptions,
          disable_auto_compact: this.lastProfileConfig?.disableAutoCompact ?? false,
          supervisor_token_env: KORTIX_SUPERVISOR_TOKEN_ENV,
        },
      },
      sessions: {
        known: true,
        value: threads.map((t) => ({
          id: t.thread_id,
          title: t.title ?? 'DeepSeek Harness',
          parent_id: t.parent_thread_id,
          directory: this.cfg.projectTarget || this.cfg.workspace,
          time: { created: Date.parse(t.created_at) || Date.now(), updated: Date.now(), compacting: null, archived: null },
        })),
      },
      statuses: {
        known: true,
        value: Object.fromEntries(threads.map((t) => [t.thread_id, { type: this.sessionLog.getThreadStatus(t.thread_id) }])),
      },
      permissions: { known: true, value: this.asks.listPermissions() },
      questions: { known: true, value: this.asks.listQuestions() },
      multi_agent: this.sessionLog.multiAgentProjection(),
    }
  }

  stateEtag(doc: Record<string, unknown>): string {
    return hashStateDoc(doc)
  }
}
