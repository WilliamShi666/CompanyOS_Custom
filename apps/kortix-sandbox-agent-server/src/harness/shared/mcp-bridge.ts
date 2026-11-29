import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { CompiledAgentSet } from '@kortix/api-contract/runtime-relay'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { logger } from '@/lib/log/logger'
import { loadTools, runTool, sessionEnv, sessionSearchTools, type HostedTool, type ToolContext } from '@/services/tools/host'
import { createCloudTeamBridgeTools, type CloudBridgeToolDefinition, type CloudTeamBridgeOptions } from './cloud-team-bridge'
import { getActiveTurnTrace, resolveTurnTraceHeaders } from './request-trace'
import { isSideEffectingTool, ToolIdempotencyWal } from './tool-idempotency-wal'
import { defaultToolTimeoutMs, formatToolTimeoutPayload, ToolTimeoutError, withToolHardTimeout } from './tool-timeout'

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
  compiledConfig?: Pick<CompiledAgentSet, 'project_tools' | 'kortix_tools'> | null
  allowedTools?: readonly string[]
  hostedTools?: readonly HostedTool[]
  cloudTeam?: CloudTeamBridgeOptions | false
  sessionSearch?: boolean
  extraTools?: readonly BridgeToolDescriptor[]
  wal?: ToolIdempotencyWal
  env?: Record<string, string | undefined>
  timeoutOverrideMs?: (toolName: string) => number | undefined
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

/**
 * Localhost Streamable HTTP MCP bridge (`127.0.0.1:<port>/mcp`) protected by a
 * per-boot Bearer nonce. Exposes grant-filtered Kortix tools and ADR-9 cloud
 * multi-sandbox team tools wrapped with `withToolHardTimeout` and `ToolIdempotencyWal`.
 */
export class HarnessMcpBridge {
  readonly sessionId: string
  readonly agentName: string
  readonly directory: string
  readonly token: string
  readonly wal: ToolIdempotencyWal

  private server: ReturnType<typeof Bun.serve> | null = null
  private boundPort = 0
  private activeTurnMessageId: string | null = null
  private readonly requestedPort: number
  private readonly tools = new Map<string, BridgeToolDescriptor>()
  private readonly sessions = new Map<string, { mcpServer: Server; transport: WebStandardStreamableHTTPServerTransport }>()
  private readonly timeoutOverrideMs?: (toolName: string) => number | undefined

  constructor(private readonly options: HarnessMcpBridgeOptions) {
    this.sessionId = options.sessionId
    this.agentName = options.agentName
    this.directory = options.directory
    this.requestedPort = options.port ?? 0
    this.token = options.bearerToken?.trim() || randomBytes(24).toString('hex')
    this.wal = options.wal ?? new ToolIdempotencyWal(options.stateDir)
    this.timeoutOverrideMs = options.timeoutOverrideMs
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

  async reloadTools(): Promise<void> {
    const next = new Map<string, BridgeToolDescriptor>()
    const hosted =
      this.options.hostedTools !== undefined
        ? this.options.hostedTools
        : (await loadTools(this.directory, this.options.compiledConfig ?? null)).tools

    const allowed = this.options.allowedTools ? new Set(this.options.allowedTools) : null
    for (const tool of hosted) {
      if (allowed && !allowed.has(tool.name)) continue
      next.set(tool.name, wrapHostedTool(tool, this.sessionId, this.agentName, this.directory, this.options.env))
    }

    const effectiveEnv = this.options.env ? { ...sessionEnv(), ...this.options.env } : sessionEnv()
    const hasControlPlane = Boolean(effectiveEnv.KORTIX_API_URL?.trim() && effectiveEnv.KORTIX_TOKEN?.trim())
    const includeSessionSearch = this.options.sessionSearch ?? hasControlPlane

    if (includeSessionSearch && this.options.hostedTools === undefined && !this.options.compiledConfig?.kortix_tools) {
      for (const tool of sessionSearchTools()) {
        if (allowed && !allowed.has(tool.name)) continue
        if (!next.has(tool.name)) {
          next.set(tool.name, wrapHostedTool(tool, this.sessionId, this.agentName, this.directory, this.options.env))
        }
      }
    }

    if (this.options.cloudTeam !== false) {
      const cloudTools = createCloudTeamBridgeTools({
        sessionId: this.sessionId,
        parentAgent: this.agentName,
        ...(this.options.cloudTeam ?? {}),
      })
      for (const tool of cloudTools) {
        if (allowed && !allowed.has(tool.name)) continue
        next.set(tool.name, wrapCloudBridgeTool(tool))
      }
    }

    for (const extra of this.options.extraTools ?? []) {
      next.set(extra.name, extra)
    }

    this.tools.clear()
    for (const [k, v] of next) this.tools.set(k, v)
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
    const mcpServer = new Server({ name: 'kortix-mcp-bridge', version: '1.0.0' }, { capabilities: { tools: {} } })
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

    const sessionHeader = req.headers.get('mcp-session-id')
    if (sessionHeader) {
      const existing = this.sessions.get(sessionHeader)
      if (!existing) {
        return new Response(JSON.stringify({ error: 'Unknown MCP session' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      }
      return existing.transport.handleRequest(req)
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
