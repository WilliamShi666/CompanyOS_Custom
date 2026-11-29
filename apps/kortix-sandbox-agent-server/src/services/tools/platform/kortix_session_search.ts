/**
 * kortix_session_search: search past and peer sessions in the same workspace
 * across all harnesses (`pi`, `pi-minimal`, `claude-code`, `codex`,
 * `deepseek-harness`, `hermes`) via `POST /v1/workspaces/:id/sessions/search`.
 */
import { z } from 'zod'
import { HARNESS_IDS } from '@kortix/api-contract/harness-registry'
import {
  extractApiErrorDetail,
  fetchSessionApiJson,
  MAX_SESSION_TOOL_OUTPUT_BYTES,
  resolveCurrentSessionId,
  sliceUtf8ByBytes,
  type PlatformToolContext,
} from './platform'

export { MAX_SESSION_TOOL_OUTPUT_BYTES }

const ROLES = ['user', 'assistant', 'system'] as const

export const SessionSearchArgsSchema = z.object({
  query: z.string().trim().min(1, 'query must not be empty').max(256, 'query must be at most 256 characters'),
  harnesses: z.array(z.enum(HARNESS_IDS)).optional(),
  session_ids: z.array(z.string().trim().min(1)).optional(),
  file_paths: z.array(z.string().trim().min(1)).optional(),
  roles: z.array(z.enum(ROLES)).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  include_current: z.boolean().optional().default(false),
  limit: z.number().int().min(1).max(20).optional().default(10),
  cursor: z.string().trim().min(1).optional(),
})

export type SessionSearchArgs = z.infer<typeof SessionSearchArgsSchema>

interface SearchHit {
  session_id: string
  message_id: string
  thread_id: string
  seq: number
  harness: string
  role: string
  session_title: string | null
  created_at: string
  snippet: string
  file_paths: string[]
  tool_names: string[]
  score: number
}

interface SearchApiResponse {
  hits?: SearchHit[]
  next_cursor?: string | null
  total_candidates?: number
  retriever?: string
}

const TRUNCATION_NOTICE =
  'Output truncated to fit the 49 KiB tool output limit. Narrow filters (harnesses, file_paths, roles, from/to) or paginate with cursor.'
const SNIPPET_SUFFIX = '... [truncated]'

function formatZodIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || 'args'}: ${issue.message}`).join('; ')
}

function fitSearchHit(hit: SearchHit, maxSnippetBytes: number): SearchHit {
  const snippet = typeof hit.snippet === 'string' ? hit.snippet : ''
  const trimmedSnippet =
    Buffer.byteLength(snippet, 'utf8') > maxSnippetBytes
      ? `${sliceUtf8ByBytes(snippet, Math.max(0, maxSnippetBytes - Buffer.byteLength(SNIPPET_SUFFIX, 'utf8')))}${SNIPPET_SUFFIX}`
      : snippet
  return {
    ...hit,
    snippet: trimmedSnippet,
    file_paths: Array.isArray(hit.file_paths) ? hit.file_paths.slice(0, 32) : [],
    tool_names: Array.isArray(hit.tool_names) ? hit.tool_names.slice(0, 32) : [],
  }
}

function formatBoundedSearchResult(data: SearchApiResponse): string {
  const hits = Array.isArray(data.hits) ? data.hits : []
  const basePayload = {
    hits,
    next_cursor: data.next_cursor ?? null,
    ...(data.total_candidates !== undefined ? { total_candidates: data.total_candidates } : {}),
    ...(data.retriever !== undefined ? { retriever: data.retriever } : {}),
  }
  const full = JSON.stringify(basePayload, null, 2)
  if (Buffer.byteLength(full, 'utf8') <= MAX_SESSION_TOOL_OUTPUT_BYTES) {
    return full
  }

  const kept: SearchHit[] = []
  let wasTruncated = false

  const buildWith = (candidateHits: SearchHit[], truncated: boolean) =>
    JSON.stringify(
      {
        hits: candidateHits,
        next_cursor: data.next_cursor ?? null,
        ...(data.total_candidates !== undefined ? { total_candidates: data.total_candidates } : {}),
        ...(data.retriever !== undefined ? { retriever: data.retriever } : {}),
        ...(truncated
          ? {
              truncated: true,
              returned_hits: candidateHits.length,
              total_hits_in_page: hits.length,
              truncation_notice: TRUNCATION_NOTICE,
            }
          : {}),
      },
      null,
      2,
    )

  for (const hit of hits) {
    const candidate = [...kept, hit]
    const encoded = buildWith(candidate, true)
    if (Buffer.byteLength(encoded, 'utf8') <= MAX_SESSION_TOOL_OUTPUT_BYTES) {
      kept.push(hit)
      continue
    }
    // If even the first hit is oversized (e.g. a huge snippet), trim its snippet to fit.
    if (kept.length === 0) {
      for (const snippetBudget of [16_384, 4_096, 1_024, 256, 64]) {
        const compactHit = fitSearchHit(hit, snippetBudget)
        const compactEncoded = buildWith([compactHit], true)
        if (Buffer.byteLength(compactEncoded, 'utf8') <= MAX_SESSION_TOOL_OUTPUT_BYTES) {
          kept.push(compactHit)
          break
        }
      }
    }
    wasTruncated = true
    break
  }

  if (kept.length < hits.length) {
    wasTruncated = true
  }

  const bounded = buildWith(kept, wasTruncated)
  if (Buffer.byteLength(bounded, 'utf8') <= MAX_SESSION_TOOL_OUTPUT_BYTES) {
    return bounded
  }

  // Last-resort hard byte cap in case metadata itself was unusually large.
  return JSON.stringify(
    {
      hits: [],
      next_cursor: data.next_cursor ?? null,
      truncated: true,
      returned_hits: 0,
      total_hits_in_page: hits.length,
      truncation_notice: TRUNCATION_NOTICE,
    },
    null,
    2,
  )
}

export default {
  description:
    'Search across past and teammate sessions in this workspace across all harnesses (pi, pi-minimal, claude-code, codex, deepseek-harness, hermes). ' +
    'Returns matching message snippets with session_id, message_id, seq, harness, file_paths, and tool_names. ' +
    'Excludes the current session by default unless include_current=true. ' +
    'Follow up with kortix_session_read using session_id and message_id (or before_seq) to read full context.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 256, description: 'Full-text search query (keywords, file names, symbols, error text).' },
      harnesses: {
        type: 'array',
        items: { type: 'string', enum: [...HARNESS_IDS] },
        description: 'Optional filter by harness IDs.',
      },
      session_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional filter restricting search to specific session_ids.',
      },
      file_paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional filter for messages touching specific file paths.',
      },
      roles: {
        type: 'array',
        items: { type: 'string', enum: [...ROLES] },
        description: 'Optional filter by message role (user, assistant, system).',
      },
      from: { type: 'string', description: 'Optional ISO-8601 start timestamp (with timezone offset).' },
      to: { type: 'string', description: 'Optional ISO-8601 end timestamp (with timezone offset).' },
      include_current: {
        type: 'boolean',
        default: false,
        description: 'Include hits from the current session. Default false (excludes current session).',
      },
      limit: { type: 'integer', minimum: 1, maximum: 20, default: 10, description: 'Maximum hits to return (1-20, default 10).' },
      cursor: { type: 'string', description: 'Pagination cursor returned as next_cursor from a previous search.' },
    },
    required: ['query'],
  },
  validate(args: Record<string, unknown>): string | undefined {
    const parsed = SessionSearchArgsSchema.safeParse(args)
    if (!parsed.success) return formatZodIssues(parsed.error)
    return undefined
  },
  async execute(args: Record<string, unknown>, context: PlatformToolContext): Promise<string> {
    const parsed = SessionSearchArgsSchema.safeParse(args)
    if (!parsed.success) {
      throw new Error(`Invalid arguments for kortix_session_search: ${formatZodIssues(parsed.error)}`)
    }
    const params = parsed.data
    const currentSessionId = resolveCurrentSessionId(context)
    const excludeSessionId = params.include_current ? undefined : currentSessionId

    const payload: Record<string, unknown> = {
      query: params.query,
      ...(params.harnesses?.length ? { harnesses: params.harnesses } : {}),
      ...(params.session_ids?.length ? { session_ids: params.session_ids } : {}),
      ...(excludeSessionId ? { exclude_session_id: excludeSessionId } : {}),
      ...(params.file_paths?.length ? { file_paths: params.file_paths } : {}),
      ...(params.roles?.length ? { roles: params.roles } : {}),
      ...(params.from ? { from: params.from } : {}),
      ...(params.to ? { to: params.to } : {}),
      limit: params.limit,
      ...(params.cursor ? { cursor: params.cursor } : {}),
    }

    const res = await fetchSessionApiJson(context, 'POST', '/sessions/search', payload)
    if (res.status === 503) {
      const { code, message } = extractApiErrorDetail(res.body, res.rawText, res.status)
      if (code === 'search_busy' || /search_busy/i.test(message) || /search_busy/i.test(res.rawText)) {
        const detail = message && message !== code ? `: ${message}` : ''
        throw new Error(`Session search is temporarily busy (503 search_busy)${detail}. Retry this search in a moment.`)
      }
      if (code === 'search_timeout' || /search_timeout/i.test(message) || /search_timeout/i.test(res.rawText)) {
        const detail = message && message !== code ? `: ${message}` : ''
        throw new Error(
          `Session search timed out (503 search_timeout)${detail}. Retry with a narrower query, harnesses, or time range.`,
        )
      }
      throw new Error(`Session search is temporarily unavailable (503): ${message}. Retry shortly.`)
    }
    if (res.status === 429) {
      throw new Error('Session search rate limit exceeded (429). Retry shortly.')
    }
    if (res.status < 200 || res.status >= 300) {
      const { message } = extractApiErrorDetail(res.body, res.rawText, res.status)
      throw new Error(`Session search failed (${res.status}): ${message}`)
    }

    const data = (res.body && typeof res.body === 'object' ? res.body : {}) as SearchApiResponse
    return formatBoundedSearchResult(data)
  },
}
