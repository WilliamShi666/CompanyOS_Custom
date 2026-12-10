import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CompiledAgentSet, RuntimeCapability } from '@kortix/api-contract/runtime-relay'
import { mintWireMessageId } from '@kortix/sdk/wire-message-id'
import type { Config } from '@/lib/config/config'
import { logger } from '@/lib/log/logger'
import { egressShimEnv } from '@/services/egress-shim'
import { kortixEventBus } from '@/services/event-bus/kortix-event-bus'
import { LLM_PROXY_PLACEHOLDER_KEY } from '@/services/llm-proxy/llm-proxy'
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
import {
  decideHermesPermission,
  HERMES_ADAPTER_VERSION,
  loadHermesEnvironment,
  pickHermesPermissionOptionId,
  resolveEffectiveHermesToolsets,
  type HermesConfig,
} from './config'
import {
  HermesEventMapper,
  type HermesJsonRpcNotification,
  type HermesJsonRpcServerRequest,
  type HermesTurnCompletedOutcome,
} from './mapper'

export interface HermesAcpTransport {
  readonly pid: number | null
  sendRequest(method: string, params?: Record<string, unknown>): Promise<unknown>
  sendNotification(method: string, params?: Record<string, unknown>): Promise<void>
  sendResponse(id: number | string, result: unknown): Promise<void>
  onNotification(handler: (notification: HermesJsonRpcNotification) => void): void
  onServerRequest(handler: (request: HermesJsonRpcServerRequest) => void): void
  onExit(handler: (info: { exitCode: number | null; signal: string | null }) => void): void
  close(): Promise<void>
}

export interface HermesRuntimeHooks {
  createTransport?: (opts: {
    binaryPath: string
    args: string[]
    cwd: string
    env: Record<string, string>
    supervisor: HarnessSupervisor
  }) => Promise<HermesAcpTransport>
  onTurnBegin?: typeof relayTurnBegin
  onTurnEnd?: typeof relayTurnEnd
  onProjectionChanged?: (reason: string) => void
}

async function createStdioHermesAcpTransport(opts: {
  binaryPath: string
  args: string[]
  cwd: string
  env: Record<string, string>
  supervisor: HarnessSupervisor
}): Promise<HermesAcpTransport> {
  const child = opts.supervisor.spawn([opts.binaryPath, ...opts.args], {
    cwd: opts.cwd,
    harnessId: 'hermes',
    env: opts.env,
    replaceEnv: true,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>()
  const notifHandlers: Array<(n: HermesJsonRpcNotification) => void> = []
  const reqHandlers: Array<(r: HermesJsonRpcServerRequest) => void> = []
  const exitHandlers: Array<(info: { exitCode: number | null; signal: string | null }) => void> = []
  let nextId = 1
  const stdin = child.stdin
  const pgid = child.pid

  const writeLine = async (payload: unknown) => {
    if (!stdin || typeof stdin === 'number') throw new Error('Hermes stdin is not writable')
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
                  if (msg.error) p.reject(new Error(msg.error.message || 'Hermes ACP JSON-RPC error'))
                  else p.resolve(msg.result)
                }
              } catch (parseErr) {
                logger.warn('[hermes] invalid JSON-RPC line', { line: line.slice(0, 200), err: String(parseErr) })
              }
            }
            nl = buffer.indexOf('\n')
          }
        }
      } catch (err) {
        logger.warn('[hermes] stdout stream error', { err: String(err) })
      }
    })()
  }

  void child.exited.then((exitCode) => {
    for (const [, p] of pending) p.reject(new Error(`Hermes ACP exited (${exitCode})`))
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
 * Full-featured Hermes (`hermes acp`) adapter runtime:
 * spawns `hermes acp` over JSON-RPC 2.0 stdio via `HarnessSupervisor`
 * (`replaceEnv: true`, `buildExternalHarnessEnv()`), forwards `profile` and
 * `enabled_toolsets`, mounts `HarnessMcpBridge` via ACP `mcpServers`, enforces
 * ADR-9 `subagent_isolation === 'separate'`, and maps `delegate_task` to `AgentNode`.
 */
export class HermesRuntime implements ExternalRuntimeHandle {
  readonly harnessId = 'hermes' as const
  readonly harnessVersion = HERMES_ADAPTER_VERSION
  readonly rootId: string
  readonly sessionId: string
  readonly sessionLog: ExternalSessionLogAdapter
  readonly asks = new ExternalAskBroker()

  private state: HarnessState = 'down'
  private lastError: string | null = null
  private hermesCfg: HermesConfig
  private transport: HermesAcpTransport | null = null
  private hermesSessionId: string | null = null
  private activeTurn: {
    messageId: string
    resolve: (outcome: HermesTurnCompletedOutcome) => void
    reject: (err: Error) => void
    done: Promise<void>
  } | null = null
  private turnQueue: Array<{ run: () => Promise<void>; cancel: () => void }> = []
  private queueRunning = false
  private lastExitIsOom = false
  private readonly admittedMessageIds = new Set<string>()
  private readonly mapper: HermesEventMapper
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
  private readonly hooks: HermesRuntimeHooks
  private readonly cfg: Config
  readonly env: NodeJS.ProcessEnv

  constructor(options: {
    cfg: Config
    sessionId: string
    llmProxyPort?: number
    mcpBridge?: HarnessMcpBridge
    supervisor?: HarnessSupervisor
    hooks?: HermesRuntimeHooks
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
    this.hermesCfg = loadHermesEnvironment(this.env)
    const initialCompiled = parseExternalCompiledConfig(this.env)
    this.activeAgent = resolveExternalAgentName(initialCompiled, this.env)

    const notifyProjection = (reason: string) => {
      ;(this.hooks.onProjectionChanged ?? scheduleRuntimeProjectionPush)(reason)
    }

    this.sessionLog = new ExternalSessionLogAdapter({
      sessionId: this.sessionId,
      rootThreadId: this.rootId,
      harness: 'hermes',
      harnessVersion: HERMES_ADAPTER_VERSION,
      adapterVersion: HERMES_ADAPTER_VERSION,
      onProjectionChanged: notifyProjection,
    })
    this.mapper = new HermesEventMapper(this.sessionLog, notifyProjection)
    const initialModel = this.resolveAgentDefaultModel(initialCompiled, this.activeAgent) ?? this.hermesCfg.hermesModel
    if (initialModel) this.mapper.setModel(initialModel)
  }

  get lastStartError(): string | null {
    return this.lastError
  }

  get workspace(): string {
    return this.cfg.projectTarget || this.cfg.workspace || '/workspace'
  }

  setToolGuardCheck(fn: ((input: unknown) => string | null) | null): void {
    this.toolGuardCheck = fn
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
    return this.mapper.selectedModelName ?? this.hermesCfg.hermesModel
  }

  activeAgentName(): string {
    return this.activeAgent
  }

  deferReconfigure(): void {
    this.pendingReconfigure = true
  }

  private resolveAgentDefaultModel(compiled: CompiledAgentSet | null, agentName: string): string | null {
    return normalizeExternalModelId(compiled?.agent?.[agentName]?.model)
  }

  projectedSkillsDir(): string {
    return join(this.hermesCfg.hermesHome, 'skills')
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
    if (changed) {
      this.writeSoulFile(compiled)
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
      harnessId: 'hermes',
      runtimeStateDir: this.env.KORTIX_RUNTIME_STATE_DIR,
      llmProxyPort: this.llmProxyPort,
      supervisorToken: randomUUID(),
      traceparent,
      mcpTokenEnv: DEFAULT_MCP_TOKEN_ENV,
      mcpToken: this.mcpBridge?.token,
      baseEnv: this.env,
      extraAllowlistedEnv: {
        ...egressShimEnv(),
        HERMES_HOME: this.hermesCfg.hermesHome,
        HERMES_INFERENCE_PROVIDER: 'custom',
        CUSTOM_BASE_URL: `http://127.0.0.1:${this.llmProxyPort}/v1`,
        ...(this.hermesCfg.hermesHarnessOptions.profile ? { HERMES_PROFILE: this.hermesCfg.hermesHarnessOptions.profile } : {}),
      },
    })
  }

  buildMcpServersParam(): Array<{
    name: string
    type: 'http'
    url: string
    headers: Array<{ name: string; value: string }>
  }> {
    if (!this.mcpBridge) return []
    return [
      {
        name: 'kortix',
        type: 'http',
        url: this.mcpBridge.url,
        headers: [{ name: 'Authorization', value: `Bearer ${this.mcpBridge.token}` }],
      },
    ]
  }

  private writeSoulFile(compiled?: CompiledAgentSet | null, systemPrompt?: string): string {
    mkdirSync(this.hermesCfg.hermesHome, { recursive: true, mode: 0o700 })
    const cwd = this.cfg.projectTarget || this.cfg.workspace || '/workspace'
    const opts = this.hermesCfg.hermesHarnessOptions
    const resolvedCompiled = compiled !== undefined ? compiled : parseExternalCompiledConfig(this.env)
    const soulContent =
      systemPrompt ??
      buildExternalSystemPrompt({
        cwd,
        env: this.env,
        compiled: resolvedCompiled,
        agentName: this.activeAgent,
        subagentIsolation: opts.subagent_isolation ?? 'auto',
        skillsPrompt: formatExternalSkillsForPrompt(this.projectedSkills),
      })
    const soulPath = join(this.hermesCfg.hermesHome, 'SOUL.md')
    writeFileSync(soulPath, soulContent, { mode: 0o600 })
    return soulPath
  }

  writeConfig(modelOverride?: string | null, systemPrompt?: string): string {
    mkdirSync(this.hermesCfg.hermesHome, { recursive: true, mode: 0o700 })
    const configYamlPath = join(this.hermesCfg.hermesHome, 'config.yaml')
    // Hermes 0.19+ ignores OPENAI_BASE_URL and reads endpoint/default model from config.yaml.
    const lines = [
      'model:',
      '  provider: custom',
      `  base_url: http://127.0.0.1:${this.llmProxyPort}/v1`,
      `  api_key: ${LLM_PROXY_PLACEHOLDER_KEY}`,
      '  api_mode: chat_completions',
    ]
    const compiled = parseExternalCompiledConfig(this.env)
    const normalizedModel = normalizeExternalModelId(
      modelOverride ?? this.resolveAgentDefaultModel(compiled, this.activeAgent) ?? this.hermesCfg.hermesModel,
    )
    if (normalizedModel) {
      lines.push(`  default: ${JSON.stringify(normalizedModel)}`)
    }
    if (this.mcpBridge && this.mcpBridge.port > 0) {
      lines.push(
        'mcp_servers:',
        '  kortix:',
        `    url: ${JSON.stringify(this.mcpBridge.url)}`,
        '    headers:',
        `      Authorization: ${JSON.stringify(`Bearer ${this.mcpBridge.token}`)}`,
        '    timeout: 180',
        '    skip_preflight: true',
      )
    }
    writeFileSync(configYamlPath, `${lines.join('\n')}\n`, { mode: 0o600 })
    this.writeSoulFile(compiled, systemPrompt)
    return configYamlPath
  }

  async start(): Promise<void> {
    this.hermesCfg = loadHermesEnvironment(this.env)
    const compiled = parseExternalCompiledConfig(this.env)
    this.activeAgent = resolveExternalAgentName(compiled, this.env, this.activeAgent)
    const normalizedModel = this.resolveAgentDefaultModel(compiled, this.activeAgent) ?? normalizeExternalModelId(this.hermesCfg.hermesModel)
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
    const cwd = this.cfg.projectTarget || this.cfg.workspace || '/workspace'
    const opts = this.hermesCfg.hermesHarnessOptions
    const developerInstructions = buildExternalSystemPrompt({
      cwd,
      env: this.env,
      compiled,
      agentName: this.activeAgent,
      subagentIsolation: opts.subagent_isolation ?? 'auto',
      skillsPrompt: formatExternalSkillsForPrompt(this.projectedSkills),
    })
    this.writeConfig(normalizedModel, developerInstructions)

    const binaryPath = this.hermesCfg.hermesExecutablePath
    if (!binaryPath) {
      this.state = 'down'
      this.lastError = 'Hermes binary not found'
      throw new Error(this.lastError)
    }

    const subprocessEnv = this.buildSubprocessEnv()
    const toolsets = resolveEffectiveHermesToolsets(opts)
    // Hermes ACP only accepts --accept-hooks (no --profile / --disable-toolset CLI flags);
    // profile and toolsets are passed via session/new below.
    const args = ['acp', '--accept-hooks']

    const transport = this.hooks.createTransport
      ? await this.hooks.createTransport({ binaryPath, args, cwd, env: subprocessEnv, supervisor: this.supervisor })
      : await createStdioHermesAcpTransport({ binaryPath, args, cwd, env: subprocessEnv, supervisor: this.supervisor })

    this.transport = transport
    this.lastExitIsOom = false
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
      const isOom = exitCode === 137 || signal === 'SIGKILL'
      this.lastExitIsOom = isOom
      this.mapper.noteProcessExited(exitCode, signal)
      if (this.activeTurn) {
        this.activeTurn.reject(new Error(`Hermes ACP exited (${exitCode ?? signal ?? 'unknown'})`))
      }
      this.transport = null
      this.state = 'down'
    })

    await transport.sendRequest('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'kortix-sandbox-agent-server', title: 'Kortix Daemon', version: HERMES_ADAPTER_VERSION },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    })

    const mcpServers = this.buildMcpServersParam()
    if (normalizedModel) this.mapper.setModel(normalizedModel)
    const startedSession = (await transport.sendRequest('session/new', {
      cwd,
      mcpServers,
      ...(opts.profile ? { profile: opts.profile } : {}),
      ...(toolsets.enabledToolsets !== undefined ? { enabled_toolsets: toolsets.enabledToolsets } : {}),
      ...(toolsets.disabledToolsets.length > 0 ? { disabled_toolsets: toolsets.disabledToolsets } : {}),
      ...(normalizedModel ? { model: normalizedModel } : {}),
      developerInstructions,
    })) as { sessionId?: string; session_id?: string } | undefined

    this.sessionBaselineAgent = this.activeAgent
    this.lastPromptedAgent = this.activeAgent
    this.hermesSessionId =
      startedSession?.sessionId ?? startedSession?.session_id ?? this.mapper.nativeSessionId ?? this.rootId
    this.mapper.setNativeSessionId(this.hermesSessionId)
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
      this.hermesCfg = loadHermesEnvironment(this.env)
      this.llmProxyPort = Number(this.env.KORTIX_LLM_PROXY_PORT) || this.llmProxyPort
      const compiled = parseExternalCompiledConfig(this.env)
      this.activeAgent = resolveExternalAgentName(compiled, this.env, this.activeAgent)
      const effectiveModel = this.resolveAgentDefaultModel(compiled, this.activeAgent) ?? this.hermesCfg.hermesModel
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

  private async handleServerRequest(req: HermesJsonRpcServerRequest): Promise<void> {
    const transport = this.transport
    if (!transport) return
    const params = req.params ?? {}
    if (req.method === 'session/request_permission' || req.method === 'permission/request') {
      const toolCall = (params.toolCall as Record<string, unknown> | undefined) ?? params
      const toolName =
        (typeof toolCall.title === 'string' && toolCall.title) ||
        (typeof params.permission === 'string' && params.permission) ||
        'tool'

      // Turn guards always take precedence over approval policy.
      const guardBlock = this.toolGuardCheck?.(params)
      if (guardBlock) {
        this.sessionLog.updateAgentActivity({
          id: this.rootId,
          attention: null,
          liveness: 'working',
          currentTool: toolName,
          currentAction: `Blocked ${toolName}: ${guardBlock}`,
          turnActive: true,
        })
        await transport.sendResponse(req.id, { outcome: { outcome: 'cancelled' } }).catch(() => {})
        return
      }

      const approvalPolicy = this.hermesCfg.hermesHarnessOptions.approval_policy ?? 'on-request'
      const policyDecision = decideHermesPermission(approvalPolicy, params)
      if (policyDecision.decision === 'allow') {
        this.sessionLog.updateAgentActivity({
          id: this.rootId,
          attention: null,
          liveness: 'working',
          currentTool: toolName,
          currentAction: `Auto-approved ${toolName} (${approvalPolicy})`,
          turnActive: true,
        })
        await transport
          .sendResponse(req.id, { outcome: { outcome: 'selected', optionId: policyDecision.optionId } })
          .catch(() => {})
        return
      }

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
        patterns: [],
        callID: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined,
        tool: toolName,
        args: params,
        onStateChanged: () => scheduleRuntimeProjectionPush('hermes-approval'),
      })
      this.sessionLog.updateAgentActivity({
        id: this.rootId,
        attention: null,
        liveness: 'working',
        currentAction: reply === 'reject' ? `Declined ${toolName}` : `Approved ${toolName}`,
        turnActive: true,
      })
      const outcome =
        reply === 'reject'
          ? { outcome: { outcome: 'cancelled' } }
          : {
              outcome: {
                outcome: 'selected',
                optionId: pickHermesPermissionOptionId(
                  params,
                  reply === 'always' ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always'],
                  reply === 'always' ? 'allow_always' : 'allow_once',
                ),
              },
            }
      await transport.sendResponse(req.id, outcome).catch(() => {})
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
        this.mapper.setModel(agentModel ?? this.hermesCfg.hermesModel)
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
      ? { provider: input.model.providerID, model: input.model.modelID, api: 'openai-chat' }
      : parsedAgentModel
        ? { provider: parsedAgentModel.providerID, model: parsedAgentModel.modelID, api: 'openai-chat' }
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
        (needsAgentDelta || switchedInTurn ? normalizeExternalModelId(this.hermesCfg.hermesModel) : null)
      const turnModelRef = input.model
        ? { provider: input.model.providerID, model: input.model.modelID, api: 'openai-chat' }
        : turnModel
          ? (() => {
              const parsed = parseExternalModelRef(turnModel)
              return parsed ? { provider: parsed.providerID, model: parsed.modelID, api: 'openai-chat' } : null
            })()
          : null

      const assistantMessageId = mintWireMessageId({ after: [messageId] })
      const trace = createTurnTraceContext({
        inboundTraceparent: input.traceparent,
        harnessId: 'hermes',
        sessionId: this.sessionId,
        messageId,
      })

      this.mapper.beginTurn(assistantMessageId, messageId, turnModelRef)
      if (turnModel) {
        this.mapper.setModel(turnModel)
      } else if (switchedInTurn) {
        this.mapper.setModel(this.hermesCfg.hermesModel)
      }
      const beginFn = this.hooks.onTurnBegin ?? relayTurnBegin
      const endFn = this.hooks.onTurnEnd ?? relayTurnEnd
      this.turnOrder.begin(messageId, beginFn(this.rootId, messageId))

      let resolveOutcome!: (outcome: HermesTurnCompletedOutcome) => void
      let rejectOutcome!: (err: Error) => void
      const outcomePromise = new Promise<HermesTurnCompletedOutcome>((resolve, reject) => {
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
          if (!transport) throw new Error('Hermes ACP transport is unavailable')
          const cwd = this.cfg.projectTarget || this.cfg.workspace || '/workspace'
          const agentDelta = needsAgentDelta
            ? buildAgentSwitchSystemDelta({
                agentName: this.activeAgent,
                compiled: turnCompiled,
                cwd,
                env: this.env,
                subagentIsolation: this.hermesCfg.hermesHarnessOptions.subagent_isolation ?? 'auto',
              })
            : null
          const agentSkillsDelta = needsAgentDelta ? formatExternalSkillsForPrompt(this.projectedSkills) : ''
          const combinedSystem = [agentDelta, agentSkillsDelta, input.system?.trim()].filter(Boolean).join('\n\n')
          const effectiveText = prependTurnSystem(text, combinedSystem || null)
          this.lastPromptedAgent = this.activeAgent
          const promptPromise = transport
            .sendRequest('session/prompt', {
              sessionId: this.hermesSessionId ?? this.rootId,
              prompt: [{ type: 'text', text: effectiveText }],
              ...(turnModel ? { model: turnModel } : {}),
            })
            .then((result) => {
              const completed = this.mapper.completeFromPromptResult(result)
              if (this.activeTurn?.messageId === messageId) {
                this.activeTurn.resolve(completed)
              }
            })
            .catch((err: unknown) => {
              const error = err instanceof Error ? err : new Error(String(err))
              if (this.activeTurn?.messageId === messageId) {
                this.activeTurn.reject(error)
              }
            })
          void promptPromise

          const outcome = await outcomePromise
          finalText = outcome.finalText
          if (outcome.status === 'interrupted') {
            interrupted = true
          } else if (outcome.status === 'failed') {
            turnStatus = 'error'
            turnError = { name: 'HermesError', message: outcome.errorMessage ?? 'Hermes turn failed' }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (!this.lastExitIsOom && this.sessionLog.getMessage(assistantMessageId)?.status === 'streaming') {
            this.sessionLog.completeAssistantMessage(this.rootId, assistantMessageId, {
              status: 'error',
              finish: 'error',
              error: { code: 'hermes_error', message: msg },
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
                ...(this.lastExitIsOom ? { error: { code: 'oom_killed', message: 'Hermes killed by OOM' } } : {}),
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
              turnOutcome = interrupted ? 'aborted' : turnStatus === 'error' ? 'error' : 'completed'
              this.activeTurn = null
              markDone()
            }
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
      logger.warn('[hermes] queued turn failed', { err: err instanceof Error ? err.message : String(err) })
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
    await this.admit({ ...input, messageId })
    return 'steered'
  }

  async abort(): Promise<void> {
    for (const queued of this.turnQueue.splice(0)) queued.cancel()
    this.asks.parkAll()
    const current = this.activeTurn
    if (!current) return
    if (this.transport) {
      await this.transport
        .sendNotification('session/cancel', { sessionId: this.hermesSessionId ?? this.rootId })
        .catch(() => {})
    }
    current.resolve({ turnId: null, status: 'interrupted', finalText: '' })
    await Promise.race([current.done, Bun.sleep(2_000)])
  }

  async compact(): Promise<void> {
    if (this.transport) {
      await this.transport.sendRequest('session/compact', { sessionId: this.hermesSessionId ?? this.rootId })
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
        native_session_id: this.hermesSessionId,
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
          harness_options: this.hermesCfg.hermesHarnessOptions,
          supervisor_token_env: KORTIX_SUPERVISOR_TOKEN_ENV,
        },
      },
      sessions: {
        known: true,
        value: threads.map((t) => ({
          id: t.thread_id,
          title: t.title ?? 'Hermes',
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
