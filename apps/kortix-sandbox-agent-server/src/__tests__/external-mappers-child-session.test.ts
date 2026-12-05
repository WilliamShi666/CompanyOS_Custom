import { afterEach, describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { toV1, type ToolCallBlock } from '@kortix/api-contract/session-log'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { ClaudeCodeEventMapper } from '@/harness/claude-code/mapper'
import { CodexEventMapper } from '@/harness/codex/mapper'
import { DeepSeekEventMapper } from '@/harness/deepseek-harness/mapper'
import { HermesEventMapper } from '@/harness/hermes/mapper'
import {
  ExternalSessionLogAdapter,
  inferToolKind,
  parseKortixAgentToolResult,
} from '@/harness/shared/external-session-log'

afterEach(() => {
  resetKortixEventBusForTests()
})

function findToolCallBlock(
  sessionLog: ExternalSessionLogAdapter,
  assistantId: string,
  callId: string,
): ToolCallBlock | undefined {
  const msg = sessionLog.getMessage(assistantId)
  return msg?.blocks.find(
    (b): b is ToolCallBlock => b.type === 'tool_call' && b.call_id === callId,
  )
}

function makeChildPayload(overrides: {
  sessionId: string
  status?: string
  name?: string
  harness?: string
}) {
  const status = overrides.status ?? 'started'
  return {
    ok: true,
    tool: 'kortix_agent',
    action: status === 'completed' ? 'completed' : 'started',
    card: {
      title: `Started ${overrides.name ?? 'researcher'}`,
      status: status === 'completed' ? 'done' : 'running',
    },
    data: {
      session_id: overrides.sessionId,
      task_id: overrides.sessionId,
      status,
      session: 'separate',
      team: false,
      name: overrides.name ?? 'researcher',
      ...(overrides.harness ? { harness: overrides.harness } : {}),
    },
  }
}

describe('inferToolKind', () => {
  test('classifies bare and MCP-prefixed kortix_agent as task and kortix_question as question', () => {
    expect(inferToolKind('kortix_agent')).toBe('task')
    expect(inferToolKind('mcp__kortix__kortix_agent')).toBe('task')
    expect(inferToolKind('MCP__Custom_Bridge__Kortix_Agent')).toBe('task')
    expect(inferToolKind('kortix_question')).toBe('question')
    expect(inferToolKind('mcp__kortix__kortix_question')).toBe('question')
    expect(inferToolKind('mcp__kortix__kortix_send_message')).toBe('mcp')
  })
})

describe('parseKortixAgentToolResult', () => {
  test('parses raw JSON string, plain object, and flat payload', () => {
    const payload = makeChildPayload({
      sessionId: 'sess-child-1',
      status: 'started',
      name: 'reviewer',
      harness: 'codex',
    })

    const fromJson = parseKortixAgentToolResult('kortix_agent', JSON.stringify(payload))
    expect(fromJson).toEqual({
      sessionId: 'sess-child-1',
      taskId: 'sess-child-1',
      status: 'started',
      agentName: 'reviewer',
      harness: 'codex',
      card: payload.card,
      awaitingApproval: false,
      askId: null,
    })

    const fromFlat = parseKortixAgentToolResult('mcp__kortix__kortix_agent', {
      session_id: 'sess-flat-1',
      task_id: 'task-flat-1',
      status: 'completed',
      agent_name: 'analyst',
      harness: 'hermes',
    })
    expect(fromFlat).toEqual({
      sessionId: 'sess-flat-1',
      taskId: 'task-flat-1',
      status: 'completed',
      agentName: 'analyst',
      harness: 'hermes',
      card: null,
      awaitingApproval: false,
      askId: null,
    })
  })

  test('unwraps MCP content-wrapped JSON and array of content blocks', () => {
    const payload = makeChildPayload({
      sessionId: 'sess-mcp-1',
      status: 'completed',
      name: 'builder',
      harness: 'claude-code',
    })

    const mcpWrapped = {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      isError: false,
    }
    expect(parseKortixAgentToolResult('mcp__kortix__kortix_agent', mcpWrapped)).toEqual({
      sessionId: 'sess-mcp-1',
      taskId: 'sess-mcp-1',
      status: 'completed',
      agentName: 'builder',
      harness: 'claude-code',
      card: payload.card,
      awaitingApproval: false,
      askId: null,
    })

    const acpBlocks = [{ type: 'content', content: { type: 'text', text: JSON.stringify(payload) } }]
    expect(parseKortixAgentToolResult('kortix_agent', acpBlocks)?.sessionId).toBe('sess-mcp-1')
  })

  test('recognizes 409 awaiting_approval card payload', () => {
    const approvalPayload = {
      ok: true,
      tool: 'kortix_agent',
      action: 'spawn',
      card: {
        title: 'Colleague access approval required',
        status: 'running',
      },
      data: {
        status: 'awaiting_approval',
        ask_id: 'ask-colleague-409',
        connectors: ['github'],
        secrets: ['DEPLOY_KEY'],
      },
    }

    const parsed = parseKortixAgentToolResult('mcp__kortix__kortix_agent', JSON.stringify(approvalPayload))
    expect(parsed).toEqual({
      sessionId: null,
      taskId: null,
      status: 'awaiting_approval',
      agentName: null,
      harness: null,
      card: approvalPayload.card,
      awaitingApproval: true,
      askId: 'ask-colleague-409',
    })
  })

  test('returns null for non-kortix_agent tools or unparseable text', () => {
    expect(
      parseKortixAgentToolResult('mcp__kortix__kortix_send_message', { session_id: 'sess-1' }),
    ).toBeNull()
    expect(parseKortixAgentToolResult('bash', JSON.stringify({ session_id: 'sess-1' }))).toBeNull()
    expect(parseKortixAgentToolResult('kortix_agent', 'plain non-json output')).toBeNull()
  })
})

describe('external mappers child-session card parsing', () => {
  test('ClaudeCodeEventMapper populates details.sessionId and MultiAgentProjection for kortix_agent and mcp__kortix__kortix_agent', () => {
    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: 'sess-root-cc',
      rootThreadId: 'root-cc',
      harness: 'claude-code',
      harnessVersion: '2.1.0',
    })
    const mapper = new ClaudeCodeEventMapper(sessionLog)
    const user = sessionLog.recordUserPrompt({ text: 'Delegate work' })
    mapper.beginTurn('asst-cc-1', user.message_id, null)

    const p1 = makeChildPayload({ sessionId: 'child-cc-bare', status: 'started', name: 'scout', harness: 'codex' })
    const p2 = makeChildPayload({
      sessionId: 'child-cc-mcp',
      status: 'completed',
      name: 'reviewer',
      harness: 'claude-code',
    })

    mapper.handleMessage({
      type: 'assistant',
      session_id: 'native-cc-1',
      parent_tool_use_id: null,
      message: {
        id: 'msg-1',
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu-bare', name: 'kortix_agent', input: { description: 'Scout' } },
          { type: 'tool_use', id: 'tu-mcp', name: 'mcp__kortix__kortix_agent', input: { description: 'Review' } },
        ],
      },
    } as unknown as SDKMessage)

    mapper.handleMessage({
      type: 'user',
      session_id: 'native-cc-1',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-bare', content: JSON.stringify(p1), is_error: false },
          {
            type: 'tool_result',
            tool_use_id: 'tu-mcp',
            content: [{ type: 'text', text: JSON.stringify(p2) }],
            is_error: false,
          },
        ],
      },
    } as unknown as SDKMessage)

    const tcBare = findToolCallBlock(sessionLog, 'asst-cc-1', 'tu-bare')
    const tcMcp = findToolCallBlock(sessionLog, 'asst-cc-1', 'tu-mcp')
    expect(tcBare?.kind).toBe('task')
    expect(tcMcp?.kind).toBe('task')
    expect((tcBare?.result?.details as Record<string, unknown> | undefined)?.sessionId).toBe('child-cc-bare')
    expect((tcMcp?.result?.details as Record<string, unknown> | undefined)?.sessionId).toBe('child-cc-mcp')

    const v1 = toV1(sessionLog.buildSnapshotLog())
    const v1Asst = v1.rows.find((r) => r.info.id === 'asst-cc-1')
    const toolParts = (v1Asst?.parts ?? []) as Array<{ callID?: string; state?: { metadata?: Record<string, unknown> } }>
    expect(toolParts.find((p) => p.callID === 'tu-bare')?.state?.metadata?.sessionId).toBe('child-cc-bare')
    expect(toolParts.find((p) => p.callID === 'tu-mcp')?.state?.metadata?.sessionId).toBe('child-cc-mcp')

    const proj = sessionLog.multiAgentProjection()
    const nodeBare = proj.agents.find((a) => a.child_session_id === 'child-cc-bare')
    const nodeMcp = proj.agents.find((a) => a.child_session_id === 'child-cc-mcp')
    expect(nodeBare?.execution_kind).toBe('cloud_session')
    expect(nodeBare?.liveness).toBe('working')
    expect(nodeBare?.harness).toBe('codex')
    expect(nodeMcp?.execution_kind).toBe('cloud_session')
    expect(nodeMcp?.liveness).toBe('completed')
  })

  test('CodexEventMapper populates details.sessionId and MultiAgentProjection for kortix_agent and mcp__kortix__kortix_agent', () => {
    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: 'sess-root-cx',
      rootThreadId: 'root-cx',
      harness: 'codex',
      harnessVersion: '1.0.0',
    })
    const mapper = new CodexEventMapper(sessionLog)
    const user = sessionLog.recordUserPrompt({ text: 'Delegate work' })
    mapper.beginTurn('asst-cx-1', user.message_id, null)

    const p1 = makeChildPayload({ sessionId: 'child-cx-bare', status: 'started', name: 'cx-sub-1', harness: 'hermes' })
    const p2 = makeChildPayload({
      sessionId: 'child-cx-mcp',
      status: 'completed',
      name: 'cx-sub-2',
      harness: 'codex',
    })

    for (const [id, tool, result] of [
      ['mcp-cx-bare', 'kortix_agent', JSON.stringify(p1)],
      ['mcp-cx-mcp', 'mcp__kortix__kortix_agent', { content: [{ type: 'text', text: JSON.stringify(p2) }] }],
    ] as const) {
      mapper.handleNotification({
        method: 'item/started',
        params: { item: { id, type: 'mcpToolCall', tool, arguments: { prompt: 'work' } } },
      })
      mapper.handleNotification({
        method: 'item/completed',
        params: { item: { id, type: 'mcpToolCall', tool, status: 'completed', result } },
      })
    }

    const tcBare = findToolCallBlock(sessionLog, 'asst-cx-1', 'mcp-cx-bare')
    const tcMcp = findToolCallBlock(sessionLog, 'asst-cx-1', 'mcp-cx-mcp')
    expect(tcBare?.kind).toBe('task')
    expect(tcMcp?.kind).toBe('task')
    expect((tcBare?.result?.details as Record<string, unknown> | undefined)?.sessionId).toBe('child-cx-bare')
    expect((tcMcp?.result?.details as Record<string, unknown> | undefined)?.sessionId).toBe('child-cx-mcp')

    const proj = sessionLog.multiAgentProjection()
    expect(proj.agents.find((a) => a.child_session_id === 'child-cx-bare')?.execution_kind).toBe('cloud_session')
    expect(proj.agents.find((a) => a.child_session_id === 'child-cx-mcp')?.execution_kind).toBe('cloud_session')
    expect(proj.agents.find((a) => a.child_session_id === 'child-cx-mcp')?.liveness).toBe('completed')
  })

  test('DeepSeekEventMapper populates details.sessionId and MultiAgentProjection across NDJSON and ACP tool_call_update paths', async () => {
    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: 'sess-root-dsh',
      rootThreadId: 'root-dsh',
      harness: 'deepseek-harness',
      harnessVersion: '1.0.0',
    })
    const mapper = new DeepSeekEventMapper(sessionLog)
    const user = sessionLog.recordUserPrompt({ text: 'Delegate work' })
    mapper.beginTurn('asst-dsh-1', user.message_id, null)

    const pNdjson = makeChildPayload({
      sessionId: 'child-dsh-ndjson',
      status: 'started',
      name: 'dsh-sub-1',
      harness: 'deepseek-harness',
    })
    const pAcp = makeChildPayload({
      sessionId: 'child-dsh-acp',
      status: 'completed',
      name: 'dsh-sub-2',
      harness: 'claude-code',
    })

    await mapper.handleEvent({
      type: 'tool_use',
      call_id: 'dsh-tc-bare',
      name: 'kortix_agent',
      input: { description: 'NDJSON child' },
    })
    await mapper.handleEvent({
      type: 'tool.completed',
      call_id: 'dsh-tc-bare',
      output: JSON.stringify(pNdjson),
    })

    await mapper.handleEvent({
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'dsh-tc-acp',
          toolName: 'mcp__kortix__kortix_agent',
          rawInput: { description: 'ACP child' },
        },
      },
    })
    await mapper.handleEvent({
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'dsh-tc-acp',
          status: 'completed',
          rawOutput: { content: [{ type: 'text', text: JSON.stringify(pAcp) }] },
        },
      },
    })

    const tcNdjson = findToolCallBlock(sessionLog, 'asst-dsh-1', 'dsh-tc-bare')
    const tcAcp = findToolCallBlock(sessionLog, 'asst-dsh-1', 'dsh-tc-acp')
    expect(tcNdjson?.kind).toBe('task')
    expect(tcAcp?.kind).toBe('task')
    expect((tcNdjson?.result?.details as Record<string, unknown> | undefined)?.sessionId).toBe('child-dsh-ndjson')
    expect((tcAcp?.result?.details as Record<string, unknown> | undefined)?.sessionId).toBe('child-dsh-acp')

    const proj = sessionLog.multiAgentProjection()
    expect(proj.agents.find((a) => a.child_session_id === 'child-dsh-ndjson')?.execution_kind).toBe('cloud_session')
    expect(proj.agents.find((a) => a.child_session_id === 'child-dsh-acp')?.execution_kind).toBe('cloud_session')
    expect(proj.agents.find((a) => a.child_session_id === 'child-dsh-acp')?.liveness).toBe('completed')
  })

  test('HermesEventMapper populates details.sessionId and MultiAgentProjection for kortix_agent and mcp__kortix__kortix_agent', () => {
    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: 'sess-root-hm',
      rootThreadId: 'root-hm',
      harness: 'hermes',
      harnessVersion: '1.0.0',
    })
    const mapper = new HermesEventMapper(sessionLog)
    const user = sessionLog.recordUserPrompt({ text: 'Delegate work' })
    mapper.beginTurn('asst-hm-1', user.message_id, null)

    const p1 = makeChildPayload({ sessionId: 'child-hm-bare', status: 'started', name: 'hm-sub-1', harness: 'hermes' })
    const p2 = makeChildPayload({
      sessionId: 'child-hm-mcp',
      status: 'completed',
      name: 'hm-sub-2',
      harness: 'codex',
    })

    for (const [callId, toolName, rawOutput] of [
      ['hm-tc-bare', 'kortix_agent', JSON.stringify(p1)],
      ['hm-tc-mcp', 'mcp__kortix__kortix_agent', [{ type: 'content', content: { type: 'text', text: JSON.stringify(p2) } }]],
    ] as const) {
      mapper.handleNotification({
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: callId,
            toolName,
            rawInput: { description: 'Hermes child' },
          },
        },
      })
      mapper.handleNotification({
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: callId,
            status: 'completed',
            rawOutput,
          },
        },
      })
    }

    const tcBare = findToolCallBlock(sessionLog, 'asst-hm-1', 'hm-tc-bare')
    const tcMcp = findToolCallBlock(sessionLog, 'asst-hm-1', 'hm-tc-mcp')
    expect(tcBare?.kind).toBe('task')
    expect(tcMcp?.kind).toBe('task')
    expect((tcBare?.result?.details as Record<string, unknown> | undefined)?.sessionId).toBe('child-hm-bare')
    expect((tcMcp?.result?.details as Record<string, unknown> | undefined)?.sessionId).toBe('child-hm-mcp')

    const proj = sessionLog.multiAgentProjection()
    expect(proj.agents.find((a) => a.child_session_id === 'child-hm-bare')?.execution_kind).toBe('cloud_session')
    expect(proj.agents.find((a) => a.child_session_id === 'child-hm-mcp')?.execution_kind).toBe('cloud_session')
    expect(proj.agents.find((a) => a.child_session_id === 'child-hm-mcp')?.liveness).toBe('completed')
  })
})
