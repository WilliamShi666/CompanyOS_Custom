import { afterEach, describe, expect, test } from 'bun:test'
import { SessionLogMessageSchema } from '@kortix/api-contract/session-log'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { ExternalSessionLogAdapter } from '../shared/external-session-log'
import { DeepSeekEventMapper } from './mapper'

afterEach(() => {
  resetKortixEventBusForTests()
})

describe('DeepSeekEventMapper block ID uniqueness', () => {
  test('namespaces ACP agent_thought_chunk and agent_message_chunk sharing the same messageId UUID', async () => {
    const sharedUuid = '9f1e2d3c-4b5a-6789-abcd-0123456789ef'
    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: 'sess-dsh-map-1',
      rootThreadId: 'sess-dsh-map-1',
      harness: 'deepseek-harness',
      harnessVersion: '1.0.0',
    })
    const mapper = new DeepSeekEventMapper(sessionLog)

    const userMsg = sessionLog.recordUserPrompt({ messageId: 'msg-user-1', text: 'Explain this' })
    mapper.beginTurn('msg-asst-1', userMsg.message_id, {
      provider: 'deepseek',
      model: 'deepseek-flash',
      api: 'openai-chat',
    })

    // Repeated reasoning chunks sharing the upstream messageId UUID.
    await mapper.handleEvent({
      method: 'session/update',
      params: {
        sessionId: 'dsh-1',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          messageId: sharedUuid,
          content: { type: 'text', text: 'First thought. ' },
        },
      },
    })
    await mapper.handleEvent({
      method: 'session/update',
      params: {
        sessionId: 'dsh-1',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          messageId: sharedUuid,
          content: { type: 'text', text: 'Second thought.' },
        },
      },
    })

    // Tool call in the same assistant turn.
    await mapper.handleEvent({
      method: 'session/update',
      params: {
        sessionId: 'dsh-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'bash',
          rawInput: { command: 'echo hi' },
        },
      },
    })
    await mapper.handleEvent({
      method: 'session/update',
      params: {
        sessionId: 'dsh-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: 'completed',
          rawOutput: 'hi',
        },
      },
    })

    // Repeated text chunks carrying the EXACT SAME upstream messageId UUID.
    await mapper.handleEvent({
      method: 'session/update',
      params: {
        sessionId: 'dsh-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: sharedUuid,
          content: { type: 'text', text: 'Hello ' },
        },
      },
    })
    await mapper.handleEvent({
      method: 'session/update',
      params: {
        sessionId: 'dsh-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: sharedUuid,
          content: { type: 'text', text: 'world!' },
        },
      },
    })

    const outcome = mapper.completeFromPromptResult({ stopReason: 'end_turn' })
    expect(outcome.status).toBe('completed')
    expect(outcome.finalText).toBe('Hello world!')

    const msg = sessionLog.getMessage('msg-asst-1')
    expect(msg).not.toBeNull()
    expect(() => SessionLogMessageSchema.parse(msg)).not.toThrow()

    const ids = msg!.blocks.map((b) => b.id)
    expect(new Set(ids).size).toBe(ids.length)

    const reasoningBlocks = msg!.blocks.filter((b) => b.type === 'reasoning')
    const textBlocks = msg!.blocks.filter((b) => b.type === 'text')
    const toolBlocks = msg!.blocks.filter((b) => b.type === 'tool_call')

    expect(reasoningBlocks).toHaveLength(1)
    expect(reasoningBlocks[0]).toMatchObject({
      type: 'reasoning',
      id: `${sharedUuid}:rsn`,
      text: 'First thought. Second thought.',
    })

    expect(textBlocks).toHaveLength(1)
    expect(textBlocks[0]).toMatchObject({
      type: 'text',
      id: `${sharedUuid}:txt`,
      text: 'Hello world!',
    })

    expect(toolBlocks).toHaveLength(1)
    expect(toolBlocks[0]?.id).not.toBe(`${sharedUuid}:rsn`)
    expect(toolBlocks[0]?.id).not.toBe(`${sharedUuid}:txt`)
  })

  test('namespaces NDJSON reasoning and text deltas sharing the same block_id / itemId', async () => {
    const sharedId = 'ndjson-item-uuid-42'
    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: 'sess-dsh-map-2',
      rootThreadId: 'sess-dsh-map-2',
      harness: 'deepseek-harness',
      harnessVersion: '1.0.0',
    })
    const mapper = new DeepSeekEventMapper(sessionLog)

    const userMsg = sessionLog.recordUserPrompt({ messageId: 'msg-user-2', text: 'Compute' })
    mapper.beginTurn('msg-asst-2', userMsg.message_id, null)

    await mapper.handleEvent({ type: 'reasoning_delta', block_id: sharedId, delta: 'Thinking ' })
    await mapper.handleEvent({ type: 'reasoning_delta', block_id: sharedId, delta: 'more' })
    await mapper.handleEvent({ type: 'text_delta', block_id: sharedId, delta: 'Answer: ' })
    await mapper.handleEvent({ type: 'text_delta', block_id: sharedId, delta: '42' })
    await mapper.handleEvent({ type: 'turn.completed', status: 'completed' })

    const msg = sessionLog.getMessage('msg-asst-2')
    expect(msg).not.toBeNull()
    expect(() => SessionLogMessageSchema.parse(msg)).not.toThrow()

    const ids = msg!.blocks.map((b) => b.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(msg!.blocks).toEqual([
      { type: 'reasoning', id: `${sharedId}:rsn`, text: 'Thinking more' },
      { type: 'text', id: `${sharedId}:txt`, text: 'Answer: 42' },
    ])
  })
})
