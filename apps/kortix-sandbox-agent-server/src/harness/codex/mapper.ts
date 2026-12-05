import type { ModelRef, ToolCallBlock, Usage } from '@kortix/api-contract/session-log'
import { ExternalSessionLogAdapter, inferToolKind, recordKortixAgentToolResult } from '../shared/external-session-log'

export interface JsonRpcNotification {
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcServerRequest {
  id: number | string
  method: string
  params?: Record<string, unknown>
}

export interface CodexTurnCompletedOutcome {
  turnId: string | null
  status: 'completed' | 'interrupted' | 'failed'
  finalText: string
  errorMessage?: string
}

const COLLAB_TOOL_NAMES = new Set(['spawn_agent', 'wait', 'send_input', 'close_agent', 'resume_agent'])

/**
 * Translates Codex `app-server` JSON-RPC notifications into `ExternalSessionLogAdapter`
 * records (`kortix.session/2`), v2 streaming deltas, and `MultiAgentProjection` nodes.
 */
export class CodexEventMapper {
  private codexThreadId: string | null = null
  private currentAssistantMsgId: string | null = null
  private currentTurnId: string | null = null
  private currentModel: ModelRef | null = null
  private finalTextBuffer = ''
  private lastUsage: Usage | null = null

  constructor(
    private readonly sessionLog: ExternalSessionLogAdapter,
    private readonly onProjectionUpdate?: (reason: string) => void,
  ) {}

  get nativeThreadId(): string | null {
    return this.codexThreadId
  }

  get selectedModelName(): string | null {
    return this.currentModel ? `${this.currentModel.provider}/${this.currentModel.model}` : null
  }

  setModel(model: string | null): void {
    if (!model) return
    const slash = model.indexOf('/')
    this.currentModel =
      slash > 0
        ? { provider: model.slice(0, slash), model: model.slice(slash + 1), api: 'openai-responses' }
        : { provider: 'openai', model, api: 'openai-responses' }
  }

  beginTurn(assistantMessageId: string, replyToMessageId: string, modelRef: ModelRef | null): void {
    this.currentAssistantMsgId = assistantMessageId
    if (modelRef) this.currentModel = modelRef
    this.finalTextBuffer = ''
    this.lastUsage = null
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

  handleNotification(notification: JsonRpcNotification): CodexTurnCompletedOutcome | null {
    const method = notification.method
    const params = notification.params ?? {}
    const rootId = this.sessionLog.rootThreadId

    if (method === 'thread/started' || method === 'thread/created') {
      const thread = (params.thread as { id?: string } | undefined) ?? params
      if (typeof thread.id === 'string' && thread.id) {
        this.codexThreadId = thread.id
      }
      this.sessionLog.updateAgentActivity({
        id: rootId,
        name: 'Codex',
        role: 'lead',
        harness: 'codex',
        model: this.selectedModelName,
        turnActive: true,
      })
      return null
    }

    if (method === 'turn/started') {
      const turn = (params.turn as { id?: string } | undefined) ?? params
      this.currentTurnId = typeof turn.id === 'string' ? turn.id : this.currentTurnId
      this.sessionLog.setThreadStatus(rootId, 'busy')
      return null
    }

    if (method === 'thread/tokenUsage/updated') {
      const usageObj = (params.tokenUsage as { total?: Record<string, unknown>; last?: Record<string, unknown> } | undefined)?.last ??
        (params.tokenUsage as { total?: Record<string, unknown> } | undefined)?.total
      if (usageObj) {
        this.lastUsage = {
          input: Number(usageObj.inputTokens ?? usageObj.input_tokens ?? 0) || 0,
          output: Number(usageObj.outputTokens ?? usageObj.output_tokens ?? 0) || 0,
          cache_read: Number(usageObj.cachedInputTokens ?? usageObj.cached_input_tokens ?? 0) || 0,
          cache_write: 0,
          ...(typeof usageObj.reasoningOutputTokens === 'number' ? { reasoning: usageObj.reasoningOutputTokens } : {}),
        }
      }
      return null
    }

    if (method === 'thread/compacted') {
      this.sessionLog.appendCompaction(rootId, {
        summary: typeof params.summary === 'string' ? params.summary : 'Codex compacted context',
        opaque: true,
        trigger: 'auto',
      })
      return null
    }

    if (method === 'item/agentMessage/delta') {
      const assistantId = this.currentAssistantMsgId
      if (!assistantId) return null
      const itemId = typeof params.itemId === 'string' ? params.itemId : 'msg'
      const delta = typeof params.delta === 'string' ? params.delta : ''
      if (delta) {
        this.finalTextBuffer += delta
        this.sessionLog.appendTextDelta(rootId, assistantId, `${assistantId}-txt-${itemId}`, delta)
      }
      return null
    }

    if (method === 'item/reasoning/delta' || method === 'item/reasoning/summaryTextDelta') {
      const assistantId = this.currentAssistantMsgId
      if (!assistantId) return null
      const itemId = typeof params.itemId === 'string' ? params.itemId : 'rsn'
      const delta = typeof params.delta === 'string' ? params.delta : ''
      if (delta) {
        this.sessionLog.appendReasoningDelta(rootId, assistantId, `${assistantId}-rsn-${itemId}`, delta)
      }
      return null
    }

    if (method === 'item/commandExecution/started' || method === 'item/commandExecution/outputDelta') {
      const assistantId = this.currentAssistantMsgId
      const itemId = typeof params.itemId === 'string' ? params.itemId : 'cmd'
      if (assistantId && method === 'item/commandExecution/started') {
        this.sessionLog.upsertToolCall(rootId, assistantId, {
          callId: itemId,
          name: 'bash',
          kind: 'shell',
          input: { command: params.command, cwd: params.cwd },
          status: 'running',
        })
      } else {
        this.sessionLog.updateAgentActivity({
          id: rootId,
          currentTool: 'bash',
          currentAction: 'Running shell command',
          turnActive: true,
        })
      }
      return null
    }

    if (method === 'item/commandExecution/completed') {
      const assistantId = this.currentAssistantMsgId
      const itemId = typeof params.itemId === 'string' ? params.itemId : 'cmd'
      if (assistantId) {
        const exitCode = typeof params.exitCode === 'number' ? params.exitCode : 0
        const output = typeof params.aggregatedOutput === 'string' ? params.aggregatedOutput : ''
        this.sessionLog.completeToolResult(rootId, assistantId, itemId, {
          text: output,
          isError: exitCode !== 0,
          details: { exit_code: exitCode },
        })
      }
      return null
    }

    if (method === 'item/started' || method === 'item/completed') {
      const item = (params.item as Record<string, unknown> | undefined) ?? params
      this.handleItemLifecycle(method === 'item/completed', item)
      return null
    }

    if (method === 'turn/completed') {
      const turn = (params.turn as { id?: string; status?: string; error?: { message?: string } } | undefined) ?? {}
      const rawStatus = turn.status === 'failed' ? 'failed' : turn.status === 'interrupted' ? 'interrupted' : 'completed'
      const assistantId = this.currentAssistantMsgId
      const errorMessage = turn.error?.message
      if (assistantId) {
        this.sessionLog.completeAssistantMessage(rootId, assistantId, {
          status: rawStatus === 'failed' ? 'error' : rawStatus === 'interrupted' ? 'aborted' : 'complete',
          finish: rawStatus === 'failed' ? 'error' : rawStatus === 'interrupted' ? 'aborted' : 'stop',
          ...(errorMessage ? { error: { code: 'codex_turn_error', message: errorMessage } } : {}),
          usage: this.lastUsage,
          model: this.currentModel,
        })
      }
      this.currentAssistantMsgId = null
      const outcome: CodexTurnCompletedOutcome = {
        turnId: turn.id ?? this.currentTurnId,
        status: rawStatus,
        finalText: this.finalTextBuffer,
        ...(errorMessage ? { errorMessage } : {}),
      }
      this.currentTurnId = null
      return outcome
    }

    return null
  }

  private handleItemLifecycle(completed: boolean, item: Record<string, unknown>): void {
    const assistantId = this.currentAssistantMsgId
    const rootId = this.sessionLog.rootThreadId
    const itemType = typeof item.type === 'string' ? item.type : ''
    const itemId = typeof item.id === 'string' ? item.id : `item-${Date.now()}`

    if (itemType === 'agentMessage') {
      if (completed && assistantId && typeof item.text === 'string' && item.text) {
        const msg = this.sessionLog.getMessage(assistantId)
        const blockId = `${assistantId}-txt-${itemId}`
        if (!msg?.blocks.some((b) => b.type === 'text' && b.id === blockId)) {
          this.sessionLog.appendTextDelta(rootId, assistantId, blockId, item.text)
        }
        if (!this.finalTextBuffer) this.finalTextBuffer = item.text
      }
      return
    }

    if (itemType === 'commandExecution' && assistantId) {
      const status = typeof item.status === 'string' ? item.status : ''
      const exitCode = typeof item.exitCode === 'number' ? item.exitCode : 0
      if (!completed) {
        this.sessionLog.upsertToolCall(rootId, assistantId, {
          callId: itemId,
          name: 'bash',
          kind: 'shell',
          input: { command: item.command, cwd: item.cwd },
          status: 'running',
        })
      } else {
        this.sessionLog.completeToolResult(rootId, assistantId, itemId, {
          text: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '',
          isError: status === 'failed' || status === 'declined' || exitCode !== 0,
        })
      }
      return
    }

    if (itemType === 'fileChange' && assistantId) {
      if (!completed) {
        this.sessionLog.upsertToolCall(rootId, assistantId, {
          callId: itemId,
          name: 'apply_patch',
          kind: 'edit',
          input: { changes: item.changes },
          status: 'running',
        })
      } else {
        const failed = item.status === 'failed' || item.status === 'declined'
        this.sessionLog.completeToolResult(rootId, assistantId, itemId, {
          text: JSON.stringify(item.changes ?? []),
          isError: failed,
        })
      }
      return
    }

    if (itemType === 'mcpToolCall' && assistantId) {
      const toolName =
        typeof item.tool === 'string'
          ? item.tool
          : (this.sessionLog
              .getMessage(assistantId)
              ?.blocks.find((b): b is ToolCallBlock => b.type === 'tool_call' && b.call_id === itemId)?.name ?? 'mcp_tool')
      if (!completed) {
        this.sessionLog.upsertToolCall(rootId, assistantId, {
          callId: itemId,
          name: toolName,
          kind: inferToolKind(toolName),
          input: item.arguments,
          status: 'running',
        })
      } else {
        const failed = item.status === 'failed' || Boolean(item.error)
        const text = item.error
          ? JSON.stringify(item.error)
          : typeof item.result === 'string'
            ? item.result
            : JSON.stringify(item.result ?? '')
        const details = !item.error
          ? recordKortixAgentToolResult(this.sessionLog, toolName, item.result ?? text)
          : undefined
        this.sessionLog.completeToolResult(rootId, assistantId, itemId, {
          text,
          isError: failed,
          ...(details ? { details } : {}),
        })
      }
      return
    }

    if (itemType === 'collabAgentToolCall' || COLLAB_TOOL_NAMES.has(typeof item.tool === 'string' ? item.tool : '')) {
      const toolName = typeof item.tool === 'string' ? item.tool : itemType
      const receiverIds = Array.isArray(item.receiverThreadIds) ? (item.receiverThreadIds as string[]) : []
      if (assistantId) {
        if (!completed) {
          this.sessionLog.upsertToolCall(rootId, assistantId, {
            callId: itemId,
            name: toolName,
            kind: 'task',
            input: item,
            status: 'running',
          })
        } else {
          this.sessionLog.completeToolResult(rootId, assistantId, itemId, {
            text: JSON.stringify(item.agentsStates ?? item.result ?? { receiverThreadIds: receiverIds }),
            isError: item.status === 'failed',
          })
        }
      }
      for (const agentThreadId of receiverIds) {
        const threadId = `codex-agent:${agentThreadId}`
        this.sessionLog.ensureThread({
          threadId,
          parentThreadId: rootId,
          spawnedBy: assistantId ? { message_id: assistantId, call_id: itemId } : null,
          agent: 'codex',
          nativeAgentId: agentThreadId,
          title: typeof item.prompt === 'string' ? item.prompt.slice(0, 60) : `Codex Agent ${agentThreadId}`,
        })
        const states = (item.agentsStates as Record<string, { status?: string; message?: string }> | undefined) ?? {}
        const st = states[agentThreadId]
        const liveness =
          st?.status === 'completed'
            ? 'completed'
            : st?.status === 'errored'
              ? 'failed'
              : st?.status === 'shutdown'
                ? 'completed'
                : 'working'
        this.sessionLog.updateAgentActivity({
          id: agentThreadId,
          name: `Codex ${agentThreadId.slice(0, 8)}`,
          role: 'subagent',
          executionKind: 'in_process_thread',
          harness: 'codex',
          liveness,
          turnActive: liveness === 'working',
          threadId,
          parentId: rootId,
          summary: st?.message ?? null,
          currentAction: st?.message ?? `${toolName}`,
        })
      }
      this.onProjectionUpdate?.('codex-collab-agent')
    }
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
          message: `Codex app-server exited (${exitCode ?? signal ?? 'unknown'})`,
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
        errorMessage: `Codex exited (${exitCode ?? signal ?? 'unknown'})`,
      })
    }
  }
}
