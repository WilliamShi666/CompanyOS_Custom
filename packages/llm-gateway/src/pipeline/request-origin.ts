/**
 * Where in a Kortix session a model request comes from.
 *
 * kortixd stamps every model call with the message it produces
 * (`x-kortix-message-id`), the prompt that started the turn
 * (`x-kortix-turn-id`) and, for an in-box subagent, the child runtime session
 * (`x-kortix-thread-id`). The trace stores them in `metadata`, so a request log
 * links to the exact message. The session itself comes from the token, never
 * from a header: these only point inside a session the caller already owns.
 */
export interface RequestOrigin {
  messageId?: string;
  turnId?: string;
  threadId?: string;
  harnessId?: string;
  traceId?: string;
  traceparent?: string;
}

export const REQUEST_ORIGIN_HEADERS = {
  messageId: 'x-kortix-message-id',
  turnId: 'x-kortix-turn-id',
  threadId: 'x-kortix-thread-id',
  harnessId: 'x-kortix-harness',
} as const;

/** An id, not free text: anything else is dropped. */
const ID = /^[A-Za-z0-9_-]{1,128}$/;

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';

/** Parse a W3C `traceparent` header into `{ traceId, traceparent }`, or `null` if invalid. */
export function parseTraceparent(
  value: string | null | undefined,
): { traceId: string; traceparent: string } | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  const match = TRACEPARENT_RE.exec(normalized);
  if (!match) return null;
  const [, version, traceId, spanId] = match;
  if (version === 'ff' || traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return null;
  return { traceId: traceId!, traceparent: normalized };
}

/** The origin a request's headers name; `undefined` when they name none. */
export function readRequestOrigin(header: (name: string) => string | null | undefined): RequestOrigin | undefined {
  const origin: RequestOrigin = {};
  for (const [key, name] of Object.entries(REQUEST_ORIGIN_HEADERS) as [
    Exclude<keyof RequestOrigin, 'traceId' | 'traceparent'>,
    string,
  ][]) {
    const value = header(name)?.trim();
    if (value && ID.test(value)) origin[key] = value;
  }
  const trace = parseTraceparent(header('traceparent'));
  if (trace) {
    origin.traceId = trace.traceId;
    origin.traceparent = trace.traceparent;
  }
  return Object.keys(origin).length ? origin : undefined;
}
