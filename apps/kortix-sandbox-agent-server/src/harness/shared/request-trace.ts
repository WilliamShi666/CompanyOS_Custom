import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import type { HarnessId } from '@kortix/api-contract/harness-registry'
import { setToolTraceHeaderProvider } from '@/services/tools/platform/platform'

export const TRACEPARENT_HEADER = 'traceparent'
export const KORTIX_HARNESS_HEADER = 'x-kortix-harness'
export const KORTIX_TURN_ID_HEADER = 'x-kortix-turn-id'

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i
const TRACE_ID_RE = /^[0-9a-f]{32}$/i
const ZERO_TRACE_ID = '0'.repeat(32)
const ZERO_SPAN_ID = '0'.repeat(16)

export interface ParsedTraceparent {
  readonly version: string
  readonly traceId: string
  readonly spanId: string
  readonly traceFlags: string
}

export interface TurnTraceContext {
  readonly traceparent: string
  readonly traceId: string
  readonly spanId: string
  readonly harnessId: HarnessId | (string & {})
  readonly sessionId: string
  readonly messageId: string
}

export interface TurnTraceInput {
  readonly traceparent?: string | null
  readonly inboundTraceparent?: string | null
  readonly harnessId: HarnessId | (string & {})
  readonly sessionId: string
  readonly messageId: string
}

const turnTraceStorage = new AsyncLocalStorage<TurnTraceContext>()
const activeTurns = new Map<string, TurnTraceContext>()

function mintHexId(bytes: number, zeroHex: string): string {
  for (;;) {
    const id = randomBytes(bytes).toString('hex')
    if (id !== zeroHex) return id
  }
}

/** Parse a W3C `traceparent` header (`00-<traceId>-<spanId>-<flags>`). Returns null when malformed. */
export function parseTraceparent(header: string | null | undefined): ParsedTraceparent | null {
  if (typeof header !== 'string') return null
  const match = TRACEPARENT_RE.exec(header.trim())
  if (!match) return null
  const version = match[1]!.toLowerCase()
  const traceId = match[2]!.toLowerCase()
  const spanId = match[3]!.toLowerCase()
  const traceFlags = match[4]!.toLowerCase()
  if (version === 'ff' || traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return null
  return { version, traceId, spanId, traceFlags }
}

/** Mint a child W3C `traceparent` preserving the parent `traceId` and generating a fresh `spanId`. */
export function formatChildTraceparent(parent?: TurnTraceContext | string | null): string {
  let traceId: string | null = null
  let parentSpanId: string | null = null
  let traceFlags = '01'

  if (typeof parent === 'string') {
    const parsed = parseTraceparent(parent)
    if (parsed) {
      traceId = parsed.traceId
      parentSpanId = parsed.spanId
      traceFlags = parsed.traceFlags
    }
  } else if (parent) {
    const parsed = parseTraceparent(parent.traceparent)
    if (parsed) {
      traceId = parsed.traceId
      parentSpanId = parsed.spanId
      traceFlags = parsed.traceFlags
    } else if (TRACE_ID_RE.test(parent.traceId) && parent.traceId.toLowerCase() !== ZERO_TRACE_ID) {
      traceId = parent.traceId.toLowerCase()
      parentSpanId = parent.spanId?.toLowerCase() ?? null
    }
  }

  const resolvedTraceId = traceId ?? mintHexId(16, ZERO_TRACE_ID)
  let childSpanId = mintHexId(8, ZERO_SPAN_ID)
  while (childSpanId === parentSpanId) {
    childSpanId = mintHexId(8, ZERO_SPAN_ID)
  }
  return `00-${resolvedTraceId}-${childSpanId}-${traceFlags}`
}

/** Construct a `TurnTraceContext` from an optional incoming `traceparent` and turn metadata. */
export function createTurnTraceContext(input: TurnTraceInput): TurnTraceContext {
  const parsed = parseTraceparent(input.inboundTraceparent ?? input.traceparent)
  if (parsed) {
    return {
      traceparent: `${parsed.version}-${parsed.traceId}-${parsed.spanId}-${parsed.traceFlags}`,
      traceId: parsed.traceId,
      spanId: parsed.spanId,
      harnessId: input.harnessId,
      sessionId: input.sessionId,
      messageId: input.messageId,
    }
  }
  const traceId = mintHexId(16, ZERO_TRACE_ID)
  const spanId = mintHexId(8, ZERO_SPAN_ID)
  return {
    traceparent: `00-${traceId}-${spanId}-01`,
    traceId,
    spanId,
    harnessId: input.harnessId,
    sessionId: input.sessionId,
    messageId: input.messageId,
  }
}

function isTurnTraceContext(value: TurnTraceContext | TurnTraceInput): value is TurnTraceContext {
  return (
    'traceId' in value &&
    'spanId' in value &&
    'traceparent' in value &&
    typeof value.traceId === 'string' &&
    typeof value.spanId === 'string' &&
    parseTraceparent(value.traceparent) !== null
  )
}

/** Run `fn` with a bound `TurnTraceContext` inside `AsyncLocalStorage` and the active turn map. */
export function runWithTurnTrace<T>(input: TurnTraceContext | TurnTraceInput, fn: () => T): T {
  const ctx = isTurnTraceContext(input) ? input : createTurnTraceContext(input)
  activeTurns.set(ctx.messageId, ctx)
  const cleanup = () => {
    if (activeTurns.get(ctx.messageId) === ctx) activeTurns.delete(ctx.messageId)
  }
  try {
    const result = turnTraceStorage.run(ctx, fn)
    if (result && typeof (result as unknown as { then?: unknown }).then === 'function') {
      return Promise.resolve(result).finally(cleanup) as T
    }
    cleanup()
    return result
  } catch (err) {
    cleanup()
    throw err
  }
}

/** Read the currently active `TurnTraceContext` from `AsyncLocalStorage`, or null outside a turn. */
export function getActiveTurnTrace(): TurnTraceContext | null {
  return turnTraceStorage.getStore() ?? null
}

/** Count currently executing turns tracked for fallback lookup. */
export function activeTurnTraceCount(): number {
  return activeTurns.size
}

/** Build outbound trace headers (`traceparent`, `x-kortix-harness`, `x-kortix-turn-id`) for a turn. */
export function activeTraceHeaders(ctx?: TurnTraceContext | null): Record<string, string> {
  const active = ctx ?? getActiveTurnTrace()
  if (!active) return {}
  return {
    [TRACEPARENT_HEADER]: formatChildTraceparent(active),
    [KORTIX_HARNESS_HEADER]: active.harnessId,
    [KORTIX_TURN_ID_HEADER]: active.messageId,
  }
}

/**
 * Resolve outbound trace headers for a proxy request.
 * Prefers `AsyncLocalStorage`; when ALS drops across localhost HTTP, matches `turnId`
 * from `x-kortix-turn-id`, falling back to the sole active turn only when `activeTurns.size === 1`.
 */
export function resolveTurnTraceHeaders(turnId?: string | null): Record<string, string> {
  const als = getActiveTurnTrace()
  if (als) return activeTraceHeaders(als)
  const requestedTurnId = typeof turnId === 'string' ? turnId.trim() : ''
  if (requestedTurnId) {
    const matched = activeTurns.get(requestedTurnId)
    return matched ? activeTraceHeaders(matched) : {}
  }
  if (activeTurns.size === 1) {
    const sole = activeTurns.values().next().value
    return sole ? activeTraceHeaders(sole) : {}
  }
  return {}
}

setToolTraceHeaderProvider((turnId) => resolveTurnTraceHeaders(turnId))
