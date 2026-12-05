import { createHash } from 'node:crypto'
import type { HarnessId } from '@kortix/api-contract/harness-registry'
import type {
  AgentAttentionKind,
  AgentExecutionKind,
  AgentLivenessState,
  AgentRoleKind,
  PeerHandoffEvent,
  TaskNodeStatus,
} from '@kortix/api-contract/multi-agent-projection'
import {
  ADAPTER_CAPABILITIES,
  SESSION_LOG_MINOR,
  SESSION_LOG_SCHEMA,
  type AdapterCapabilities,
  type CompactionBlock,
  type ExportCursor,
  type ModelRef,
  type SessionLog,
  type SessionLogBlock,
  type SessionLogMessage,
  type SessionLogThread,
  type ToolCallBlock,
  type ToolResultContent,
  type Usage,
} from '@kortix/api-contract/session-log'
import type { ThreadStatus } from '@kortix/api-contract/wire-values'
import { mintWireMessageId } from '@kortix/sdk/wire-message-id'
import { kortixEventBus, sessionLogEventBus } from '@/services/event-bus/kortix-event-bus'
import type { SessionLogChanges, SessionLogPort, SessionLogRestoreResult } from '../contract/session-log'
import { HIDDEN_NOTE_TYPES, type HiddenNoteType } from './external-turn-guards'
import { logChanges, sessionLogView } from './session-log-journal'
import type { BytesReader } from './session-log-restore'

export const INTERRUPTED_TOOL_MESSAGE = 'Tool execution interrupted by runtime crash'

export interface RuntimeMultiAgentNode {
  id: string
  name?: string | null
  handle?: string | null
  role?: AgentRoleKind
  execution_kind?: AgentExecutionKind
  harness?: string | null
  model?: string | null
  liveness?: AgentLivenessState
  turn_active?: boolean
  working_since?: string | null
  last_activity_at?: string | null
  current_action?: string | null
  current_tool?: string | null
  summary?: string | null
  error_code?: string | null
  error_message?: string | null
  exit_code?: number | null
  end_reason?: string | null
  child_session_id?: string | null
  thread_id?: string | null
  parent_id?: string | null
  attention?: AgentAttentionKind | null
  can_steer?: boolean
  can_stop?: boolean
}

export interface RuntimeMultiAgentTask {
  id: string
  seq: number
  subject: string
  description: string
  status: TaskNodeStatus
  raw_status: 'pending' | 'in_progress' | 'completed' | 'failed'
  owner_agent_id: string | null
  owner_handle: string | null
  owner_session_id: string | null
  depends_on: number[]
  blocks: number[]
  summary: string | null
  created_at: string
  updated_at: string
}

export type RuntimePeerHandoff = PeerHandoffEvent

export interface RuntimeMultiAgentProjection {
  agents: RuntimeMultiAgentNode[]
  tasks?: RuntimeMultiAgentTask[]
  peer_handoffs?: RuntimePeerHandoff[]
}

export interface ExternalSessionLogOptions {
  sessionId: string
  rootThreadId: string
  harness: HarnessId
  harnessVersion: string
  adapterVersion?: string
  title?: string | null
  onProjectionChanged?: (reason: string) => void
  now?: () => number
}

interface StoredThread {
  thread_id: string
  parent_thread_id: string | null
  spawned_by: { message_id: string; call_id: string } | null
  agent: string | null
  native_agent_id?: string
  nickname?: string | null
  title: string | null
  created_at: string
  messages: SessionLogMessage[]
  nextSeq: number
}

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/**
 * Resolve a block ID for streaming delta blocks (`text` / `reasoning`) so two
 * blocks of different types within the same message can never share a `block.id`.
 * When `candidateId` is already occupied by a block of a different type, maps
 * deterministically to `${candidateId}:${desiredType}` (reused on subsequent
 * deltas for the same `(candidateId, desiredType)`).
 */
function resolveTypedBlockId(
  blocks: readonly SessionLogBlock[],
  candidateId: string,
  desiredType: SessionLogBlock['type'],
): string {
  const exact = blocks.find((b) => b.id === candidateId)
  if (!exact || exact.type === desiredType) return candidateId
  const base = `${candidateId}:${desiredType}`
  const suffixed = blocks.find((b) => b.id === base)
  if (!suffixed || suffixed.type === desiredType) return base
  let n = 2
  for (;;) {
    const next = `${base}:${n}`
    const existing = blocks.find((b) => b.id === next)
    if (!existing || existing.type === desiredType) return next
    n += 1
  }
}

/** Resolve a strictly unused block ID when inserting a new non-delta block (e.g. `tool_call`). */
function resolveNewBlockId(
  blocks: readonly SessionLogBlock[],
  candidateId: string,
  desiredType: SessionLogBlock['type'],
): string {
  if (!blocks.some((b) => b.id === candidateId)) return candidateId
  const base = `${candidateId}:${desiredType}`
  if (!blocks.some((b) => b.id === base)) return base
  let n = 2
  while (blocks.some((b) => b.id === `${base}:${n}`)) {
    n += 1
  }
  return `${base}:${n}`
}

function closeOpenToolCall(block: ToolCallBlock, nowIso: string): { block: ToolCallBlock; changed: boolean } {
  const isOpen = block.status === 'pending' || block.status === 'running' || !block.result
  if (!isOpen) return { block, changed: false }
  return {
    changed: true,
    block: {
      ...block,
      status: 'error',
      ended_at: block.ended_at ?? nowIso,
      result: {
        content: [{ type: 'text', text: INTERRUPTED_TOOL_MESSAGE }],
        is_error: true,
        error: { code: 'interrupted', message: INTERRUPTED_TOOL_MESSAGE },
        synthetic: true,
      },
    },
  }
}

/**
 * Shared `kortix.session/2` store, live v2 event emitter, crash-recovery
 * cleaner, and `MultiAgentProjection` activity tracker for external harnesses.
 */
export class ExternalSessionLogAdapter implements SessionLogPort {
  readonly capabilities: AdapterCapabilities
  readonly sessionId: string
  readonly rootThreadId: string
  readonly harness: HarnessId
  readonly producer: { harness: string; harness_version: string; adapter_version: string }

  private readonly now: () => number
  private readonly onProjectionChanged?: (reason: string) => void
  private readonly threads = new Map<string, StoredThread>()
  private readonly messageIndex = new Map<string, { threadId: string; index: number }>()
  private readonly agentActivity = new Map<string, RuntimeMultiAgentNode>()
  private readonly teamTasks = new Map<string, RuntimeMultiAgentTask>()
  private readonly peerHandoffs = new Map<string, RuntimePeerHandoff>()
  private readonly threadStatus = new Map<string, ThreadStatus>()
  private readonly hiddenNoteTypes = new Map<string, HiddenNoteType>()
  private readonly liveRevSeed = { value: Date.now() * 1000 }
  private lastMessageTimeMs = 0
  private sessionTitle: string | null
  private createdAt: string
  private updatedAt: string
  private restored = false
  private previousSessionJson: string | null = null

  constructor(options: ExternalSessionLogOptions) {
    this.sessionId = options.sessionId
    this.rootThreadId = options.rootThreadId
    this.harness = options.harness
    this.capabilities = ADAPTER_CAPABILITIES[options.harness]
    this.producer = {
      harness: options.harness,
      harness_version: options.harnessVersion,
      adapter_version: options.adapterVersion ?? '1.0.0',
    }
    this.now = options.now ?? (() => Date.now())
    this.onProjectionChanged = options.onProjectionChanged
    this.sessionTitle = options.title ?? null
    this.createdAt = this.nowIso()
    this.updatedAt = this.createdAt
    this.ensureThread({ threadId: this.rootThreadId, parentThreadId: null, agent: null, title: this.sessionTitle })
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString()
  }

  /**
   * Allocate a strictly increasing message timestamp when `explicit` is omitted
   * so `toV1` sorting by `(created_at, message_id)` preserves insertion order
   * even when multiple messages are recorded in the same millisecond.
   */
  private nextMessageCreatedAtIso(explicit?: string): string {
    if (explicit !== undefined) {
      const parsed = Date.parse(explicit)
      if (Number.isFinite(parsed) && parsed > this.lastMessageTimeMs) {
        this.lastMessageTimeMs = parsed
      }
      return explicit
    }
    const ms = Math.max(this.now(), this.lastMessageTimeMs + 1)
    this.lastMessageTimeMs = ms
    return new Date(ms).toISOString()
  }

  private nextLiveRev(): number {
    this.liveRevSeed.value = Math.max(this.now() * 1000, this.liveRevSeed.value + 1)
    return this.liveRevSeed.value
  }

  private publishLiveMessage(message: SessionLogMessage): void {
    sessionLogEventBus().publish('log.message', { rev: this.nextLiveRev(), message }, message.thread_id)
  }

  private publishLiveDelta(threadId: string, messageId: string, blockId: string, delta: string): void {
    if (!delta) return
    sessionLogEventBus().publish('log.block.delta', { thread_id: threadId, message_id: messageId, block_id: blockId, delta }, threadId)
  }

  setTitle(title: string | null): void {
    this.sessionTitle = title
    const root = this.threads.get(this.rootThreadId)
    if (root) root.title = title
    this.updatedAt = this.nowIso()
  }

  setThreadStatus(threadId: string, status: ThreadStatus, retry?: { attempt: number; message: string; next_at: string }): void {
    this.threadStatus.set(threadId, status)
    sessionLogEventBus().publish(
      'log.status',
      { thread_id: threadId, status, ...(retry ? { retry } : {}) },
      threadId,
    )
    kortixEventBus().publish('session.status', { sessionID: threadId, status: { type: status } }, threadId)
  }

  getThreadStatus(threadId: string): ThreadStatus {
    return this.threadStatus.get(threadId) ?? 'idle'
  }

  ensureThread(input: {
    threadId: string
    parentThreadId?: string | null
    spawnedBy?: { message_id: string; call_id: string } | null
    agent?: string | null
    nativeAgentId?: string
    nickname?: string | null
    title?: string | null
    createdAt?: string
  }): StoredThread {
    const existing = this.threads.get(input.threadId)
    if (existing) {
      let updated = false
      if (input.title !== undefined && existing.title !== input.title) {
        existing.title = input.title
        updated = true
      }
      if (input.agent !== undefined && existing.agent !== input.agent) {
        existing.agent = input.agent
        updated = true
      }
      if (input.nativeAgentId !== undefined && existing.native_agent_id !== input.nativeAgentId) {
        existing.native_agent_id = input.nativeAgentId
        updated = true
      }
      if (updated) {
        this.emitThreadUpsert(existing)
      }
      return existing
    }
    const thread: StoredThread = {
      thread_id: input.threadId,
      parent_thread_id: input.parentThreadId ?? null,
      spawned_by: input.spawnedBy ?? null,
      agent: input.agent ?? null,
      ...(input.nativeAgentId ? { native_agent_id: input.nativeAgentId } : {}),
      ...(input.nickname !== undefined ? { nickname: input.nickname } : {}),
      title: input.title ?? null,
      created_at: input.createdAt ?? this.nowIso(),
      messages: [],
      nextSeq: 1,
    }
    this.threads.set(thread.thread_id, thread)
    this.threadStatus.set(thread.thread_id, 'idle')
    this.emitThreadUpsert(thread)
    return thread
  }

  private emitThreadUpsert(thread: StoredThread): void {
    sessionLogEventBus().publish(
      'log.thread',
      {
        schema: SESSION_LOG_SCHEMA,
        v: SESSION_LOG_MINOR,
        thread_id: thread.thread_id,
        parent_thread_id: thread.parent_thread_id,
        spawned_by: thread.spawned_by,
        agent: thread.agent,
        ...(thread.native_agent_id ? { native_agent_id: thread.native_agent_id } : {}),
        ...(thread.nickname !== undefined ? { nickname: thread.nickname } : {}),
        title: thread.title,
        created_at: thread.created_at,
      },
      thread.thread_id,
    )
  }

  listThreads(): Array<Omit<SessionLogThread, 'messages'> & { messages: SessionLogMessage[] }> {
    return [...this.threads.values()].map(({ nextSeq: _next, ...rest }) => ({
      schema: SESSION_LOG_SCHEMA,
      v: SESSION_LOG_MINOR,
      ...rest,
    }))
  }

  /** Record or deduplicate a user prompt message and mark the thread active. */
  recordUserPrompt(input: {
    threadId?: string
    messageId?: string
    text: string
    origin?: SessionLogMessage['origin']
    agent?: string | null
    model?: ModelRef | null
    createdAt?: string
    synthetic?: boolean
    hiddenNoteType?: HiddenNoteType
  }): SessionLogMessage {
    const threadId = input.threadId ?? this.rootThreadId
    const thread = this.ensureThread({ threadId, agent: input.agent ?? null })
    const messageId =
      input.messageId?.trim() ||
      mintWireMessageId({
        after: thread.messages.map((m) => m.message_id),
        nowMs: this.now(),
      })
    const existingLoc = this.messageIndex.get(messageId)
    if (existingLoc) {
      return this.threads.get(existingLoc.threadId)!.messages[existingLoc.index]!
    }
    const isHidden = Boolean(input.hiddenNoteType && HIDDEN_NOTE_TYPES.has(input.hiddenNoteType))
    const createdAt = this.nextMessageCreatedAtIso(input.createdAt)
    const message: SessionLogMessage = {
      schema: SESSION_LOG_SCHEMA,
      v: SESSION_LOG_MINOR,
      message_id: messageId,
      thread_id: threadId,
      seq: thread.nextSeq++,
      role: 'user',
      kind: 'turn',
      status: 'complete',
      in_context: true,
      origin: input.origin ?? (isHidden ? 'automation' : 'prompt'),
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      model: input.model ?? null,
      usage: null,
      finish: null,
      error: null,
      created_at: createdAt,
      completed_at: createdAt,
      producer: this.producer,
      blocks: [
        {
          type: 'text',
          id: `${messageId}-p0`,
          text: input.text,
          ...(input.synthetic ? { synthetic: true } : {}),
        },
      ],
    }
    if (isHidden && input.hiddenNoteType) {
      this.hiddenNoteTypes.set(messageId, input.hiddenNoteType)
    }
    this.appendMessage(thread, message)
    this.touchAgent(threadId, { turnActive: true, currentAction: 'Thinking', currentTool: null })
    if (!isHidden) {
      this.publishLiveMessage(message)
    }
    return message
  }

  startAssistantMessage(input: {
    threadId?: string
    messageId?: string
    replyTo?: string | null
    parentMessageId?: string | null
    agent?: string | null
    nativeAgentId?: string
    model?: ModelRef | null
    createdAt?: string
  }): SessionLogMessage {
    const threadId = input.threadId ?? this.rootThreadId
    const thread = this.ensureThread({ threadId, agent: input.agent ?? null })
    const messageId =
      input.messageId?.trim() ||
      mintWireMessageId({
        after: thread.messages.map((m) => m.message_id),
        nowMs: this.now(),
      })
    const existing = this.getMessage(messageId)
    if (existing) return existing

    const createdAt = this.nextMessageCreatedAtIso(input.createdAt)
    const resolvedReplyTo =
      input.replyTo !== undefined
        ? input.replyTo && this.isHiddenMessage(input.replyTo)
          ? (this.getLastUserPromptMessage(threadId)?.message_id ?? null)
          : input.replyTo
        : undefined
    const resolvedParentMessageId =
      input.parentMessageId !== undefined && input.parentMessageId && this.isHiddenMessage(input.parentMessageId)
        ? undefined
        : input.parentMessageId
    const message: SessionLogMessage = {
      schema: SESSION_LOG_SCHEMA,
      v: SESSION_LOG_MINOR,
      message_id: messageId,
      thread_id: threadId,
      seq: thread.nextSeq++,
      role: 'assistant',
      kind: 'turn',
      status: 'streaming',
      in_context: true,
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      ...(input.nativeAgentId ? { native_agent_id: input.nativeAgentId } : {}),
      ...(resolvedReplyTo !== undefined ? { reply_to: resolvedReplyTo } : {}),
      ...(resolvedParentMessageId !== undefined ? { parent_message_id: resolvedParentMessageId } : {}),
      model: input.model ?? null,
      usage: null,
      finish: null,
      error: null,
      created_at: createdAt,
      completed_at: null,
      producer: this.producer,
      blocks: [],
    }
    this.appendMessage(thread, message)
    this.setThreadStatus(threadId, 'busy')
    this.touchAgent(threadId, {
      turnActive: true,
      model: input.model ? `${input.model.provider}/${input.model.model}` : undefined,
      currentAction: 'Streaming response',
    })
    this.publishLiveMessage(message)
    return message
  }

  appendTextDelta(threadId: string, messageId: string, blockId: string, delta: string): void {
    const message = this.getMessage(messageId)
    if (!message) return
    const resolvedId = resolveTypedBlockId(message.blocks, blockId, 'text')
    let block = message.blocks.find(
      (b): b is Extract<SessionLogBlock, { type: 'text' }> => b.type === 'text' && b.id === resolvedId,
    )
    let created = false
    if (!block) {
      block = { type: 'text', id: resolvedId, text: '' }
      message.blocks.push(block)
      created = true
    }
    block.text += delta
    this.updatedAt = this.nowIso()
    this.touchAgent(threadId, { turnActive: true, currentAction: 'Writing response', currentTool: null })
    if (created) this.publishLiveMessage(message)
    this.publishLiveDelta(threadId, messageId, resolvedId, delta)
  }

  appendReasoningDelta(threadId: string, messageId: string, blockId: string, delta: string): void {
    const message = this.getMessage(messageId)
    if (!message) return
    const resolvedId = resolveTypedBlockId(message.blocks, blockId, 'reasoning')
    let block = message.blocks.find(
      (b): b is Extract<SessionLogBlock, { type: 'reasoning' }> => b.type === 'reasoning' && b.id === resolvedId,
    )
    let created = false
    if (!block) {
      block = { type: 'reasoning', id: resolvedId, text: '' }
      message.blocks.push(block)
      created = true
    }
    block.text += delta
    this.updatedAt = this.nowIso()
    this.touchAgent(threadId, { turnActive: true, currentAction: 'Reasoning' })
    if (created) this.publishLiveMessage(message)
    this.publishLiveDelta(threadId, messageId, resolvedId, delta)
  }

  upsertToolCall(
    threadId: string,
    messageId: string,
    call: {
      callId: string
      blockId?: string
      name: string
      kind?: string
      input?: unknown
      inputFormat?: 'json' | 'text'
      status: ToolCallBlock['status']
      title?: string
      startedAt?: string
      endedAt?: string
      result?: ToolCallBlock['result']
    },
  ): ToolCallBlock | null {
    const message = this.getMessage(messageId)
    if (!message) return null
    const nowIso = this.nowIso()
    let block = message.blocks.find((b): b is ToolCallBlock => b.type === 'tool_call' && b.call_id === call.callId)
    if (!block) {
      const blockId = resolveNewBlockId(message.blocks, call.blockId ?? `${messageId}-tc-${call.callId}`, 'tool_call')
      const created: ToolCallBlock = {
        type: 'tool_call',
        id: blockId,
        call_id: call.callId,
        name: call.name,
        kind: call.kind ?? inferToolKind(call.name),
        input: call.input ?? {},
        ...(call.inputFormat ? { input_format: call.inputFormat } : {}),
        status: call.status,
        ...(call.title ? { title: call.title } : {}),
        started_at: call.startedAt ?? nowIso,
        ...(call.endedAt ? { ended_at: call.endedAt } : {}),
        ...(call.result ? { result: call.result } : {}),
      }
      block = created
      message.blocks.push(created)
    } else {
      if (call.input !== undefined) block.input = call.input
      if (call.title !== undefined) block.title = call.title
      block.status = call.status
      if (call.endedAt !== undefined) block.ended_at = call.endedAt
      else if (call.status === 'complete' || call.status === 'error') block.ended_at = block.ended_at ?? nowIso
      if (call.result !== undefined) block.result = call.result
    }
    this.updatedAt = nowIso
    if (call.status === 'pending' || call.status === 'running') {
      this.touchAgent(threadId, {
        turnActive: true,
        currentTool: call.name,
        currentAction: `Running ${call.name}`,
      })
    } else {
      this.touchAgent(threadId, {
        turnActive: true,
        currentTool: null,
        currentAction: `Completed ${call.name}`,
      })
    }
    this.publishLiveMessage(message)
    return block
  }

  completeToolResult(
    threadId: string,
    messageId: string,
    callId: string,
    outcome: { text: string; isError?: boolean; error?: { code?: string; message: string }; details?: unknown; attachments?: ToolResultContent[] },
  ): void {
    const content: ToolResultContent[] = [{ type: 'text', text: outcome.text }, ...(outcome.attachments ?? [])]
    const message = this.getMessage(messageId)
    const existing = message?.blocks.find((b): b is ToolCallBlock => b.type === 'tool_call' && b.call_id === callId)
    this.upsertToolCall(threadId, messageId, {
      callId,
      name: existing?.name ?? 'tool',
      status: outcome.isError ? 'error' : 'complete',
      endedAt: this.nowIso(),
      result: {
        content,
        is_error: Boolean(outcome.isError),
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(outcome.details !== undefined ? { details: outcome.details } : {}),
      },
    })
  }

  appendCompaction(
    threadId: string,
    compaction: {
      summary: string | null
      firstKeptMessageId?: string | null
      opaque?: boolean
      tokensBefore?: number
      trigger?: 'auto' | 'manual' | 'overflow' | 'unknown'
      createdAt?: string
      ext?: CompactionBlock['ext']
    },
  ): SessionLogMessage {
    const thread = this.ensureThread({ threadId })
    const messageId = mintWireMessageId({ after: thread.messages.map((m) => m.message_id), nowMs: this.now() })
    const nowIso = this.nextMessageCreatedAtIso(compaction.createdAt)
    const message: SessionLogMessage = {
      schema: SESSION_LOG_SCHEMA,
      v: SESSION_LOG_MINOR,
      message_id: messageId,
      thread_id: threadId,
      seq: thread.nextSeq++,
      role: 'system',
      kind: 'compaction',
      status: 'complete',
      in_context: true,
      model: null,
      usage: null,
      finish: null,
      error: null,
      created_at: nowIso,
      completed_at: nowIso,
      producer: this.producer,
      blocks: [
        {
          type: 'compaction',
          id: `${messageId}-c0`,
          summary: compaction.summary,
          first_kept_message_id: compaction.firstKeptMessageId ?? null,
          ...(compaction.opaque ? { opaque: true } : {}),
          ...(compaction.tokensBefore !== undefined ? { tokens_before: compaction.tokensBefore } : {}),
          ...(compaction.trigger ? { trigger: compaction.trigger } : {}),
          ...(compaction.ext ? { ext: compaction.ext } : {}),
        },
      ],
    }
    this.appendMessage(thread, message)
    this.touchAgent(threadId, { currentAction: 'Compacted context' })
    this.publishLiveMessage(message)
    return message
  }

  completeAssistantMessage(
    threadId: string,
    messageId: string,
    outcome: {
      status: Exclude<SessionLogMessage['status'], 'streaming'>
      finish?: SessionLogMessage['finish']
      error?: SessionLogMessage['error']
      usage?: Usage | null
      model?: ModelRef | null
      completedAt?: string
      hiddenReason?: SessionLogMessage['hidden_reason']
      inContext?: boolean
    },
  ): SessionLogMessage | null {
    const message = this.getMessage(messageId)
    if (!message) return null
    const nowIso = outcome.completedAt ?? this.nowIso()
    message.blocks = message.blocks.map((block) => (block.type === 'tool_call' ? closeOpenToolCall(block, nowIso).block : block))
    message.status = outcome.status
    message.finish = outcome.finish ?? (outcome.status === 'complete' ? 'stop' : outcome.status === 'error' ? 'error' : 'aborted')
    if (outcome.error !== undefined) message.error = outcome.error
    if (outcome.usage !== undefined) message.usage = outcome.usage
    if (outcome.model !== undefined) message.model = outcome.model
    if (outcome.inContext !== undefined) message.in_context = outcome.inContext
    if (outcome.hiddenReason !== undefined) message.hidden_reason = outcome.hiddenReason
    message.completed_at = nowIso
    this.updatedAt = nowIso

    this.setThreadStatus(threadId, 'idle')
    this.touchAgent(threadId, {
      turnActive: false,
      currentTool: null,
      liveness: outcome.status === 'complete' ? 'completed' : outcome.status === 'error' ? 'failed' : 'completed',
      ...(outcome.error ? { errorCode: outcome.error.code, errorMessage: outcome.error.message } : {}),
      currentAction: outcome.status === 'complete' ? 'Completed' : outcome.error?.message ?? 'Stopped',
    })
    this.publishLiveMessage(message)
    return message
  }

  /** Update dual-clock activity and liveness metadata for `MultiAgentProjection`. */
  updateAgentActivity(patch: {
    id: string
    name?: string | null
    handle?: string | null
    role?: AgentRoleKind
    executionKind?: AgentExecutionKind
    harness?: string | null
    model?: string | null
    liveness?: AgentLivenessState
    turnActive?: boolean
    workingSince?: string | null
    lastActivityAt?: string | null
    currentAction?: string | null
    currentTool?: string | null
    summary?: string | null
    errorCode?: string | null
    errorMessage?: string | null
    exitCode?: number | null
    endReason?: string | null
    childSessionId?: string | null
    threadId?: string | null
    parentId?: string | null
    attention?: AgentAttentionKind | null
    canSteer?: boolean
    canStop?: boolean
  }): RuntimeMultiAgentNode {
    const nowIso = this.nowIso()
    const existing = this.agentActivity.get(patch.id)
    const turnActive = patch.turnActive ?? existing?.turn_active ?? false
    const next: RuntimeMultiAgentNode = {
      id: patch.id,
      name: patch.name ?? existing?.name ?? patch.id,
      ...(patch.handle !== undefined ? { handle: patch.handle } : existing?.handle !== undefined ? { handle: existing.handle } : {}),
      role: patch.role ?? existing?.role ?? (patch.id === this.rootThreadId ? 'lead' : 'subagent'),
      execution_kind: patch.executionKind ?? existing?.execution_kind ?? 'in_process_thread',
      harness: patch.harness ?? existing?.harness ?? this.harness,
      ...(patch.model !== undefined ? { model: patch.model } : existing?.model !== undefined ? { model: existing.model } : {}),
      turn_active: turnActive,
      working_since: patch.workingSince !== undefined ? patch.workingSince : existing?.working_since ?? (turnActive ? nowIso : null),
      last_activity_at: patch.lastActivityAt ?? nowIso,
      liveness: patch.liveness ?? (patch.attention ? 'waiting_approval' : turnActive ? 'working' : existing?.liveness ?? 'starting'),
      ...(patch.currentAction !== undefined
        ? { current_action: patch.currentAction }
        : existing?.current_action !== undefined
          ? { current_action: existing.current_action }
          : {}),
      ...(patch.currentTool !== undefined
        ? { current_tool: patch.currentTool }
        : existing?.current_tool !== undefined
          ? { current_tool: existing.current_tool }
          : {}),
      ...(patch.summary !== undefined ? { summary: patch.summary } : existing?.summary !== undefined ? { summary: existing.summary } : {}),
      ...(patch.errorCode !== undefined ? { error_code: patch.errorCode } : existing?.error_code !== undefined ? { error_code: existing.error_code } : {}),
      ...(patch.errorMessage !== undefined
        ? { error_message: patch.errorMessage }
        : existing?.error_message !== undefined
          ? { error_message: existing.error_message }
          : {}),
      ...(patch.exitCode !== undefined ? { exit_code: patch.exitCode } : existing?.exit_code !== undefined ? { exit_code: existing.exit_code } : {}),
      ...(patch.endReason !== undefined
        ? { end_reason: patch.endReason }
        : existing?.end_reason !== undefined
          ? { end_reason: existing.end_reason }
          : {}),
      ...(patch.childSessionId !== undefined
        ? { child_session_id: patch.childSessionId }
        : existing?.child_session_id !== undefined
          ? { child_session_id: existing.child_session_id }
          : {}),
      thread_id: patch.threadId ?? existing?.thread_id ?? patch.id,
      ...(patch.parentId !== undefined ? { parent_id: patch.parentId } : existing?.parent_id !== undefined ? { parent_id: existing.parent_id } : {}),
      ...(patch.attention !== undefined ? { attention: patch.attention } : existing?.attention !== undefined ? { attention: existing.attention } : {}),
      can_steer: patch.canSteer ?? existing?.can_steer ?? turnActive,
      can_stop: patch.canStop ?? existing?.can_stop ?? turnActive,
    }
    this.agentActivity.set(patch.id, next)
    this.onProjectionChanged?.('multi-agent-activity')
    return next
  }

  private touchAgent(
    threadId: string,
    patch: {
      turnActive?: boolean
      model?: string
      liveness?: AgentLivenessState
      currentAction?: string | null
      currentTool?: string | null
      errorCode?: string | null
      errorMessage?: string | null
    },
  ): void {
    if (threadId === this.rootThreadId && !this.agentActivity.has(threadId)) return
    this.updateAgentActivity({
      id: threadId,
      threadId,
      ...patch,
    })
  }

  upsertTeamTask(input: {
    id: string
    seq: number
    subject: string
    description?: string
    status: TaskNodeStatus
    rawStatus?: 'pending' | 'in_progress' | 'completed' | 'failed'
    ownerAgentId?: string | null
    ownerHandle?: string | null
    ownerSessionId?: string | null
    dependsOn?: number[]
    summary?: string | null
    createdAt?: string
    updatedAt?: string
  }): RuntimeMultiAgentTask {
    const nowIso = this.nowIso()
    const existing = this.teamTasks.get(input.id)
    const rawStatus =
      input.rawStatus ??
      (input.status === 'completed'
        ? 'completed'
        : input.status === 'failed'
          ? 'failed'
          : input.status === 'in_progress'
            ? 'in_progress'
            : 'pending')
    const next: RuntimeMultiAgentTask = {
      id: input.id,
      seq: input.seq,
      subject: input.subject || existing?.subject || `Task #${input.seq}`,
      description: input.description ?? existing?.description ?? '',
      status: input.status,
      raw_status: rawStatus,
      owner_agent_id: input.ownerAgentId !== undefined ? input.ownerAgentId : existing?.owner_agent_id ?? null,
      owner_handle: input.ownerHandle !== undefined ? input.ownerHandle : existing?.owner_handle ?? null,
      owner_session_id: input.ownerSessionId !== undefined ? input.ownerSessionId : existing?.owner_session_id ?? null,
      depends_on: input.dependsOn ? [...new Set(input.dependsOn)].sort((a, b) => a - b) : existing?.depends_on ?? [],
      blocks: existing?.blocks ?? [],
      summary: input.summary !== undefined ? input.summary : existing?.summary ?? null,
      created_at: input.createdAt ?? existing?.created_at ?? nowIso,
      updated_at: input.updatedAt ?? nowIso,
    }
    this.teamTasks.set(input.id, next)
    // Recompute inverse `blocks` edges across known tasks.
    const blocksBySeq = new Map<number, number[]>()
    for (const task of this.teamTasks.values()) {
      for (const dep of task.depends_on) {
        const list = blocksBySeq.get(dep) ?? []
        list.push(task.seq)
        blocksBySeq.set(dep, list)
      }
    }
    for (const task of this.teamTasks.values()) {
      task.blocks = (blocksBySeq.get(task.seq) ?? []).sort((a, b) => a - b)
    }
    this.onProjectionChanged?.('multi-agent-task')
    return next
  }

  recordPeerHandoff(input: {
    id: string
    fromId: string
    fromHandle?: string
    toId: string
    toHandle?: string
    type?: RuntimePeerHandoff['type']
    status: RuntimePeerHandoff['status']
    summary?: string | null
    message: string
    notifyWhenIdle?: boolean
    requiresApproval?: boolean
    createdAt?: string
    decidedAt?: string | null
  }): RuntimePeerHandoff {
    const nowIso = this.nowIso()
    const existing = this.peerHandoffs.get(input.id)
    const next: RuntimePeerHandoff = {
      id: input.id,
      from_id: input.fromId,
      from_handle: input.fromHandle ?? existing?.from_handle ?? input.fromId,
      to_id: input.toId,
      to_handle: input.toHandle ?? existing?.to_handle ?? input.toId,
      type: input.type ?? existing?.type ?? 'message',
      status: input.status,
      summary: input.summary !== undefined ? input.summary : existing?.summary ?? null,
      message: input.message || existing?.message || '',
      notify_when_idle: input.notifyWhenIdle ?? existing?.notify_when_idle ?? false,
      requires_approval: input.requiresApproval ?? input.status === 'held',
      created_at: input.createdAt ?? existing?.created_at ?? nowIso,
      decided_at:
        input.decidedAt !== undefined
          ? input.decidedAt
          : input.status === 'held'
            ? null
            : existing?.decided_at ?? nowIso,
    }
    this.peerHandoffs.set(input.id, next)
    this.onProjectionChanged?.('multi-agent-handoff')
    return next
  }

  multiAgentProjection(): RuntimeMultiAgentProjection {
    const tasks = [...this.teamTasks.values()].sort((a, b) => a.seq - b.seq)
    const peerHandoffs = [...this.peerHandoffs.values()]
    return {
      agents: [...this.agentActivity.values()],
      ...(tasks.length > 0 ? { tasks } : {}),
      ...(peerHandoffs.length > 0 ? { peer_handoffs: peerHandoffs } : {}),
    }
  }

  isHiddenMessage(messageId: string): boolean {
    return this.hiddenNoteTypes.has(messageId)
  }

  getHiddenNoteType(messageId: string): HiddenNoteType | null {
    return this.hiddenNoteTypes.get(messageId) ?? null
  }

  getMessage(messageId: string): SessionLogMessage | null {
    const loc = this.messageIndex.get(messageId)
    if (!loc) return null
    return this.threads.get(loc.threadId)?.messages[loc.index] ?? null
  }

  /** Return all user-visible messages for `threadId` (excluding hidden guard notes). */
  getMessages(threadId: string = this.rootThreadId): SessionLogMessage[] {
    return (this.threads.get(threadId)?.messages ?? []).filter((m) => !this.isHiddenMessage(m.message_id))
  }

  /** Return all non-hidden messages for `threadId` so turn guards can inspect the latest run cleanly. */
  getAllMessages(threadId: string = this.rootThreadId): SessionLogMessage[] {
    return this.getMessages(threadId)
  }

  /**
   * Return messages of the current user-initiated run starting at `messageId`,
   * excluding hidden guard prompt entries while preserving all assistant replies
   * and tool calls produced during hidden continuation steps.
   */
  getTurnMessagesSince(messageId: string, threadId?: string): SessionLogMessage[] {
    const resolvedThreadId = threadId ?? this.messageIndex.get(messageId)?.threadId ?? this.rootThreadId
    const msgs = this.threads.get(resolvedThreadId)?.messages
    if (!msgs) return []
    const idx = msgs.findIndex((m) => m.message_id === messageId)
    if (idx === -1) return []
    const out: SessionLogMessage[] = []
    for (let i = idx; i < msgs.length; i += 1) {
      const m = msgs[i]!
      if (this.isHiddenMessage(m.message_id)) continue
      if (i > idx && m.role === 'user') break
      out.push(m)
    }
    return out
  }

  getLastUserPromptMessage(threadId: string = this.rootThreadId): SessionLogMessage | null {
    const msgs = this.threads.get(threadId)?.messages ?? []
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const msg = msgs[i]!
      if (msg.role === 'user' && !this.isHiddenMessage(msg.message_id)) return msg
    }
    return null
  }

  private appendMessage(thread: StoredThread, message: SessionLogMessage): void {
    const index = thread.messages.length
    thread.messages.push(message)
    this.messageIndex.set(message.message_id, { threadId: thread.thread_id, index })
    this.restored = true
  }

  buildSnapshotLog(): SessionLog {
    const threads: SessionLogThread[] = [...this.threads.values()].map((t) => ({
      schema: SESSION_LOG_SCHEMA,
      v: SESSION_LOG_MINOR,
      thread_id: t.thread_id,
      parent_thread_id: t.parent_thread_id,
      spawned_by: t.spawned_by,
      agent: t.agent,
      ...(t.native_agent_id ? { native_agent_id: t.native_agent_id } : {}),
      ...(t.nickname !== undefined ? { nickname: t.nickname } : {}),
      title: t.title,
      created_at: t.created_at,
      messages: t.messages.filter((m) => !this.isHiddenMessage(m.message_id)),
    }))
    return {
      schema: SESSION_LOG_SCHEMA,
      v: SESSION_LOG_MINOR,
      session_id: this.sessionId,
      title: this.sessionTitle,
      restore_grade: 'native',
      harness: {
        current: this.harness,
        history: [
          {
            harness: this.harness,
            version: this.producer.harness_version,
            from_seq: 1,
            at: this.createdAt,
          },
        ],
      },
      selection: { agent: null, model: null },
      todos: [],
      pending: { questions: [], permissions: [] },
      created_at: this.createdAt,
      threads,
    }
  }

  /**
   * Restore from `kortix.session/2`, sealing any dangling `streaming` messages or
   * open `pending`/`running` tool calls with a synthetic interrupted error result so
   * subsequent model requests never trigger upstream 400 tool_use/tool_result mismatches.
   */
  restoreFromSessionLog(log: SessionLog, seqMax?: Readonly<Record<string, number>>): SessionLogRestoreResult {
    this.threads.clear()
    this.messageIndex.clear()
    this.threadStatus.clear()
    this.hiddenNoteTypes.clear()
    this.lastMessageTimeMs = 0
    this.sessionTitle = log.title ?? null
    this.createdAt = log.created_at
    this.updatedAt = this.nowIso()

    const nowIso = this.nowIso()
    const cursors: ExportCursor[] = []

    for (const thread of log.threads) {
      const messages: SessionLogMessage[] = []
      const nativeHashes: Record<string, string> = {}
      let highestSeq = seqMax?.[thread.thread_id] ?? 0
      let lastSeq = 0

      for (const orig of thread.messages) {
        if (orig.seq > highestSeq) highestSeq = orig.seq
        if (orig.seq > lastSeq) lastSeq = orig.seq

        let repaired = false
        const closedBlocks: SessionLogBlock[] = orig.blocks.map((block) => {
          if (block.type !== 'tool_call') return block
          const closed = closeOpenToolCall(block, nowIso)
          if (closed.changed) repaired = true
          return closed.block
        })

        let nextMsg: SessionLogMessage = orig
        if (repaired || orig.status === 'streaming') {
          repaired = true
          nextMsg = {
            ...orig,
            status: orig.status === 'streaming' ? 'interrupted' : orig.status,
            finish: orig.status === 'streaming' ? 'aborted' : orig.finish,
            completed_at: orig.completed_at ?? nowIso,
            blocks: closedBlocks,
          }
        }

        const idx = messages.length
        messages.push(nextMsg)
        this.messageIndex.set(nextMsg.message_id, { threadId: thread.thread_id, index: idx })

        // Omit cursor hash for repaired messages so session-log-journal re-posts the closed block immediately.
        if (!repaired) {
          nativeHashes[nextMsg.message_id] = sha256(nextMsg)
        }
      }

      const stored: StoredThread = {
        thread_id: thread.thread_id,
        parent_thread_id: thread.parent_thread_id,
        spawned_by: thread.spawned_by,
        agent: thread.agent,
        ...(thread.native_agent_id ? { native_agent_id: thread.native_agent_id } : {}),
        ...(thread.nickname !== undefined ? { nickname: thread.nickname } : {}),
        title: thread.title,
        created_at: thread.created_at,
        messages,
        nextSeq: highestSeq + 1,
      }
      this.threads.set(thread.thread_id, stored)
      this.threadStatus.set(thread.thread_id, 'idle')
      cursors.push({ thread_id: thread.thread_id, last_seq: lastSeq, native_hashes: nativeHashes })
    }

    if (!this.threads.has(this.rootThreadId)) {
      this.ensureThread({ threadId: this.rootThreadId, parentThreadId: null, title: this.sessionTitle })
    }
    this.restored = true
    return { cursors, dropped: {} }
  }

  // ── SessionLogPort implementation ──────────────────────────────────────────

  async changes(cursors: readonly ExportCursor[]): Promise<SessionLogChanges> {
    const log = this.buildSnapshotLog()
    const hashes = new Map<string, string>()
    for (const thread of log.threads) {
      for (const message of thread.messages) {
        const baseHash = sha256(message)
        hashes.set(message.message_id, message.status === 'streaming' ? `${baseHash}~` : baseHash)
      }
    }
    const { changes, sessionJson } = logChanges(log, hashes, cursors, this.previousSessionJson)
    this.previousSessionJson = sessionJson
    return changes
  }

  async restore(
    log: SessionLog,
    seqMax?: Readonly<Record<string, number>>,
    _readAttachment?: BytesReader,
  ): Promise<SessionLogRestoreResult> {
    return this.restoreFromSessionLog(log, seqMax)
  }

  async held(): Promise<ReadonlySet<string> | null> {
    if (!this.restored && this.messageIndex.size === 0) return null
    return new Set([...this.messageIndex.keys()].filter((id) => !this.isHiddenMessage(id)))
  }

  live(threadId: string, messageId: string): { seq: number; created_at?: string } | null {
    if (this.isHiddenMessage(messageId)) return null
    const msg = this.getMessage(messageId)
    if (!msg || msg.thread_id !== threadId) return null
    return { seq: msg.seq, created_at: msg.created_at }
  }

  readPage(query: { threadId: string | null; afterSeq: number | null; beforeSeq: number | null; limit: number; includeContext?: boolean }) {
    const threadId = query.threadId ?? this.rootThreadId
    const thread = this.threads.get(threadId)
    if (!thread) return null
    const view = sessionLogView()
    const log = this.buildSnapshotLog()
    const { threads, ...session } = log
    const visible = thread.messages.filter((m) => !this.isHiddenMessage(m.message_id))
    const shown = query.includeContext ? visible : visible.filter((m) => m.kind !== 'context')
    const ordered = shown.map((m) => view.message(m)).sort((a, b) => a.seq - b.seq)
    let messages: SessionLogMessage[]
    let hasMore: boolean
    if (query.afterSeq !== null) {
      const after = ordered.filter((m) => m.seq > query.afterSeq!)
      messages = after.slice(0, query.limit)
      hasMore = after.length > query.limit
    } else {
      const before = query.beforeSeq === null ? ordered : ordered.filter((m) => m.seq < query.beforeSeq!)
      messages = before.slice(-query.limit)
      hasMore = before.length > query.limit
    }
    return {
      session: view.session(session),
      generation: view.generation,
      threads: threads.map(({ messages: _messages, ...head }) => head),
      thread_id: threadId,
      messages,
      has_more: hasMore,
    }
  }
}

const TOOL_KIND_MAP: Record<string, string> = {
  bash: 'shell',
  shell: 'shell',
  commandexecution: 'shell',
  read: 'read',
  write: 'write',
  edit: 'edit',
  multiedit: 'edit',
  filechange: 'edit',
  glob: 'glob',
  grep: 'grep',
  webfetch: 'web_search',
  websearch: 'web_search',
  web_search: 'web_search',
  agent: 'task',
  task: 'task',
  kortix_agent: 'task',
  todowrite: 'todo',
  askuserquestion: 'question',
  question: 'question',
  kortix_question: 'question',
}

const MCP_KORTIX_TOOL_KIND_MAP: Record<string, string> = {
  kortix_agent: 'task',
  kortix_question: 'question',
}

export function inferToolKind(toolName: string): string {
  const lower = toolName.trim().toLowerCase()
  if (TOOL_KIND_MAP[lower]) return TOOL_KIND_MAP[lower]!
  if (lower.startsWith('mcp__')) {
    const sep = lower.indexOf('__', 'mcp__'.length)
    const mcpTool = sep !== -1 ? lower.slice(sep + 2) : ''
    if (MCP_KORTIX_TOOL_KIND_MAP[mcpTool]) return MCP_KORTIX_TOOL_KIND_MAP[mcpTool]!
    return 'mcp'
  }
  if (lower.startsWith('kortix_')) return 'mcp'
  return 'other'
}

export interface ParsedKortixAgentResult {
  sessionId: string | null
  taskId: string | null
  status: string | null
  agentName: string | null
  harness: string | null
  card: Record<string, unknown> | null
  awaitingApproval: boolean
  askId: string | null
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function tryParseJsonString(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  if (!(trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"'))) {
    return undefined
  }
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

function unwrapKortixAgentPayload(raw: unknown, depth = 0): Record<string, unknown> | null {
  if (raw === null || raw === undefined || depth > 8) return null

  if (typeof raw === 'string') {
    const parsed = tryParseJsonString(raw)
    if (parsed !== undefined && parsed !== raw) {
      return unwrapKortixAgentPayload(parsed, depth + 1)
    }
    return null
  }

  if (Array.isArray(raw)) {
    for (const item of raw) {
      const unwrapped = unwrapKortixAgentPayload(item, depth + 1)
      if (unwrapped) return unwrapped
    }
    return null
  }

  if (!isPlainRecord(raw)) return null

  const hasDirectPayload =
    raw.data !== undefined ||
    raw.session_id !== undefined ||
    raw.sessionId !== undefined ||
    raw.task_id !== undefined ||
    raw.taskId !== undefined ||
    raw.ask_id !== undefined ||
    raw.askId !== undefined ||
    raw.tool === 'kortix_agent'
  if (hasDirectPayload) return raw

  if (raw.structuredContent !== undefined) {
    const structured = unwrapKortixAgentPayload(raw.structuredContent, depth + 1)
    if (structured) return structured
  }
  if (raw.content !== undefined) {
    const inner = unwrapKortixAgentPayload(raw.content, depth + 1)
    if (inner) return inner
  }
  if (typeof raw.text === 'string') {
    const inner = unwrapKortixAgentPayload(raw.text, depth + 1)
    if (inner) return inner
  }

  return null
}

function isKortixAgentToolName(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase()
  return lower === 'kortix_agent' || /^mcp__.+__kortix_agent$/.test(lower)
}

function mapAgentStatus(status: string | null): {
  liveness: AgentLivenessState
  turnActive: boolean
  attention: AgentAttentionKind | null
} {
  const lower = (status ?? '').trim().toLowerCase()
  if (lower === 'completed' || lower === 'done' || lower === 'success' || lower === 'succeeded') {
    return { liveness: 'completed', turnActive: false, attention: null }
  }
  if (
    lower === 'failed' ||
    lower === 'error' ||
    lower === 'errored' ||
    lower === 'aborted' ||
    lower === 'cancelled' ||
    lower === 'canceled' ||
    lower === 'timeout'
  ) {
    return { liveness: 'failed', turnActive: false, attention: null }
  }
  if (lower === 'crashed' || lower === 'killed') {
    return { liveness: 'crashed', turnActive: false, attention: null }
  }
  if (lower === 'awaiting_approval' || lower === 'waiting_approval') {
    return { liveness: 'waiting_approval', turnActive: false, attention: 'approval' }
  }
  if (lower === 'stalled') {
    return { liveness: 'stalled', turnActive: false, attention: null }
  }
  if (lower === 'starting' || lower === 'pending' || lower === 'queued') {
    return { liveness: 'starting', turnActive: true, attention: null }
  }
  return { liveness: 'working', turnActive: true, attention: null }
}

/**
 * Parse a `kortix_agent` or `mcp__<server>__kortix_agent` tool output (raw JSON,
 * plain object, or MCP/ACP content wrapper) into child-session card metadata.
 */
export function parseKortixAgentToolResult(toolName: string, rawOutput: unknown): ParsedKortixAgentResult | null {
  if (!isKortixAgentToolName(toolName)) return null
  const payload = unwrapKortixAgentPayload(rawOutput)
  if (!payload) return null

  const data = isPlainRecord(payload.data) ? payload.data : payload
  const taskId =
    nonEmptyStringOrNull(data.task_id) ??
    nonEmptyStringOrNull(data.taskId) ??
    nonEmptyStringOrNull(payload.task_id) ??
    nonEmptyStringOrNull(payload.taskId)
  const sessionId =
    nonEmptyStringOrNull(data.session_id) ??
    nonEmptyStringOrNull(data.sessionId) ??
    nonEmptyStringOrNull(payload.session_id) ??
    nonEmptyStringOrNull(payload.sessionId) ??
    taskId

  const rawAction = nonEmptyStringOrNull(payload.action)
  const actionStatus = rawAction && rawAction !== 'spawn' && rawAction !== 'resume' ? rawAction : null
  const status = nonEmptyStringOrNull(data.status) ?? nonEmptyStringOrNull(payload.status) ?? actionStatus

  const agentName =
    nonEmptyStringOrNull(data.agent_name) ??
    nonEmptyStringOrNull(data.agentName) ??
    nonEmptyStringOrNull(data.name) ??
    nonEmptyStringOrNull(data.subagent_type) ??
    nonEmptyStringOrNull(data.subagentType) ??
    nonEmptyStringOrNull(payload.agent_name) ??
    nonEmptyStringOrNull(payload.agentName) ??
    nonEmptyStringOrNull(payload.name)

  const harness = nonEmptyStringOrNull(data.harness) ?? nonEmptyStringOrNull(payload.harness)
  const card = isPlainRecord(payload.card) ? payload.card : isPlainRecord(data.card) ? data.card : null
  const askId =
    nonEmptyStringOrNull(data.ask_id) ??
    nonEmptyStringOrNull(data.askId) ??
    nonEmptyStringOrNull(payload.ask_id) ??
    nonEmptyStringOrNull(payload.askId)

  return {
    sessionId,
    taskId,
    status,
    agentName,
    harness,
    card,
    awaitingApproval: status === 'awaiting_approval',
    askId,
  }
}

/**
 * Extract `kortix_agent` result details for `completeToolResult` (`result.details.sessionId`
 * feeds `toV1`'s `state.metadata.sessionId`) and project child-session nodes into
 * `MultiAgentProjection` when a child `sessionId` is present.
 */
export function recordKortixAgentToolResult(
  sessionLog: ExternalSessionLogAdapter,
  toolName: string,
  rawOutput: unknown,
): Record<string, unknown> | undefined {
  const parsed = parseKortixAgentToolResult(toolName, rawOutput)
  if (!parsed) return undefined

  const details: Record<string, unknown> = {}
  if (parsed.sessionId) details.sessionId = parsed.sessionId
  if (parsed.taskId) details.taskId = parsed.taskId
  if (parsed.status) details.status = parsed.status
  if (parsed.agentName) details.agentName = parsed.agentName
  if (parsed.harness) details.harness = parsed.harness
  if (parsed.card) details.card = parsed.card
  if (parsed.askId) details.askId = parsed.askId

  if (parsed.sessionId) {
    const mapped = mapAgentStatus(parsed.status)
    const cardTitle = parsed.card ? nonEmptyStringOrNull(parsed.card.title) : null
    sessionLog.updateAgentActivity({
      id: parsed.sessionId,
      name: parsed.agentName || cardTitle || 'subagent',
      ...(parsed.agentName ? { handle: parsed.agentName } : {}),
      role: 'subagent',
      executionKind: 'cloud_session',
      ...(parsed.harness ? { harness: parsed.harness } : {}),
      liveness: mapped.liveness,
      turnActive: mapped.turnActive,
      attention: mapped.attention,
      childSessionId: parsed.sessionId,
      parentId: sessionLog.rootThreadId,
      ...(cardTitle ? { currentAction: cardTitle } : {}),
    })
  }

  return Object.keys(details).length > 0 ? details : undefined
}
