import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { CanUseTool, Options as ClaudeSdkOptions, PermissionResult, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { claudeAgentModelId, isClaudeAgentModelRef } from '@kortix/api-contract/claude-agent'
import type { CompiledAgentSet, RuntimeCapability } from '@kortix/api-contract/runtime-relay'
import type { RuntimeQuestion } from '@kortix/api-contract/transcript'
import { mintWireMessageId } from '@kortix/sdk/wire-message-id'
import type { Config } from '@/lib/config/config'
import { logger } from '@/lib/log/logger'
import { egressShimEnv } from '@/services/egress-shim'
import { kortixEventBus } from '@/services/event-bus/kortix-event-bus'
import { ExternalAskBroker } from '../shared/external-asks'
import {
  buildExternalHarnessEnv,
  normalizeExternalModelId,
  resolvePromptModelId,
} from '../shared/external-env'
import { buildExternalSystemPrompt, parseExternalCompiledConfig, resolveExternalAgentName } from '../shared/external-prompt'
import {
  discoverExternalSkills,
  formatExternalSkillsForPrompt,
  projectExternalSkills,
  type ProjectedExternalSkill,
} from '../shared/external-skills'
import { ExternalSessionLogAdapter } from '../shared/external-session-log'
import {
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
import { KORTIX_SUPERVISOR_TOKEN_ENV } from '../shared/supervisor'
import { relayTurnBegin, relayTurnEnd, turnEndAfterBegin } from '../shared/turn-relay'
import type { HarnessState } from '../contract/lifecycle-contract'
import type { RuntimePromptInput } from '../contract/turns'
import { CLAUDE_CODE_ADAPTER_VERSION, loadClaudeCodeEnvironment, type ClaudeCodeConfig } from './config'
import { ClaudeCodeEventMapper } from './mapper'

export type ClaudeSdkQueryFn = (params: {
  prompt: string
  options?: ClaudeSdkOptions
}) => AsyncIterable<SDKMessage> & { interrupt?: () => Promise<unknown>; close?: () => void }

export interface ClaudeCodeRuntimeHooks {
  queryFn?: ClaudeSdkQueryFn
  onTurnBegin?: typeof relayTurnBegin
  onTurnEnd?: typeof relayTurnEnd
  onProjectionChanged?: (reason: string) => void
}

async function defaultQueryFn(params: { prompt: string; options?: ClaudeSdkOptions }) {
  const sdk = await import('@anthropic-ai/claude-agent-sdk')
  return sdk.query(params)
}

function toAskQuestions(input: Record<string, unknown>): RuntimeQuestion[] {
  const rawList = Array.isArray(input.questions) ? input.questions : []
  return rawList.map((item, idx) => {
    const q = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    const options = Array.isArray(q.options)
      ? q.options.map((opt) => {
          if (typeof opt === 'string') return { label: opt, description: '' }
          const o = opt as Record<string, unknown>
          return {
            label: typeof o.label === 'string' ? o.label : String(o.value ?? ''),
            description: typeof o.description === 'string' ? o.description : '',
          }
        })
      : []
    return {
      question: typeof q.question === 'string' ? q.question : `Question ${idx + 1}`,
      header: typeof q.header === 'string' ? q.header : 'Question',
      options,
      ...(q.multiple === true || q.multiSelect === true ? { multiple: true } : {}),
    }
  })
}

/**
 * Full-featured native Claude Code adapter runtime:
 * runs `@anthropic-ai/claude-agent-sdk` with all native tools, `CLAUDE.md`,
 * native subagents / Agent Teams, isolated `CLAUDE_CONFIG_DIR`, localhost
 * `llm-proxy`, `HarnessMcpBridge`, and `ExternalSessionLogAdapter`.
 */
export class ClaudeCodeRuntime implements ExternalRuntimeHandle {
  readonly harnessId = 'claude-code' as const
  readonly rootId: string
  readonly sessionId: string
  readonly sessionLog: ExternalSessionLogAdapter
  readonly asks = new ExternalAskBroker()

  private state: HarnessState = 'down'
  private lastError: string | null = null
  private claudeCfg: ClaudeCodeConfig
  private readonly mapper: ClaudeCodeEventMapper
  private readonly turnOrder = turnEndAfterBegin()
  private readonly admittedMessageIds = new Set<string>()
  private activeTurn: {
    messageId: string
    abortController: AbortController
    queryStream?: { interrupt?: () => Promise<unknown>; close?: () => void }
    done: Promise<void>
  } | null = null
  private turnQueue: Array<{ run: () => Promise<void>; cancel: () => void }> = []
  private queueRunning = false
  private lastEndedTurn: { message_id: string | null; status: 'idle' | 'error'; error?: { message: string } } | null = null
  private llmProxyPort: number
  private activeAgent: string
  private activeAgentModel: string | null = null
  private switchedModelOverride: string | null = null
  private appliedBridgeAgent: string | null = null
  private pendingReconfigure = false
  private reconfigurePromise: Promise<void> | null = null
  private projectedSkills: ProjectedExternalSkill[] = []
  private skillsLoadedAgent: string | null = null
  private toolGuardCheck: ((input: unknown) => string | null) | null = null
  readonly mcpBridge?: HarnessMcpBridge
  private readonly hooks: ClaudeCodeRuntimeHooks
  private readonly cfg: Config
  readonly env: NodeJS.ProcessEnv

  constructor(options: {
    cfg: Config
    sessionId: string
    llmProxyPort?: number
    mcpBridge?: HarnessMcpBridge
    hooks?: ClaudeCodeRuntimeHooks
    env?: NodeJS.ProcessEnv
  }) {
    this.cfg = options.cfg
    this.env = options.env ?? process.env
    this.sessionId = options.sessionId
    this.rootId = options.sessionId
    this.llmProxyPort = options.llmProxyPort ?? (Number(this.env.KORTIX_LLM_PROXY_PORT) || 4319)
    this.mcpBridge = options.mcpBridge
    this.hooks = options.hooks ?? {}
    this.claudeCfg = loadClaudeCodeEnvironment(this.env)
    const compiled = parseExternalCompiledConfig(this.env)
    this.activeAgent = resolveExternalAgentName(compiled, this.env)
    this.activeAgentModel = this.resolveAgentDefaultModel(compiled, this.activeAgent)

    const notifyProjection = (reason: string) => {
      ;(this.hooks.onProjectionChanged ?? scheduleRuntimeProjectionPush)(reason)
    }

    this.sessionLog = new ExternalSessionLogAdapter({
      sessionId: this.sessionId,
      rootThreadId: this.rootId,
      harness: 'claude-code',
      harnessVersion: CLAUDE_CODE_ADAPTER_VERSION,
      adapterVersion: CLAUDE_CODE_ADAPTER_VERSION,
      onProjectionChanged: notifyProjection,
    })
    this.mapper = new ClaudeCodeEventMapper(this.sessionLog, notifyProjection)
  }

  get harnessVersion(): string {
    return this.mapper.nativeVersion ?? CLAUDE_CODE_ADAPTER_VERSION
  }

  get workspace(): string {
    return this.cfg.projectTarget || this.cfg.workspace || '/workspace'
  }

  setToolGuardCheck(fn: ((input: unknown) => string | null) | null): void {
    this.toolGuardCheck = fn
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
    return null
  }

  selectedModel(): string | null {
    return this.switchedModelOverride ?? this.mapper.selectedModelName ?? this.activeAgentModel ?? this.claudeCfg.claudeModel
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
    return join(this.claudeCfg.claudeConfigDir, 'skills')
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
    this.activeAgentModel = this.resolveAgentDefaultModel(compiled, targetAgent)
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

  async start(): Promise<void> {
    this.claudeCfg = loadClaudeCodeEnvironment(this.env)
    const compiled = parseExternalCompiledConfig(this.env)
    this.activeAgent = resolveExternalAgentName(compiled, this.env, this.activeAgent)
    this.activeAgentModel = this.resolveAgentDefaultModel(compiled, this.activeAgent)
    mkdirSync(this.claudeCfg.claudeConfigDir, { recursive: true, mode: 0o700 })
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
    this.state = 'ok'
    this.lastError = null
  }

  async stop(options?: { keepMcpBridge?: boolean }): Promise<void> {
    await this.abort()
    this.asks.parkAll()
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
      this.claudeCfg = loadClaudeCodeEnvironment(this.env)
      this.llmProxyPort = Number(this.env.KORTIX_LLM_PROXY_PORT) || this.llmProxyPort
      mkdirSync(this.claudeCfg.claudeConfigDir, { recursive: true, mode: 0o700 })
      const compiled = parseExternalCompiledConfig(this.env)
      this.activeAgent = resolveExternalAgentName(compiled, this.env, this.activeAgent)
      this.activeAgentModel = this.resolveAgentDefaultModel(compiled, this.activeAgent)
      this.switchedModelOverride = null
      await this.reloadSkills()
      if (this.mcpBridge) {
        await this.mcpBridge.reconfigure({
          agentName: this.activeAgent,
          compiledConfig: compiled,
          env: this.env,
        })
        this.appliedBridgeAgent = this.activeAgent
      }
    })()
    this.reconfigurePromise = task
    try {
      await task
    } finally {
      if (this.reconfigurePromise === task) this.reconfigurePromise = null
    }
  }

  /** Build strict allowlisted subprocess environment for Claude Code CLI. */
  buildSubprocessEnv(
    traceparent?: string,
    options?: { claudeOAuthPassthrough?: boolean },
  ): Record<string, string> {
    const claudeOAuthPassthrough =
      options?.claudeOAuthPassthrough ?? isClaudeAgentModelRef(normalizeExternalModelId(this.claudeCfg.claudeModel))
    return buildExternalHarnessEnv({
      harnessId: 'claude-code',
      runtimeStateDir: this.env.KORTIX_RUNTIME_STATE_DIR,
      llmProxyPort: this.llmProxyPort,
      supervisorToken: randomUUID(),
      traceparent,
      mcpToken: this.mcpBridge?.token,
      baseEnv: this.env,
      claudeOAuthPassthrough,
      extraAllowlistedEnv: {
        ...egressShimEnv(),
        CLAUDE_CONFIG_DIR: this.claudeCfg.claudeConfigDir,
        CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
      },
    })
  }

  buildSdkOptions(input: {
    promptInput: RuntimePromptInput
    assistantMessageId: string
    abortController: AbortController
    traceparent: string
  }): ClaudeSdkOptions {
    const opts = this.claudeCfg.claudeHarnessOptions
    const cwd = input.promptInput.directory?.trim() || this.cfg.projectTarget || this.cfg.workspace || '/workspace'
    const isolation = opts.subagent_isolation ?? 'auto'
    const compiled = parseExternalCompiledConfig(this.env)
    const effectiveAgent = input.promptInput.agent
      ? resolveExternalAgentSwitch(compiled, this.activeAgent, input.promptInput.agent).agentName
      : this.activeAgent
    const systemAdditions = [
      buildExternalSystemPrompt({
        cwd,
        env: this.env,
        compiled,
        agentName: effectiveAgent,
        subagentIsolation: isolation,
        skipProjectInstructions: true,
        skillsPrompt: formatExternalSkillsForPrompt(this.projectedSkills),
      }),
      input.promptInput.system?.trim(),
    ]
      .filter(Boolean)
      .join('\n\n')

    const canUseTool: CanUseTool = async (toolName, toolInput, ctx): Promise<PermissionResult> => {
      const guardRefusal = this.toolGuardCheck?.(toolInput)
      if (guardRefusal) {
        return { behavior: 'deny', message: guardRefusal }
      }
      if (toolName.startsWith('mcp__kortix__') || toolName === 'ToolSearch') {
        return { behavior: 'allow', updatedInput: toolInput }
      }
      if (toolName === 'AskUserQuestion') {
        const questions = toAskQuestions(toolInput)
        this.sessionLog.updateAgentActivity({
          id: this.rootId,
          attention: 'question',
          liveness: 'waiting_approval',
          currentAction: 'Waiting for user answer',
          turnActive: true,
        })
        const answers = await this.asks.askQuestions({
          id: ctx.toolUseID || randomUUID(),
          sessionID: this.rootId,
          questions,
          callID: ctx.toolUseID,
          messageID: input.assistantMessageId,
          signal: ctx.signal,
          onStateChanged: () => scheduleRuntimeProjectionPush('ask-question'),
        })
        this.sessionLog.updateAgentActivity({
          id: this.rootId,
          attention: null,
          liveness: 'working',
          currentAction: 'Continuing turn',
          turnActive: true,
        })
        if (!answers) {
          return { behavior: 'deny', message: 'Question was dismissed or timed out.' }
        }
        const answerMap: Record<string, string> = {}
        questions.forEach((q, idx) => {
          answerMap[q.question] = (answers[idx] ?? []).join(', ')
        })
        return {
          behavior: 'allow',
          updatedInput: { ...toolInput, answers: answerMap },
        }
      }

      if (opts.permission_mode === 'acceptEdits' && ['Edit', 'Write', 'MultiEdit'].includes(toolName)) {
        return { behavior: 'allow', updatedInput: toolInput }
      }
      if (this.asks.hasGrant(toolName) || this.asks.hasGrant('*')) {
        return { behavior: 'allow', updatedInput: toolInput }
      }

      this.sessionLog.updateAgentActivity({
        id: this.rootId,
        attention: 'approval',
        liveness: 'waiting_approval',
        currentAction: `Waiting for approval: ${toolName}`,
        currentTool: toolName,
        turnActive: true,
      })
      const reply = await this.asks.requestPermission({
        id: ctx.toolUseID || randomUUID(),
        sessionID: this.rootId,
        permission: toolName,
        patterns: ctx.blockedPath ? [ctx.blockedPath] : [],
        callID: ctx.toolUseID,
        messageID: input.assistantMessageId,
        tool: toolName,
        args: toolInput,
        signal: ctx.signal,
        onStateChanged: () => scheduleRuntimeProjectionPush('ask-permission'),
      })
      this.sessionLog.updateAgentActivity({
        id: this.rootId,
        attention: null,
        liveness: 'working',
        currentAction: reply === 'reject' ? `Denied ${toolName}` : `Approved ${toolName}`,
        turnActive: true,
      })
      if (reply === 'reject') {
        return { behavior: 'deny', message: `Permission denied for ${toolName}.` }
      }
      return { behavior: 'allow', updatedInput: toolInput }
    }

    const agentDefaultModel = this.resolveAgentDefaultModel(compiled, effectiveAgent)
    const resolvedModel =
      resolvePromptModelId(input.promptInput.model) ??
      agentDefaultModel ??
      normalizeExternalModelId(this.claudeCfg.claudeModel) ??
      undefined
    const claudeSubModel = resolvedModel ? claudeAgentModelId(resolvedModel) : null
    const isClaudeSubscription = claudeSubModel !== null
    const modelStr = isClaudeSubscription ? claudeSubModel : resolvedModel

    const mcpServers: ClaudeSdkOptions['mcpServers'] = this.mcpBridge
      ? {
          kortix: {
            type: 'http',
            url: this.mcpBridge.url,
            headers: {
              Authorization: `Bearer ${this.mcpBridge.token}`,
            },
          },
        }
      : undefined

    const thinking: ClaudeSdkOptions['thinking'] =
      opts.thinking_budget !== undefined
        ? opts.thinking_budget === 0
          ? { type: 'disabled' }
          : { type: 'enabled', budgetTokens: opts.thinking_budget }
        : undefined

    const disallowLocalSubagents =
      isolation === 'separate' || (this.env.KORTIX_META_AGENT === '1' && Boolean(this.mcpBridge))

    return {
      cwd,
      abortController: input.abortController,
      tools: { type: 'preset', preset: 'claude_code' },
      ...(disallowLocalSubagents ? { disallowedTools: ['Agent', 'Task'] } : {}),
      ...(this.projectedSkills.length > 0 ? { additionalDirectories: [this.projectedSkillsDir()] } : {}),
      settingSources: ['project', 'local'],
      includePartialMessages: true,
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: systemAdditions,
      },
      permissionMode: opts.permission_mode ?? 'default',
      ...(opts.max_turns ? { maxTurns: opts.max_turns } : {}),
      ...(thinking ? { thinking } : {}),
      ...(modelStr ? { model: modelStr } : {}),
      ...(this.claudeCfg.claudeExecutablePath ? { pathToClaudeCodeExecutable: this.claudeCfg.claudeExecutablePath } : {}),
      ...(this.mapper.nativeSessionId ? { resume: this.mapper.nativeSessionId } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      canUseTool,
      env: this.buildSubprocessEnv(input.traceparent, { claudeOAuthPassthrough: isClaudeSubscription }),
    }
  }

  async admit(input: RuntimePromptInput): Promise<{ messageId: string; deduplicated?: boolean; done?: Promise<ExternalTurnOutcome> }> {
    if (this.reconfigurePromise) {
      await this.reconfigurePromise
    }
    if (this.state !== 'ok') {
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

    const compiled = parseExternalCompiledConfig(this.env)
    const switchOutcome = resolveExternalAgentSwitch(compiled, this.activeAgent, input.agent)
    const targetAgent = switchOutcome.agentName
    if (!this.busy()) {
      const switched = await this.applyAgentSwitch(targetAgent, compiled)
      if (input.model) {
        this.switchedModelOverride = resolvePromptModelId(input.model)
      } else if (switched && this.activeAgentModel) {
        this.switchedModelOverride = this.activeAgentModel
      } else if (switched) {
        this.switchedModelOverride = this.claudeCfg.claudeModel
      }
    }

    const parsedAgentModel = parseExternalModelRef(this.resolveAgentDefaultModel(compiled, targetAgent))
    const modelRef = input.model
      ? { provider: input.model.providerID, model: input.model.modelID, api: 'anthropic-messages' }
      : parsedAgentModel
        ? { provider: parsedAgentModel.providerID, model: parsedAgentModel.modelID, api: 'anthropic-messages' }
        : null
    this.sessionLog.recordUserPrompt({
      threadId: this.rootId,
      messageId,
      text,
      origin: input.hiddenNoteType ? 'automation' : 'prompt',
      agent: targetAgent,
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
        await this.applyAgentSwitch(targetAgent, turnCompiled)
        const turnAgentModel = this.resolveAgentDefaultModel(turnCompiled, this.activeAgent)
        const parsedTurnAgentModel = parseExternalModelRef(turnAgentModel)
        const effectiveModelRef = input.model
          ? { provider: input.model.providerID, model: input.model.modelID, api: 'anthropic-messages' }
          : parsedTurnAgentModel
            ? { provider: parsedTurnAgentModel.providerID, model: parsedTurnAgentModel.modelID, api: 'anthropic-messages' }
            : null
        this.switchedModelOverride = null

        const abortController = new AbortController()
        const assistantMessageId = mintWireMessageId({ after: [messageId] })
        const trace = createTurnTraceContext({
          inboundTraceparent: input.traceparent,
          harnessId: 'claude-code',
          sessionId: this.sessionId,
          messageId,
        })

        this.mapper.beginTurn(assistantMessageId, messageId, effectiveModelRef)
        const beginFn = this.hooks.onTurnBegin ?? relayTurnBegin
        const endFn = this.hooks.onTurnEnd ?? relayTurnEnd
        this.turnOrder.begin(messageId, beginFn(this.rootId, messageId))

        let markDone!: () => void
        const done = new Promise<void>((resolve) => {
          markDone = resolve
        })
        this.activeTurn = {
          messageId,
          abortController,
          done,
        }
        this.mcpBridge?.setActiveTurnMessageId(messageId)

        await runWithTurnTrace(trace, async () => {
          let finalText = ''
          let turnStatus: 'idle' | 'error' = 'idle'
          let turnError: { name?: string; message?: string } | undefined

          try {
            const sdkOptions = this.buildSdkOptions({
              promptInput: input,
              assistantMessageId,
              abortController,
              traceparent: trace.traceparent,
            })
            const stream = this.hooks.queryFn
              ? this.hooks.queryFn({ prompt: text, options: sdkOptions })
              : await defaultQueryFn({ prompt: text, options: sdkOptions })
            if (this.activeTurn) this.activeTurn.queryStream = stream

            for await (const message of stream) {
              if (abortController.signal.aborted) break
              const outcome = this.mapper.handleMessage(message)
              if (outcome) {
                finalText = outcome.finalText
                if (outcome.isError) {
                  turnStatus = 'error'
                  turnError = { name: 'ClaudeCodeError', message: outcome.errorMessage ?? 'Claude Code failed' }
                }
              }
            }
          } catch (err) {
            if (abortController.signal.aborted) {
              this.sessionLog.completeAssistantMessage(this.rootId, assistantMessageId, {
                status: 'aborted',
                finish: 'aborted',
              })
              turnStatus = 'idle'
            } else {
              const msg = err instanceof Error ? err.message : String(err)
              this.sessionLog.completeAssistantMessage(this.rootId, assistantMessageId, {
                status: 'error',
                finish: 'error',
                error: { code: 'runtime_error', message: msg },
              })
              turnStatus = 'error'
              turnError = { name: err instanceof Error ? err.name : 'Error', message: msg }
            }
          } finally {
            this.mcpBridge?.setActiveTurnMessageId(null)
            const maybeOpen = this.sessionLog.getMessage(assistantMessageId)
            if (maybeOpen?.status === 'streaming') {
              this.sessionLog.completeAssistantMessage(this.rootId, assistantMessageId, {
                status: abortController.signal.aborted ? 'aborted' : 'complete',
                finish: abortController.signal.aborted ? 'aborted' : 'stop',
              })
            }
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
            turnOutcome = abortController.signal.aborted ? 'aborted' : turnStatus === 'error' ? 'error' : 'completed'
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
      logger.warn('[claude-code] queued turn failed', { err: err instanceof Error ? err.message : String(err) })
    } finally {
      this.queueRunning = false
      if (this.turnQueue.length > 0 || (this.pendingReconfigure && !this.busy())) {
        void this.drainQueue()
      }
    }
  }

  async steer(input: RuntimePromptInput): Promise<'steered' | 'duplicate' | 'no_turn'> {
    if (!this.activeTurn) return 'no_turn'
    const text = extractPromptText(input.parts)
    if (!text) return 'no_turn'
    const messageId = input.messageId?.trim() || mintWireMessageId()
    if (this.admittedMessageIds.has(messageId)) return 'duplicate'
    // Record steering message and schedule follow-up turn seamlessly.
    await this.admit({ ...input, messageId })
    return 'steered'
  }

  async abort(): Promise<void> {
    for (const queued of this.turnQueue.splice(0)) queued.cancel()
    this.asks.parkAll()
    const current = this.activeTurn
    if (!current) return
    current.abortController.abort(new Error('Aborted by user'))
    try {
      await current.queryStream?.interrupt?.()
    } catch {}
    current.queryStream?.close?.()
    await Promise.race([current.done, Bun.sleep(2_000)])
  }

  async compact(): Promise<void> {
    await this.admit({
      parts: [{ type: 'text', text: '/compact' }],
    })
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
        native_session_id: this.mapper.nativeSessionId,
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
          harness_options: this.claudeCfg.claudeHarnessOptions,
          supervisor_token_env: KORTIX_SUPERVISOR_TOKEN_ENV,
        },
      },
      sessions: {
        known: true,
        value: threads.map((t) => ({
          id: t.thread_id,
          title: t.title ?? 'Claude Code',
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
