import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { CompiledAgentSet, RuntimeCapability } from '@kortix/api-contract/runtime-relay'
import { mintWireMessageId } from '@kortix/sdk/wire-message-id'
import type { Config } from '@/lib/config/config'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { logger } from '@/lib/log/logger'
import { egressShimEnv } from '@/services/egress-shim'
import { kortixEventBus } from '@/services/event-bus/kortix-event-bus'
import { ExternalAskBroker } from '../shared/external-asks'
import {
  createExternalBlobStore,
  type ExternalBlobRemoteUploadHook,
  type ExternalBlobStore,
} from '../shared/external-blob-store'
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
import { DEEPSEEK_HARNESS_ADAPTER_VERSION, loadDeepSeekHarnessEnvironment, type DeepSeekHarnessConfig } from './config'
import {
  buildDshCliArgs,
  DSH_LLM_PROVIDER_ID,
  normalizeDshModelId,
  writeDshConfigYaml,
  type DshProfileConfig,
} from './profile-config'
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

  if (child.stderr && typeof child.stderr !== 'number') {
    const errReader = child.stderr.getReader()
    const errDecoder = new TextDecoder()
    let errBuf = ''
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await errReader.read()
          if (done) break
          errBuf += errDecoder.decode(value, { stream: true })
          let nl = errBuf.indexOf('\n')
          while (nl !== -1) {
            const line = errBuf.slice(0, nl).trim()
            errBuf = errBuf.slice(nl + 1)
            if (line) logger.warn('[deepseek-harness] stderr', { line: line.slice(0, 500) })
            nl = errBuf.indexOf('\n')
          }
        }
        const tail = errBuf.trim()
        if (tail) logger.warn('[deepseek-harness] stderr', { line: tail.slice(0, 500) })
      } catch {
        // Ignore stderr pipe teardown on exit.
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
  private turnQueue: Array<{ run: () => Promise<void>; cancel: () => void }> = []
  private queueRunning = false
  private lastExitIsOom = false
  private activeConfiguredModel: string | null = null
  private registeredModels = new Set<string>()
  private readonly knownModels = new Set<string>()
  private readonly retiringTransports = new WeakSet<DshTransport>()
  private startPromise: Promise<void> | null = null
  private reloadPromise: Promise<void> | null = null
  private lifecycleEpoch = 0
  private readonly admittedMessageIds = new Set<string>()
  private readonly mapper: DeepSeekEventMapper
  private readonly turnOrder = turnEndAfterBegin()
  private lastEndedTurn: { message_id: string | null; status: 'idle' | 'error'; error?: { message: string } } | null = null
  private llmProxyPort: number
  private activeAgent: string
  private sessionBaselineAgent: string | null = null
  private lastPromptedAgent: string | null = null
  private lastConfigAgent: string | null = null
  private appliedBridgeAgent: string | null = null
  private pendingReconfigure = false
  private reconfigurePromise: Promise<void> | null = null
  private projectedSkills: ProjectedExternalSkill[] = []
  private skillsLoadedAgent: string | null = null
  readonly mcpBridge?: HarnessMcpBridge
  private readonly supervisor: HarnessSupervisor
  private readonly hooks: DeepSeekRuntimeHooks
  private readonly cfg: Config
  readonly env: NodeJS.ProcessEnv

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
    const initialCompiled = parseExternalCompiledConfig(this.env)
    this.activeAgent = resolveExternalAgentName(initialCompiled, this.env)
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
    const initialModel = this.resolveAgentDefaultModel(initialCompiled, this.activeAgent) ?? this.dshCfg.dshModel
    if (initialModel) this.mapper.setModel(initialModel)
  }

  get lastStartError(): string | null {
    return this.lastError
  }

  get workspace(): string {
    return this.cfg.projectTarget || this.cfg.workspace || '/workspace'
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
    return join(this.dshCfg.dshStateDir, 'skills')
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
      ensureFrontmatter: true,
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
        DSH_SKILLS_DIR: this.projectedSkillsDir(),
        DSH_TELEMETRY_DISABLED: '1',
        DSH_PERMISSION_MODE: 'workspace-write',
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

  writeConfig(modelOverride?: string | null, extraModels: readonly string[] = []): {
    path: string
    config: DshProfileConfig
    yaml: string
    registeredModels: string[]
  } {
    const opts = this.dshCfg.dshHarnessOptions
    const cwd = this.cfg.projectTarget || this.cfg.workspace || '/workspace'
    const compiled = parseExternalCompiledConfig(this.env)
    const agentDefaultModel = this.resolveAgentDefaultModel(compiled, this.activeAgent)
    const selected = modelOverride ?? agentDefaultModel ?? this.dshCfg.dshModel
    const compiledAgentModels = Object.values(compiled?.agent ?? {})
      .map((spec) => normalizeExternalModelId(spec?.model))
      .filter((m): m is string => Boolean(m))
    const mergedExtras = [...this.knownModels, ...extraModels, ...compiledAgentModels]
    if (this.dshCfg.dshModel) mergedExtras.push(this.dshCfg.dshModel)
    const systemPrompt = buildExternalSystemPrompt({
      cwd,
      env: this.env,
      compiled,
      agentName: this.activeAgent,
      subagentIsolation: opts.subagent_isolation ?? 'auto',
      skillsPrompt: formatExternalSkillsForPrompt(this.projectedSkills),
    })
    const written = writeDshConfigYaml(this.dshCfg.dshStateDir, {
      mode: opts.mode,
      plugins: opts.plugins,
      subagentIsolation: opts.subagent_isolation,
      llmProxyPort: this.llmProxyPort,
      model: selected,
      extraModels: mergedExtras,
      workspaceRoot: cwd,
      dshExecutablePath: this.dshCfg.dshExecutablePath,
      mcpUrl: this.mcpBridge?.url,
      mcpTokenEnv: DEFAULT_MCP_TOKEN_ENV,
      billionContextCacheDir: this.dshCfg.dshBillionContextCacheDir,
      systemPrompt,
      skillsDir: this.projectedSkillsDir(),
    })
    this.lastProfileConfig = written.config
    this.lastConfigAgent = this.activeAgent
    this.activeConfiguredModel = normalizeDshModelId(selected)
    this.registeredModels = new Set(written.registeredModels)
    for (const modelId of written.registeredModels) {
      this.knownModels.add(modelId)
    }
    return written
  }

  private async reloadTransportForModel(model: string): Promise<void> {
    if (this.reloadPromise) {
      await this.reloadPromise
      if (this.activeConfiguredModel === model && this.transport && this.state === 'ok') return
    }
    const task = (async () => {
      const epoch = this.lifecycleEpoch
      this.knownModels.add(model)
      const previous = this.transport
      if (previous) {
        this.retiringTransports.add(previous)
        this.transport = null
        await previous.close().catch(() => {})
      }
      if (this.lifecycleEpoch !== epoch) return
      await this.start(model)
    })()
    this.reloadPromise = task
    try {
      await task
    } finally {
      if (this.reloadPromise === task) this.reloadPromise = null
    }
  }

  async start(initialModelOverride?: string | null): Promise<void> {
    if (this.startPromise) {
      await this.startPromise
      return
    }
    const epoch = this.lifecycleEpoch
    const task = this.startInternal(initialModelOverride, epoch)
    this.startPromise = task
    try {
      await task
    } finally {
      if (this.startPromise === task) this.startPromise = null
    }
  }

  private async startInternal(initialModelOverride: string | null | undefined, epoch: number): Promise<void> {
    this.dshCfg = loadDeepSeekHarnessEnvironment(this.env)
    const compiled = parseExternalCompiledConfig(this.env)
    this.activeAgent = resolveExternalAgentName(compiled, this.env, this.activeAgent)
    mkdirSync(this.dshCfg.dshStateDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.dshCfg.dshBillionContextCacheDir, { recursive: true, mode: 0o700 })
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
    const written = this.writeConfig(initialModelOverride)
    if (this.activeConfiguredModel) this.mapper.setModel(this.activeConfiguredModel)
    this.sessionBaselineAgent = this.activeAgent
    this.lastPromptedAgent = this.activeAgent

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

    if (this.lifecycleEpoch !== epoch) {
      this.retiringTransports.add(transport)
      await transport.close().catch(() => {})
      return
    }

    this.transport = transport
    this.lastExitIsOom = false
    transport.onEvent((ev) => {
      this.mapper.handleEventSync(
        ev,
        (outcome) => {
          if (this.activeTurn) this.activeTurn.resolve(outcome)
        },
        (err) => {
          if (this.activeTurn) this.activeTurn.reject(err)
        },
      )
    })
    transport.onServerRequest((req) => {
      void this.handleServerRequest(req)
    })
    transport.onExit(({ exitCode, signal }) => {
      if (this.retiringTransports.has(transport)) return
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
      protocolVersion: 1,
      clientInfo: { name: 'kortix-sandbox-agent-server', version: DEEPSEEK_HARNESS_ADAPTER_VERSION },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    })) as { session_id?: string; sessionId?: string } | undefined

    const startedSession = (await transport.sendRequest('session/new', {
      cwd,
      mcpServers: this.buildMcpServersParam(),
    })) as { session_id?: string; sessionId?: string } | undefined

    if (this.lifecycleEpoch !== epoch) {
      this.retiringTransports.add(transport)
      if (this.transport === transport) this.transport = null
      await transport.close().catch(() => {})
      return
    }
    this.nativeSessionId =
      startedSession?.sessionId ??
      startedSession?.session_id ??
      initResp?.sessionId ??
      initResp?.session_id ??
      this.mapper.nativeSessionId ??
      this.rootId
    this.mapper.setNativeSessionId(this.nativeSessionId)
    this.state = 'ok'
    this.lastError = null
  }

  async stop(options?: { keepMcpBridge?: boolean }): Promise<void> {
    this.lifecycleEpoch += 1
    for (const queued of this.turnQueue.splice(0)) queued.cancel()
    this.asks.parkAll()
    if (this.transport) {
      this.retiringTransports.add(this.transport)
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
      this.dshCfg = loadDeepSeekHarnessEnvironment(this.env)
      this.llmProxyPort = Number(this.env.KORTIX_LLM_PROXY_PORT) || this.llmProxyPort
      const compiled = parseExternalCompiledConfig(this.env)
      this.activeAgent = resolveExternalAgentName(compiled, this.env, this.activeAgent)
      const effectiveModel = this.resolveAgentDefaultModel(compiled, this.activeAgent) ?? this.dshCfg.dshModel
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

  private async handleServerRequest(req: DshJsonRpcServerRequest): Promise<void> {
    const transport = this.transport
    if (!transport) return
    const params = req.params ?? {}
    if (
      req.method === 'session/request_permission' ||
      req.method === 'tool/requestApproval' ||
      req.method === 'permission/request'
    ) {
      const toolCall = (params.toolCall as Record<string, unknown> | undefined) ?? params
      const toolName =
        (typeof toolCall.title === 'string' && toolCall.title) ||
        (typeof params.tool === 'string' && params.tool) ||
        (typeof params.permission === 'string' && params.permission) ||
        'tool'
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
        callID:
          typeof toolCall.toolCallId === 'string'
            ? toolCall.toolCallId
            : typeof params.call_id === 'string'
              ? params.call_id
              : undefined,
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
      if (req.method === 'session/request_permission') {
        // @deepseek-ai/dsh-acp only exposes optionId 'allow-once' and 'reject-once'.
        const outcome =
          reply === 'reject'
            ? { outcome: { outcome: 'cancelled' } }
            : { outcome: { outcome: 'selected', optionId: 'allow-once' } }
        await transport.sendResponse(req.id, outcome).catch(() => {})
        return
      }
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
    if (this.reloadPromise) {
      await this.reloadPromise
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
        this.mapper.setModel(agentModel ?? this.dshCfg.dshModel)
      }
    }
    const explicitModel = resolvePromptModelId(input.model)
    const initialAgentModel = this.resolveAgentDefaultModel(initialCompiled, this.busy() ? targetAgent : this.activeAgent)
    const startModel = explicitModel ?? initialAgentModel
    if (this.state !== 'ok' || !this.transport) {
      await this.start(startModel)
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
        const needsAgentDelta = this.activeAgent !== this.sessionBaselineAgent || this.activeAgent !== this.lastPromptedAgent
        const requestedModel =
          explicitModel ??
          agentModel ??
          (needsAgentDelta || switchedInTurn ? normalizeExternalModelId(this.dshCfg.dshModel) : null)
        const turnModelRef = input.model
          ? { provider: input.model.providerID, model: input.model.modelID, api: 'openai-chat' }
          : requestedModel
            ? (() => {
                const parsed = parseExternalModelRef(requestedModel)
                return parsed ? { provider: parsed.providerID, model: parsed.modelID, api: 'openai-chat' } : null
              })()
            : null

        const assistantMessageId = mintWireMessageId({ after: [messageId] })
        const trace = createTurnTraceContext({
          inboundTraceparent: input.traceparent,
          harnessId: 'deepseek-harness',
          sessionId: this.sessionId,
          messageId,
        })

        this.mapper.beginTurn(assistantMessageId, messageId, turnModelRef)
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
            if (!this.transport) throw new Error('DeepSeek Harness transport is unavailable')
            if (this.activeAgent !== this.lastConfigAgent) {
              this.writeConfig(this.activeConfiguredModel)
            }
            if (requestedModel && requestedModel !== this.activeConfiguredModel) {
              if (this.registeredModels.has(requestedModel)) {
                try {
                  await this.transport.sendRequest('session/set_config_option', {
                    sessionId: this.nativeSessionId ?? this.rootId,
                    configId: 'model',
                    value: JSON.stringify([DSH_LLM_PROVIDER_ID, requestedModel]),
                  })
                  this.activeConfiguredModel = requestedModel
                  this.mapper.setModel(requestedModel)
                } catch (err) {
                  logger.warn('[deepseek-harness] session/set_config_option failed; reloading profile config', {
                    model: requestedModel,
                    err: err instanceof Error ? err.message : String(err),
                  })
                  await this.reloadTransportForModel(requestedModel)
                }
              } else {
                await this.reloadTransportForModel(requestedModel)
              }
            }
            const transport = this.transport
            if (!transport) throw new Error('DeepSeek Harness transport is unavailable')
            const nativeSessionId = this.nativeSessionId ?? this.rootId
            const cwd = this.cfg.projectTarget || this.cfg.workspace || '/workspace'
            const agentDelta = needsAgentDelta
              ? buildAgentSwitchSystemDelta({
                  agentName: this.activeAgent,
                  compiled: turnCompiled,
                  cwd,
                  env: this.env,
                  subagentIsolation: this.dshCfg.dshHarnessOptions.subagent_isolation ?? 'auto',
                })
              : null
            const agentSkillsDelta = needsAgentDelta ? formatExternalSkillsForPrompt(this.projectedSkills) : ''
            const combinedSystem = [agentDelta, agentSkillsDelta, input.system?.trim()].filter(Boolean).join('\n\n')
            const promptText = prependTurnSystem(text, combinedSystem || null)
            this.lastPromptedAgent = this.activeAgent
            const promptPromise = transport
              .sendRequest('session/prompt', {
                sessionId: nativeSessionId,
                prompt: [{ type: 'text', text: promptText }],
              })
              .then(async (result) => {
                await this.mapper.flushPendingOffloads()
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
      logger.warn('[deepseek-harness] queued turn failed', { err: err instanceof Error ? err.message : String(err) })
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
        .sendNotification('session/cancel', { sessionId: this.nativeSessionId ?? this.rootId })
        .catch(() => {})
    }
    current.resolve({ turnId: null, status: 'interrupted', finalText: '' })
    await Promise.race([current.done, Bun.sleep(2_000)])
  }

  async compact(): Promise<void> {
    // @deepseek-ai/dsh-acp has no manual session/compact RPC; billion-context handles compression.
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
        current: this.activeAgent,
        value: listExternalAgents(this.harnessId, this.env),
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
