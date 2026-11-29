/**
 * kortix_session_read: read a session's transcript either as a focused window
 * around a search hit (`GET /v1/workspaces/:id/sessions/:sid/messages/:mid`)
 * or paginated backward from `before_seq` (`GET /v1/workspaces/:id/sessions/:sid/log`).
 */
import { z } from 'zod'
import type { SessionLogMessage } from '@kortix/api-contract/session-log'
import {
  extractApiErrorDetail,
  fetchSessionApiJson,
  MAX_SESSION_TOOL_OUTPUT_BYTES,
  sliceUtf8ByBytes,
  type PlatformToolContext,
} from './platform'

export const SessionReadArgsSchema = z.object({
  session_id: z.string().trim().min(1, 'session_id must not be empty'),
  message_id: z.string().trim().min(1).optional(),
  before: z.number().int().min(0).max(25).optional().default(5),
  after: z.number().int().min(0).max(25).optional().default(5),
  before_seq: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(50).optional().default(20),
})

export type SessionReadArgs = z.infer<typeof SessionReadArgsSchema>

interface LogPageResponse {
  thread_id?: string | null
  messages?: SessionLogMessage[]
  has_more?: boolean
  source?: string
}

interface MessageWindowResponse {
  session_id?: string
  anchor_message_id?: string
  messages?: SessionLogMessage[]
  has_before?: boolean
  has_after?: boolean
}

const TOOL_INPUT_PREVIEW_CHARS = 240
const TOOL_OUTPUT_PREVIEW_CHARS = 800
const TRUNCATED_MARKER = '\n... [truncated]'

function formatZodIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || 'args'}: ${issue.message}`).join('; ')
}

function compactPreview(raw: string, maxChars: number): string {
  const normalized = raw.trim()
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, maxChars)}...`
}

function formatBlock(block: Record<string, unknown>): string | null {
  const type = block.type
  if (type === 'text') {
    const text = typeof block.model_text === 'string' && block.model_text.length > 0 ? block.model_text : typeof block.text === 'string' ? block.text : ''
    return text.trim() || null
  }
  if (type === 'tool_call') {
    const name = typeof block.name === 'string' ? block.name : 'tool'
    const status = typeof block.status === 'string' ? block.status : 'unknown'
    let inputStr = ''
    if (block.input !== undefined) {
      try {
        const serialized = typeof block.input === 'string' ? block.input : JSON.stringify(block.input)
        if (serialized && serialized !== '{}') {
          inputStr = ` input=${compactPreview(serialized, TOOL_INPUT_PREVIEW_CHARS)}`
        }
      } catch {
        // ignore unserializable input
      }
    }
    let resultStr = ''
    const result = block.result && typeof block.result === 'object' ? (block.result as Record<string, unknown>) : null
    if (result) {
      const content = Array.isArray(result.model_content) ? result.model_content : Array.isArray(result.content) ? result.content : []
      const textParts = content
        .filter((c): c is { type: string; text: string } => !!c && typeof c === 'object' && (c as { type?: unknown }).type === 'text' && typeof (c as { text?: unknown }).text === 'string')
        .map((c) => c.text)
      const errObj = result.error && typeof result.error === 'object' ? (result.error as { message?: unknown }) : null
      const body = textParts.join('\n').trim() || (typeof errObj?.message === 'string' ? errObj.message.trim() : '')
      if (body) {
        const prefix = result.is_error ? 'ERROR: ' : ''
        resultStr = ` -> ${prefix}${compactPreview(body, TOOL_OUTPUT_PREVIEW_CHARS)}`
      } else if (result.is_error) {
        resultStr = ' -> ERROR'
      }
    }
    return `[tool:${name} (${status})${inputStr}${resultStr}]`
  }
  if (type === 'reasoning') {
    if (block.redacted === true) return '[reasoning: redacted]'
    const text = typeof block.text === 'string' ? block.text.trim() : ''
    return text ? `[reasoning: ${compactPreview(text, 200)}]` : null
  }
  if (type === 'attachment') {
    const label = typeof block.name === 'string' ? block.name : typeof block.label === 'string' ? block.label : typeof block.mime === 'string' ? block.mime : 'attachment'
    return `[attachment: ${label}]`
  }
  if (type === 'compaction') {
    const summary = typeof block.summary === 'string' ? compactPreview(block.summary, 240) : 'context reset'
    return `[compaction: ${summary}]`
  }
  if (type === 'subtask') {
    const agent = typeof block.agent === 'string' ? block.agent : 'subagent'
    const desc = typeof block.description === 'string' ? block.description : ''
    return `[subtask:${agent}] ${desc}`.trim()
  }
  if (type === 'harness') {
    if (typeof block.fallback_text === 'string' && block.fallback_text.trim()) {
      return block.fallback_text.trim()
    }
    return `[harness:${String(block.harness ?? 'unknown')}/${String(block.kind ?? 'block')}]`
  }
  return null
}

function formatMessage(msg: SessionLogMessage, anchorMessageId?: string): string {
  const harness = msg.producer?.harness ?? 'unknown'
  const anchorTag = anchorMessageId && msg.message_id === anchorMessageId ? ' [ANCHOR]' : ''
  const header = `[seq=${msg.seq}] ${msg.role} | harness=${harness} | ${msg.created_at} | id=${msg.message_id}${anchorTag}`
  const parts: string[] = []
  const blocks = Array.isArray(msg.blocks) ? msg.blocks : []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    const formatted = formatBlock(block as unknown as Record<string, unknown>)
    if (formatted) parts.push(formatted)
  }
  if (msg.error?.message) {
    parts.push(`[error: ${msg.error.code}: ${msg.error.message}]`)
  }
  if (parts.length === 0) {
    parts.push('(no text content)')
  }
  return `${header}\n${parts.join('\n')}`
}

function buildFooter(options: {
  truncated: boolean
  omittedCount: number
  hasOlder: boolean
  nextBeforeSeq: number | null
  hasAfter?: boolean
}): string {
  const notes: string[] = []
  if (options.truncated) {
    const omittedText = options.omittedCount > 0 ? ` Omitted ${options.omittedCount} message(s).` : ''
    const seqHint = options.nextBeforeSeq !== null ? ` Next page: call kortix_session_read with before_seq=${options.nextBeforeSeq}.` : ''
    notes.push(`[Output truncated at 49 KiB cap.${omittedText}${seqHint}]`)
  } else if (options.hasOlder && options.nextBeforeSeq !== null) {
    notes.push(`[Older messages exist. Next page: call kortix_session_read with before_seq=${options.nextBeforeSeq}.]`)
  }
  if (options.hasAfter) {
    notes.push('[Newer messages exist after this window.]')
  }
  return notes.length > 0 ? `\n\n${notes.join('\n')}` : ''
}

function formatBoundedTranscript(options: {
  header: string
  messages: SessionLogMessage[]
  anchorMessageId?: string
  hasOlder: boolean
  hasAfter?: boolean
}): string {
  const { header, messages, anchorMessageId, hasOlder, hasAfter } = options
  if (messages.length === 0) {
    return `${header}\n\n(no messages)`
  }

  const formatted = messages.map((msg) => ({ msg, text: formatMessage(msg, anchorMessageId) }))
  const fullFooter = buildFooter({
    truncated: false,
    omittedCount: 0,
    hasOlder,
    nextBeforeSeq: messages[0]?.seq ?? null,
    hasAfter,
  })
  const fullOutput = `${header}\n\n${formatted.map((f) => f.text).join('\n\n')}${fullFooter}`
  if (Buffer.byteLength(fullOutput, 'utf8') <= MAX_SESSION_TOOL_OUTPUT_BYTES) {
    return fullOutput
  }

  // Select messages that fit inside MAX_SESSION_TOOL_OUTPUT_BYTES.
  // For window reads with an anchor, keep the anchor first and expand around it;
  // for log reads, keep the newest messages backwards so `before_seq` pages cleanly.
  const anchorIdx = anchorMessageId ? formatted.findIndex((f) => f.msg.message_id === anchorMessageId) : -1
  const visitOrder: number[] = []
  if (anchorIdx >= 0) {
    visitOrder.push(anchorIdx)
    for (let offset = 1; offset < formatted.length; offset += 1) {
      if (anchorIdx + offset < formatted.length) visitOrder.push(anchorIdx + offset)
      if (anchorIdx - offset >= 0) visitOrder.push(anchorIdx - offset)
    }
  } else {
    for (let i = formatted.length - 1; i >= 0; i -= 1) {
      visitOrder.push(i)
    }
  }

  const selectedIndices = new Set<number>()
  const renderSelected = (indices: Set<number>, forceTruncated: boolean): string => {
    const ordered = [...indices].sort((a, b) => a - b)
    const firstMsg = ordered.length > 0 ? formatted[ordered[0]!]!.msg : formatted[0]!.msg
    const body = ordered.map((idx) => formatted[idx]!.text).join('\n\n')
    const footer = buildFooter({
      truncated: forceTruncated || ordered.length < formatted.length,
      omittedCount: formatted.length - ordered.length,
      hasOlder: hasOlder || (ordered.length > 0 && ordered[0]! > 0),
      nextBeforeSeq: firstMsg.seq,
      hasAfter,
    })
    return `${header}\n\n${body}${footer}`
  }

  for (const idx of visitOrder) {
    const candidate = new Set(selectedIndices)
    candidate.add(idx)
    const encoded = renderSelected(candidate, selectedIndices.size < formatted.length - 1)
    if (Buffer.byteLength(encoded, 'utf8') <= MAX_SESSION_TOOL_OUTPUT_BYTES) {
      selectedIndices.add(idx)
    } else if (selectedIndices.size > 0) {
      break
    }
  }

  if (selectedIndices.size > 0) {
    return renderSelected(selectedIndices, true)
  }

  // Even a single message exceeded the 49 KiB cap: slice that message cleanly to fit.
  const targetIdx = anchorIdx >= 0 ? anchorIdx : formatted.length - 1
  const single = formatted[targetIdx]!
  const footer = buildFooter({
    truncated: true,
    omittedCount: formatted.length - 1,
    hasOlder: hasOlder || targetIdx > 0,
    nextBeforeSeq: single.msg.seq,
    hasAfter,
  })
  const overhead = Buffer.byteLength(`${header}\n\n${TRUNCATED_MARKER}${footer}`, 'utf8')
  const available = Math.max(0, MAX_SESSION_TOOL_OUTPUT_BYTES - overhead)
  const sliced = sliceUtf8ByBytes(single.text, available)
  return `${header}\n\n${sliced}${TRUNCATED_MARKER}${footer}`
}

export default {
  description:
    'Read messages from a workspace session transcript. ' +
    'Provide `message_id` (from kortix_session_search) to fetch a focused context window around that hit (`before` and `after`, 0-25). ' +
    'Omit `message_id` to read recent session log pages (`limit` 1-50, paginate backwards with `before_seq`). ' +
    'Output is formatted concisely and capped at 49 KiB.',
  parameters: {
    type: 'object',
    properties: {
      session_id: { type: 'string', minLength: 1, description: 'Target session_id to read.' },
      message_id: {
        type: 'string',
        minLength: 1,
        description: 'Optional anchor message_id from kortix_session_search. When provided, fetches a focused context window around this message.',
      },
      before: {
        type: 'integer',
        minimum: 0,
        maximum: 25,
        default: 5,
        description: 'Number of messages before `message_id` to include (0-25, default 5). Only used with `message_id`.',
      },
      after: {
        type: 'integer',
        minimum: 0,
        maximum: 25,
        default: 5,
        description: 'Number of messages after `message_id` to include (0-25, default 5). Only used with `message_id`.',
      },
      before_seq: {
        type: 'integer',
        minimum: 0,
        description: 'Read messages with `seq < before_seq` (for backward pagination when `message_id` is omitted).',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        default: 20,
        description: 'Maximum messages to fetch when `message_id` is omitted (1-50, default 20).',
      },
    },
    required: ['session_id'],
  },
  validate(args: Record<string, unknown>): string | undefined {
    const parsed = SessionReadArgsSchema.safeParse(args)
    if (!parsed.success) return formatZodIssues(parsed.error)
    return undefined
  },
  async execute(args: Record<string, unknown>, context: PlatformToolContext): Promise<string> {
    const parsed = SessionReadArgsSchema.safeParse(args)
    if (!parsed.success) {
      throw new Error(`Invalid arguments for kortix_session_read: ${formatZodIssues(parsed.error)}`)
    }
    const params = parsed.data
    const encodedSessionId = encodeURIComponent(params.session_id)

    if (params.message_id) {
      const qs = new URLSearchParams({
        before: String(params.before),
        after: String(params.after),
      })
      const path = `/sessions/${encodedSessionId}/messages/${encodeURIComponent(params.message_id)}?${qs.toString()}`
      const res = await fetchSessionApiJson(context, 'GET', path)
      if (res.status < 200 || res.status >= 300) {
        const { message } = extractApiErrorDetail(res.body, res.rawText, res.status)
        throw new Error(`Session read failed (${res.status}): ${message}`)
      }
      const data = (res.body && typeof res.body === 'object' ? res.body : {}) as MessageWindowResponse
      const messages = Array.isArray(data.messages) ? data.messages : []
      const anchor = data.anchor_message_id ?? params.message_id
      return formatBoundedTranscript({
        header: `Session: ${data.session_id ?? params.session_id} | Anchor message: ${anchor} (${messages.length} message${messages.length === 1 ? '' : 's'})`,
        messages,
        anchorMessageId: anchor,
        hasOlder: Boolean(data.has_before),
        hasAfter: Boolean(data.has_after),
      })
    }

    const qs = new URLSearchParams({ limit: String(params.limit) })
    if (params.before_seq !== undefined) {
      qs.set('before_seq', String(params.before_seq))
    }
    const path = `/sessions/${encodedSessionId}/log?${qs.toString()}`
    const res = await fetchSessionApiJson(context, 'GET', path)
    if (res.status < 200 || res.status >= 300) {
      const { message } = extractApiErrorDetail(res.body, res.rawText, res.status)
      throw new Error(`Session read failed (${res.status}): ${message}`)
    }
    const data = (res.body && typeof res.body === 'object' ? res.body : {}) as LogPageResponse
    const messages = Array.isArray(data.messages) ? data.messages : []
    const threadLabel = data.thread_id ? ` | Thread: ${data.thread_id}` : ''
    return formatBoundedTranscript({
      header: `Session: ${params.session_id}${threadLabel} (${messages.length} message${messages.length === 1 ? '' : 's'})`,
      messages,
      hasOlder: Boolean(data.has_more),
    })
  },
}
