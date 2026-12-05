import { afterEach, describe, expect, test } from 'bun:test'
import { SessionLogMessageSchema } from '@kortix/api-contract/session-log'
import { resetKortixEventBusForTests, sessionLogEventBus } from '@/services/event-bus/kortix-event-bus'
import { ExternalSessionLogAdapter } from './external-session-log'

afterEach(() => {
  resetKortixEventBusForTests()
})

describe('ExternalSessionLogAdapter block ID collision defense-in-depth', () => {
  test('disambiguates reasoning and text deltas that pass the exact same raw UUID and reuses suffixed ID on repeated deltas', () => {
    const sharedUuid = '11111111-2222-3333-4444-555555555555'
    const deltaEvents: Array<{ block_id: string; delta: string }> = []
    const sub = sessionLogEventBus().subscribe(
      (ev) => {
        if (ev.type === 'log.block.delta') {
          const payload = ev.payload as { block_id: string; delta: string }
          deltaEvents.push({ block_id: payload.block_id, delta: payload.delta })
        }
      },
      { since: null, epoch: null },
    )

    try {
      const adapter = new ExternalSessionLogAdapter({
        sessionId: 'sess-dedup-1',
        rootThreadId: 'root-dedup-1',
        harness: 'deepseek-harness',
        harnessVersion: '1.0.0',
      })
      const userMsg = adapter.recordUserPrompt({ text: 'Hi' })
      const asst = adapter.startAssistantMessage({ messageId: 'asst-1', replyTo: userMsg.message_id })

      adapter.appendReasoningDelta('root-dedup-1', asst.message_id, sharedUuid, 'Plan A. ')
      adapter.appendReasoningDelta('root-dedup-1', asst.message_id, sharedUuid, 'Plan B.')
      adapter.appendTextDelta('root-dedup-1', asst.message_id, sharedUuid, 'Result ')
      adapter.appendTextDelta('root-dedup-1', asst.message_id, sharedUuid, 'ready.')
      adapter.upsertToolCall('root-dedup-1', asst.message_id, {
        callId: 'call-1',
        blockId: sharedUuid,
        name: 'bash',
        status: 'running',
        input: { command: 'pwd' },
      })
      adapter.completeToolResult('root-dedup-1', asst.message_id, 'call-1', { text: '/workspace' })
      adapter.completeAssistantMessage('root-dedup-1', asst.message_id, { status: 'complete' })

      const finalMsg = adapter.getMessage(asst.message_id)
      expect(finalMsg).not.toBeNull()
      expect(() => SessionLogMessageSchema.parse(finalMsg)).not.toThrow()

      const ids = finalMsg!.blocks.map((b) => b.id)
      expect(new Set(ids).size).toBe(ids.length)
      expect(ids).toEqual([sharedUuid, `${sharedUuid}:text`, `${sharedUuid}:tool_call`])

      expect(finalMsg!.blocks[0]).toEqual({ type: 'reasoning', id: sharedUuid, text: 'Plan A. Plan B.' })
      expect(finalMsg!.blocks[1]).toEqual({ type: 'text', id: `${sharedUuid}:text`, text: 'Result ready.' })
      expect(finalMsg!.blocks[2]).toMatchObject({ type: 'tool_call', id: `${sharedUuid}:tool_call`, status: 'complete' })

      expect(deltaEvents).toEqual([
        { block_id: sharedUuid, delta: 'Plan A. ' },
        { block_id: sharedUuid, delta: 'Plan B.' },
        { block_id: `${sharedUuid}:text`, delta: 'Result ' },
        { block_id: `${sharedUuid}:text`, delta: 'ready.' },
      ])
    } finally {
      sub.unsubscribe()
    }
  })

  test('disambiguates reasoning arriving after text with the same raw UUID', () => {
    const sharedUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const adapter = new ExternalSessionLogAdapter({
      sessionId: 'sess-dedup-2',
      rootThreadId: 'root-dedup-2',
      harness: 'hermes',
      harnessVersion: '1.0.0',
    })
    const userMsg = adapter.recordUserPrompt({ text: 'Hi' })
    const asst = adapter.startAssistantMessage({ messageId: 'asst-2', replyTo: userMsg.message_id })

    adapter.appendTextDelta('root-dedup-2', asst.message_id, sharedUuid, 'Visible ')
    adapter.appendTextDelta('root-dedup-2', asst.message_id, sharedUuid, 'reply.')
    adapter.appendReasoningDelta('root-dedup-2', asst.message_id, sharedUuid, 'Hidden ')
    adapter.appendReasoningDelta('root-dedup-2', asst.message_id, sharedUuid, 'thought.')
    adapter.completeAssistantMessage('root-dedup-2', asst.message_id, { status: 'complete' })

    const finalMsg = adapter.getMessage(asst.message_id)
    expect(finalMsg).not.toBeNull()
    expect(() => SessionLogMessageSchema.parse(finalMsg)).not.toThrow()

    const ids = finalMsg!.blocks.map((b) => b.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(finalMsg!.blocks).toEqual([
      { type: 'text', id: sharedUuid, text: 'Visible reply.' },
      { type: 'reasoning', id: `${sharedUuid}:reasoning`, text: 'Hidden thought.' },
    ])
  })
})
