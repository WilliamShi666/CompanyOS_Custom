import { describe, expect, test } from 'bun:test'
import {
  createCloudTeamBridgeTools,
  subagentIsolationInstruction,
} from '@/harness/shared/cloud-team-bridge'

describe('ADR-9 cloud-team-bridge', () => {
  test('subagentIsolationInstruction emits distinct mode guidance', () => {
    expect(subagentIsolationInstruction('separate')).toContain('isolated cloud sandbox')
    expect(subagentIsolationInstruction('same')).toContain('native in-sandbox subagent')
    expect(subagentIsolationInstruction('auto')).toContain('kortix_agent')
  })

  test('spawns separate-sandbox cloud child sessions with team=true and custom harness', async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = []
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, method, headers: new Headers(init?.headers), body })

      if (method === 'GET' && url.includes('/sessions?parent=')) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      if (method === 'POST' && url.endsWith('/sessions')) {
        return new Response(JSON.stringify({ session_id: 'child-sess-100' }), { status: 201 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch

    const tools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-parent',
      sessionId: 'lead-sess-1',
      currentHarness: 'claude-code',
      parentModel: 'anthropic/claude-opus-4-5',
      fetchImpl: fakeFetch,
    })

    const agentTool = tools.find((t) => t.name === 'kortix_agent')!
    const result = await agentTool.execute(
      {
        description: 'Inspect API contract',
        prompt: 'Audit schema changes',
        name: 'auditor',
        team: true,
        harness: 'codex',
        session: 'separate',
      },
      { idempotencyKey: 'idem-abc-123' },
    )

    expect(result.ok).toBe(true)
    expect(result.card.subtitle).toBe('Codex (child-se)')
    expect((result.data as { session_id: string }).session_id).toBe('child-sess-100')
    expect((result.data as { harness: string }).harness).toBe('codex')
    expect((result.data as { harness_name: string }).harness_name).toBe('Codex')
    expect((result.data as { summary: string }).summary).toContain('Codex')

    const createCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/sessions'))!
    expect(createCall.headers.get('idempotency-key')).toBe('idem-abc-123')
    const reqBody = createCall.body as Record<string, any>
    expect(reqBody.harness).toBe('codex')
    expect(reqBody.metadata.agent_handle).toBe('auditor')
    expect(reqBody.metadata.team_lead).toBe('lead-sess-1')
    expect(reqBody.metadata.notify_parent).toBe(true)
    expect(reqBody.runtime_context['kortix.subagent.depth']).toBe(1)
    expect(reqBody.runtime_context['kortix.team.lead']).toBe('lead-sess-1')
    expect(reqBody.runtime_context['kortix.parent_model']).toBe('anthropic/claude-opus-4-5')
  })

  test('uses idempotencyKey as client_message_id when resuming a child session', async () => {
    const promptBodies: Array<Record<string, unknown>> = []
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      if (method === 'GET' && url.endsWith('/sessions/child-resume-1')) {
        return new Response(
          JSON.stringify({
            session_id: 'child-resume-1',
            parent_session_id: 'lead-1',
            metadata: { notify_parent: true },
            working: { state: 'idle', since: '2026-11-29T00:00:00Z' },
          }),
          { status: 200 },
        )
      }
      if (method === 'POST' && url.endsWith('/sessions/child-resume-1/prompts')) {
        promptBodies.push(body as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true }), { status: 202 })
      }
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch

    const tools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-parent',
      sessionId: 'lead-1',
      fetchImpl: fakeFetch,
    })

    const res = await tools.find((t) => t.name === 'kortix_agent')!.execute(
      {
        task_id: 'child-resume-1',
        prompt: 'Continue task',
        run_in_background: true,
      },
      { idempotencyKey: 'idem-resume-key-42' },
    )
    expect(res.ok).toBe(true)
    expect(promptBodies).toHaveLength(1)
    expect(promptBodies[0]?.client_message_id).toBe('idem-resume-key-42')
  })

  test('respects subagentIsolation="separate" refusal on session="same" and allows "same" when auto', async () => {
    const strictTools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-parent',
      sessionId: 'lead-1',
      subagentIsolation: 'separate',
    })
    const denied = await strictTools.find((t) => t.name === 'kortix_agent')!.execute({
      description: 'Local read',
      prompt: 'Check files',
      session: 'same',
    })
    expect(denied.ok).toBe(false)
    expect(denied.error?.kind).toBe('denied')

    const autoTools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-parent',
      sessionId: 'lead-1',
      subagentIsolation: 'auto',
    })
    const allowedHint = await autoTools.find((t) => t.name === 'kortix_agent')!.execute({
      description: 'Local read',
      prompt: 'Check files',
      session: 'same',
    })
    expect(allowedHint.ok).toBe(true)
    expect(allowedHint.action).toBe('same_hint')
  })

  test('supports peer messaging, reachable agent listing, task DAG ops, and stopping child by name', async () => {
    const requests: Array<{ method: string; url: string; body?: unknown }> = []
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      requests.push({ method, url, body })

      if (url.includes('/reachable')) {
        return new Response(
          JSON.stringify({
            agents: [
              {
                session_id: 'lead-1',
                short_id: 'lead-1',
                handle: 'lead',
                title: 'Lead',
                relation: 'self',
                state: 'working',
                can_receive: true,
              },
              {
                session_id: 'child-2',
                short_id: 'child-2',
                handle: 'reviewer',
                title: 'Reviewer',
                relation: 'teammate',
                state: 'working',
                can_receive: true,
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.includes('/peer-messages')) {
        return new Response(
          JSON.stringify({
            status: 'delivered',
            to: { session_id: 'child-2', short_id: 'child-2', handle: 'reviewer', title: 'Reviewer', relation: 'teammate', state: 'working', can_receive: true },
            message: { id: 'pm-1', to_handle: 'reviewer', type: 'message' },
          }),
          { status: 201 },
        )
      }
      if (method === 'POST' && url.endsWith('/tasks')) {
        return new Response(
          JSON.stringify({
            seq: 1,
            subject: 'Verify schema',
            description: 'Run tests',
            status: 'pending',
            owner_handle: null,
            owner_session_id: null,
            blocked_by: [],
            blocked: false,
            created_at: '2026-11-29T00:00:00Z',
            updated_at: '2026-11-29T00:00:00Z',
          }),
          { status: 201 },
        )
      }
      if (method === 'GET' && url.endsWith('/tasks')) {
        return new Response(
          JSON.stringify({
            tasks: [
              {
                seq: 1,
                subject: 'Verify schema',
                description: 'Run tests',
                status: 'pending',
                owner_handle: null,
                owner_session_id: null,
                blocked_by: [],
                blocked: false,
                created_at: '2026-11-29T00:00:00Z',
                updated_at: '2026-11-29T00:00:00Z',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (method === 'PATCH' && url.endsWith('/tasks/1')) {
        return new Response(
          JSON.stringify({
            seq: 1,
            subject: 'Verify schema',
            description: 'Run tests',
            status: 'in_progress',
            owner_handle: 'reviewer',
            owner_session_id: 'child-2',
            blocked_by: [],
            blocked: false,
            created_at: '2026-11-29T00:00:00Z',
            updated_at: '2026-11-29T00:01:00Z',
          }),
          { status: 200 },
        )
      }
      if (url.includes('/sessions?parent=')) {
        return new Response(JSON.stringify([{ session_id: 'child-2', metadata: { agent_handle: 'reviewer' } }]), { status: 200 })
      }
      if (method === 'POST' && url.endsWith('/sessions/child-2/stop')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch

    const tools = Object.fromEntries(
      createCloudTeamBridgeTools({
        apiUrl: 'https://api.example.test',
        projectId: 'proj-1',
        token: 'tok-parent',
        sessionId: 'lead-1',
        fetchImpl: fakeFetch,
      }).map((t) => [t.name, t]),
    )

    const listed = await tools.kortix_list_agents!.execute({ scope: 'mine' })
    expect(listed.ok).toBe(true)
    expect((listed.data as { agents: unknown[] }).agents).toHaveLength(2)

    const sent = await tools.kortix_send_message!.execute({ to: 'reviewer', message: 'Check schema migration' })
    expect(sent.ok).toBe(true)

    const createdTask = await tools.kortix_task_create!.execute({ subject: 'Verify schema', description: 'Run tests' })
    expect(createdTask.ok).toBe(true)

    const gotTask = await tools.kortix_task_get!.execute({ seq: 1 })
    expect(gotTask.ok).toBe(true)

    const claimedTask = await tools.kortix_task_update!.execute({ seq: 1, claim: true })
    expect(claimedTask.ok).toBe(true)
    expect((claimedTask.data as { owner_handle: string }).owner_handle).toBe('reviewer')

    const stopped = await tools.kortix_task_stop!.execute({ name: 'reviewer' })
    expect(stopped.ok).toBe(true)
    expect(requests.some((r) => r.method === 'POST' && r.url.endsWith('/sessions/child-2/stop'))).toBe(true)
  })

  test('kortix_task_update exposes failed status and forwards status=failed and summary in PATCH body', async () => {
    const patchCalls: Array<{ url: string; body: unknown }> = []
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      if (method === 'PATCH' && url.endsWith('/tasks/2')) {
        patchCalls.push({ url, body })
        return new Response(
          JSON.stringify({
            seq: 2,
            subject: 'Run migration lint',
            description: 'Validate SQL migrations',
            status: 'failed',
            summary: 'Migration lint failed',
            owner_handle: 'reviewer',
            owner_session_id: 'child-2',
            blocked_by: [],
            blocked: false,
            created_at: '2026-11-29T00:00:00Z',
            updated_at: '2026-11-29T00:02:00Z',
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch

    const tools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-parent',
      sessionId: 'lead-1',
      fetchImpl: fakeFetch,
    })

    const updateTool = tools.find((t) => t.name === 'kortix_task_update')!
    const props = updateTool.parameters.properties as Record<string, { enum?: string[]; type?: unknown }>
    expect(props.status?.enum).toEqual(['pending', 'in_progress', 'completed', 'failed'])
    expect(props.summary?.type).toBe('string')

    const res = await updateTool.execute({
      seq: 2,
      status: 'failed',
      summary: 'Migration lint failed',
    })

    expect(res.ok).toBe(true)
    expect(res.action).toBe('failed')
    expect(patchCalls).toHaveLength(1)
    expect(patchCalls[0]?.body).toEqual({
      status: 'failed',
      summary: 'Migration lint failed',
    })
  })

  test('includes harness_name, card.subtitle, and summary on spawn (background/foreground) and resume', async () => {
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.includes('/sessions?parent=')) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      if (method === 'POST' && url.endsWith('/sessions')) {
        return new Response(JSON.stringify({ session_id: 'child-ds-1', harness: 'deepseek-harness' }), { status: 201 })
      }
      if (method === 'GET' && url.endsWith('/sessions/child-ds-1')) {
        return new Response(
          JSON.stringify({
            session_id: 'child-ds-1',
            name: 'worker',
            parent_session_id: 'lead-1',
            harness: 'deepseek-harness',
            status: 'completed',
            metadata: { notify_parent: true },
            working: { state: 'idle', since: '2026-11-29T00:00:00Z' },
          }),
          { status: 200 },
        )
      }
      if (method === 'POST' && url.endsWith('/sessions/child-ds-1/prompts')) {
        return new Response(JSON.stringify({ ok: true }), { status: 202 })
      }
      if (method === 'GET' && url.endsWith('/sessions/child-ds-1/log?limit=20')) {
        return new Response(
          JSON.stringify({
            session: { session_id: 'child-ds-1', title: 'worker', created_at: '2026-11-29T00:00:00Z' },
            generation: 1,
            threads: [],
            thread_id: 't1',
            messages: [
              {
                message_id: 'm1',
                thread_id: 't1',
                seq: 1,
                role: 'assistant',
                kind: 'turn',
                status: 'complete',
                in_context: true,
                model: null,
                usage: null,
                finish: 'stop',
                error: null,
                created_at: '2026-11-29T00:00:00Z',
                completed_at: '2026-11-29T00:00:01Z',
                producer: { harness: 'deepseek-harness', harness_version: '1', adapter_version: '1' },
                blocks: [{ type: 'text', id: 'b1', text: 'Done on DeepSeek.' }],
              },
            ],
            has_more: false,
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch

    const tools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-parent',
      sessionId: 'lead-1',
      fetchImpl: fakeFetch,
      pollIntervalMs: 1,
    })
    const agentTool = tools.find((t) => t.name === 'kortix_agent')!

    const bgSpawn = await agentTool.execute({
      description: 'Check repo',
      prompt: 'Check repo',
      subagent_type: 'worker',
      harness: 'deepseek-harness',
      run_in_background: true,
    })
    expect(bgSpawn.ok).toBe(true)
    expect(bgSpawn.card.subtitle).toBe('DeepSeek Harness (child-ds)')
    expect(bgSpawn.data).toMatchObject({
      harness: 'deepseek-harness',
      harness_name: 'DeepSeek Harness',
    })
    expect((bgSpawn.data as { summary: string }).summary).toContain('DeepSeek Harness')

    const fgSpawn = await agentTool.execute({
      description: 'Check repo fg',
      prompt: 'Check repo fg',
      subagent_type: 'worker',
      harness: 'deepseek-harness',
      run_in_background: false,
    })
    expect(fgSpawn.ok).toBe(true)
    expect(fgSpawn.card.subtitle).toBe('DeepSeek Harness (child-ds)')
    expect(fgSpawn.data).toMatchObject({
      harness: 'deepseek-harness',
      harness_name: 'DeepSeek Harness',
    })
    expect((fgSpawn.data as { summary: string }).summary).toContain('DeepSeek Harness')

    const bgResume = await agentTool.execute({
      task_id: 'child-ds-1',
      prompt: 'Continue',
      run_in_background: true,
    })
    expect(bgResume.ok).toBe(true)
    expect(bgResume.card.subtitle).toBe('DeepSeek Harness (child-ds)')
    expect(bgResume.data).toMatchObject({
      harness: 'deepseek-harness',
      harness_name: 'DeepSeek Harness',
    })
    expect((bgResume.data as { summary: string }).summary).toContain('DeepSeek Harness')
  })
})
