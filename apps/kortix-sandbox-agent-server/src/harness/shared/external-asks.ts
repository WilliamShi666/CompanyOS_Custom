import { createHash } from 'node:crypto'
import type {
  RuntimePermissionReply,
  RuntimePermissionRequest,
  RuntimeQuestion,
  RuntimeQuestionRequest,
} from '@kortix/api-contract/transcript'
import { relayPermission, relayQuestion } from './turn-relay'
import { INTERACTIVE_TOOL_TIMEOUT_MS, withToolHardTimeout } from './tool-timeout'

interface PendingPermissionEntry {
  request: RuntimePermissionRequest
  resolve: (reply: RuntimePermissionReply) => void
  settled: boolean
}

interface PendingQuestionEntry {
  request: RuntimeQuestionRequest
  resolve: (answers: string[][] | null) => void
  settled: boolean
}

/**
 * Shared human-in-the-loop permission and question broker for external adapters.
 * Relays asks to `apps/api`, enforces hard interactive timeouts (`15 min`),
 * and cleanly parks open asks during turn shutdown or API park requests.
 */
export class ExternalAskBroker {
  private readonly permissions = new Map<string, PendingPermissionEntry>()
  private readonly questions = new Map<string, PendingQuestionEntry>()
  private readonly grants = new Set<string>()
  private readonly timeoutMs: number

  constructor(options: { timeoutMs?: number } = {}) {
    this.timeoutMs = options.timeoutMs ?? INTERACTIVE_TOOL_TIMEOUT_MS
  }

  hasGrant(permission: string): boolean {
    return this.grants.has(permission)
  }

  setGrants(grants: readonly string[]): string[] {
    this.grants.clear()
    for (const g of grants) {
      const trimmed = g.trim()
      if (trimmed) this.grants.add(trimmed)
    }
    return [...this.grants]
  }

  grant(permission: string): void {
    const trimmed = permission.trim()
    if (trimmed) this.grants.add(trimmed)
  }

  listPermissions(): RuntimePermissionRequest[] {
    return [...this.permissions.values()].map((e) => e.request)
  }

  listQuestions(): RuntimeQuestionRequest[] {
    return [...this.questions.values()].map((e) => e.request)
  }

  replyPermission(requestId: string, reply: RuntimePermissionReply): boolean {
    const entry = this.permissions.get(requestId)
    if (!entry || entry.settled) return false
    entry.settled = true
    this.permissions.delete(requestId)
    if (reply === 'always') this.grants.add(entry.request.permission)
    entry.resolve(reply)
    return true
  }

  replyQuestion(requestId: string, answers: string[][]): boolean {
    const entry = this.questions.get(requestId)
    if (!entry || entry.settled) return false
    entry.settled = true
    this.questions.delete(requestId)
    entry.resolve(answers)
    return true
  }

  rejectQuestion(requestId: string): boolean {
    const entry = this.questions.get(requestId)
    if (!entry || entry.settled) return false
    entry.settled = true
    this.questions.delete(requestId)
    entry.resolve(null)
    return true
  }

  parkAll(): number {
    let parked = 0
    for (const [id, entry] of this.permissions) {
      if (entry.settled) continue
      entry.settled = true
      this.permissions.delete(id)
      entry.resolve('reject')
      parked += 1
    }
    for (const [id, entry] of this.questions) {
      if (entry.settled) continue
      entry.settled = true
      this.questions.delete(id)
      entry.resolve(null)
      parked += 1
    }
    return parked
  }

  async requestPermission(
    input: {
      id: string
      sessionID: string
      permission: string
      patterns?: string[]
      callID?: string
      messageID?: string
      tool?: string
      args?: unknown
      signal?: AbortSignal
      onStateChanged?: () => void
    },
    relayFn: typeof relayPermission = relayPermission,
  ): Promise<RuntimePermissionReply> {
    if (this.hasGrant(input.permission)) return 'always'

    const request: RuntimePermissionRequest = {
      id: input.id,
      sessionID: input.sessionID,
      permission: input.permission,
      patterns: input.patterns ?? [],
      metadata: {
        ...(input.tool ? { tool: input.tool } : {}),
      },
      always: [input.permission],
      ...(input.callID && input.messageID ? { tool: { messageID: input.messageID, callID: input.callID } } : {}),
    }

    const replyPromise = new Promise<RuntimePermissionReply>((resolve) => {
      this.permissions.set(request.id, { request, resolve, settled: false })
    })
    input.onStateChanged?.()

    try {
      const toolName = input.tool ?? input.permission
      const argsHash = createHash('sha256').update(JSON.stringify({ tool: toolName, args: input.args ?? {} })).digest('hex')
      const relay = await relayFn(request, { tool: toolName, argsHash })
      if (relay?.approved) {
        if (relay.grant) this.grants.add(relay.grant)
        this.replyPermission(request.id, relay.grant ? 'always' : 'once')
        return relay.grant ? 'always' : 'once'
      }
      if (relay?.liveWaitMs === 0) {
        this.replyPermission(request.id, 'reject')
        return 'reject'
      }
      const timeout = Math.min(this.timeoutMs, relay?.liveWaitMs ?? this.timeoutMs)
      return await withToolHardTimeout('permission', timeout, input.signal, () => replyPromise)
    } catch {
      this.permissions.delete(request.id)
      return 'reject'
    } finally {
      this.permissions.delete(request.id)
      input.onStateChanged?.()
    }
  }

  async askQuestions(
    input: {
      id: string
      sessionID: string
      questions: RuntimeQuestion[]
      callID?: string
      messageID?: string
      signal?: AbortSignal
      onStateChanged?: () => void
    },
    relayFn: typeof relayQuestion = relayQuestion,
    options?: { parkable?: boolean },
  ): Promise<string[][] | null> {
    const request: RuntimeQuestionRequest = {
      id: input.id,
      sessionID: input.sessionID,
      questions: input.questions,
      ...(input.callID && input.messageID ? { tool: { messageID: input.messageID, callID: input.callID } } : {}),
    }
    const answerPromise = new Promise<string[][] | null>((resolve) => {
      this.questions.set(request.id, { request, resolve, settled: false })
    })
    input.onStateChanged?.()

    try {
      const relay = await relayFn(request, { parkable: options?.parkable ?? true })
      if (relay?.answers) {
        this.replyQuestion(request.id, relay.answers)
        return relay.answers
      }
      if (relay?.liveWaitMs === 0) {
        this.rejectQuestion(request.id)
        return null
      }
      const timeout = Math.min(this.timeoutMs, relay?.liveWaitMs ?? this.timeoutMs)
      return await withToolHardTimeout('question', timeout, input.signal, () => answerPromise)
    } catch {
      this.questions.delete(request.id)
      return null
    } finally {
      this.questions.delete(request.id)
      input.onStateChanged?.()
    }
  }
}
