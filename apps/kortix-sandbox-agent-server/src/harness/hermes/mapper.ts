import type { ModelRef, ToolCallBlock, Usage } from '@kortix/api-contract/session-log'
import { ExternalSessionLogAdapter, inferToolKind, recordKortixAgentToolResult } from '../shared/external-session-log'

export interface HermesJsonRpcNotification {
  method: string
  params?: Record<string, unknown>
}

export interface HermesJsonRpcServerRequest {
  id: number | string
  method: string
  params?: Record<string, unknown>
}

export interface HermesTurnCompletedOutcome {
  turnId: string | null
  status: 'completed' | 'interrupted' | 'failed'
  finalText: string
  errorMessage?: string
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function extractChunkText(update: Record<string, unknown>): string {
  if (typeof update.text === 'string') return update.text
  if (typeof update.delta === 'string') return update.delta
  if (typeof update.content === 'string') return update.content
  const contentObj = asRecord(update.content)
  if (contentObj && typeof contentObj.text === 'string') return contentObj.text
  return ''
}

function extractOutputText(update: Record<string, unknown>): string {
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

function isDelegateTaskCall(toolName: string, title?: string, meta?: Record<string, unknown>): boolean {
  const lower = toolName.trim().toLowerCase()
  if (lower === 'delegate_task') return true
  if (title && title.toLowerCase().includes('delegate_task')) return true
  if (asString(meta?.toolName)?.toLowerCase() === 'delegate_task') return true
  return false
}

/**
 * Translates `hermes acp` JSON-RPC 2.0 notifications (`session/update`, assistant chunks,
 * tool calls/results, and `delegate_task` subagent updates) into `ExternalSessionLogAdapter`
 * records and `MultiAgentProjection` nodes.
 */
export class HermesEventMapper {
  private hermesSessionIdValue: string | null = null
  private currentAssistantMsgId: string | null = null
  private currentTurnId: string | null = null
  private currentModel: ModelRef | null = null
  private finalTextBuffer = ''
  private lastUsage: Usage | null = null
  private readonly delegateCalls = new Map<string, string>()
  private readonly toolNamesByCallId = new Map<string, string>()

  constructor(
    private readonly sessionLog: ExternalSessionLogAdapter,
    private readonly onProjectionUpdate?: (reason: string) => void,
  ) {}

  get nativeSessionId(): string | null {
    return this.hermesSessionIdValue
  }

  get selectedModelName(): string | null {
    return this.currentModel ? `${this.currentModel.provider}/${this.currentModel.model}` : null
  }

  setNativeSessionId(sessionId: string | null): void {
    if (sessionId) {
      this.hermesSessionIdValue = sessionId
      this.sessionLog.updateAgentActivity({
        id: this.sessionLog.rootThreadId,
        name: 'Hermes',
        role: 'lead',
        harness: 'hermes',
        model: this.selectedModelName,
        turnActive: Boolean(this.currentAssistantMsgId),
      })
    }
  }

  setModel(model: string | null): void {
    if (!model) return
    const slash = model.indexOf('/')
    this.currentModel =
      slash > 0
        ? { provider: model.slice(0, slash), model: model.slice(slash + 1), api: 'openai-chat' }
        : { provider: 'hermes', model, api: 'openai-chat' }
  }

  beginTurn(assistantMessageId: string, replyToMessageId: string, modelRef: ModelRef | null): void {
    this.currentAssistantMsgId = assistantMessageId
    if (modelRef) this.currentModel = modelRef
    this.finalTextBuffer = ''
    this.lastUsage = null
    this.delegateCalls.clear()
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

  completeFromPromptResult(result: unknown): HermesTurnCompletedOutcome {
    const res = asRecord(result) ?? {}
    const stopReason = asString(res.stopReason) ?? asString(res.stop_reason) ?? 'end_turn'
    const status: HermesTurnCompletedOutcome['status'] =
      stopReason === 'cancelled' || stopReason === 'interrupted'
        ? 'interrupted'
        : stopReason === 'error' || stopReason === 'failed'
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
    status: HermesTurnCompletedOutcome['status'],
    errorMessage?: string,
  ): HermesTurnCompletedOutcome {
    const rootId = this.sessionLog.rootThreadId
    const assistantId = this.currentAssistantMsgId
    if (assistantId) {
      this.sessionLog.completeAssistantMessage(rootId, assistantId, {
        status: status === 'failed' ? 'error' : status === 'interrupted' ? 'aborted' : 'complete',
        finish: status === 'failed' ? 'error' : status === 'interrupted' ? 'aborted' : 'stop',
        ...(errorMessage ? { error: { code: 'hermes_turn_error', message: errorMessage } } : {}),
        usage: this.lastUsage,
        model: this.currentModel,
      })
      this.currentAssistantMsgId = null
    }
    const outcome: HermesTurnCompletedOutcome = {
      turnId: this.currentTurnId,
      status,
      finalText: this.finalTextBuffer,
      ...(errorMessage ? { errorMessage } : {}),
    }
    this.currentTurnId = null
    return outcome
  }

  handleNotification(notification: HermesJsonRpcNotification): HermesTurnCompletedOutcome | null {
    const method = notification.method
    const params = notification.params ?? {}
    const rootId = this.sessionLog.rootThreadId

    if (method === 'session/started' || method === 'session/created') {
      const sid = asString(params.sessionId) ?? asString(params.session_id)
      if (sid) this.setNativeSessionId(sid)
      return null
    }

    if (method === 'session/update') {
      const update = asRecord(params.update) ?? params
      const updateType = asString(update.sessionUpdate) ?? asString(update.type) ?? ''
      return this.handleSessionUpdate(updateType, update)
    }

    if (method.startsWith('delegate_task/')) {
      const action = method.slice('delegate_task/'.length)
      this.handleDelegateTaskEvent(action, params)
      return null
    }

    if (method === 'session/compacted') {
      this.sessionLog.appendCompaction(rootId, {
        summary: asString(params.summary) ?? 'Hermes compacted context',
        opaque: true,
        trigger: 'auto',
      })
      return null
    }

    if (method === 'turn/completed' || method === 'session/completed') {
      const rawStatus = asString(params.status) ?? asString(params.stopReason) ?? 'completed'
      const status: HermesTurnCompletedOutcome['status'] =
        rawStatus === 'failed' || rawStatus === 'error'
          ? 'failed'
          : rawStatus === 'interrupted' || rawStatus === 'cancelled' || rawStatus === 'aborted'
            ? 'interrupted'
            : 'completed'
      const errorMessage = asString(asRecord(params.error)?.message) ?? asString(params.error_message)
      return this.finishAssistantTurn(status, errorMessage)
    }

    return null
  }

  private handleSessionUpdate(updateType: string, update: Record<string, unknown>): HermesTurnCompletedOutcome | null {
    const rootId = this.sessionLog.rootThreadId
    const assistantId = this.currentAssistantMsgId

    if (updateType === 'agent_message_chunk' || updateType === 'assistant_message_chunk' || updateType === 'message_chunk') {
      if (!assistantId) return null
      const delta = extractChunkText(update)
      const blockId = asString(update.messageId) ?? asString(update.blockId) ?? `${assistantId}-txt-0`
      if (delta) {
        this.finalTextBuffer += delta
        this.sessionLog.appendTextDelta(rootId, assistantId, blockId, delta)
      }
      return null
    }

    if (updateType === 'agent_thought_chunk' || updateType === 'thought_chunk' || updateType === 'reasoning_chunk') {
      if (!assistantId) return null
      const delta = extractChunkText(update)
      const blockId = asString(update.blockId) ?? `${assistantId}-rsn-0`
      if (delta) {
        this.sessionLog.appendReasoningDelta(rootId, assistantId, blockId, delta)
      }
      return null
    }

    if (updateType === 'tool_call') {
      const callId = asString(update.toolCallId) ?? asString(update.callId) ?? asString(update.id) ?? `hermes-tc-${Date.now()}`
      const meta = asRecord(update._meta) ?? asRecord(update.meta)
      const title = asString(update.title)
      const rawName = asString(update.toolName) ?? asString(update.name) ?? asString(meta?.toolName) ?? title ?? 'tool'
      const rawInput = update.rawInput ?? update.input ?? update.arguments ?? {}
      this.toolNamesByCallId.set(callId, rawName)

      if (assistantId) {
        this.sessionLog.upsertToolCall(rootId, assistantId, {
          callId,
          name: rawName,
          kind: asString(update.kind) ?? inferToolKind(rawName),
          input: rawInput,
          status: 'running',
          ...(title ? { title } : {}),
        })
      }

      if (isDelegateTaskCall(rawName, title, meta)) {
        const inputObj = asRecord(rawInput) ?? {}
        const subagentId =
          asString(update.subagentId) ??
          asString(update.taskId) ??
          asString(inputObj.task_id) ??
          callId
        this.delegateCalls.set(callId, subagentId)
        this.handleDelegateTaskEvent('started', {
          task_id: subagentId,
          call_id: callId,
          name: asString(inputObj.name) ?? asString(inputObj.agent) ?? title ?? `Subagent ${subagentId.slice(0, 8)}`,
          description: asString(inputObj.goal) ?? asString(inputObj.task) ?? asString(inputObj.prompt) ?? title ?? 'Delegated task',
        })
      }
      return null
    }

    if (updateType === 'tool_call_update') {
      const callId = asString(update.toolCallId) ?? asString(update.callId) ?? asString(update.id) ?? 'tool'
      const statusRaw = (asString(update.status) ?? '').toLowerCase()
      const isCompleted = statusRaw === 'completed' || statusRaw === 'complete' || statusRaw === 'done'
      const isFailed = statusRaw === 'failed' || statusRaw === 'error'
      const outputText = extractOutputText(update)
      const meta = asRecord(update._meta) ?? asRecord(update.meta)

      if (assistantId) {
        if (isCompleted || isFailed) {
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
          const runningName = asString(update.toolName) ?? asString(update.name) ?? asString(meta?.toolName) ?? asString(update.title) ?? 'tool'
          if (asString(update.toolName) ?? asString(update.name) ?? asString(meta?.toolName)) {
            this.toolNamesByCallId.set(callId, runningName)
          }
          this.sessionLog.upsertToolCall(rootId, assistantId, {
            callId,
            name: runningName,
            status: 'running',
            ...(asString(update.title) ? { title: asString(update.title) } : {}),
          })
        }
      }

      const trackedSubagent = this.delegateCalls.get(callId)
      const subagentId =
        trackedSubagent ??
        asString(update.subagentId) ??
        asString(update.taskId) ??
        (isDelegateTaskCall(asString(update.toolName) ?? '', asString(update.title), meta) ? callId : undefined)

      if (subagentId) {
        this.delegateCalls.set(callId, subagentId)
        const action = isFailed ? 'failed' : isCompleted ? 'completed' : 'progress'
        this.handleDelegateTaskEvent(action, {
          task_id: subagentId,
          call_id: callId,
          summary: outputText || asString(update.summary) || asString(update.title),
          current_tool: asString(update.currentTool) ?? asString(meta?.currentTool),
          current_action: asString(update.currentAction) ?? asString(update.title),
          error: asString(update.error) ?? (isFailed ? outputText : undefined),
        })
      }
      return null
    }

    if (updateType.startsWith('delegate_task_')) {
      const action = updateType.slice('delegate_task_'.length)
      this.handleDelegateTaskEvent(action, update)
      return null
    }

    if (updateType === 'usage_update' || updateType === 'usage') {
      const usageObj = asRecord(update.usage) ?? update
      this.lastUsage = {
        input: Number(usageObj.inputTokens ?? usageObj.input_tokens ?? usageObj.input ?? 0) || 0,
        output: Number(usageObj.outputTokens ?? usageObj.output_tokens ?? usageObj.output ?? 0) || 0,
        cache_read: Number(usageObj.cachedTokens ?? usageObj.cache_read ?? 0) || 0,
        cache_write: Number(usageObj.cache_write ?? 0) || 0,
      }
      return null
    }

    if (updateType === 'compaction') {
      this.sessionLog.appendCompaction(rootId, {
        summary: asString(update.summary) ?? 'Hermes compacted context',
        opaque: true,
        trigger: 'auto',
      })
      return null
    }

    return null
  }

  private handleDelegateTaskEvent(action: string, params: Record<string, unknown>): void {
    const rootId = this.sessionLog.rootThreadId
    const subagentId =
      asString(params.task_id) ??
      asString(params.subagent_id) ??
      asString(params.id) ??
      asString(params.call_id) ??
      'delegate-1'
    const threadId = `hermes-delegate:${subagentId}`
    const name = asString(params.name) ?? asString(params.agent) ?? `Hermes Subagent ${subagentId.slice(0, 8)}`
    const description = asString(params.description) ?? asString(params.goal) ?? name

    this.sessionLog.ensureThread({
      threadId,
      parentThreadId: rootId,
      spawnedBy:
        this.currentAssistantMsgId && asString(params.call_id)
          ? { message_id: this.currentAssistantMsgId, call_id: asString(params.call_id)! }
          : null,
      agent: 'hermes',
      nativeAgentId: subagentId,
      title: description.slice(0, 80),
    })

    const lowerAction = action.toLowerCase()
    const isDone = lowerAction === 'completed' || lowerAction === 'complete'
    const isError = lowerAction === 'failed' || lowerAction === 'error'
    const liveness = isDone ? 'completed' : isError ? 'failed' : 'working'
    const turnActive = !isDone && !isError

    this.sessionLog.updateAgentActivity({
      id: subagentId,
      name,
      role: 'subagent',
      executionKind: 'in_process_thread',
      harness: 'hermes',
      liveness,
      turnActive,
      threadId,
      parentId: rootId,
      currentTool: turnActive ? (asString(params.current_tool) ?? asString(params.tool) ?? null) : null,
      currentAction:
        asString(params.current_action) ??
        asString(params.summary) ??
        (isDone ? 'Delegated task completed' : isError ? 'Delegated task failed' : description),
      ...(params.summary !== undefined ? { summary: typeof params.summary === 'string' ? params.summary : null } : {}),
      ...(isError ? { errorCode: 'delegate_task_failed', errorMessage: asString(params.error) ?? asString(params.summary) ?? 'Subagent failed' } : {}),
    })
    this.onProjectionUpdate?.('hermes-delegate-task')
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
          message: `Hermes ACP exited (${exitCode ?? signal ?? 'unknown'})`,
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
        errorMessage: `Hermes exited (${exitCode ?? signal ?? 'unknown'})`,
      })
    }
  }
}
