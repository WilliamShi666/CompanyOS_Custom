import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type { RuntimeCapability } from '@kortix/api-contract/runtime-relay'
import { mintWireMessageId } from '@kortix/sdk/wire-message-id'
import type { Config } from '@/lib/config/config'
import { logger } from '@/lib/log/logger'
import { egressShimEnv } from '@/services/egress-shim'
import { kortixEventBus } from '@/services/event-bus/kortix-event-bus'
import { ExternalAskBroker } from '../shared/external-asks'
import {
  buildExternalHarnessEnv,
  DEFAULT_MCP_TOKEN_ENV,
  normalizeExternalModelId,
  resolvePromptModelId,
} from '../shared/external-env'
import { buildExternalSystemPrompt, prependTurnSystem } from '../shared/external-prompt'
import { ExternalSessionLogAdapter } from '../shared/external-session-log'
import { extractPromptText, hashStateDoc, type ExternalRuntimeHandle } from '../shared/external-service'
import type { HarnessMcpBridge } from '../shared/mcp-bridge'
import { scheduleRuntimeProjectionPush } from '../shared/projection-relay'
import { createTurnTraceContext, runWithTurnTrace } from '../shared/request-trace'
import { getDaemonSupervisor, KORTIX_SUPERVISOR_TOKEN_ENV, type HarnessSupervisor } from '../shared/supervisor'
import { relayTurnBegin, relayTurnEnd, turnEndAfterBegin } from '../shared/turn-relay'
import type { HarnessState } from '../contract/lifecycle-contract'
import type { RuntimePromptInput } from '../contract/turns'
import { CODEX_ADAPTER_VERSION, loadCodexEnvironment, type CodexConfig } from './config'
import { writeCodexConfigToml } from './config-gen'
import {
  CodexEventMapper,
  type CodexTurnCompletedOutcome,
  type JsonRpcNotification,
  type JsonRpcServerRequest,
} from './mapper'

export interface CodexJsonRpcTransport {
  readonly pid: number | null
  sendRequest(method: string, params?: Record<string, unknown>): Promise<unknown>
  sendNotification(method: string, params?: Record<string, unknown>): Promise<void>
  sendResponse(id: number | string, result: unknown): Promise<void>
  onNotification(handler: (notification: JsonRpcNotification) => void): void
  onServerRequest(handler: (request: JsonRpcServerRequest) => void): void
  onExit(handler: (info: { exitCode: number | null; signal: string | null }) => void): void
  close(): Promise<void>
}

export interface CodexRuntimeHooks {
  createTransport?: (opts: {
    binaryPath: string
    cwd: string
    env: Record<string, string>
    supervisor: HarnessSupervisor
  }) => Promise<CodexJsonRpcTransport>
  onTurnBegin?: typeof relayTurnBegin
  onTurnEnd?: typeof relayTurnEnd
  onProjectionChanged?: (reason: string) => void
}

async function createStdioAppServerTransport(opts: {
  binaryPath: string
  cwd: string
  env: Record<string, string>
  supervisor: HarnessSupervisor
}): Promise<CodexJsonRpcTransport> {
  const child = opts.supervisor.spawn([opts.binaryPath, 'app-server'], {
    cwd: opts.cwd,
    harnessId: 'codex',
    env: opts.env,
    replaceEnv: true,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>()
  const notifHandlers: Array<(n: JsonRpcNotification) => void> = []
  const reqHandlers: Array<(r: JsonRpcServerRequest) => void> = []
  const exitHandlers: Array<(info: { exitCode: number | null; signal: string | null }) => void> = []
  let nextId = 1
  const stdin = child.stdin
  const pgid = child.pid

  const writeLine = async (payload: unknown) => {
    if (!stdin || typeof stdin === 'number') throw new Error('Codex stdin is not writable')
    stdin.write(`${JSON.stringify(payload)}\n`)
  }

  // Pump newline-delimited JSON-RPC from stdout.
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
                  params?: Record<string, unknown>
                  result?: unknown
                  error?: { message?: string }
                }
                if (msg.method && msg.id !== undefined) {
                  for (const h of reqHandlers) h({ id: msg.id, method: msg.method, params: msg.params })
                } else if (msg.method) {
                  for (const h of notifHandlers) h({ method: msg.method, params: msg.params })
                } else if (typeof msg.id === 'number' && pending.has(msg.id)) {
                  const p = pending.get(msg.id)!
                  pending.delete(msg.id)
                  if (msg.error) p.reject(new Error(msg.error.message || 'Codex JSON-RPC error'))
                  else p.resolve(msg.result)
                }
              } catch (parseErr) {
                logger.warn('[codex] invalid JSON-RPC line', { line: line.slice(0, 200), err: String(parseErr) })
              }
            }
            nl = buffer.indexOf('\n')
          }
        }
      } catch (err) {
        logger.warn('[codex] stdout stream error', { err: String(err) })
      }
    })()
  }

  void child.exited.then((exitCode) => {
    for (const [, p] of pending) p.reject(new Error(`Codex exited (${exitCode})`))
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
    onNotification(handler) {
      notifHandlers.push(handler)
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
 * Full-featured Codex adapter runtime:
 * generates isolated `${CODEX_HOME}/config.toml`, spawns `codex app-server`
 * via `HarnessSupervisor` with strict allowlisted env (`replaceEnv: true`),
 * connects over JSON-RPC stdio, maps streams/subagents/approvals to
 * `ExternalSessionLogAdapter` and `ExternalAskBroker`.
 */
export class CodexRuntime implements ExternalRuntimeHandle {
  readonly harnessId = 'codex' as const
  readonly harnessVersion = CODEX_ADAPTER_VERSION
  readonly rootId: string
  readonly sessionId: string
  readonly sessionLog: ExternalSessionLogAdapter
  readonly asks = new ExternalAskBroker()

  private state: HarnessState = 'down'
  private lastError: string | null = null
  private codexCfg: CodexConfig
  private transport: CodexJsonRpcTransport | null = null
  private codexThreadId: string | null = null
  private activeTurn: {
    messageId: string
    resolve: (outcome: CodexTurnCompletedOutcome) => void
    reject: (err: Error) => void
    done: Promise<void>
  } | null = null
  private turnQueue: Array<() => Promise<void>> = []
  private queueRunning = false
  private readonly admittedMessageIds = new Set<string>()
  private readonly mapper: CodexEventMapper
  private readonly turnOrder = turnEndAfterBegin()
  private lastEndedTurn: { message_id: string | null; status: 'idle' | 'error'; error?: { message: string } } | null = null
  private llmProxyPort: number
  private readonly mcpBridge?: HarnessMcpBridge
  private readonly supervisor: HarnessSupervisor
  private readonly hooks: CodexRuntimeHooks
  private readonly cfg: Config
  private readonly env: NodeJS.ProcessEnv

  constructor(options: {
    cfg: Config
    sessionId: string
    llmProxyPort?: number
    mcpBridge?: HarnessMcpBridge
    supervisor?: HarnessSupervisor
    hooks?: CodexRuntimeHooks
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
    this.codexCfg = loadCodexEnvironment(this.env)

    const notifyProjection = (reason: string) => {
      ;(this.hooks.onProjectionChanged ?? scheduleRuntimeProjectionPush)(reason)
    }

    this.sessionLog = new ExternalSessionLogAdapter({
      sessionId: this.sessionId,
      rootThreadId: this.rootId,
      harness: 'codex',
      harnessVersion: CODEX_ADAPTER_VERSION,
      adapterVersion: CODEX_ADAPTER_VERSION,
      onProjectionChanged: notifyProjection,
    })
    this.mapper = new CodexEventMapper(this.sessionLog, notifyProjection)
    if (this.codexCfg.codexModel) this.mapper.setModel(this.codexCfg.codexModel)
  }

  get lastStartError(): string | null {
    return this.lastError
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
    return this.mapper.selectedModelName ?? this.codexCfg.codexModel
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
      harnessId: 'codex',
      runtimeStateDir: this.env.KORTIX_RUNTIME_STATE_DIR,
      llmProxyPort: this.llmProxyPort,
      supervisorToken: randomUUID(),
      traceparent,
      mcpTokenEnv: DEFAULT_MCP_TOKEN_ENV,
      mcpToken: this.mcpBridge?.token,
      baseEnv: this.env,
      extraAllowlistedEnv: {
        ...egressShimEnv(),
        CODEX_HOME: this.codexCfg.codexHome,
      },
    })
  }

  writeConfig(): string {
    const opts = this.codexCfg.codexHarnessOptions
    return writeCodexConfigToml(this.codexCfg.codexHome, {
      llmProxyPort: this.llmProxyPort,
      mcpUrl: this.mcpBridge?.url,
      mcpTokenEnv: DEFAULT_MCP_TOKEN_ENV,
      model: this.codexCfg.codexModel,
      approvalPolicy: opts.approval_policy,
      sandboxMode: opts.sandbox_mode,
      reasoningEffort: opts.reasoning_effort,
      subagentIsolation: opts.subagent_isolation,
    })
  }

  async start(): Promise<void> {
    this.codexCfg = loadCodexEnvironment(this.env)
    mkdirSync(this.codexCfg.codexHome, { recursive: true, mode: 0o700 })
    await this.mcpBridge?.start()
    this.writeConfig()

    const binaryPath = this.codexCfg.codexExecutablePath
    if (!binaryPath) {
      this.state = 'down'
      this.lastError = 'Codex binary not found'
      throw new Error(this.lastError)
    }

    const cwd = this.cfg.projectTarget || this.cfg.workspace || '/workspace'
    const subprocessEnv = this.buildSubprocessEnv()
    const transport = this.hooks.createTransport
      ? await this.hooks.createTransport({ binaryPath, cwd, env: subprocessEnv, supervisor: this.supervisor })
      : await createStdioAppServerTransport({ binaryPath, cwd, env: subprocessEnv, supervisor: this.supervisor })

    this.transport = transport
    transport.onNotification((n) => {
      const completed = this.mapper.handleNotification(n)
      if (completed && this.activeTurn) {
        this.activeTurn.resolve(completed)
      }
    })
    transport.onServerRequest((req) => {
      void this.handleServerRequest(req)
    })
    transport.onExit(({ exitCode, signal }) => {
      this.mapper.noteProcessExited(exitCode, signal)
      if (this.activeTurn) {
        this.activeTurn.reject(new Error(`Codex app-server exited (${exitCode ?? signal ?? 'unknown'})`))
      }
      this.transport = null
      this.state = 'down'
    })

    await transport.sendRequest('initialize', {
      clientInfo: { name: 'kortix-sandbox-agent-server', title: 'Kortix Daemon', version: CODEX_ADAPTER_VERSION },
      capabilities: { experimentalApi: true },
    })
    await transport.sendNotification('initialized', {})

    const normalizedModel = normalizeExternalModelId(this.codexCfg.codexModel)
    if (normalizedModel) this.mapper.setModel(normalizedModel)
    const startedThread = (await transport.sendRequest('thread/start', {
      cwd,
      model: normalizedModel ?? undefined,
      approvalPolicy: this.codexCfg.codexHarnessOptions.approval_policy ?? 'on-request',
      sandbox: this.codexCfg.codexHarnessOptions.sandbox_mode ?? 'workspace-write',
      developerInstructions: buildExternalSystemPrompt({
        cwd,
        env: this.env,
        subagentIsolation: this.codexCfg.codexHarnessOptions.subagent_isolation ?? 'auto',
      }),
    })) as { thread?: { id?: string }; id?: string } | undefined

    this.codexThreadId = startedThread?.thread?.id ?? startedThread?.id ?? this.mapper.nativeThreadId ?? this.rootId
    this.state = 'ok'
    this.lastError = null
  }

  async stop(options?: { keepMcpBridge?: boolean }): Promise<void> {
    this.turnQueue = []
    this.asks.parkAll()
    if (this.transport) {
      await this.transport.close().catch(() => {})
      this.transport = null
    }
    if (!options?.keepMcpBridge) {
      await this.mcpBridge?.stop().catch(() => {})
    }
    this.state = 'down'
  }

  async restart(): Promise<void> {
    await this.stop({ keepMcpBridge: true })
    await this.start()
  }

  async reconfigure(): Promise<void> {
    this.codexCfg = loadCodexEnvironment(this.env)
    this.llmProxyPort = Number(this.env.KORTIX_LLM_PROXY_PORT) || this.llmProxyPort
    if (this.state === 'ok') {
      await this.restart()
    } else {
      await this.mcpBridge?.start()
      this.writeConfig()
    }
  }

  private async handleServerRequest(req: JsonRpcServerRequest): Promise<void> {
    const transport = this.transport
    if (!transport) return

    const params = req.params ?? {}
    if (
      req.method === 'item/commandExecution/requestApproval' ||
      req.method === 'item/fileChange/requestApproval' ||
      req.method === 'execCommandApproval' ||
      req.method === 'applyPatchApproval'
    ) {
      const toolName = req.method.includes('file') || req.method.includes('Patch') ? 'apply_patch' : 'bash'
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
        callID: typeof params.itemId === 'string' ? params.itemId : undefined,
        tool: toolName,
        args: params,
        onStateChanged: () => scheduleRuntimeProjectionPush('codex-approval'),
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
      ? { provider: input.model.providerID, model: input.model.modelID, api: 'openai-responses' }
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
        harnessId: 'codex',
        sessionId: this.sessionId,
        messageId,
      })

      this.mapper.beginTurn(assistantMessageId, messageId, modelRef)
      const beginFn = this.hooks.onTurnBegin ?? relayTurnBegin
      const endFn = this.hooks.onTurnEnd ?? relayTurnEnd
      this.turnOrder.begin(messageId, beginFn(this.rootId, messageId))

      let resolveOutcome!: (outcome: CodexTurnCompletedOutcome) => void
      let rejectOutcome!: (err: Error) => void
      const outcomePromise = new Promise<CodexTurnCompletedOutcome>((resolve, reject) => {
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
          if (!transport) throw new Error('Codex transport is unavailable')
          const turnModel = resolvePromptModelId(input.model)
          const effectiveText = prependTurnSystem(text, input.system)
          await transport.sendRequest('turn/start', {
            threadId: this.codexThreadId ?? this.rootId,
            input: [{ type: 'text', text: effectiveText }],
            ...(turnModel ? { model: turnModel } : {}),
            ...(this.codexCfg.codexHarnessOptions.reasoning_effort
              ? { effort: this.codexCfg.codexHarnessOptions.reasoning_effort }
              : {}),
          })
          const outcome = await outcomePromise
          finalText = outcome.finalText
          if (outcome.status === 'interrupted') {
            interrupted = true
          } else if (outcome.status === 'failed') {
            turnStatus = 'error'
            turnError = { name: 'CodexError', message: outcome.errorMessage ?? 'Codex turn failed' }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (this.sessionLog.getMessage(assistantMessageId)?.status === 'streaming') {
            this.sessionLog.completeAssistantMessage(this.rootId, assistantMessageId, {
              status: 'error',
              finish: 'error',
              error: { code: 'codex_error', message: msg },
            })
          }
          turnStatus = 'error'
          turnError = { name: err instanceof Error ? err.name : 'Error', message: msg }
        } finally {
          const maybeOpen = this.sessionLog.getMessage(assistantMessageId)
          if (maybeOpen?.status === 'streaming') {
            this.sessionLog.completeAssistantMessage(this.rootId, assistantMessageId, {
              status: interrupted ? 'aborted' : turnStatus === 'error' ? 'error' : 'complete',
              finish: interrupted ? 'aborted' : turnStatus === 'error' ? 'error' : 'stop',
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
          this.activeTurn = null
          markDone()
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
      logger.warn('[codex] queued turn failed', { err: err instanceof Error ? err.message : String(err) })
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
      threadId: this.codexThreadId ?? this.rootId,
      input: [{ type: 'text', text: prependTurnSystem(text, input.system) }],
    })
    return 'steered'
  }

  async abort(): Promise<void> {
    this.turnQueue = []
    this.asks.parkAll()
    const current = this.activeTurn
    if (!current) return
    if (this.transport && this.codexThreadId) {
      await this.transport.sendRequest('turn/interrupt', { threadId: this.codexThreadId }).catch(() => {})
    }
    current.resolve({ turnId: null, status: 'interrupted', finalText: '' })
    await Promise.race([current.done, Bun.sleep(2_000)])
  }

  async compact(): Promise<void> {
    if (this.transport && this.codexThreadId) {
      await this.transport.sendRequest('thread/compact/start', { threadId: this.codexThreadId })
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
        native_thread_id: this.codexThreadId,
        daemon_build: null,
        agent_config_etag: this.env.KORTIX_COMPILED_AGENT_CONFIG_ETAG || null,
        head_seq: null,
      },
      agents: {
        known: true,
        value: [{ name: 'default', description: 'Codex native agent', mode: 'primary' }],
      },
      config: {
        known: true,
        value: {
          model: this.selectedModel(),
          harness_options: this.codexCfg.codexHarnessOptions,
          supervisor_token_env: KORTIX_SUPERVISOR_TOKEN_ENV,
        },
      },
      sessions: {
        known: true,
        value: threads.map((t) => ({
          id: t.thread_id,
          title: t.title ?? 'Codex',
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
