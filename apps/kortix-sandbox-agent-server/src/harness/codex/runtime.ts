import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { CompiledAgentSet, RuntimeCapability } from '@kortix/api-contract/runtime-relay'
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
import { buildExternalSystemPrompt, parseExternalCompiledConfig, prependTurnSystem, resolveExternalAgentName } from '../shared/external-prompt'
import {
  discoverExternalSkills,
  formatExternalSkillsForPrompt,
  projectExternalSkills,
  type ProjectedExternalSkill,
} from '../shared/external-skills'
import { ExternalSessionLogAdapter } from '../shared/external-session-log'
import {
  buildAgentSwitchSystemDelta,
  extractPromptText,
  hashStateDoc,
  listExternalAgents,
  parseExternalModelRef,
  resolveExternalAgentSwitch,
  type ExternalRuntimeHandle,
  type ExternalTurnOutcome,
} from '../shared/external-service'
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
  private turnQueue: Array<{ run: () => Promise<void>; cancel: () => void }> = []
  private queueRunning = false
  private readonly admittedMessageIds = new Set<string>()
  private readonly mapper: CodexEventMapper
  private readonly turnOrder = turnEndAfterBegin()
  private lastEndedTurn: { message_id: string | null; status: 'idle' | 'error'; error?: { message: string } } | null = null
  private llmProxyPort: number
  private activeAgent: string
  private sessionBaselineAgent: string | null = null
  private lastPromptedAgent: string | null = null
  private appliedBridgeAgent: string | null = null
  private pendingReconfigure = false
  private reconfigurePromise: Promise<void> | null = null
  private projectedSkills: ProjectedExternalSkill[] = []
  private skillsLoadedAgent: string | null = null
  private toolGuardCheck: ((input: unknown) => string | null) | null = null
  readonly mcpBridge?: HarnessMcpBridge
  private readonly supervisor: HarnessSupervisor
  private readonly hooks: CodexRuntimeHooks
  private readonly cfg: Config
  readonly env: NodeJS.ProcessEnv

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
    const initialCompiled = parseExternalCompiledConfig(this.env)
    this.activeAgent = resolveExternalAgentName(initialCompiled, this.env)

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
    const initialModel = this.resolveAgentDefaultModel(initialCompiled, this.activeAgent) ?? this.codexCfg.codexModel
    if (initialModel) this.mapper.setModel(initialModel)
  }

  get lastStartError(): string | null {
    return this.lastError
  }

  get workspace(): string {
    return this.cfg.projectTarget || this.cfg.workspace || '/workspace'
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

  activeAgentName(): string {
    return this.activeAgent
  }

  deferReconfigure(): void {
    this.pendingReconfigure = true
  }

  setToolGuardCheck(fn: ((input: unknown) => string | null) | null): void {
    this.toolGuardCheck = fn
  }

  private resolveAgentDefaultModel(compiled: CompiledAgentSet | null, agentName: string): string | null {
    return normalizeExternalModelId(compiled?.agent?.[agentName]?.model)
  }

  projectedSkillsDir(): string {
    return join(this.codexCfg.codexHome, 'skills')
  }

  getProjectedSkills(): readonly ProjectedExternalSkill[] {
    return this.projectedSkills
  }

  async reloadSkills(): Promise<void> {
    const compiled = parseExternalCompiledConfig(this.env)
    const workspace = this.cfg.projectTarget || this.cfg.workspace || '/workspace'
    const discovered = await discoverExternalSkills({
      compiled,
      agentName: this.activeAgent,
      workspace,
      env: this.env,
    })
    this.projectedSkills = await projectExternalSkills({
      skills: discovered,
      targetDir: this.projectedSkillsDir(),
    })
    this.skillsLoadedAgent = this.activeAgent
  }

  private async applyAgentSwitch(targetAgent: string, compiled: CompiledAgentSet | null): Promise<boolean> {
    const changed = this.activeAgent !== targetAgent
    this.activeAgent = targetAgent
    if (this.mcpBridge && (changed || this.appliedBridgeAgent !== targetAgent || this.mcpBridge.agentName !== targetAgent)) {
      await this.mcpBridge.reconfigure({
        agentName: targetAgent,
        compiledConfig: compiled,
        env: this.env,
      })
      this.appliedBridgeAgent = targetAgent
    }
    if (changed || this.skillsLoadedAgent !== targetAgent) {
      await this.reloadSkills()
    }
    return changed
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

  writeConfig(modelOverride?: string | null): string {
    const opts = this.codexCfg.codexHarnessOptions
    const compiled = parseExternalCompiledConfig(this.env)
    const effectiveModel = modelOverride ?? this.resolveAgentDefaultModel(compiled, this.activeAgent) ?? this.codexCfg.codexModel
    return writeCodexConfigToml(this.codexCfg.codexHome, {
      llmProxyPort: this.llmProxyPort,
      mcpUrl: this.mcpBridge?.url,
      mcpTokenEnv: DEFAULT_MCP_TOKEN_ENV,
      model: effectiveModel,
      approvalPolicy: opts.approval_policy,
      sandboxMode: opts.sandbox_mode,
      reasoningEffort: opts.reasoning_effort,
      subagentIsolation: opts.subagent_isolation,
    })
  }

  async start(): Promise<void> {
    this.codexCfg = loadCodexEnvironment(this.env)
    const compiled = parseExternalCompiledConfig(this.env)
    this.activeAgent = resolveExternalAgentName(compiled, this.env, this.activeAgent)
    const normalizedModel = this.resolveAgentDefaultModel(compiled, this.activeAgent) ?? normalizeExternalModelId(this.codexCfg.codexModel)
    mkdirSync(this.codexCfg.codexHome, { recursive: true, mode: 0o700 })
    await this.reloadSkills()
    await this.mcpBridge?.start()
    if (this.mcpBridge && (this.appliedBridgeAgent !== this.activeAgent || this.mcpBridge.agentName !== this.activeAgent)) {
      await this.mcpBridge.reconfigure({
        agentName: this.activeAgent,
        compiledConfig: compiled,
        env: this.env,
      })
      this.appliedBridgeAgent = this.activeAgent
    }
    this.writeConfig(normalizedModel)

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

    if (normalizedModel) this.mapper.setModel(normalizedModel)
    const startedThread = (await transport.sendRequest('thread/start', {
      cwd,
      model: normalizedModel ?? undefined,
      approvalPolicy: this.codexCfg.codexHarnessOptions.approval_policy ?? 'on-request',
      sandbox: this.codexCfg.codexHarnessOptions.sandbox_mode ?? 'workspace-write',
      developerInstructions: buildExternalSystemPrompt({
        cwd,
        env: this.env,
        compiled,
        agentName: this.activeAgent,
        subagentIsolation: this.codexCfg.codexHarnessOptions.subagent_isolation ?? 'auto',
        skillsPrompt: formatExternalSkillsForPrompt(this.projectedSkills),
      }),
    })) as { thread?: { id?: string }; id?: string } | undefined

    this.sessionBaselineAgent = this.activeAgent
    this.lastPromptedAgent = this.activeAgent
    this.codexThreadId = startedThread?.thread?.id ?? startedThread?.id ?? this.mapper.nativeThreadId ?? this.rootId
    this.state = 'ok'
    this.lastError = null
  }

  async stop(options?: { keepMcpBridge?: boolean }): Promise<void> {
    for (const queued of this.turnQueue.splice(0)) queued.cancel()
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
    if (this.busy()) {
      this.pendingReconfigure = true
      return
    }
    if (this.reconfigurePromise) {
      await this.reconfigurePromise
      return
    }
    const task = (async () => {
      this.codexCfg = loadCodexEnvironment(this.env)
      this.llmProxyPort = Number(this.env.KORTIX_LLM_PROXY_PORT) || this.llmProxyPort
      const compiled = parseExternalCompiledConfig(this.env)
      this.activeAgent = resolveExternalAgentName(compiled, this.env, this.activeAgent)
      const effectiveModel = this.resolveAgentDefaultModel(compiled, this.activeAgent) ?? this.codexCfg.codexModel
      this.mapper.setModel(effectiveModel)
      if (this.mcpBridge) {
        await this.mcpBridge.reconfigure({
          agentName: this.activeAgent,
          compiledConfig: compiled,
          env: this.env,
        })
        this.appliedBridgeAgent = this.activeAgent
      }
      if (this.state === 'ok') {
        await this.restart()
      } else {
        await this.reloadSkills()
        await this.mcpBridge?.start()
        this.writeConfig(effectiveModel)
      }
    })()
    this.reconfigurePromise = task
    try {
      await task
    } finally {
      if (this.reconfigurePromise === task) this.reconfigurePromise = null
    }
  }

  private async requestBrokerApproval(opts: {
    id: string
    toolName: string
    patterns?: string[]
    callId?: string
    args: unknown
    projectionReason: string
    waitingAction?: string
  }): Promise<'once' | 'always' | 'reject'> {
    this.sessionLog.updateAgentActivity({
      id: this.rootId,
      attention: 'approval',
      liveness: 'waiting_approval',
      currentTool: opts.toolName,
      currentAction: opts.waitingAction ?? `Waiting for approval: ${opts.toolName}`,
      turnActive: true,
    })
    const reply = await this.asks.requestPermission({
      id: opts.id,
      sessionID: this.rootId,
      permission: opts.toolName,
      patterns: opts.patterns ?? [],
      callID: opts.callId,
      tool: opts.toolName,
      args: opts.args,
      onStateChanged: () => scheduleRuntimeProjectionPush(opts.projectionReason),
    })
    this.sessionLog.updateAgentActivity({
      id: this.rootId,
      attention: null,
      liveness: 'working',
      currentAction: reply === 'reject' ? `Declined ${opts.toolName}` : `Approved ${opts.toolName}`,
      turnActive: true,
    })
    return reply
  }

  private async handleServerRequest(req: JsonRpcServerRequest): Promise<void> {
    const transport = this.transport
    if (!transport) return

    const params = req.params ?? {}
    const approvalPolicy = this.codexCfg.codexHarnessOptions.approval_policy ?? 'on-request'

    if (req.method === 'mcpServer/elicitation/request') {
      const rawServerName = params.serverName ?? params.server ?? params.server_name
      const serverName = typeof rawServerName === 'string' ? rawServerName.trim() : ''
      const guardRefusal = this.toolGuardCheck?.(params)
      if (guardRefusal) {
        await transport.sendResponse(req.id, { action: 'decline' }).catch(() => {})
        return
      }
      const toolName = serverName ? `mcp:${serverName}` : 'mcp'
      if (
        serverName === 'kortix' ||
        approvalPolicy === 'never' ||
        this.asks.hasGrant(toolName) ||
        this.asks.hasGrant('*')
      ) {
        await transport.sendResponse(req.id, { action: 'accept' }).catch(() => {})
        return
      }
      const reply = await this.requestBrokerApproval({
        id: String(req.id),
        toolName,
        callId: typeof params.itemId === 'string' ? params.itemId : typeof params.callId === 'string' ? params.callId : undefined,
        args: params,
        projectionReason: 'codex-mcp-approval',
      })
      await transport.sendResponse(req.id, { action: reply === 'reject' ? 'decline' : 'accept' }).catch(() => {})
      return
    }

    if (req.method === 'item/permissions/requestApproval') {
      const requestedPermissions = params.permissions ?? {}
      if (approvalPolicy === 'never' || this.asks.hasGrant('*')) {
        await transport.sendResponse(req.id, { permissions: requestedPermissions, scope: 'turn' }).catch(() => {})
        return
      }
      const reply = await this.requestBrokerApproval({
        id: String(req.id),
        toolName: 'permissions',
        callId: typeof params.itemId === 'string' ? params.itemId : undefined,
        args: params,
        projectionReason: 'codex-permissions-approval',
        waitingAction: 'Waiting for permissions approval',
      })
      await transport
        .sendResponse(req.id, {
          permissions: reply === 'reject' ? {} : requestedPermissions,
          scope: reply === 'always' ? 'session' : 'turn',
        })
        .catch(() => {})
      return
    }

    if (
      req.method === 'item/commandExecution/requestApproval' ||
      req.method === 'item/fileChange/requestApproval' ||
      req.method === 'execCommandApproval' ||
      req.method === 'applyPatchApproval'
    ) {
      const toolName = req.method.includes('file') || req.method.includes('Patch') ? 'apply_patch' : 'bash'
      const reply = await this.requestBrokerApproval({
        id: String(req.id),
        toolName,
        patterns: typeof params.command === 'string' ? [params.command] : [],
        callId: typeof params.itemId === 'string' ? params.itemId : undefined,
        args: params,
        projectionReason: 'codex-approval',
      })
      const decision = reply === 'always' ? 'acceptForSession' : reply === 'once' ? 'accept' : 'decline'
      await transport.sendResponse(req.id, { decision }).catch(() => {})
      return
    }

    await transport.sendResponse(req.id, {}).catch(() => {})
  }

  async admit(input: RuntimePromptInput): Promise<{ messageId: string; deduplicated?: boolean; done?: Promise<ExternalTurnOutcome> }> {
    if (this.reconfigurePromise) {
      await this.reconfigurePromise
    }
    const initialCompiled = parseExternalCompiledConfig(this.env)
    const switchOutcome = resolveExternalAgentSwitch(initialCompiled, this.activeAgent, input.agent)
    const targetAgent = switchOutcome.agentName
    if (!this.busy()) {
      const switched = await this.applyAgentSwitch(targetAgent, initialCompiled)
      if (input.model) {
        this.mapper.setModel(resolvePromptModelId(input.model))
      } else if (switched) {
        const agentModel = this.resolveAgentDefaultModel(initialCompiled, targetAgent)
        this.mapper.setModel(agentModel ?? this.codexCfg.codexModel)
      }
    }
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

    const resolvedAgentForTurn = this.busy() ? targetAgent : this.activeAgent
    const parsedAgentModel = parseExternalModelRef(this.resolveAgentDefaultModel(initialCompiled, resolvedAgentForTurn))
    const modelRef = input.model
      ? { provider: input.model.providerID, model: input.model.modelID, api: 'openai-responses' }
      : parsedAgentModel
        ? { provider: parsedAgentModel.providerID, model: parsedAgentModel.modelID, api: 'openai-responses' }
        : null
    this.sessionLog.recordUserPrompt({
      threadId: this.rootId,
      messageId,
      text,
      origin: input.hiddenNoteType ? 'automation' : 'prompt',
      agent: resolvedAgentForTurn,
      model: modelRef,
      ...(input.hiddenNoteType ? { hiddenNoteType: input.hiddenNoteType } : {}),
    })

    if (input.noReply) {
      return { messageId }
    }

    let resolveTurnOutcome!: (outcome: ExternalTurnOutcome) => void
    const turnDone = new Promise<ExternalTurnOutcome>((resolve) => {
      resolveTurnOutcome = resolve
    })

    const executeTurn = async () => {
      let turnOutcome: ExternalTurnOutcome = 'error'
      try {
        const turnCompiled = parseExternalCompiledConfig(this.env)
        const switchedInTurn = await this.applyAgentSwitch(resolvedAgentForTurn, turnCompiled)
        const agentModel = this.resolveAgentDefaultModel(turnCompiled, this.activeAgent)
        const explicitModel = resolvePromptModelId(input.model)
        const needsAgentDelta = this.activeAgent !== this.sessionBaselineAgent || this.activeAgent !== this.lastPromptedAgent
        const turnModel =
          explicitModel ??
          agentModel ??
          (needsAgentDelta || switchedInTurn ? normalizeExternalModelId(this.codexCfg.codexModel) : null)
        const turnModelRef = input.model
          ? { provider: input.model.providerID, model: input.model.modelID, api: 'openai-responses' }
          : turnModel
            ? (() => {
                const parsed = parseExternalModelRef(turnModel)
                return parsed ? { provider: parsed.providerID, model: parsed.modelID, api: 'openai-responses' } : null
              })()
            : null

        const assistantMessageId = mintWireMessageId({ after: [messageId] })
        const trace = createTurnTraceContext({
          inboundTraceparent: input.traceparent,
          harnessId: 'codex',
          sessionId: this.sessionId,
          messageId,
        })

        this.mapper.beginTurn(assistantMessageId, messageId, turnModelRef)
        if (turnModel) {
          this.mapper.setModel(turnModel)
        } else if (switchedInTurn) {
          this.mapper.setModel(this.codexCfg.codexModel)
        }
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
            const cwd = this.cfg.projectTarget || this.cfg.workspace || '/workspace'
            const agentDelta = needsAgentDelta
              ? buildAgentSwitchSystemDelta({
                  agentName: this.activeAgent,
                  compiled: turnCompiled,
                  cwd,
                  env: this.env,
                  subagentIsolation: this.codexCfg.codexHarnessOptions.subagent_isolation ?? 'auto',
                })
              : null
            const agentSkillsDelta = needsAgentDelta ? formatExternalSkillsForPrompt(this.projectedSkills) : ''
            const combinedSystem = [agentDelta, agentSkillsDelta, input.system?.trim()].filter(Boolean).join('\n\n')
            const effectiveText = prependTurnSystem(text, combinedSystem || null)
            this.lastPromptedAgent = this.activeAgent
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
            turnOutcome = interrupted ? 'aborted' : turnStatus === 'error' ? 'error' : 'completed'
            this.activeTurn = null
            markDone()
          }
        })
      } finally {
        resolveTurnOutcome(turnOutcome)
      }
    }

    this.turnQueue.push({ run: executeTurn, cancel: () => resolveTurnOutcome('aborted') })
    void this.drainQueue()
    return { messageId, done: turnDone }
  }

  private async drainQueue(): Promise<void> {
    if (this.queueRunning) return
    this.queueRunning = true
    try {
      while (this.turnQueue.length > 0 || (this.pendingReconfigure && !this.busy())) {
        if (this.turnQueue.length > 0) {
          const next = this.turnQueue.shift()!
          await next.run()
        } else if (this.pendingReconfigure && !this.busy()) {
          this.pendingReconfigure = false
          await this.reconfigure()
        }
      }
    } catch (err) {
      logger.warn('[codex] queued turn failed', { err: err instanceof Error ? err.message : String(err) })
    } finally {
      this.queueRunning = false
      if (this.turnQueue.length > 0 || (this.pendingReconfigure && !this.busy())) {
        void this.drainQueue()
      }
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
    for (const queued of this.turnQueue.splice(0)) queued.cancel()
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
        current: this.activeAgent,
        value: listExternalAgents(this.harnessId, this.env),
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
