import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { logger } from '@/lib/log/logger'

export const TOOL_IDEMPOTENCY_WAL_FILENAME = 'tool-results-wal.json'
const DEFAULT_MAX_WAL_ENTRIES = 2_000

/**
 * Side-effecting tools recorded in the local WAL and tagged with `Idempotency-Key`
 * so a crashed/restarted harness never double-executes replayed calls (ADR-7).
 */
export const DEFAULT_SIDE_EFFECTING_TOOLS: ReadonlySet<string> = new Set([
  'kortix_agent',
  'kortix_task_stop',
  'kortix_send_message',
  'kortix_task_create',
  'kortix_task_update',
  'kortix_connectors',
  'kortix_schedules',
  'kortix_change_requests',
  'kortix_agents',
  'kortix_sessions',
  'kortix_access',
  'git_push',
  'webhook',
])

export function isSideEffectingTool(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase()
  if (DEFAULT_SIDE_EFFECTING_TOOLS.has(normalized)) return true
  return normalized.startsWith('kortix_connectors') || normalized.endsWith('_webhook') || normalized === 'send_message'
}

/** Deterministic SHA-256 idempotency key for a `(sessionId, turnMessageId, toolCallId)` tuple. */
export function computeToolIdempotencyKey(sessionId: string, turnMessageId: string, toolCallId: string): string {
  return createHash('sha256').update(`${sessionId}:${turnMessageId}:${toolCallId}`).digest('hex')
}

export interface ToolWalResult {
  text: string
  isError: boolean
  structured?: unknown
}

export interface ToolWalEntry {
  key: string
  tool_name: string
  session_id: string
  turn_message_id: string
  tool_call_id: string
  result: ToolWalResult
  recorded_at: string
}

interface WalDiskFile {
  version: 1
  entries: ToolWalEntry[]
}

/**
 * Atomic disk-backed WAL (`${stateDir}/tool-results-wal.json`) caching results
 * of side-effecting tool calls across external harness restarts (ADR-7).
 */
export class ToolIdempotencyWal {
  readonly filePath: string
  private readonly maxEntries: number
  private readonly entries = new Map<string, ToolWalEntry>()

  constructor(stateDir: string, options: { maxEntries?: number } = {}) {
    this.filePath = join(stateDir, TOOL_IDEMPOTENCY_WAL_FILENAME)
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_WAL_ENTRIES
    this.load()
  }

  private load(): void {
    if (!existsSync(this.filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<WalDiskFile>
      if (!Array.isArray(parsed.entries)) return
      for (const item of parsed.entries) {
        if (!item || typeof item.key !== 'string' || !item.result || typeof item.result.text !== 'string') continue
        this.entries.set(item.key, item)
      }
    } catch (err) {
      logger.warn('[tool-wal] failed to load WAL file; starting clean', {
        filePath: this.filePath,
        err: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private flush(): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const tmp = `${this.filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
    const payload: WalDiskFile = { version: 1, entries: [...this.entries.values()] }
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.filePath)
  }

  get(key: string): ToolWalEntry | undefined {
    return this.entries.get(key)
  }

  record(input: Omit<ToolWalEntry, 'recorded_at'>): ToolWalEntry {
    const entry: ToolWalEntry = {
      ...input,
      recorded_at: new Date().toISOString(),
    }
    this.entries.set(entry.key, entry)
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    this.flush()
    return entry
  }

  async runIdempotent(input: {
    sessionId: string
    turnMessageId: string
    toolCallId: string
    toolName: string
    execute: (idempotencyKey: string) => Promise<ToolWalResult>
  }): Promise<{ key: string; replayed: boolean; result: ToolWalResult }> {
    const key = computeToolIdempotencyKey(input.sessionId, input.turnMessageId, input.toolCallId)
    const existing = this.entries.get(key)
    if (existing) {
      return { key, replayed: true, result: existing.result }
    }
    const result = await input.execute(key)
    this.record({
      key,
      tool_name: input.toolName,
      session_id: input.sessionId,
      turn_message_id: input.turnMessageId,
      tool_call_id: input.toolCallId,
      result,
    })
    return { key, replayed: false, result }
  }
}
