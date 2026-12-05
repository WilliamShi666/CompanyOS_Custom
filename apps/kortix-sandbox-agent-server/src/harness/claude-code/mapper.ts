import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ModelRef, ToolCallBlock } from '@kortix/api-contract/session-log'
import { ExternalSessionLogAdapter, recordKortixAgentToolResult } from '../shared/external-session-log'

interface BlockTrackingState {
  blockId: string
  blockType: 'text' | 'thinking' | 'tool_use'
  toolCallId?: string
  toolName?: string
  inputBuffer?: string
}

export interface ClaudeTurnOutcome {
  claudeSessionId: string | null
  model: string | null
  finalText: string
  isError: boolean
  errorMessage?: string
  stopReason: string | null
}

/**
 * Maps native `@anthropic-ai/claude-agent-sdk` `SDKMessage` frames into
 * `ExternalSessionLogAdapter` records (`kortix.session/2`), v2 `log.*` live
 * events, and `MultiAgentProjection` subagent/teammate activity nodes.
 */
export class ClaudeCodeEventMapper {
  private currentAssistantMsgId: string | null = null
  private currentModel: ModelRef | null = null
  private readonly streamBlocks = new Map<string, BlockTrackingState>()
  private readonly subagentThreads = new Map<string, string>()
  private readonly activeAssistantByThread = new Map<string, string>()
  private readonly textBlockCounter = new Map<string, number>()
  private readonly thinkingBlockCounter = new Map<string, number>()
  private readonly toolNamesByCallId = new Map<string, string>()
  private claudeSessionId: string | null = null
  private claudeVersion: string | null = null
  private lastResultText = ''
  private lastStopReason: string | null = null

  constructor(
    private readonly sessionLog: ExternalSessionLogAdapter,
    private readonly onProjectionUpdate?: (reason: string) => void,
  ) {}

  get nativeSessionId(): string | null {
    return this.claudeSessionId
  }

  get nativeVersion(): string | null {
    return this.claudeVersion
  }

  get selectedModelName(): string | null {
    return this.currentModel ? `${this.currentModel.provider}/${this.currentModel.model}` : null
  }

  beginTurn(assistantMessageId: string, replyToMessageId: string, modelRef: ModelRef | null): void {
    this.currentAssistantMsgId = assistantMessageId
    this.currentModel = modelRef
    this.streamBlocks.clear()
    this.activeAssistantByThread.clear()
    this.textBlockCounter.clear()
    this.thinkingBlockCounter.clear()
    this.toolNamesByCallId.clear()
    this.activeAssistantByThread.set(this.sessionLog.rootThreadId, assistantMessageId)
    this.lastResultText = ''
    this.lastStopReason = null
    this.sessionLog.startAssistantMessage({
      threadId: this.sessionLog.rootThreadId,
      messageId: assistantMessageId,
      replyTo: replyToMessageId,
      model: modelRef,
    })
  }

  private nextTextBlockId(assistantId: string): string {
    const seq = this.textBlockCounter.get(assistantId) ?? 0
    this.textBlockCounter.set(assistantId, seq + 1)
    return `${assistantId}-txt-${seq}`
  }

  private nextThinkingBlockId(assistantId: string): string {
    const seq = this.thinkingBlockCounter.get(assistantId) ?? 0
    this.thinkingBlockCounter.set(assistantId, seq + 1)
    return `${assistantId}-thk-${seq}`
  }

  private resolveAssistantMessageId(threadId: string): string | null {
    const existing = this.activeAssistantByThread.get(threadId)
    if (existing) return existing
    if (threadId === this.sessionLog.rootThreadId) return this.currentAssistantMsgId
    if (!this.currentAssistantMsgId) return null
    const created = this.sessionLog.startAssistantMessage({
      threadId,
      parentMessageId: this.currentAssistantMsgId,
      model: this.currentModel,
    })
    this.activeAssistantByThread.set(threadId, created.message_id)
    return created.message_id
  }

  private threadForSubagent(parentToolUseId: string | null | undefined, taskId?: string): string {
    if (taskId && this.subagentThreads.has(taskId)) return this.subagentThreads.get(taskId)!
    if (parentToolUseId && this.subagentThreads.has(parentToolUseId)) return this.subagentThreads.get(parentToolUseId)!
    return this.sessionLog.rootThreadId
  }

  handleMessage(msg: SDKMessage): ClaudeTurnOutcome | null {
    const asAny = msg as Record<string, unknown>
    if (typeof asAny.session_id === 'string' && asAny.session_id) {
      this.claudeSessionId = asAny.session_id
    }

    if (msg.type === 'system') {
      return this.handleSystem(msg)
    }
    if (msg.type === 'stream_event') {
      this.handleStreamEvent(msg)
      return null
    }
    if (msg.type === 'assistant') {
      this.handleAssistant(msg)
      return null
    }
    if (msg.type === 'user') {
      this.handleUserToolResults(msg)
      return null
    }
    if (msg.type === 'tool_progress') {
      const resolvedThread = msg.task_id
        ? (this.subagentThreads.get(msg.task_id) ?? `claude-task:${msg.task_id}`)
        : msg.parent_tool_use_id
          ? this.subagentThreads.get(msg.parent_tool_use_id)
          : undefined
      const targetId =
        msg.task_id ??
        (resolvedThread?.startsWith('claude-task:') ? resolvedThread.slice('claude-task:'.length) : undefined) ??
        this.sessionLog.rootThreadId
      this.sessionLog.updateAgentActivity({
        id: targetId,
        ...(resolvedThread ? { threadId: resolvedThread } : {}),
        currentTool: msg.tool_name,
        currentAction: `Running ${msg.tool_name} (${Math.round(msg.elapsed_time_seconds)}s)`,
        turnActive: true,
      })
      return null
    }
    if (msg.type === 'result') {
      return this.handleResult(msg)
    }
    return null
  }

  private handleSystem(msg: Extract<SDKMessage, { type: 'system' }>): ClaudeTurnOutcome | null {
    const rootId = this.sessionLog.rootThreadId
    if (msg.subtype === 'init') {
      this.claudeSessionId = msg.session_id
      this.claudeVersion = msg.claude_code_version
      if (msg.model) {
        this.currentModel = {
          provider: 'anthropic',
          model: msg.model,
          api: 'anthropic-messages',
        }
      }
      this.sessionLog.updateAgentActivity({
        id: rootId,
        name: 'Claude Code',
        role: 'lead',
        harness: 'claude-code',
        model: this.selectedModelName,
        turnActive: true,
      })
      return null
    }

    if (msg.subtype === 'status') {
      if (msg.status === 'compacting') {
        this.sessionLog.setThreadStatus(rootId, 'compacting')
      } else {
        this.sessionLog.setThreadStatus(rootId, this.currentAssistantMsgId ? 'busy' : 'idle')
      }
      return null
    }

    if (msg.subtype === 'compact_boundary') {
      const meta = (msg as { compact_metadata?: { trigger?: string; pre_tokens?: number } }).compact_metadata
      this.sessionLog.appendCompaction(rootId, {
        summary: 'Claude Code compacted context boundary',
        trigger: meta?.trigger === 'manual' ? 'manual' : meta?.trigger === 'auto' ? 'auto' : 'unknown',
        ...(typeof meta?.pre_tokens === 'number' ? { tokensBefore: meta.pre_tokens } : {}),
      })
      return null
    }

    if (msg.subtype === 'task_started') {
      const threadId = `claude-task:${msg.task_id}`
      this.subagentThreads.set(msg.task_id, threadId)
      if (msg.tool_use_id) this.subagentThreads.set(msg.tool_use_id, threadId)
      this.sessionLog.ensureThread({
        threadId,
        parentThreadId: msg.parent_task_id ? `claude-task:${msg.parent_task_id}` : rootId,
        spawnedBy:
          msg.tool_use_id && this.currentAssistantMsgId
            ? { message_id: this.currentAssistantMsgId, call_id: msg.tool_use_id }
            : null,
        agent: msg.subagent_type ?? 'agent',
        nativeAgentId: msg.task_id,
        title: msg.description,
      })
      this.sessionLog.updateAgentActivity({
        id: msg.task_id,
        name: msg.description || msg.subagent_type || 'Subagent',
        role: msg.task_type === 'teammate' ? 'teammate' : 'subagent',
        executionKind: 'in_process_thread',
        harness: 'claude-code',
        liveness: 'working',
        turnActive: true,
        threadId,
        parentId: msg.parent_task_id ?? rootId,
        currentAction: msg.description || 'Starting subagent',
      })
      this.onProjectionUpdate?.('claude-task-started')
      return null
    }

    if (msg.subtype === 'task_progress') {
      const threadId = this.subagentThreads.get(msg.task_id) ?? `claude-task:${msg.task_id}`
      this.sessionLog.updateAgentActivity({
        id: msg.task_id,
        threadId,
        liveness: 'working',
        turnActive: true,
        currentTool: msg.last_tool_name ?? null,
        currentAction: msg.summary ?? (msg.last_tool_name ? `Running ${msg.last_tool_name}` : msg.description),
        summary: msg.summary ?? null,
      })
      return null
    }

    if (msg.subtype === 'task_updated') {
      const status = msg.patch.status
      const liveness =
        status === 'completed'
          ? 'completed'
          : status === 'failed'
            ? 'failed'
            : status === 'killed'
              ? 'crashed'
              : status === 'paused'
                ? 'waiting_approval'
                : 'working'
      const active = status === 'running' || status === 'pending'
      this.sessionLog.updateAgentActivity({
        id: msg.task_id,
        liveness,
        turnActive: active,
        ...(msg.patch.description ? { currentAction: msg.patch.description } : {}),
        ...(msg.patch.error ? { errorMessage: msg.patch.error } : {}),
      })
      return null
    }

    if (msg.subtype === 'task_notification') {
      const subThreadId = this.subagentThreads.get(msg.task_id) ?? `claude-task:${msg.task_id}`
      const subAssistantId = this.activeAssistantByThread.get(subThreadId)
      if (subAssistantId && this.sessionLog.getMessage(subAssistantId)?.status === 'streaming') {
        this.sessionLog.completeAssistantMessage(subThreadId, subAssistantId, {
          status: msg.status === 'completed' ? 'complete' : msg.status === 'failed' ? 'error' : 'aborted',
          finish: msg.status === 'completed' ? 'stop' : msg.status === 'failed' ? 'error' : 'aborted',
          ...(msg.status === 'failed' ? { error: { code: 'subagent_failed', message: msg.summary || 'Subagent failed' } } : {}),
        })
        this.activeAssistantByThread.delete(subThreadId)
      }
      const liveness = msg.status === 'completed' ? 'completed' : msg.status === 'failed' ? 'failed' : 'crashed'
      this.sessionLog.updateAgentActivity({
        id: msg.task_id,
        liveness,
        turnActive: false,
        currentTool: null,
        summary: msg.summary,
        currentAction: msg.summary,
      })
      this.onProjectionUpdate?.('claude-task-notification')
      return null
    }

    return null
  }

  private handleStreamEvent(msg: Extract<SDKMessage, { type: 'stream_event' }>): void {
    const threadId = this.threadForSubagent(msg.parent_tool_use_id)
    const assistantId = this.resolveAssistantMessageId(threadId)
    if (!assistantId) return
    const event = msg.event as {
      type?: string
      index?: number
      content_block?: { type?: string; id?: string; name?: string }
      delta?: { type?: string; text?: string; thinking?: string; partial_json?: string }
    }
    const index = typeof event.index === 'number' ? event.index : 0
    const streamKey = `${threadId}:${index}`

    if (event.type === 'content_block_start' && event.content_block) {
      const bType = event.content_block.type
      if (bType === 'text') {
        const blockId = this.nextTextBlockId(assistantId)
        this.streamBlocks.set(streamKey, { blockId, blockType: 'text' })
      } else if (bType === 'thinking') {
        const blockId = this.nextThinkingBlockId(assistantId)
        this.streamBlocks.set(streamKey, { blockId, blockType: 'thinking' })
      } else if (bType === 'tool_use' && event.content_block.id && event.content_block.name) {
        const callId = event.content_block.id
        const name = event.content_block.name
        const blockId = `${assistantId}-tc-${callId}`
        this.toolNamesByCallId.set(callId, name)
        this.streamBlocks.set(streamKey, { blockId, blockType: 'tool_use', toolCallId: callId, toolName: name, inputBuffer: '' })
        this.sessionLog.upsertToolCall(threadId, assistantId, {
          callId,
          blockId,
          name,
          status: 'running',
        })
      }
      return
    }

    if (event.type === 'content_block_delta' && event.delta) {
      let tracked = this.streamBlocks.get(streamKey)
      if (event.delta.type === 'text_delta' && typeof event.delta.text === 'string') {
        if (!tracked) {
          tracked = { blockId: this.nextTextBlockId(assistantId), blockType: 'text' }
          this.streamBlocks.set(streamKey, tracked)
        }
        this.sessionLog.appendTextDelta(threadId, assistantId, tracked.blockId, event.delta.text)
      } else if (event.delta.type === 'thinking_delta' && typeof event.delta.thinking === 'string') {
        if (!tracked) {
          tracked = { blockId: this.nextThinkingBlockId(assistantId), blockType: 'thinking' }
          this.streamBlocks.set(streamKey, tracked)
        }
        this.sessionLog.appendReasoningDelta(threadId, assistantId, tracked.blockId, event.delta.thinking)
      } else if (event.delta.type === 'input_json_delta' && typeof event.delta.partial_json === 'string' && tracked?.toolCallId) {
        tracked.inputBuffer = (tracked.inputBuffer ?? '') + event.delta.partial_json
      }
      return
    }

    if (event.type === 'content_block_stop') {
      const tracked = this.streamBlocks.get(streamKey)
      if (tracked?.blockType === 'tool_use' && tracked.toolCallId && tracked.inputBuffer) {
        let parsedInput: unknown = tracked.inputBuffer
        try {
          parsedInput = JSON.parse(tracked.inputBuffer)
        } catch {}
        this.sessionLog.upsertToolCall(threadId, assistantId, {
          callId: tracked.toolCallId,
          blockId: tracked.blockId,
          name: tracked.toolName ?? 'tool',
          input: parsedInput,
          status: 'running',
        })
      }
    }
  }

  private handleAssistant(msg: Extract<SDKMessage, { type: 'assistant' }>): void {
    const threadId = this.threadForSubagent(msg.parent_tool_use_id)
    const assistantId = this.resolveAssistantMessageId(threadId)
    if (!assistantId) return

    const content = Array.isArray(msg.message?.content)
      ? (msg.message.content as unknown as Array<Record<string, unknown>>)
      : []
    const existing = this.sessionLog.getMessage(assistantId)
    for (let i = 0; i < content.length; i += 1) {
      const block = content[i]!
      if (block.type === 'text' && typeof block.text === 'string') {
        const alreadyHasText = existing?.blocks.some((b) => b.type === 'text' && b.text === block.text)
        if (!alreadyHasText) {
          const textBlockId = this.nextTextBlockId(assistantId)
          this.sessionLog.appendTextDelta(threadId, assistantId, textBlockId, block.text)
        }
        if (threadId === this.sessionLog.rootThreadId) {
          this.lastResultText = block.text
        }
      } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        this.toolNamesByCallId.set(block.id, block.name)
        this.sessionLog.upsertToolCall(threadId, assistantId, {
          callId: block.id,
          blockId: `${assistantId}-tc-${block.id}`,
          name: block.name,
          input: block.input,
          status: 'running',
        })
      }
    }
  }

  private handleUserToolResults(msg: Extract<SDKMessage, { type: 'user' }>): void {
    const threadId = this.threadForSubagent(msg.parent_tool_use_id)
    const assistantId = this.resolveAssistantMessageId(threadId)
    if (!assistantId) return

    const content = Array.isArray((msg.message as unknown as { content?: unknown })?.content)
      ? ((msg.message as unknown as { content: Array<Record<string, unknown>> }).content)
      : []
    for (const item of content) {
      if (item.type !== 'tool_result' || typeof item.tool_use_id !== 'string') continue
      const text =
        typeof item.content === 'string'
          ? item.content
          : Array.isArray(item.content)
            ? item.content
                .map((c) => (typeof (c as { text?: unknown }).text === 'string' ? String((c as { text: string }).text) : JSON.stringify(c)))
                .join('\n')
            : JSON.stringify(item.content ?? '')
      const toolName =
        this.toolNamesByCallId.get(item.tool_use_id) ??
        this.sessionLog
          .getMessage(assistantId)
          ?.blocks.find((b): b is ToolCallBlock => b.type === 'tool_call' && b.call_id === item.tool_use_id)?.name ??
        ''
      const rawResult = item.content !== undefined ? item.content : text
      const details = toolName ? recordKortixAgentToolResult(this.sessionLog, toolName, rawResult) : undefined
      this.sessionLog.completeToolResult(threadId, assistantId, item.tool_use_id, {
        text,
        isError: item.is_error === true,
        ...(details ? { details } : {}),
      })
    }
  }

  private handleResult(msg: Extract<SDKMessage, { type: 'result' }>): ClaudeTurnOutcome {
    const assistantId = this.currentAssistantMsgId
    const rootId = this.sessionLog.rootThreadId
    this.lastStopReason = msg.stop_reason ?? null

    const rawUsage = msg.usage as unknown as Record<string, unknown> | undefined
    const usage = rawUsage
      ? {
          input: typeof rawUsage.input_tokens === 'number' ? rawUsage.input_tokens : 0,
          output: typeof rawUsage.output_tokens === 'number' ? rawUsage.output_tokens : 0,
          cache_read: typeof rawUsage.cache_read_input_tokens === 'number' ? rawUsage.cache_read_input_tokens : 0,
          cache_write: typeof rawUsage.cache_creation_input_tokens === 'number' ? rawUsage.cache_creation_input_tokens : 0,
          ...(typeof msg.total_cost_usd === 'number' ? { cost: msg.total_cost_usd } : {}),
        }
      : null

    const closeSubagentThreads = (status: 'complete' | 'error' | 'aborted') => {
      for (const [tId, subMsgId] of this.activeAssistantByThread) {
        if (tId === rootId) continue
        if (this.sessionLog.getMessage(subMsgId)?.status === 'streaming') {
          this.sessionLog.completeAssistantMessage(tId, subMsgId, {
            status,
            finish: status === 'complete' ? 'stop' : status === 'error' ? 'error' : 'aborted',
          })
        }
      }
      this.activeAssistantByThread.clear()
    }

    if (msg.subtype === 'success') {
      const finalText = msg.result || this.lastResultText
      if (assistantId) {
        this.sessionLog.completeAssistantMessage(rootId, assistantId, {
          status: msg.is_error ? 'error' : 'complete',
          finish: msg.is_error ? 'error' : 'stop',
          ...(msg.is_error ? { error: { code: 'turn_error', message: finalText || 'Claude Code returned an error' } } : {}),
          usage,
          model: this.currentModel,
        })
      }
      closeSubagentThreads(msg.is_error ? 'error' : 'complete')
      this.currentAssistantMsgId = null
      return {
        claudeSessionId: this.claudeSessionId,
        model: this.selectedModelName,
        finalText,
        isError: msg.is_error,
        ...(msg.is_error ? { errorMessage: finalText } : {}),
        stopReason: this.lastStopReason,
      }
    }

    const errors = Array.isArray((msg as { errors?: unknown }).errors) ? ((msg as { errors: string[] }).errors) : []
    const errText = errors.join('; ') || `Claude Code stopped (${msg.subtype})`
    if (assistantId) {
      this.sessionLog.completeAssistantMessage(rootId, assistantId, {
        status: 'error',
        finish: 'error',
        error: { code: msg.subtype, message: errText },
        usage,
        model: this.currentModel,
      })
    }
    closeSubagentThreads('error')
    this.currentAssistantMsgId = null
    return {
      claudeSessionId: this.claudeSessionId,
      model: this.selectedModelName,
      finalText: this.lastResultText,
      isError: true,
      errorMessage: errText,
      stopReason: this.lastStopReason,
    }
  }
}
