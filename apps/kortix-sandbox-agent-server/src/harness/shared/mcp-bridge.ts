import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { CompiledAgentSet } from '@kortix/api-contract/runtime-relay'
import type { RuntimeQuestion, RuntimeQuestionRequest } from '@kortix/api-contract/transcript'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { logger } from '@/lib/log/logger'
import { KORTIX_TOOLS, loadTools, PLATFORM_TOOLS, runTool, sessionEnv, sessionSearchTools, type HostedTool, type ToolContext } from '@/services/tools/host'
import { createCloudTeamBridgeTools, SUBAGENT_DEPTH_KEY, SUBAGENT_TOOLS_KEY, type CloudBridgeToolDefinition, type CloudTeamBridgeOptions } from './cloud-team-bridge'
import type { ExternalAskBroker } from './external-asks'
import { getActiveTurnTrace, resolveTurnTraceHeaders } from './request-trace'
import { isSideEffectingTool, ToolIdempotencyWal } from './tool-idempotency-wal'
import { defaultToolTimeoutMs, formatToolTimeoutPayload, INTERACTIVE_TOOL_TIMEOUT_MS, ToolTimeoutError, withToolHardTimeout, WORKFLOW_TOOL_TIMEOUT_MS } from './tool-timeout'
import type { RelayedAsk, relayQuestion } from './turn-relay'
import { WORKFLOW_TOOL_PARAMETERS, type ExternalWorkflowController } from './workflow'

export type BridgeCompiledConfig = Pick<CompiledAgentSet, 'project_tools' | 'kortix_tools'> & Partial<Pick<CompiledAgentSet, 'agent'>>

export type BridgeRelayQuestionFn = (
  request: RuntimeQuestionRequest,
  ask: { parkable: boolean },
) => Promise<RelayedAsk | null | void>

export interface ExternalToolFilterSpec {
  allow?: ReadonlySet<string> | null
  deny?: ReadonlySet<string> | null
}

export type ExternalToolFilter = ReadonlySet<string> | readonly string[] | ExternalToolFilterSpec | null

export const WORKSPACE_CORE_TOOLS = [
  'bash',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'question',
] as const

const CLOUD_TEAM_TOOL_NAMES = [
  'kortix_agent',
  'kortix_task_stop',
  'kortix_send_message',
  'kortix_list_agents',
  'kortix_task_create',
  'kortix_task_list',
  'kortix_task_get',
  'kortix_task_update',
] as const

const TOOL_ALIAS_GROUPS: Record<string, readonly string[]> = {
  kortix_agent: ['kortix_agent', 'agent', 'task'],
  agent: ['kortix_agent', 'agent', 'task'],
  task: ['kortix_agent', 'agent', 'task'],
  kortix_task_stop: ['kortix_task_stop', 'task_stop'],
  task_stop: ['kortix_task_stop', 'task_stop'],
  kortix_send_message: ['kortix_send_message', 'send_message'],
  send_message: ['kortix_send_message', 'send_message'],
  kortix_list_agents: ['kortix_list_agents', 'list_agents'],
  list_agents: ['kortix_list_agents', 'list_agents'],
  kortix_task_create: ['kortix_task_create', 'task_create'],
  task_create: ['kortix_task_create', 'task_create'],
  kortix_task_list: ['kortix_task_list', 'task_list'],
  task_list: ['kortix_task_list', 'task_list'],
  kortix_task_get: ['kortix_task_get', 'task_get'],
  task_get: ['kortix_task_get', 'task_get'],
  kortix_task_update: ['kortix_task_update', 'task_update'],
  task_update: ['kortix_task_update', 'task_update'],
  kortix_question: ['kortix_question', 'question'],
  question: ['kortix_question', 'question'],
  kortix_workflow: ['kortix_workflow', 'workflow'],
  workflow: ['kortix_workflow', 'workflow'],
}

function toolAliases(name: string): readonly string[] {
  return TOOL_ALIAS_GROUPS[name] ?? [name]
}

function safeParseJsonObject(raw: string | undefined): Record<string, unknown> | null {
  if (!raw?.trim()) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function compiledToolMapAllows(tools: Record<string, boolean> | undefined, name: string): boolean {
  if (!tools) return true
  for (const alias of toolAliases(name)) {
    if (Object.hasOwn(tools, alias)) return tools[alias] !== false
  }
  return !Object.hasOwn(tools, '*') || tools['*'] !== false
}

function compiledPermissionDenies(permission: unknown, name: string): boolean {
  if (permission === 'deny') return true
  if (!permission || typeof permission !== 'object' || Array.isArray(permission)) return false
  const record = permission as Record<string, unknown>
  for (const alias of toolAliases(name)) {
    if (Object.hasOwn(record, alias)) {
      const rule = record[alias]
      if (rule === 'deny') return true
      if (typeof rule === 'string' || (rule && typeof rule === 'object')) return false
    }
  }
  return record['*'] === 'deny'
}

/**
 * Derive an allow/deny filter from `compiled.agent[agentName]` (`tools` + `permission`)
 * intersected with `KORTIX_SESSION_CONTEXT['kortix.subagent.tools']`.
 * Returns `null` when unrestricted.
 */
export function resolveExternalToolFilter(
  compiled: Pick<CompiledAgentSet, 'agent'> | Partial<Pick<CompiledAgentSet, 'agent'>> | null | undefined,
  agentName: string,
  env: Record<string, string | undefined> = process.env,
): ExternalToolFilterSpec | null {
  const agent = compiled?.agent?.[agentName]
  const toolsMap = agent?.tools
  const permission = agent?.permission

  const ctxJson = safeParseJsonObject(env.KORTIX_SESSION_CONTEXT)
  const rawSubagentTools = typeof ctxJson?.[SUBAGENT_TOOLS_KEY] === 'string' ? ctxJson[SUBAGENT_TOOLS_KEY] : undefined
  const subagentTools =
    rawSubagentTools !== undefined
      ? rawSubagentTools
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : undefined

  const deny = new Set<string>()
  if (toolsMap) {
    for (const [key, allowed] of Object.entries(toolsMap)) {
      if (key !== '*' && allowed === false) deny.add(key)
    }
  }
  if (permission && typeof permission === 'object' && !Array.isArray(permission)) {
    for (const [key, rule] of Object.entries(permission as Record<string, unknown>)) {
      if (key !== '*' && rule === 'deny') deny.add(key)
    }
  }

  const toolsAllowlistMode = Boolean(toolsMap && Object.hasOwn(toolsMap, '*') && toolsMap['*'] === false)
  const permissionDenyAllMode =
    permission === 'deny' ||
    Boolean(permission && typeof permission === 'object' && !Array.isArray(permission) && (permission as Record<string, unknown>)['*'] === 'deny')

  const hasExplicitAllowlist = subagentTools !== undefined || toolsAllowlistMode || permissionDenyAllMode

  if (!hasExplicitAllowlist && deny.size === 0) {
    return null
  }

  if (!hasExplicitAllowlist) {
    return { allow: null, deny }
  }

  const allow = new Set<string>()
  if (subagentTools !== undefined) {
    for (const name of subagentTools) {
      if (compiledToolMapAllows(toolsMap, name) && !compiledPermissionDenies(permission, name)) {
        allow.add(name)
      }
    }
  } else {
    const candidates = new Set<string>()
    if (toolsMap) {
      for (const [key, allowed] of Object.entries(toolsMap)) {
        if (key !== '*' && allowed !== false) candidates.add(key)
      }
    }
    if (permission && typeof permission === 'object' && !Array.isArray(permission)) {
      for (const [key, rule] of Object.entries(permission as Record<string, unknown>)) {
        if (key !== '*' && rule !== 'deny') candidates.add(key)
      }
    }
    for (const name of candidates) {
      if (compiledToolMapAllows(toolsMap, name) && !compiledPermissionDenies(permission, name)) {
        allow.add(name)
      }
    }
  }

  return { allow, deny }
}

/** Evaluate whether `toolName` passes an `ExternalToolFilter` (handling aliases, allowlists, and denylists). */
export function isExternalToolAllowed(toolName: string, filter: ExternalToolFilter | undefined): boolean {
  if (!filter) return true
  const aliases = toolAliases(toolName)
  if (filter instanceof Set) {
    return aliases.some((a) => filter.has(a))
  }
  if (Array.isArray(filter)) {
    return aliases.some((a) => filter.includes(a))
  }
  const spec = filter as ExternalToolFilterSpec
  if (spec.deny && aliases.some((a) => spec.deny!.has(a))) {
    return false
  }
  if (spec.allow !== undefined && spec.allow !== null) {
    return aliases.some((a) => spec.allow!.has(a))
  }
  return true
}

function knownExternalCandidateTools(compiled: BridgeCompiledConfig | null | undefined): string[] {
  return [
    ...WORKSPACE_CORE_TOOLS,
    ...Object.keys(KORTIX_TOOLS),
    ...Object.keys(PLATFORM_TOOLS),
    ...Object.keys(compiled?.project_tools ?? {}),
    ...CLOUD_TEAM_TOOL_NAMES,
    'kortix_question',
    'kortix_workflow',
  ]
}

/**
 * Resolve the effective allowed tool set from `compiled.agent[agentName]` (`tools` + `permission`)
 * intersected with `KORTIX_SESSION_CONTEXT['kortix.subagent.tools']`.
 * Returns `null` when unrestricted.
 */
export function resolveExternalAllowedTools(
  compiled: BridgeCompiledConfig | null | undefined,
  agentName: string,
  env: Record<string, string | undefined> = process.env,
  candidateTools?: readonly string[],
): Set<string> | null {
  const filter = resolveExternalToolFilter(compiled, agentName, env)
  if (!filter) return null
  if (filter.allow !== undefined && filter.allow !== null) {
    if (candidateTools) {
      return new Set(candidateTools.filter((name) => isExternalToolAllowed(name, filter)))
    }
    return new Set([...filter.allow].filter((name) => isExternalToolAllowed(name, filter)))
  }
  const pool = candidateTools ?? knownExternalCandidateTools(compiled)
  return new Set(pool.filter((name) => isExternalToolAllowed(name, filter)))
}

export interface BridgeToolCallContext {
  signal?: AbortSignal
  turnMessageId?: string
  toolCallId?: string
  idempotencyKey?: string
}

export interface BridgeToolDescriptor {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  sideEffecting?: boolean
  timeoutMs?: number
  execute: (args: Record<string, unknown>, ctx: BridgeToolCallContext) => Promise<{ text: string; isError: boolean; structured?: unknown }>
}

export interface HarnessMcpBridgeOptions {
  sessionId: string
  agentName: string
  directory: string
  stateDir: string
  port?: number
  bearerToken?: string
  compiledConfig?: BridgeCompiledConfig | null
  allowedTools?: ExternalToolFilter
  hostedTools?: readonly HostedTool[]
  cloudTeam?: CloudTeamBridgeOptions | false
  asks?: ExternalAskBroker | null
  relayQuestion?: BridgeRelayQuestionFn | null
  onAskStateChanged?: (() => void) | null
  workflows?: ExternalWorkflowController | null
  sessionSearch?: boolean
  extraTools?: readonly BridgeToolDescriptor[]
  wal?: ToolIdempotencyWal
  env?: Record<string, string | undefined>
  timeoutOverrideMs?: (toolName: string) => number | undefined
}

export interface HarnessMcpBridgeReconfigurePatch {
  agentName?: string
  compiledConfig?: BridgeCompiledConfig | null
  allowedTools?: ExternalToolFilter
  cloudTeam?: CloudTeamBridgeOptions | false
  asks?: ExternalAskBroker | null
  relayQuestion?: BridgeRelayQuestionFn | null
  onAskStateChanged?: (() => void) | null
  workflows?: ExternalWorkflowController | null
  extraTools?: readonly BridgeToolDescriptor[]
  env?: Record<string, string | undefined>
}

function constantTimeBearerMatch(header: string | null, expectedToken: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false
  const supplied = header.slice('Bearer '.length).trim()
  const a = Buffer.from(supplied, 'utf8')
  const b = Buffer.from(expectedToken, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function normalizeInputSchema(schema: Record<string, unknown> | undefined): { type: 'object'; [key: string]: unknown } {
  const cloned = JSON.parse(JSON.stringify(schema ?? {})) as Record<string, unknown>
  return { ...cloned, type: 'object' }
}

function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return value === undefined ? 'null' : JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableCanonicalJson(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  const entries: string[] = []
  for (const key of keys) {
    if (record[key] === undefined) continue
    entries.push(`${JSON.stringify(key)}:${stableCanonicalJson(record[key])}`)
  }
  return `{${entries.join(',')}}`
}

function computeFallbackToolCallId(turnMessageId: string, toolName: string, args: Record<string, unknown>): string {
  return createHash('sha256')
    .update(`${turnMessageId}\0${toolName}\0${stableCanonicalJson(args)}`)
    .digest('hex')
}

function wrapHostedTool(
  tool: HostedTool,
  sessionId: string,
  agentName: string,
  directory: string,
  envOverride?: Record<string, string | undefined>,
): BridgeToolDescriptor {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: normalizeInputSchema(tool.parameters),
    sideEffecting: isSideEffectingTool(tool.name),
    execute: async (args, callCtx) => {
      const validation = tool.validate?.(args)
      if (validation) {
        return { text: JSON.stringify({ ok: false, error: { kind: 'invalid', message: validation } }), isError: true }
      }
      const traceHeaders = resolveTurnTraceHeaders(callCtx.turnMessageId)
      const context: ToolContext = {
        sessionId,
        agent: agentName,
        directory,
        env: envOverride ? { ...sessionEnv(), ...envOverride } : sessionEnv(),
        signal: callCtx.signal ?? new AbortController().signal,
        ...(callCtx.turnMessageId ? { turnId: callCtx.turnMessageId } : {}),
        ...(traceHeaders.traceparent ? { traceparent: traceHeaders.traceparent } : {}),
      }
      try {
        const text = await runTool(tool, args, context)
        return { text, isError: false }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return { text: JSON.stringify({ ok: false, error: { kind: 'failed', message } }), isError: true }
      }
    },
  }
}

function wrapCloudBridgeTool(tool: CloudBridgeToolDefinition): BridgeToolDescriptor {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: normalizeInputSchema(tool.parameters),
    sideEffecting: tool.sideEffecting,
    execute: async (args, callCtx) => {
      const result = await tool.execute(args, {
        signal: callCtx.signal,
        idempotencyKey: callCtx.idempotencyKey,
      })
      return {
        text: JSON.stringify(result),
        isError: !result.ok,
        structured: result,
      }
    },
  }
}

function createKortixQuestionTool(
  sessionId: string,
  asks: ExternalAskBroker,
  relayQuestionFn: BridgeRelayQuestionFn | null,
  onAskStateChanged: (() => void) | null,
): BridgeToolDescriptor {
  return {
    name: 'kortix_question',
    description:
      'Ask the user one or more questions through the interactive question UI. Each question has a short header, the full question, and 1-5 options. Returns the user answers or a dismissal notice.',
    inputSchema: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', description: 'The complete question to ask' },
              header: { type: 'string', description: 'Very short label (max 30 chars)' },
              options: {
                type: 'array',
                minItems: 1,
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: 'Choice label (1-5 words)' },
                    description: { type: 'string', description: 'What choosing this means' },
                  },
                  required: ['label', 'description'],
                },
              },
              multiple: { type: 'boolean', description: 'Allow selecting several options' },
              custom: { type: 'boolean', description: 'Allow a free-text answer' },
            },
            required: ['question', 'header', 'options'],
          },
        },
      },
      required: ['questions'],
    },
    sideEffecting: false,
    timeoutMs: INTERACTIVE_TOOL_TIMEOUT_MS,
    execute: async (args, callCtx) => {
      const rawQuestions = args.questions
      if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
        return {
          text: JSON.stringify({ ok: false, error: { kind: 'invalid', message: 'questions must be a non-empty array.' } }),
          isError: true,
        }
      }
      const questions = rawQuestions as RuntimeQuestion[]
      const relayAdapter: typeof relayQuestion | undefined = relayQuestionFn
        ? async (req, ask = { parkable: true }) => (await relayQuestionFn(req as RuntimeQuestionRequest, ask)) ?? null
        : undefined
      const answers = await asks.askQuestions(
        {
          id: `que_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          sessionID: sessionId,
          questions,
          callID: callCtx.toolCallId,
          messageID: callCtx.turnMessageId,
          signal: callCtx.signal,
          ...(onAskStateChanged ? { onStateChanged: onAskStateChanged } : {}),
        },
        relayAdapter,
        { parkable: true },
      )
      if (answers === null) {
        return {
          text: 'User dismissed/rejected the question.',
          isError: false,
          structured: { answers: null, dismissed: true },
        }
      }
      const formatted = questions
        .map((q, idx) => `${q.header || q.question}: ${(answers[idx] ?? []).join(', ') || '(no answer)'}`)
        .join('\n')
      return {
        text: `User answered:\n${formatted}`,
        isError: false,
        structured: { answers },
      }
    },
  }
}

function createKortixWorkflowTool(workflows: ExternalWorkflowController): BridgeToolDescriptor {
  return {
    name: 'kortix_workflow',
    description: workflows.toolDescription(),
    inputSchema: normalizeInputSchema(WORKFLOW_TOOL_PARAMETERS),
    sideEffecting: false,
    timeoutMs: WORKFLOW_TOOL_TIMEOUT_MS,
    execute: async (args, callCtx) => {
      const result = await workflows.execute(args, callCtx.signal, {
        toolCallId: callCtx.toolCallId,
        turnMessageId: callCtx.turnMessageId,
      })
      return {
        text: result.text,
        isError: result.isError === true,
        ...(result.details ? { structured: result.details } : {}),
      }
    },
  }
}

/**
 * Localhost Streamable HTTP MCP bridge (`127.0.0.1:<port>/mcp`) protected by a
 * per-boot Bearer nonce. Exposes grant-filtered Kortix tools and ADR-9 cloud
 * multi-sandbox team tools wrapped with `withToolHardTimeout` and `ToolIdempotencyWal`.
 */
export class HarnessMcpBridge {
  readonly sessionId: string
  readonly directory: string
  readonly token: string
  readonly wal: ToolIdempotencyWal

  private _agentName: string
  private _compiledConfig: BridgeCompiledConfig | null
  private explicitAllowedTools: ExternalToolFilter
  private _hostedTools?: readonly HostedTool[]
  private _cloudTeam: CloudTeamBridgeOptions | false | undefined
  private _asks: ExternalAskBroker | null
  private _relayQuestion: BridgeRelayQuestionFn | null
  private _onAskStateChanged: (() => void) | null
  private _workflows: ExternalWorkflowController | null
  private _sessionSearch?: boolean
  private _extraTools: readonly BridgeToolDescriptor[]
  private _env?: Record<string, string | undefined>

  private server: ReturnType<typeof Bun.serve> | null = null
  private boundPort = 0
  private activeTurnMessageId: string | null = null
  private readonly requestedPort: number
  private readonly tools = new Map<string, BridgeToolDescriptor>()
  private readonly sessions = new Map<string, { mcpServer: Server; transport: WebStandardStreamableHTTPServerTransport }>()
  private readonly timeoutOverrideMs?: (toolName: string) => number | undefined

  constructor(private readonly options: HarnessMcpBridgeOptions) {
    this.sessionId = options.sessionId
    this._agentName = options.agentName
    this.directory = options.directory
    this.requestedPort = options.port ?? 0
    this.token = options.bearerToken?.trim() || randomBytes(24).toString('hex')
    this.wal = options.wal ?? new ToolIdempotencyWal(options.stateDir)
    this.timeoutOverrideMs = options.timeoutOverrideMs

    this._compiledConfig = options.compiledConfig ?? null
    this.explicitAllowedTools = options.allowedTools ?? null
    this._hostedTools = options.hostedTools
    this._cloudTeam = options.cloudTeam
    this._asks = options.asks ?? null
    this._relayQuestion = options.relayQuestion ?? null
    this._onAskStateChanged = options.onAskStateChanged ?? null
    this._workflows = options.workflows ?? null
    if (this._workflows && this._asks) {
      this._workflows.attachAskBroker(this._asks, this._relayQuestion, this._onAskStateChanged)
    }
    this._sessionSearch = options.sessionSearch
    this._extraTools = options.extraTools ?? []
    this._env = options.env
  }

  get agentName(): string {
    return this._agentName
  }

  get currentCompiledConfig(): BridgeCompiledConfig | null {
    return this._compiledConfig
  }

  get hasAsks(): boolean {
    return this._asks !== null
  }

  get hasWorkflows(): boolean {
    return this._workflows !== null
  }

  get currentWorkflows(): ExternalWorkflowController | null {
    return this._workflows
  }

  get port(): number {
    return this.boundPort
  }

  get url(): string {
    if (!this.server) throw new Error('HarnessMcpBridge has not started')
    return `http://127.0.0.1:${this.boundPort}/mcp`
  }

  /** Set or clear the active turn message ID used when MCP requests omit `_meta.turn_message_id`. */
  setActiveTurnMessageId(turnMessageId: string | null): void {
    this.activeTurnMessageId = turnMessageId?.trim() || null
  }

  listTools(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }))
  }

  private effectiveEnv(): Record<string, string | undefined> {
    return this._env ? { ...sessionEnv(), ...this._env } : sessionEnv()
  }

  private isToolPermitted(name: string, compiledFilter: ExternalToolFilterSpec | null): boolean {
    if (this.explicitAllowedTools && !isExternalToolAllowed(name, this.explicitAllowedTools)) return false
    if (compiledFilter && !isExternalToolAllowed(name, compiledFilter)) return false
    return true
  }

  private currentAllowedToolsList(): readonly string[] | undefined {
    const env = this.effectiveEnv()
    const compiledFilter = resolveExternalToolFilter(this._compiledConfig, this._agentName, env)
    if (!this.explicitAllowedTools && !compiledFilter) return undefined
    const resolved = resolveExternalAllowedTools(this._compiledConfig, this._agentName, env)
    if (this.explicitAllowedTools instanceof Set) {
      return [...this.explicitAllowedTools].filter((name) => !compiledFilter || isExternalToolAllowed(name, compiledFilter))
    }
    if (Array.isArray(this.explicitAllowedTools)) {
      return this.explicitAllowedTools.filter((name) => !compiledFilter || isExternalToolAllowed(name, compiledFilter))
    }
    return resolved ? [...resolved] : undefined
  }

  async reloadTools(): Promise<void> {
    const next = new Map<string, BridgeToolDescriptor>()
    const env = this.effectiveEnv()
    const compiledFilter = resolveExternalToolFilter(this._compiledConfig, this._agentName, env)
    const hosted =
      this._hostedTools !== undefined
        ? this._hostedTools
        : (await loadTools(this.directory, this._compiledConfig ?? null)).tools

    for (const tool of hosted) {
      if (!this.isToolPermitted(tool.name, compiledFilter)) continue
      next.set(tool.name, wrapHostedTool(tool, this.sessionId, this._agentName, this.directory, this._env))
    }

    const hasControlPlane = Boolean(env.KORTIX_API_URL?.trim() && env.KORTIX_TOKEN?.trim())
    const includeSessionSearch = this._sessionSearch ?? hasControlPlane

    if (includeSessionSearch && this._hostedTools === undefined && !this._compiledConfig?.kortix_tools) {
      for (const tool of sessionSearchTools()) {
        if (!this.isToolPermitted(tool.name, compiledFilter)) continue
        if (!next.has(tool.name)) {
          next.set(tool.name, wrapHostedTool(tool, this.sessionId, this._agentName, this.directory, this._env))
        }
      }
    }

    if (this._cloudTeam !== false) {
      const cloudTools = createCloudTeamBridgeTools({
        sessionId: this.sessionId,
        parentAgent: this._agentName,
        getAgentName: () => this._agentName,
        getAllowedTools: () => this.currentAllowedToolsList(),
        ...(this._cloudTeam ?? {}),
        ...(this._env ? { env: this._env } : {}),
      })
      for (const tool of cloudTools) {
        if (!this.isToolPermitted(tool.name, compiledFilter)) continue
        next.set(tool.name, wrapCloudBridgeTool(tool))
      }
    }

    if (this._asks) {
      const ctxJson = safeParseJsonObject(env.KORTIX_SESSION_CONTEXT)
      const depth = typeof ctxJson?.[SUBAGENT_DEPTH_KEY] === 'number' ? ctxJson[SUBAGENT_DEPTH_KEY] : 0
      const isChild = depth > 0 || Boolean(env.KORTIX_PARENT_SESSION_ID?.trim())
      if (!isChild && this.isToolPermitted('kortix_question', compiledFilter)) {
        next.set(
          'kortix_question',
          createKortixQuestionTool(this.sessionId, this._asks, this._relayQuestion, this._onAskStateChanged),
        )
      }
    }

    if (this._workflows && this.isToolPermitted('workflow', compiledFilter) && this.isToolPermitted('kortix_workflow', compiledFilter)) {
      next.set('kortix_workflow', createKortixWorkflowTool(this._workflows))
    }

    for (const extra of this._extraTools) {
      if (!this.isToolPermitted(extra.name, compiledFilter)) continue
      next.set(extra.name, extra)
    }

    this.tools.clear()
    for (const [k, v] of next) this.tools.set(k, v)
  }

  /**
   * Hot-reconfigure bridge settings (agent switch, compiled config, tool filter,
   * cloud team, asks broker, extra tools), rebuild tools, and notify connected
   * MCP sessions via `notifications/tools/list_changed`.
   */
  async reconfigure(patch: HarnessMcpBridgeReconfigurePatch): Promise<void> {
    if (patch.agentName !== undefined) {
      this._agentName = patch.agentName
    }
    if ('compiledConfig' in patch) {
      this._compiledConfig = patch.compiledConfig ?? null
    }
    if ('allowedTools' in patch) {
      this.explicitAllowedTools = patch.allowedTools ?? null
    } else if ((patch.agentName !== undefined || 'compiledConfig' in patch) && this._compiledConfig?.agent) {
      this.explicitAllowedTools = null
    }
    if ('cloudTeam' in patch && patch.cloudTeam !== undefined) {
      this._cloudTeam = patch.cloudTeam
    }
    if ('asks' in patch) {
      this._asks = patch.asks ?? null
    }
    if ('relayQuestion' in patch) {
      this._relayQuestion = patch.relayQuestion ?? null
    }
    if ('onAskStateChanged' in patch) {
      this._onAskStateChanged = patch.onAskStateChanged ?? null
    }
    if ('workflows' in patch) {
      this._workflows = patch.workflows ?? null
    }
    if (this._workflows && this._asks && ('asks' in patch || 'relayQuestion' in patch || 'onAskStateChanged' in patch || 'workflows' in patch)) {
      this._workflows.attachAskBroker(this._asks, this._relayQuestion, this._onAskStateChanged)
    }
    if (patch.extraTools !== undefined) {
      this._extraTools = patch.extraTools
    }
    if ('env' in patch) {
      this._env = patch.env
    }

    await this.reloadTools()
    await this.notifyToolListChanged()
  }

  private async notifyToolListChanged(): Promise<void> {
    if (this.sessions.size === 0) return
    await Promise.all(
      [...this.sessions.values()].map(async ({ mcpServer }) => {
        try {
          await mcpServer.sendToolListChanged()
        } catch {
          // Ignore closed or unsubscribed sessions.
        }
      }),
    )
  }

  /** Execute a bridged tool with hard timeout and WAL idempotency (when side-effecting). */
  async invokeTool(
    name: string,
    args: Record<string, unknown>,
    callCtx: BridgeToolCallContext = {},
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError: boolean; replayed?: boolean }> {
    const tool = this.tools.get(name)
    if (!tool) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'unknown_tool', message: `Unknown tool: ${name}` } }) }],
      }
    }

    const timeoutMs = this.timeoutOverrideMs?.(name) ?? tool.timeoutMs ?? defaultToolTimeoutMs(name)
    const trace = getActiveTurnTrace()
    const turnMessageId = callCtx.turnMessageId ?? this.activeTurnMessageId ?? trace?.messageId ?? 'turn-unknown'
    const toolCallId = callCtx.toolCallId ?? computeFallbackToolCallId(turnMessageId, name, args)
    const sideEffecting = tool.sideEffecting ?? isSideEffectingTool(name)

    const run = async (idempotencyKey?: string) => {
      return withToolHardTimeout(name, timeoutMs, callCtx.signal, (signal) =>
        tool.execute(args, { ...callCtx, signal, turnMessageId, toolCallId, idempotencyKey }),
      )
    }

    try {
      if (sideEffecting) {
        const walOutcome = await this.wal.runIdempotent({
          sessionId: this.sessionId,
          turnMessageId,
          toolCallId,
          toolName: name,
          execute: (key) => run(key),
        })
        return {
          isError: walOutcome.result.isError,
          replayed: walOutcome.replayed,
          content: [{ type: 'text', text: walOutcome.result.text }],
        }
      }
      const res = await run(callCtx.idempotencyKey)
      return {
        isError: res.isError,
        content: [{ type: 'text', text: res.text }],
      }
    } catch (err) {
      if (err instanceof ToolTimeoutError) {
        const payload = formatToolTimeoutPayload(err)
        return { isError: true, content: payload.content }
      }
      const message = err instanceof Error ? err.message : String(err)
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'tool_error', message } }) }],
      }
    }
  }

  private createMcpServerInstance(): Server {
    const mcpServer = new Server(
      { name: 'kortix-mcp-bridge', version: '1.0.0' },
      { capabilities: { tools: { listChanged: true } } },
    )
    mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.listTools(),
    }))
    mcpServer.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const meta = (request.params._meta ?? {}) as Record<string, unknown>
      const turnMessageId = typeof meta.turn_message_id === 'string' ? meta.turn_message_id : undefined
      const toolCallId = typeof meta.tool_call_id === 'string' ? meta.tool_call_id : undefined
      const result = await this.invokeTool(
        request.params.name,
        (request.params.arguments ?? {}) as Record<string, unknown>,
        {
          signal: extra.signal,
          turnMessageId,
          toolCallId,
        },
      )
      return {
        content: result.content,
        isError: result.isError,
      }
    })
    return mcpServer
  }

  private async handleMcpRequest(req: Request): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname !== '/mcp') {
      return new Response(JSON.stringify({ error: 'Not Found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (!constantTimeBearerMatch(req.headers.get('authorization'), this.token)) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })
    }

    if (req.method.toUpperCase() === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }

    const sessionHeader = req.headers.get('mcp-session-id')
    if (sessionHeader) {
      const existing = this.sessions.get(sessionHeader)
      if (!existing) {
        return new Response(JSON.stringify({ error: 'Unknown MCP session' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      }
      const res = await existing.transport.handleRequest(req)
      const contentType = res.headers.get('content-type') ?? ''
      if (contentType.includes('text/event-stream') && res.body) {
        const sourceReader = res.body.getReader()
        let closed = false
        let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null
        const closeStream = () => {
          if (closed) return
          closed = true
          try {
            controllerRef?.close()
          } catch {}
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controllerRef = controller
            // Force Bun.serve to flush 200 SSE headers immediately before the first MCP notification.
            controller.enqueue(new TextEncoder().encode(': connected\n\n'))
            void (async () => {
              try {
                while (!closed) {
                  const { done, value } = await sourceReader.read()
                  if (done || closed) {
                    closeStream()
                    break
                  }
                  if (value) controller.enqueue(value)
                }
              } catch (err) {
                if (!closed) {
                  closed = true
                  try {
                    controller.error(err)
                  } catch {}
                }
              }
            })()
          },
          cancel(reason) {
            closed = true
            return sourceReader.cancel(reason).catch(() => {})
          },
        })
        return new Response(stream, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        })
      }
      return res
    }

    if (req.method.toUpperCase() === 'POST') {
      const text = await req.text()
      let parsedBody: unknown
      try {
        parsedBody = JSON.parse(text)
      } catch {
        return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Invalid JSON' }, id: null }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      const isInit = Array.isArray(parsedBody)
        ? parsedBody.some((msg) => (msg as { method?: unknown })?.method === 'initialize')
        : (parsedBody as { method?: unknown })?.method === 'initialize'

      if (isInit) {
        const mcpServer = this.createMcpServerInstance()
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: (sid) => {
            this.sessions.set(sid, { mcpServer, transport })
          },
          onsessionclosed: (sid) => {
            this.sessions.delete(sid)
          },
        })
        await mcpServer.connect(transport)
        return transport.handleRequest(req, { parsedBody })
      }

      // Stateless JSON-RPC fallback when client skips session initialization.
      const mcpServer = this.createMcpServerInstance()
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })
      await mcpServer.connect(transport)
      try {
        return await transport.handleRequest(req, { parsedBody })
      } finally {
        await transport.close().catch(() => {})
        await mcpServer.close().catch(() => {})
      }
    }

    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
      status: 405,
      headers: { 'content-type': 'application/json' },
    })
  }

  async start(): Promise<{ url: string; token: string; port: number }> {
    await this.reloadTools()
    if (this.server) {
      return { url: this.url, token: this.token, port: this.boundPort }
    }
    this.server = Bun.serve({
      port: this.requestedPort,
      hostname: '127.0.0.1',
      idleTimeout: 0,
      fetch: (req) => this.handleMcpRequest(req),
    })
    this.boundPort = this.server.port ?? this.requestedPort
    logger.info('[mcp-bridge] listening', { port: this.boundPort, toolCount: this.tools.size })
    return { url: this.url, token: this.token, port: this.boundPort }
  }

  async stop(): Promise<void> {
    const closing = [...this.sessions.values()].map(async ({ mcpServer, transport }) => {
      await transport.close().catch(() => {})
      await mcpServer.close().catch(() => {})
    })
    this.sessions.clear()
    await Promise.all(closing)
    try {
      this.server?.stop(true)
    } catch {}
    this.server = null
    this.boundPort = 0
  }
}
