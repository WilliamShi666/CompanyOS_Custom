import { createHash } from 'node:crypto'
import type { TaskNodeStatus } from '@kortix/api-contract/multi-agent-projection'
import type { ModelRef, ToolCallBlock, Usage } from '@kortix/api-contract/session-log'
import { ExternalSessionLogAdapter, inferToolKind, recordKortixAgentToolResult, type RuntimePeerHandoff } from '../shared/external-session-log'
import { DEEPSEEK_HARNESS_ADAPTER_VERSION } from './config'
import { DSH_CHECKPOINT_OFFLOAD_THRESHOLD_BYTES, DSH_CHECKPOINT_PREVIEW_MAX_BYTES } from './profile-config'

export interface DshJsonRpcNotification {
  method: string
  params?: Record<string, unknown>
}

export interface DshJsonRpcServerRequest {
  id: number | string
  method: string
  params?: Record<string, unknown>
}

export interface DshNdjsonEvent {
  type?: string
  method?: string
  params?: Record<string, unknown>
  [key: string]: unknown
}

export interface DeepSeekTurnCompletedOutcome {
  turnId: string | null
  status: 'completed' | 'interrupted' | 'failed'
  finalText: string
  errorMessage?: string
}

export interface DshBlobOffloadMeta {
  sessionId: string
  checkpointId: string
  contentType: string
  bytes: number
  sha256: string
}

export type DshOffloadBlobFn = (bytes: Uint8Array, meta: DshBlobOffloadMeta) => Promise<string> | string

/** Truncate a string so its UTF-8 encoding never exceeds `maxBytes` and never splits a multi-byte char. */
export function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return buf.subarray(0, end).toString('utf8')
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function toNumericDeps(raw: unknown): number[] {
  if (!Array.isArray(raw)) return []
  const deps: number[] = []
  for (const item of raw) {
    if (typeof item === 'number' && Number.isInteger(item) && item >= 0) {
      deps.push(item)
    } else if (typeof item === 'string') {
      const m = item.match(/(\d+)$/)
      if (m) deps.push(Number(m[1]))
    }
  }
  return [...new Set(deps)].sort((a, b) => a - b)
}

function parseTaskSeq(id: string, seqRaw: unknown, fallbackSeq: number): number {
  if (typeof seqRaw === 'number' && Number.isInteger(seqRaw) && seqRaw >= 0) return seqRaw
  const m = id.match(/(\d+)$/)
  if (m) return Number(m[1])
  return fallbackSeq
}

function normalizeTaskStatus(rawStatus: string | undefined, deps: number[], knownStatuses: ReadonlyMap<number, TaskNodeStatus>): {
  status: TaskNodeStatus
  raw: 'pending' | 'in_progress' | 'completed' | 'failed'
} {
  const lower = (rawStatus ?? 'pending').trim().toLowerCase()
  if (lower === 'completed' || lower === 'done') return { status: 'completed', raw: 'completed' }
  if (lower === 'failed' || lower === 'error') return { status: 'failed', raw: 'failed' }
  if (lower === 'in_progress' || lower === 'running' || lower === 'working') return { status: 'in_progress', raw: 'in_progress' }
  if (lower === 'blocked') return { status: 'blocked', raw: 'pending' }
  if (lower === 'ready') return { status: 'ready', raw: 'pending' }
  if (deps.length > 0 && deps.some((dep) => knownStatuses.get(dep) !== 'completed')) {
    return { status: 'blocked', raw: 'pending' }
  }
  return { status: deps.length > 0 ? 'ready' : 'pending', raw: 'pending' }
}

function normalizeMailboxStatus(eventType: string, rawStatus: string | undefined): RuntimePeerHandoff['status'] {
  const s = (rawStatus ?? '').trim().toLowerCase()
  if (s === 'held' || s === 'delivered' || s === 'refused' || s === 'denied' || s === 'expired' || s === 'dropped') {
    return s
  }
  if (eventType === 'team.mailbox_held') return 'held'
  if (eventType === 'team.mailbox_denied') return 'denied'
  if (eventType === 'team.mailbox_refused') return 'refused'
  if (eventType === 'team.mailbox_expired') return 'expired'
  if (eventType === 'team.mailbox_dropped') return 'dropped'
  return 'delivered'
}

function extractChunkText(update: Record<string, unknown>): string {
  if (typeof update.text === 'string') return update.text
  if (typeof update.delta === 'string') return update.delta
  if (typeof update.content === 'string') return update.content
  const contentObj = asRecord(update.content)
  if (contentObj && typeof contentObj.text === 'string') return contentObj.text
  return ''
}

function extractAcpToolOutputText(update: Record<string, unknown>): string {
  if (typeof update.rawOutput === 'string') return update.rawOutput
  if (typeof update.output === 'string') return update.output
  if (typeof update.text === 'string') return update.text
  if (Array.isArray(update.content)) {
    return update.content
      .map((item) => {
        const rec = asRecord(item)
        const inner = asRecord(rec?.content)
        if (typeof inner?.text === 'string') return inner.text
        if (typeof rec?.text === 'string') return rec.text
        return typeof item === 'string' ? item : JSON.stringify(item)
      })
      .join('\n')
  }
  if (update.rawOutput !== undefined) return JSON.stringify(update.rawOutput)
  if (update.output !== undefined) return JSON.stringify(update.output)
  return ''
}

/**
 * Normalizes `@deepseek-ai/dsh-acp` ACP v1 `session/update` notifications, plus
 * Cordis NDJSON / team DAG / mailbox / `billion-context` checkpoint events into
 * `ExternalSessionLogAdapter` and `MultiAgentProjection`.
 */
export class DeepSeekEventMapper {
  private nativeSessionIdValue: string | null = null
  private currentAssistantMsgId: string | null = null
  private currentTurnId: string | null = null
  private currentModel: ModelRef | null = null
  private finalTextBuffer = ''
  private lastUsage: Usage | null = null
  private textBlockSeq = 0
  private reasoningBlockSeq = 0
  private taskSeqCounter = 0
  private readonly taskStatuses = new Map<number, TaskNodeStatus>()
  private readonly toolNamesByCallId = new Map<string, string>()
  private readonly pendingOffloads = new Set<Promise<void>>()
  private readonly offloadBlob: DshOffloadBlobFn

  constructor(
    private readonly sessionLog: ExternalSessionLogAdapter,
    private readonly options: {
      onProjectionUpdate?: (reason: string) => void
      offloadBlob?: DshOffloadBlobFn
    } = {},
  ) {
    this.offloadBlob =
      options.offloadBlob ??
      (async (_bytes, meta) => `kortix-blob://dsh/${encodeURIComponent(meta.sessionId)}/${meta.sha256}`)
  }

  get nativeSessionId(): string | null {
    return this.nativeSessionIdValue
  }

  get selectedModelName(): string | null {
    return this.currentModel ? `${this.currentModel.provider}/${this.currentModel.model}` : null
  }

  setNativeSessionId(sessionId: string | null): void {
    if (!sessionId) return
    this.nativeSessionIdValue = sessionId
    this.sessionLog.updateAgentActivity({
      id: this.sessionLog.rootThreadId,
      name: 'DeepSeek Harness',
      role: 'lead',
      harness: 'deepseek-harness',
      model: this.selectedModelName,
      turnActive: Boolean(this.currentAssistantMsgId),
    })
  }

  setModel(model: string | null): void {
    if (!model) return
    const slash = model.indexOf('/')
    this.currentModel =
      slash > 0
        ? { provider: model.slice(0, slash), model: model.slice(slash + 1), api: 'openai-chat' }
        : { provider: 'deepseek', model, api: 'openai-chat' }
  }

  beginTurn(assistantMessageId: string, replyToMessageId: string, modelRef: ModelRef | null): void {
    this.currentAssistantMsgId = assistantMessageId
    if (modelRef) this.currentModel = modelRef
    this.finalTextBuffer = ''
    this.lastUsage = null
    this.textBlockSeq = 0
    this.reasoningBlockSeq = 0
    this.toolNamesByCallId.clear()
    this.sessionLog.startAssistantMessage({
      threadId: this.sessionLog.rootThreadId,
      messageId: assistantMessageId,
      replyTo: replyToMessageId,
      model: this.currentModel,
    })
  }

  clearCurrentTurn(): void {
    this.currentAssistantMsgId = null
    this.currentTurnId = null
  }

  completeFromPromptResult(result: unknown): DeepSeekTurnCompletedOutcome {
    const res = asRecord(result) ?? {}
    const stopReason = asString(res.stopReason) ?? asString(res.stop_reason) ?? 'end_turn'
    const status: DeepSeekTurnCompletedOutcome['status'] =
      stopReason === 'cancelled' || stopReason === 'interrupted'
        ? 'interrupted'
        : stopReason === 'error' || stopReason === 'failed' || stopReason === 'refusal'
          ? 'failed'
          : 'completed'
    const errorMessage = asString(asRecord(res.error)?.message) ?? asString(res.errorMessage)
    const usageObj = asRecord(res.usage)
    if (usageObj) {
      this.lastUsage = {
        input: Number(usageObj.inputTokens ?? usageObj.input_tokens ?? usageObj.input ?? 0) || 0,
        output: Number(usageObj.outputTokens ?? usageObj.output_tokens ?? usageObj.output ?? 0) || 0,
        cache_read: Number(usageObj.cachedTokens ?? usageObj.cache_read ?? 0) || 0,
        cache_write: Number(usageObj.cache_write ?? 0) || 0,
      }
    }
    return this.finishAssistantTurn(status, errorMessage)
  }

  private finishAssistantTurn(
    status: DeepSeekTurnCompletedOutcome['status'],
    errorMessage?: string,
  ): DeepSeekTurnCompletedOutcome {
    const rootId = this.sessionLog.rootThreadId
    const assistantId = this.currentAssistantMsgId
    if (assistantId) {
      this.sessionLog.completeAssistantMessage(rootId, assistantId, {
        status: status === 'failed' ? 'error' : status === 'interrupted' ? 'aborted' : 'complete',
        finish: status === 'failed' ? 'error' : status === 'interrupted' ? 'aborted' : 'stop',
        ...(errorMessage ? { error: { code: 'dsh_turn_error', message: errorMessage } } : {}),
        usage: this.lastUsage,
        model: this.currentModel,
      })
      this.currentAssistantMsgId = null
    }
    const outcome: DeepSeekTurnCompletedOutcome = {
      turnId: this.currentTurnId,
      status,
      finalText: this.finalTextBuffer,
      ...(errorMessage ? { errorMessage } : {}),
    }
    this.currentTurnId = null
    return outcome
  }

  async flushPendingOffloads(): Promise<void> {
    if (this.pendingOffloads.size === 0) return
    await Promise.allSettled([...this.pendingOffloads])
  }

  async handleEvent(raw: DshNdjsonEvent | DshJsonRpcNotification): Promise<DeepSeekTurnCompletedOutcome | null> {
    const asAny = raw as Record<string, unknown>
    const method = asString(asAny.method) ?? asString(asAny.type) ?? ''
    const params = asRecord(asAny.params) ?? asAny
    const rootId = this.sessionLog.rootThreadId

    if (method === 'session/update') {
      const update = asRecord(params.update) ?? params
      const updateType = asString(update.sessionUpdate) ?? asString(update.type) ?? ''
      return this.handleAcpSessionUpdate(updateType, update)
    }

    if (method === 'session.init' || method === 'session.started' || method === 'thread/started') {
      const sid = asString(params.session_id) ?? asString(params.sessionId) ?? asString(asRecord(params.thread)?.id)
      this.setNativeSessionId(sid ?? null)
      return null
    }

    if (method === 'turn.started' || method === 'turn/started') {
      const turn = asRecord(params.turn) ?? params
      this.currentTurnId = asString(turn.id) ?? asString(params.turn_id) ?? this.currentTurnId
      this.sessionLog.setThreadStatus(rootId, 'busy')
      return null
    }

    if (method === 'text' || method === 'text_delta' || method === 'assistant.text' || method === 'item/agentMessage/delta') {
      const assistantId = this.currentAssistantMsgId
      if (!assistantId) return null
      const delta = asString(params.delta) ?? asString(params.text) ?? ''
      const rawId =
        asString(params.block_id) ??
        asString(params.blockId) ??
        asString(params.itemId) ??
        asString(params.messageId)
      const blockId = rawId ? `${rawId}:txt` : `${assistantId}-txt-${this.textBlockSeq}`
      if (delta) {
        this.finalTextBuffer += delta
        this.sessionLog.appendTextDelta(rootId, assistantId, blockId, delta)
      }
      return null
    }

    if (
      method === 'reasoning' ||
      method === 'reasoning_delta' ||
      method === 'thinking' ||
      method === 'item/reasoning/delta'
    ) {
      const assistantId = this.currentAssistantMsgId
      if (!assistantId) return null
      const delta = asString(params.delta) ?? asString(params.text) ?? asString(params.thinking) ?? ''
      const rawId =
        asString(params.block_id) ??
        asString(params.blockId) ??
        asString(params.itemId) ??
        asString(params.messageId)
      const blockId = rawId ? `${rawId}:rsn` : `${assistantId}-rsn-${this.reasoningBlockSeq}`
      if (delta) {
        this.sessionLog.appendReasoningDelta(rootId, assistantId, blockId, delta)
      }
      return null
    }

    if (method === 'tool_use' || method === 'tool_call' || method === 'tool.started') {
      const assistantId = this.currentAssistantMsgId
      if (!assistantId) return null
      const callId = asString(params.call_id) ?? asString(params.id) ?? asString(params.tool_call_id) ?? `dsh-tc-${Date.now()}`
      const name = asString(params.name) ?? asString(params.tool) ?? 'tool'
      this.toolNamesByCallId.set(callId, name)
      this.sessionLog.upsertToolCall(rootId, assistantId, {
        callId,
        name,
        kind: asString(params.kind) ?? inferToolKind(name),
        input: params.input ?? params.arguments ?? {},
        status: 'running',
        ...(asString(params.title) ? { title: asString(params.title) } : {}),
      })
      return null
    }

    if (method === 'tool_result' || method === 'tool.completed') {
      const assistantId = this.currentAssistantMsgId
      if (!assistantId) return null
      const callId = asString(params.call_id) ?? asString(params.id) ?? asString(params.tool_call_id) ?? 'tool'
      const isError = params.is_error === true || params.isError === true || params.status === 'error'
      const rawOutput = params.output ?? params.result ?? params.content ?? params.text ?? ''
      const text = typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput)
      const toolName =
        asString(params.name) ??
        asString(params.tool) ??
        asString(params.toolName) ??
        this.toolNamesByCallId.get(callId) ??
        this.sessionLog
          .getMessage(assistantId)
          ?.blocks.find((b): b is ToolCallBlock => b.type === 'tool_call' && b.call_id === callId)?.name ??
        ''
      const details = toolName ? recordKortixAgentToolResult(this.sessionLog, toolName, rawOutput) : undefined
      this.sessionLog.completeToolResult(rootId, assistantId, callId, {
        text,
        isError,
        ...(isError && asString(params.error) ? { error: { message: asString(params.error)! } } : {}),
        ...(details ? { details } : {}),
      })
      return null
    }

    if (method === 'usage' || method === 'token_usage') {
      const usageObj = asRecord(params.usage) ?? params
      this.lastUsage = {
        input: Number(usageObj.input ?? usageObj.input_tokens ?? 0) || 0,
        output: Number(usageObj.output ?? usageObj.output_tokens ?? 0) || 0,
        cache_read: Number(usageObj.cache_read ?? usageObj.cache_read_input_tokens ?? 0) || 0,
        cache_write: Number(usageObj.cache_write ?? usageObj.cache_creation_input_tokens ?? 0) || 0,
        ...(typeof usageObj.reasoning === 'number' ? { reasoning: usageObj.reasoning } : {}),
      }
      return null
    }

    if (method.startsWith('team.worker_')) {
      this.handleTeamWorkerEvent(method, params)
      return null
    }

    if (method.startsWith('team.task_')) {
      this.handleTeamTaskEvent(method, params)
      return null
    }

    if (method.startsWith('team.mailbox_')) {
      this.handleTeamMailboxEvent(method, params)
      return null
    }

    if (method === 'billion_context.checkpoint') {
      await this.handleBillionContextCheckpoint(params)
      return null
    }

    if (method === 'turn.completed' || method === 'turn/completed') {
      await this.flushPendingOffloads()
      const turn = asRecord(params.turn) ?? params
      const statusRaw = asString(turn.status) ?? asString(params.status) ?? 'completed'
      const status: DeepSeekTurnCompletedOutcome['status'] =
        statusRaw === 'failed' || statusRaw === 'error'
          ? 'failed'
          : statusRaw === 'interrupted' || statusRaw === 'aborted'
            ? 'interrupted'
            : 'completed'
      const errorObj = asRecord(turn.error) ?? asRecord(params.error)
      const errorMessage =
        asString(errorObj?.message) ??
        asString(params.error_message) ??
        (typeof params.error === 'string' ? params.error : undefined)
      this.currentTurnId = asString(turn.id) ?? this.currentTurnId
      return this.finishAssistantTurn(status, errorMessage)
    }

    return null
  }

  private handleAcpSessionUpdate(
    updateType: string,
    update: Record<string, unknown>,
  ): DeepSeekTurnCompletedOutcome | null {
    const rootId = this.sessionLog.rootThreadId
    const assistantId = this.currentAssistantMsgId

    if (
      updateType === 'agent_message_chunk' ||
      updateType === 'assistant_message_chunk' ||
      updateType === 'message_chunk'
    ) {
      if (!assistantId) return null
      const delta = extractChunkText(update)
      const rawId = asString(update.blockId) ?? asString(update.messageId)
      const blockId = rawId ? `${rawId}:txt` : `${assistantId}-txt-${this.textBlockSeq}`
      if (delta) {
        this.finalTextBuffer += delta
        this.sessionLog.appendTextDelta(rootId, assistantId, blockId, delta)
      }
      return null
    }

    if (updateType === 'agent_thought_chunk' || updateType === 'thought_chunk' || updateType === 'reasoning_chunk') {
      if (!assistantId) return null
      const delta = extractChunkText(update)
      const rawId = asString(update.blockId) ?? asString(update.messageId)
      const blockId = rawId ? `${rawId}:rsn` : `${assistantId}-rsn-${this.reasoningBlockSeq}`
      if (delta) {
        this.sessionLog.appendReasoningDelta(rootId, assistantId, blockId, delta)
      }
      return null
    }

    if (updateType === 'tool_call') {
      if (!assistantId) return null
      const callId =
        asString(update.toolCallId) ?? asString(update.callId) ?? asString(update.id) ?? `dsh-tc-${Date.now()}`
      const title = asString(update.title)
      const rawName = asString(update.toolName) ?? asString(update.name) ?? title ?? 'tool'
      const rawInput = update.rawInput ?? update.input ?? update.arguments ?? {}
      this.toolNamesByCallId.set(callId, rawName)
      this.sessionLog.upsertToolCall(rootId, assistantId, {
        callId,
        name: rawName,
        kind: asString(update.kind) ?? inferToolKind(rawName),
        input: rawInput,
        status: 'running',
        ...(title ? { title } : {}),
      })
      return null
    }

    if (updateType === 'tool_call_update') {
      if (!assistantId) return null
      const callId = asString(update.toolCallId) ?? asString(update.callId) ?? asString(update.id) ?? 'tool'
      const statusRaw = (asString(update.status) ?? '').toLowerCase()
      const isCompleted = statusRaw === 'completed' || statusRaw === 'complete' || statusRaw === 'done'
      const isFailed = statusRaw === 'failed' || statusRaw === 'error'
      const outputText = extractAcpToolOutputText(update)
      if (isCompleted || isFailed) {
        const meta = asRecord(update._meta) ?? asRecord(update.meta)
        const toolName =
          asString(update.toolName) ??
          asString(update.name) ??
          asString(meta?.toolName) ??
          this.toolNamesByCallId.get(callId) ??
          this.sessionLog
            .getMessage(assistantId)
            ?.blocks.find((b): b is ToolCallBlock => b.type === 'tool_call' && b.call_id === callId)?.name ??
          asString(update.title) ??
          ''
        const rawResult = update.rawOutput ?? update.output ?? update.content ?? update.text ?? outputText
        const details = toolName ? recordKortixAgentToolResult(this.sessionLog, toolName, rawResult) : undefined
        this.sessionLog.completeToolResult(rootId, assistantId, callId, {
          text: outputText,
          isError: isFailed,
          ...(isFailed && asString(update.error) ? { error: { message: asString(update.error)! } } : {}),
          ...(details ? { details } : {}),
        })
      } else {
        const runningName = asString(update.toolName) ?? asString(update.name) ?? asString(update.title) ?? 'tool'
        if (asString(update.toolName) ?? asString(update.name)) {
          this.toolNamesByCallId.set(callId, runningName)
        }
        this.sessionLog.upsertToolCall(rootId, assistantId, {
          callId,
          name: runningName,
          status: 'running',
          ...(asString(update.title) ? { title: asString(update.title) } : {}),
        })
      }
      return null
    }

    if (updateType === 'usage_update' || updateType === 'usage') {
      const usageObj = asRecord(update.usage) ?? update
      if (
        usageObj.input !== undefined ||
        usageObj.input_tokens !== undefined ||
        usageObj.inputTokens !== undefined ||
        usageObj.used !== undefined
      ) {
        this.lastUsage = {
          input: Number(usageObj.inputTokens ?? usageObj.input_tokens ?? usageObj.input ?? usageObj.used ?? 0) || 0,
          output: Number(usageObj.outputTokens ?? usageObj.output_tokens ?? usageObj.output ?? 0) || 0,
          cache_read: Number(usageObj.cachedTokens ?? usageObj.cache_read ?? 0) || 0,
          cache_write: Number(usageObj.cache_write ?? 0) || 0,
        }
      }
      return null
    }

    return null
  }

  /** Synchronous fire-and-schedule wrapper used by live transport event listeners. */
  handleEventSync(
    raw: DshNdjsonEvent | DshJsonRpcNotification,
    onOutcome?: (outcome: DeepSeekTurnCompletedOutcome) => void,
    onError?: (err: Error) => void,
  ): void {
    const asAny = raw as Record<string, unknown>
    const method = asString(asAny.method) ?? asString(asAny.type) ?? ''
    const promise = this.handleEvent(raw)
      .then((outcome) => {
        if (outcome) onOutcome?.(outcome)
      })
      .catch((err: unknown) => {
        onError?.(err instanceof Error ? err : new Error(String(err)))
      })
    if (method === 'billion_context.checkpoint') {
      this.pendingOffloads.add(promise)
      void promise.finally(() => {
        this.pendingOffloads.delete(promise)
      })
    }
  }

  private handleTeamWorkerEvent(method: string, params: Record<string, unknown>): void {
    const rootId = this.sessionLog.rootThreadId
    const workerId = asString(params.worker_id) ?? asString(params.agent_id) ?? asString(params.id) ?? 'worker'
    const handle = asString(params.handle) ?? asString(params.name) ?? workerId
    const threadId = asString(params.thread_id) ?? `dsh-worker:${workerId}`
    this.sessionLog.ensureThread({
      threadId,
      parentThreadId: rootId,
      spawnedBy:
        this.currentAssistantMsgId && asString(params.call_id)
          ? { message_id: this.currentAssistantMsgId, call_id: asString(params.call_id)! }
          : null,
      agent: handle,
      nativeAgentId: workerId,
      nickname: handle,
      title: asString(params.title) ?? asString(params.role) ?? handle,
    })

    const isCompleted = method === 'team.worker_completed'
    const isFailed = method === 'team.worker_failed'
    const isCrashed = method === 'team.worker_crashed'
    const isWaiting = method === 'team.worker_waiting_approval'
    const liveness = isCompleted
      ? 'completed'
      : isFailed
        ? 'failed'
        : isCrashed
          ? 'crashed'
          : isWaiting
            ? 'waiting_approval'
            : 'working'
    const turnActive = !isCompleted && !isFailed && !isCrashed

    this.sessionLog.updateAgentActivity({
      id: workerId,
      name: asString(params.name) ?? handle,
      handle,
      role: 'teammate',
      executionKind: 'in_process_thread',
      harness: 'deepseek-harness',
      liveness,
      turnActive,
      threadId,
      parentId: rootId,
      currentTool: turnActive ? (asString(params.current_tool) ?? asString(params.tool) ?? null) : null,
      currentAction: asString(params.current_action) ?? asString(params.action) ?? asString(params.summary) ?? method,
      ...(params.summary !== undefined ? { summary: typeof params.summary === 'string' ? params.summary : null } : {}),
      ...(asString(params.error_code) ? { errorCode: asString(params.error_code) } : {}),
      ...(asString(params.error_message) || asString(params.error)
        ? { errorMessage: asString(params.error_message) ?? asString(params.error) }
        : {}),
      ...(isWaiting ? { attention: 'approval' } : { attention: null }),
    })
    this.options.onProjectionUpdate?.('dsh-team-worker')
  }

  private handleTeamTaskEvent(method: string, params: Record<string, unknown>): void {
    const taskObj = asRecord(params.task) ?? params
    const id = asString(taskObj.id) ?? asString(params.task_id) ?? `task-${this.taskSeqCounter + 1}`
    this.taskSeqCounter += 1
    const seq = parseTaskSeq(id, taskObj.seq, this.taskSeqCounter)
    const dependsOn = toNumericDeps(taskObj.depends_on ?? taskObj.blocked_by)
    const eventStatusHint =
      method === 'team.task_completed'
        ? 'completed'
        : method === 'team.task_failed'
          ? 'failed'
          : asString(taskObj.status)
    const { status, raw } = normalizeTaskStatus(eventStatusHint, dependsOn, this.taskStatuses)
    this.taskStatuses.set(seq, status)

    const ownerAgentId =
      asString(taskObj.owner_agent_id) ??
      asString(taskObj.ownerAgentId) ??
      asString(taskObj.owner_id) ??
      asString(taskObj.owner) ??
      null

    this.sessionLog.upsertTeamTask({
      id,
      seq,
      subject: asString(taskObj.subject) ?? asString(taskObj.title) ?? `Task #${seq}`,
      description: asString(taskObj.description) ?? '',
      status,
      rawStatus: raw,
      ownerAgentId,
      ownerHandle: asString(taskObj.owner_handle) ?? ownerAgentId,
      ownerSessionId: asString(taskObj.owner_session_id) ?? null,
      dependsOn,
      summary: typeof taskObj.summary === 'string' ? taskObj.summary : null,
      createdAt: asString(taskObj.created_at),
      updatedAt: asString(taskObj.updated_at),
    })
    this.options.onProjectionUpdate?.('dsh-team-task')
  }

  private handleTeamMailboxEvent(method: string, params: Record<string, unknown>): void {
    const msg = asRecord(params.message) ?? params
    const id = asString(msg.id) ?? asString(params.message_id) ?? `mbx-${Date.now()}`
    const status = normalizeMailboxStatus(method, asString(msg.status) ?? asString(params.status))
    const fromId = asString(msg.from_id) ?? asString(msg.from) ?? this.sessionLog.rootThreadId
    const toId = asString(msg.to_id) ?? asString(msg.to) ?? 'team'
    const rawBody = msg.body ?? msg.text ?? msg.message ?? params.body ?? params.text ?? ''
    const bodyText = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody)
    const rawType = asString(msg.type) ?? asString(params.message_type)
    const type: RuntimePeerHandoff['type'] =
      rawType === 'shutdown_request' || rawType === 'shutdown_response' ? rawType : 'message'

    this.sessionLog.recordPeerHandoff({
      id,
      fromId,
      fromHandle: asString(msg.from_handle) ?? fromId,
      toId,
      toHandle: asString(msg.to_handle) ?? toId,
      type,
      status,
      summary: typeof msg.summary === 'string' ? msg.summary : null,
      message: bodyText,
      notifyWhenIdle: msg.notify_when_idle === true,
      requiresApproval: msg.requires_approval === true || status === 'held',
      createdAt: asString(msg.created_at),
      decidedAt: typeof msg.decided_at === 'string' ? msg.decided_at : status === 'held' ? null : undefined,
    })
    this.options.onProjectionUpdate?.('dsh-team-mailbox')
  }

  private async handleBillionContextCheckpoint(params: Record<string, unknown>): Promise<void> {
    const rootId = this.sessionLog.rootThreadId
    const checkpointId = asString(params.checkpoint_id) ?? asString(params.id) ?? `ckpt-${Date.now()}`
    const rawPayload =
      typeof params.payload === 'string'
        ? params.payload
        : typeof params.content === 'string'
          ? params.content
          : typeof params.summary === 'string'
            ? params.summary
            : JSON.stringify(params.payload ?? params.checkpoint ?? params.data ?? '')

    const payloadBytes = Buffer.from(rawPayload, 'utf8')
    const byteLength = payloadBytes.byteLength
    const sha256 = createHash('sha256').update(payloadBytes).digest('hex')
    const tokensBefore = typeof params.tokens_before === 'number' ? params.tokens_before : undefined

    if (byteLength > DSH_CHECKPOINT_OFFLOAD_THRESHOLD_BYTES) {
      const blobRef = await this.offloadBlob(payloadBytes, {
        sessionId: this.sessionLog.sessionId,
        checkpointId,
        contentType: 'application/json',
        bytes: byteLength,
        sha256,
      })
      const preview = truncateUtf8ToBytes(rawPayload, DSH_CHECKPOINT_PREVIEW_MAX_BYTES)
      this.sessionLog.appendCompaction(rootId, {
        summary: preview,
        trigger: 'auto',
        tokensBefore,
        ext: {
          'deepseek-harness': {
            version: DEEPSEEK_HARNESS_ADAPTER_VERSION,
            native_id: checkpointId,
            data: {
              offloaded: true,
              blob_ref: blobRef,
              bytes: byteLength,
              preview_bytes: Buffer.byteLength(preview, 'utf8'),
              sha256,
              checkpoint_id: checkpointId,
            },
          },
        },
      })
    } else {
      const preview = truncateUtf8ToBytes(rawPayload, DSH_CHECKPOINT_PREVIEW_MAX_BYTES)
      this.sessionLog.appendCompaction(rootId, {
        summary: preview,
        trigger: 'auto',
        tokensBefore,
        ext: {
          'deepseek-harness': {
            version: DEEPSEEK_HARNESS_ADAPTER_VERSION,
            native_id: checkpointId,
            data: {
              offloaded: false,
              bytes: byteLength,
              preview_bytes: Buffer.byteLength(preview, 'utf8'),
              sha256,
              checkpoint_id: checkpointId,
            },
          },
        },
      })
    }
    this.options.onProjectionUpdate?.('dsh-billion-context-checkpoint')
  }

  noteProcessExited(exitCode: number | null, signal: string | null): void {
    const rootId = this.sessionLog.rootThreadId
    const isOom = exitCode === 137 || signal === 'SIGKILL'
    if (this.currentAssistantMsgId) {
      this.sessionLog.completeAssistantMessage(rootId, this.currentAssistantMsgId, {
        status: isOom ? 'interrupted' : 'error',
        finish: isOom ? 'aborted' : 'error',
        error: {
          code: isOom ? 'oom_killed' : 'process_exit',
          message: `DeepSeek Harness exited (${exitCode ?? signal ?? 'unknown'})`,
        },
      })
      this.currentAssistantMsgId = null
    }
    if (isOom || (exitCode !== null && exitCode !== 0)) {
      this.sessionLog.updateAgentActivity({
        id: rootId,
        liveness: isOom ? 'crashed' : 'failed',
        turnActive: false,
        exitCode: exitCode ?? undefined,
        errorCode: isOom ? 'oom_killed' : 'process_exit',
        errorMessage: `DeepSeek Harness exited (${exitCode ?? signal ?? 'unknown'})`,
      })
    }
  }
}
