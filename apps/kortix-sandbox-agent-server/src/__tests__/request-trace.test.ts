import { describe, expect, test } from 'bun:test'
import {
  KORTIX_HARNESS_HEADER,
  KORTIX_TURN_ID_HEADER,
  TRACEPARENT_HEADER,
  activeTurnTraceCount,
  activeTraceHeaders,
  createTurnTraceContext,
  formatChildTraceparent,
  getActiveTurnTrace,
  parseTraceparent,
  resolveTurnTraceHeaders,
  runWithTurnTrace,
} from '@/harness/shared/request-trace'
import { createRuntimeRouter } from '@/routes/kortix/runtime'
import { loadConfig } from '@/harness/harness'
import type { HarnessQueryService } from '@/harness/contract/queries'
import type { HarnessTurnService, RuntimePromptInput } from '@/harness/contract/turns'

describe('request-trace context', () => {
  test('parseTraceparent accepts valid W3C traceparent and rejects malformed/zero values', () => {
    const valid = parseTraceparent('00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01')
    expect(valid).toEqual({
      version: '00',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: '01',
    })

    expect(parseTraceparent(null)).toBeNull()
    expect(parseTraceparent('')).toBeNull()
    expect(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBeNull()
    expect(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeNull()
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01')).toBeNull()
    expect(parseTraceparent('not-a-traceparent')).toBeNull()
  })

  test('formatChildTraceparent preserves traceId and mints a fresh spanId', () => {
    const parent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
    const childA = formatChildTraceparent(parent)
    const childB = formatChildTraceparent(parent)

    const parsedA = parseTraceparent(childA)!
    const parsedB = parseTraceparent(childB)!
    expect(parsedA).not.toBeNull()
    expect(parsedB).not.toBeNull()
    expect(parsedA.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736')
    expect(parsedB.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736')
    expect(parsedA.spanId).not.toBe('00f067aa0ba902b7')
    expect(parsedA.spanId).not.toBe(parsedB.spanId)
    expect(parsedA.traceFlags).toBe('01')
  })

  test('runWithTurnTrace isolates AsyncLocalStorage across async turns and builds activeTraceHeaders', async () => {
    expect(getActiveTurnTrace()).toBeNull()
    expect(activeTraceHeaders()).toEqual({})

    const parent = '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111-01'
    const result = await runWithTurnTrace(
      {
        traceparent: parent,
        harnessId: 'pi-minimal',
        sessionId: 'ses_123',
        messageId: 'msg_456',
      },
      async () => {
        await Bun.sleep(5)
        const active = getActiveTurnTrace()
        expect(active).toEqual({
          traceparent: parent,
          traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          spanId: '1111111111111111',
          harnessId: 'pi-minimal',
          sessionId: 'ses_123',
          messageId: 'msg_456',
        })
        const headers = activeTraceHeaders()
        expect(headers[KORTIX_HARNESS_HEADER]).toBe('pi-minimal')
        expect(headers[KORTIX_TURN_ID_HEADER]).toBe('msg_456')
        const child = parseTraceparent(headers[TRACEPARENT_HEADER])
        expect(child?.traceId).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
        expect(child?.spanId).not.toBe('1111111111111111')
        return headers
      },
    )

    expect(result[KORTIX_HARNESS_HEADER]).toBe('pi-minimal')
    expect(getActiveTurnTrace()).toBeNull()
    expect(activeTraceHeaders()).toEqual({})
  })

  test('createTurnTraceContext generates a valid W3C traceparent when none is provided', () => {
    const ctx = createTurnTraceContext({
      harnessId: 'pi',
      sessionId: 'ses_new',
      messageId: 'msg_new',
    })
    const parsed = parseTraceparent(ctx.traceparent)
    expect(parsed).not.toBeNull()
    expect(parsed?.traceId).toBe(ctx.traceId)
    expect(parsed?.spanId).toBe(ctx.spanId)
  })

  test('inboundTraceparent preserves the exact 32-hex traceId and mints a fresh child spanId', () => {
    const traceId = '0123456789abcdef0123456789abcdef'
    const parentSpanId = 'fedcba9876543210'
    const inboundTraceparent = `00-${traceId}-${parentSpanId}-01`
    const ctx = createTurnTraceContext({
      inboundTraceparent,
      harnessId: 'pi',
      sessionId: 'ses_inbound',
      messageId: 'msg_inbound',
    })
    expect(ctx.traceId).toBe(traceId)
    expect(ctx.spanId).toBe(parentSpanId)

    const headers = activeTraceHeaders(ctx)
    const child = parseTraceparent(headers[TRACEPARENT_HEADER])
    expect(child).not.toBeNull()
    expect(child?.traceId).toBe(traceId)
    expect(child?.spanId).not.toBe(parentSpanId)
    expect(headers[KORTIX_TURN_ID_HEADER]).toBe('msg_inbound')
  })

  test('concurrent turns do not bleed trace IDs across each other when AsyncLocalStorage drops', async () => {
    const traceA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const traceB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    let releaseBoth!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseBoth = resolve
    })

    let enteredCount = 0
    let bothEntered!: () => void
    const ready = new Promise<void>((resolve) => {
      bothEntered = resolve
    })

    const turnA = runWithTurnTrace(
      {
        inboundTraceparent: `00-${traceA}-1111111111111111-01`,
        harnessId: 'pi',
        sessionId: 'ses_concurrent',
        messageId: 'msg_turn_a',
      },
      async () => {
        enteredCount += 1
        if (enteredCount === 2) bothEntered()
        await gate
      },
    )

    const turnB = runWithTurnTrace(
      {
        inboundTraceparent: `00-${traceB}-2222222222222222-01`,
        harnessId: 'pi-minimal',
        sessionId: 'ses_concurrent',
        messageId: 'msg_turn_b',
      },
      async () => {
        enteredCount += 1
        if (enteredCount === 2) bothEntered()
        await gate
      },
    )

    await ready
    expect(activeTurnTraceCount()).toBe(2)

    // Outside ALS (simulating localhost HTTP handler where ALS dropped):
    expect(getActiveTurnTrace()).toBeNull()

    const resolvedA = resolveTurnTraceHeaders('msg_turn_a')
    expect(parseTraceparent(resolvedA[TRACEPARENT_HEADER])?.traceId).toBe(traceA)
    expect(parseTraceparent(resolvedA[TRACEPARENT_HEADER])?.spanId).not.toBe('1111111111111111')
    expect(resolvedA[KORTIX_HARNESS_HEADER]).toBe('pi')
    expect(resolvedA[KORTIX_TURN_ID_HEADER]).toBe('msg_turn_a')

    const resolvedB = resolveTurnTraceHeaders('msg_turn_b')
    expect(parseTraceparent(resolvedB[TRACEPARENT_HEADER])?.traceId).toBe(traceB)
    expect(parseTraceparent(resolvedB[TRACEPARENT_HEADER])?.spanId).not.toBe('2222222222222222')
    expect(resolvedB[KORTIX_HARNESS_HEADER]).toBe('pi-minimal')
    expect(resolvedB[KORTIX_TURN_ID_HEADER]).toBe('msg_turn_b')

    // Missing or unknown turn id during concurrent execution must NOT bleed either turn's traceId.
    expect(resolveTurnTraceHeaders()).toEqual({})
    expect(resolveTurnTraceHeaders(null)).toEqual({})
    expect(resolveTurnTraceHeaders('msg_unknown')).toEqual({})

    releaseBoth()
    await Promise.all([turnA, turnB])
    expect(activeTurnTraceCount()).toBe(0)
    expect(resolveTurnTraceHeaders('msg_turn_a')).toEqual({})

    // Single active turn fallback works only when activeTurns.size === 1.
    let releaseSolo!: () => void
    const soloGate = new Promise<void>((resolve) => {
      releaseSolo = resolve
    })
    let soloEntered!: () => void
    const soloReady = new Promise<void>((resolve) => {
      soloEntered = resolve
    })
    const soloTurn = runWithTurnTrace(
      {
        inboundTraceparent: `00-${traceA}-3333333333333333-01`,
        harnessId: 'pi',
        sessionId: 'ses_solo',
        messageId: 'msg_solo',
      },
      async () => {
        soloEntered()
        await soloGate
      },
    )
    await soloReady
    expect(getActiveTurnTrace()).toBeNull()
    const fromDetached = resolveTurnTraceHeaders()
    expect(parseTraceparent(fromDetached[TRACEPARENT_HEADER])?.traceId).toBe(traceA)
    expect(fromDetached[KORTIX_TURN_ID_HEADER]).toBe('msg_solo')
    releaseSolo()
    await soloTurn
    expect(activeTurnTraceCount()).toBe(0)
  })

  test('POST /sessions/:id/prompt forwards inbound traceparent header into turns.prompt', async () => {
    const cfg = loadConfig({ KORTIX_TOKEN: 'test-secret', KORTIX_PROJECT_AUTO_CLONE: '0' })
    const unexpected = (): never => {
      throw new Error('unused')
    }
    const queries: HarnessQueryService = {
      readState: unexpected,
      readMessages: unexpected,
      events: { epoch: 'test', headSeq: 0, firstSeq: 0, subscribe: unexpected },
      attachments: { read: unexpected },
    }
    let receivedInput: RuntimePromptInput | null = null
    const turns = {
      prompt: async (_sessionId: string, input: RuntimePromptInput) => {
        receivedInput = input
        return { status: 202, body: { message_id: input.messageId ?? 'msg_1' } }
      },
      steer: unexpected,
      abort: unexpected,
      retractMessage: unexpected,
      agents: unexpected,
      replyPermission: unexpected,
      replyQuestion: unexpected,
      rejectQuestion: unexpected,
      parkAsks: unexpected,
      compact: unexpected,
      command: unexpected,
      setGrants: unexpected,
      commands: unexpected,
      pending: unexpected,
      readLog: unexpected,
      readLogMessage: unexpected,
      readBlob: unexpected,
      workflows: unexpected,
      controlWorkflow: unexpected,
    } satisfies HarnessTurnService

    const router = createRuntimeRouter(cfg, queries, { turns })
    const inbound = '00-deadbeefdeadbeefdeadbeefdeadbeef-1234567890abcdef-01'
    const res = await router.request('/sessions/ses_1/prompt', {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-secret',
        'content-type': 'application/json',
        traceparent: inbound,
      },
      body: JSON.stringify({ parts: [{ type: 'text', text: 'hello' }] }),
    })

    expect(res.status).toBe(202)
    expect((receivedInput as RuntimePromptInput | null)?.traceparent).toBe(inbound)
  })
})
