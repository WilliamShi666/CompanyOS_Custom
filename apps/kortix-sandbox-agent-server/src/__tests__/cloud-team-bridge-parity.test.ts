import { describe, expect, test } from 'bun:test'
import {
  AGENT_INSTRUCTIONS_CONTEXT_KEY,
  createCloudTeamBridgeTools,
  MAX_INLINE_INSTRUCTIONS_CHARS,
  PARENT_MODEL_CONTEXT_KEY,
  SUBAGENT_TOOLS_KEY,
} from '@/harness/shared/cloud-team-bridge'

function makeRecordingFetch(responder?: (url: string, method: string, body: unknown) => Response | Promise<Response>) {
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> | undefined }> = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    calls.push({ url, method, body })
    if (responder) return responder(url, method, body)
    if (method === 'GET' && url.includes('/sessions?parent=')) {
      return new Response(JSON.stringify([]), { status: 200 })
    }
    if (method === 'POST' && url.endsWith('/sessions')) {
      return new Response(JSON.stringify({ session_id: 'child-1' }), { status: 201 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

describe('cloud-team-bridge My Kortix & inline colleague parity', () => {
  test('coordinator rejects bare call with guidance instead of triggering META_AGENT_RECURSION', async () => {
    const { calls, fetchImpl } = makeRecordingFetch()
    const tools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-coord',
      sessionId: 'coord-sess-1',
      parentAgent: 'mykortix',
      coordinator: true,
      anyProjectAgent: true,
      fetchImpl,
    })

    const agentTool = tools.find((t) => t.name === 'kortix_agent')!
    const result = await agentTool.execute({
      description: 'Investigate workspace',
      prompt: 'Check the billing service',
    })

    expect(result.ok).toBe(false)
    expect(result.error?.kind).toBe('invalid')
    expect(result.error?.message).toContain('subagent_type')
    expect(result.error?.message).toContain('agent')
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/sessions'))).toBe(false)
  })

  test('rejects passing both subagent_type and inline agent', async () => {
    const { calls, fetchImpl } = makeRecordingFetch()
    const tools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-coord',
      sessionId: 'coord-sess-1',
      coordinator: true,
      anyProjectAgent: true,
      fetchImpl,
    })

    const agentTool = tools.find((t) => t.name === 'kortix_agent')!
    const result = await agentTool.execute({
      description: 'Run task',
      prompt: 'Do work',
      subagent_type: 'researcher',
      agent: { instructions: 'Custom instructions' },
    })

    expect(result.ok).toBe(false)
    expect(result.error?.kind).toBe('invalid')
    expect(result.card.title).toContain('not both')
    expect(calls).toHaveLength(0)
  })

  test('inline agent sends instructions, colleague_access, mykortix agent_name, and validates length + tool intersection', async () => {
    const { calls, fetchImpl } = makeRecordingFetch()
    const tools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-coord',
      sessionId: 'coord-sess-1',
      parentAgent: 'mykortix',
      coordinator: true,
      anyProjectAgent: true,
      getAllowedTools: () => ['web_search', 'scrape_webpage', 'kortix_agent'],
      fetchImpl,
    })

    const agentTool = tools.find((t) => t.name === 'kortix_agent')!

    const tooLong = await agentTool.execute({
      description: 'Too long',
      prompt: 'Go',
      agent: { instructions: 'x'.repeat(MAX_INLINE_INSTRUCTIONS_CHARS + 1) },
    })
    expect(tooLong.ok).toBe(false)
    expect(tooLong.error?.kind).toBe('invalid')

    const deniedTools = await agentTool.execute({
      description: 'Denied tool',
      prompt: 'Go',
      agent: { instructions: 'Read files', tools: ['web_search', 'bash'] },
    })
    expect(deniedTools.ok).toBe(false)
    expect(deniedTools.error?.kind).toBe('denied')
    expect(deniedTools.error?.message).toContain('bash')

    const okRes = await agentTool.execute({
      description: 'Slack triager',
      prompt: 'Summarize unread mentions',
      agent: {
        instructions: 'You summarize Slack mentions concisely.',
        model: 'anthropic/claude-sonnet-4-5',
        tools: ['web_search', 'scrape_webpage'],
        connectors: ['slack'],
        secrets: ['SLACK_BOT_TOKEN'],
      },
    })

    expect(okRes.ok).toBe(true)
    const createCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/sessions'))!
    expect(createCall).toBeDefined()
    expect(createCall.body?.agent_name).toBe('mykortix')
    expect(createCall.body?.model).toBe('anthropic/claude-sonnet-4-5')
    expect(createCall.body?.colleague_access).toEqual({
      connectors: ['slack'],
      secrets: ['SLACK_BOT_TOKEN'],
    })
    const rc = createCall.body?.runtime_context as Record<string, unknown>
    expect(rc[AGENT_INSTRUCTIONS_CONTEXT_KEY]).toBe('You summarize Slack mentions concisely.')
    expect(rc[SUBAGENT_TOOLS_KEY]).toBe('web_search,scrape_webpage')
    expect(rc[PARENT_MODEL_CONTEXT_KEY]).toBeUndefined()
  })

  test('non-coordinator rejects connectors or secrets on inline agent', async () => {
    const { calls, fetchImpl } = makeRecordingFetch()
    const tools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-worker',
      sessionId: 'worker-sess-1',
      parentAgent: 'coder',
      coordinator: false,
      anyProjectAgent: false,
      fetchImpl,
    })

    const res = await tools.find((t) => t.name === 'kortix_agent')!.execute({
      description: 'Inline with secret',
      prompt: 'Fetch data',
      agent: {
        instructions: 'Fetch private data',
        connectors: ['github'],
      },
    })

    expect(res.ok).toBe(false)
    expect(res.error?.kind).toBe('denied')
    expect(calls).toHaveLength(0)
  })

  test('409 COLLEAGUE_ACCESS_APPROVAL_REQUIRED returns non-error awaiting_approval with task_awaiting_approval tag', async () => {
    const { fetchImpl } = makeRecordingFetch((url, method) => {
      if (method === 'GET' && url.includes('/sessions?parent=')) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          code: 'COLLEAGUE_ACCESS_APPROVAL_REQUIRED',
          error: 'Approve Slack access for colleague.',
          ask_id: 'access:ask-789',
          connectors: ['slack'],
          secrets: ['API_KEY'],
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      )
    })

    const tools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-coord',
      sessionId: 'coord-sess-1',
      coordinator: true,
      anyProjectAgent: true,
      fetchImpl,
    })

    const res = await tools.find((t) => t.name === 'kortix_agent')!.execute({
      description: 'Needs Slack',
      prompt: 'Check Slack',
      agent: {
        instructions: 'Check Slack channel',
        connectors: ['slack'],
        secrets: ['API_KEY'],
      },
    })

    expect(res.ok).toBe(true)
    expect(res.action).toBe('awaiting_approval')
    const data = res.data as Record<string, unknown>
    expect(data.status).toBe('awaiting_approval')
    expect(data.ask_id).toBe('access:ask-789')
    expect(data.connectors).toEqual(['slack'])
    expect(data.secrets).toEqual(['API_KEY'])
    expect(String(data.text)).toContain('<task_awaiting_approval ask_id="access:ask-789">')
    expect(String(data.text)).toContain('Approve Slack access for colleague.')
    expect(String(data.text)).toContain('</task_awaiting_approval>')
  })

  test('live getParentModel propagates mid-session model changes into runtime_context', async () => {
    let activeModel = 'openai/gpt-5'
    const { calls, fetchImpl } = makeRecordingFetch()
    const tools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-parent',
      sessionId: 'sess-parent',
      parentAgent: 'coder',
      getParentModel: () => activeModel,
      fetchImpl,
    })

    const agentTool = tools.find((t) => t.name === 'kortix_agent')!
    await agentTool.execute({
      description: 'First child',
      prompt: 'Do first task',
      subagent_type: 'reviewer',
    })
    activeModel = 'anthropic/claude-opus-4-5'
    await agentTool.execute({
      description: 'Second child',
      prompt: 'Do second task',
      subagent_type: 'reviewer',
    })

    const postCalls = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/sessions'))
    expect(postCalls).toHaveLength(2)
    expect((postCalls[0]!.body?.runtime_context as Record<string, unknown>)[PARENT_MODEL_CONTEXT_KEY]).toBe('openai/gpt-5')
    expect((postCalls[1]!.body?.runtime_context as Record<string, unknown>)[PARENT_MODEL_CONTEXT_KEY]).toBe(
      'anthropic/claude-opus-4-5',
    )
  })

  test('omits harness when params.harness is absent, includes it when explicit, and never sends agent_name="default"', async () => {
    let currentAgent = 'default'
    const { calls, fetchImpl } = makeRecordingFetch()
    const tools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-parent',
      sessionId: 'sess-parent',
      parentAgent: 'default',
      currentHarness: 'claude-code',
      getAgentName: () => currentAgent,
      fetchImpl,
    })

    const agentTool = tools.find((t) => t.name === 'kortix_agent')!
    await agentTool.execute({
      description: 'Implicit harness child',
      prompt: 'Run default',
    })

    currentAgent = 'worker'
    await agentTool.execute({
      description: 'Explicit harness child',
      prompt: 'Run codex',
      harness: 'codex',
    })

    const postCalls = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/sessions'))
    expect(postCalls).toHaveLength(2)
    expect('harness' in (postCalls[0]!.body ?? {})).toBe(false)
    expect('agent_name' in (postCalls[0]!.body ?? {})).toBe(false)

    expect(postCalls[1]!.body?.harness).toBe('codex')
    expect(postCalls[1]!.body?.agent_name).toBe('worker')
  })
})
