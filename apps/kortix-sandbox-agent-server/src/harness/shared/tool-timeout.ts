/**
 * Universal hard-timeout wrapper for MCP and native harness tool calls.
 * Aborts only the timed-out call and returns a structured timeout error so the
 * model/harness recovers without killing an active subagent or team session.
 */

export const STANDARD_TOOL_TIMEOUT_MS = 120_000
export const SHELL_TOOL_TIMEOUT_MS = 600_000
export const INTERACTIVE_TOOL_TIMEOUT_MS = 900_000
export const WORKFLOW_TOOL_TIMEOUT_MS = 1_800_000

const SHELL_TOOLS = new Set(['bash', 'shell', 'exec', 'command', 'commandexecution', 'run_command'])
const INTERACTIVE_TOOLS = new Set(['question', 'ask_user_question', 'askuserquestion', 'permission', 'request_approval'])
const WORKFLOW_TOOLS = new Set(['workflow', 'agent', 'task', 'kortix_agent'])

export class ToolTimeoutError extends Error {
  readonly code = 'tool_timeout' as const
  readonly toolName: string
  readonly timeoutMs: number

  constructor(toolName: string, timeoutMs: number) {
    super(`Tool "${toolName}" exceeded hard timeout of ${timeoutMs}ms`)
    this.name = 'ToolTimeoutError'
    this.toolName = toolName
    this.timeoutMs = timeoutMs
  }
}

/** Pick the default hard-timeout tier for a tool name. */
export function defaultToolTimeoutMs(toolName: string): number {
  const normalized = toolName.trim().toLowerCase()
  if (SHELL_TOOLS.has(normalized)) return SHELL_TOOL_TIMEOUT_MS
  if (INTERACTIVE_TOOLS.has(normalized)) return INTERACTIVE_TOOL_TIMEOUT_MS
  if (WORKFLOW_TOOLS.has(normalized)) return WORKFLOW_TOOL_TIMEOUT_MS
  return STANDARD_TOOL_TIMEOUT_MS
}

/**
 * Execute `fn` bounded by `timeoutMs` and linked to optional `parentSignal`.
 * Only the tool's own `AbortSignal` is aborted on timeout; `parentSignal` is
 * never mutated so sibling tools and subagents remain healthy.
 */
export async function withToolHardTimeout<T>(
  toolName: string,
  timeoutMs: number,
  parentSignal: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parentSignal?.aborted) {
    throw parentSignal.reason instanceof Error ? parentSignal.reason : new DOMException('Aborted', 'AbortError')
  }

  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : STANDARD_TOOL_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason)
  }
  parentSignal?.addEventListener('abort', onParentAbort, { once: true })

  const racePromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      const timeoutError = new ToolTimeoutError(toolName, effectiveTimeoutMs)
      controller.abort(timeoutError)
      reject(timeoutError)
    }, effectiveTimeoutMs)
    const onAbortReject = () => {
      if (timedOut) return
      const reason = controller.signal.reason
      reject(reason instanceof Error ? reason : new DOMException(String(reason ?? 'Aborted'), 'AbortError'))
    }
    controller.signal.addEventListener('abort', onAbortReject, { once: true })
  })

  try {
    return await Promise.race([fn(controller.signal), racePromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onParentAbort)
  }
}

/** Format a `ToolTimeoutError` as a structured MCP/tool error payload for model recovery. */
export function formatToolTimeoutPayload(err: ToolTimeoutError): {
  isError: true
  content: Array<{ type: 'text'; text: string }>
  structured: { ok: false; error: { code: 'tool_timeout'; tool: string; timeout_ms: number; message: string } }
} {
  const structured = {
    ok: false as const,
    error: {
      code: err.code,
      tool: err.toolName,
      timeout_ms: err.timeoutMs,
      message: err.message,
    },
  }
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(structured) }],
    structured,
  }
}
