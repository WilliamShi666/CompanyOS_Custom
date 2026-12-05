import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CompiledAgentSet } from '@kortix/api-contract/runtime-relay'
import '@/harness/harness'
import { ExternalAskBroker } from '@/harness/shared/external-asks'
import {
  WORKSPACE_CORE_TOOLS,
  HarnessMcpBridge,
  isExternalToolAllowed,
  resolveExternalToolFilter,
} from '@/harness/shared/mcp-bridge'
import { createExternalWorkflowController, type ExternalWorkflowController } from '@/harness/shared/workflow'

const tempDirs: string[] = []
const activeBridges: HarnessMcpBridge[] = []
const activeControllers: ExternalWorkflowController[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createFakeCloudFetch(options: {
  onCreate?: (body: Record<string, unknown>, sessionId: string) => void
  answerForPrompt?: (prompt: string, sessionId: string) => string
} = {}): typeof fetch {
  let seq = 0
  const children = new Map<string, { prompt: string; stopped: boolean }>()

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()
    const path = url.pathname

    if (method === 'POST' && path.endsWith('/sessions')) {
      seq += 1
      const id = `child-wf-${seq}`
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      const prompt = String(body.initial_prompt ?? '')
      children.set(id, { prompt, stopped: false })
      options.onCreate?.(body, id)
      return Response.json({ session_id: id }, { status: 201 })
    }

    const sessionMatch = /\/sessions\/([^/]+)(\/.*)?$/.exec(path)
    if (sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1]!)
      const suffix = sessionMatch[2] ?? ''
      const child = children.get(id)
      if (!child) return Response.json({ error: 'not found' }, { status: 404 })

      if (method === 'POST' && suffix === '/stop') {
        child.stopped = true
        return Response.json({ ok: true })
      }
      if (method === 'GET' && suffix === '') {
        return Response.json({
          session_id: id,
          status: child.stopped ? 'stopped' : 'completed',
          working: { state: 'idle', since: '2026-12-05T20:00:00.000Z', pending_delivery: false },
        })
      }
      if (method === 'GET' && suffix === '/turn') {
        return Response.json({ turns: [], last_ended: { end_reason: child.stopped ? 'aborted' : 'completed' } })
      }
      if (method === 'GET' && suffix === '/log') {
        const answer = options.answerForPrompt?.(child.prompt, id) ?? `answer:${child.prompt.slice(0, 40)}`
        return Response.json({
          session: { schema: 'kortix.session/2', session_id: id },
          thread_id: id,
          threads: [{ thread_id: id, parent_thread_id: null, spawned_by: null, agent: null, title: null, created_at: '2026-12-05T20:00:00.000Z' }],
          messages: [
            {
              schema: 'kortix.session/2',
              v: 1,
              message_id: `u_${id}`,
              thread_id: id,
              seq: 1,
              kind: 'turn',
              role: 'user',
              created_at: '2026-12-05T20:00:00.000Z',
              blocks: [{ id: 'b1', type: 'text', text: child.prompt }],
            },
            {
              schema: 'kortix.session/2',
              v: 1,
              message_id: `a_${id}`,
              thread_id: id,
              seq: 2,
              kind: 'turn',
              role: 'assistant',
              status: child.stopped ? 'aborted' : 'completed',
              created_at: '2026-12-05T20:00:01.000Z',
              blocks: [{ id: 'b2', type: 'text', text: answer }],
            },
          ],
          has_more: false,
        })
      }
    }

    return Response.json({ error: `Unhandled ${method} ${path}` }, { status: 404 })
  }) as typeof fetch
}

afterEach(async () => {
  while (activeControllers.length > 0) {
    activeControllers.pop()!.dispose()
  }
  while (activeBridges.length > 0) {
    await activeBridges.pop()!.stop().catch(() => {})
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('ExternalWorkflowController + kortix_workflow MCP bridge', () => {
  test('executes QuickJS workflow script over HarnessMcpBridge with mocked cloud child and populates listRuns()', async () => {
    const dir = makeTempDir('ext-wf-exec-')
    const asks = new ExternalAskBroker()
    const askCalls: Array<{ parkable?: boolean }> = []
    const origAsk = asks.askQuestions.bind(asks)
    asks.askQuestions = (async (input, relayFn, opts) => {
      askCalls.push(opts ?? {})
      return origAsk(input, relayFn, opts)
    }) as typeof asks.askQuestions

    const createdSessions: Array<Record<string, unknown>> = []
    const fakeFetch = createFakeCloudFetch({
      onCreate: (body) => createdSessions.push(body),
      answerForPrompt: (prompt) => (prompt.includes('schema') || prompt.includes('JSON Schema') ? '{"count":2}' : 'done-text'),
    })

    // maxDepth: 1 forces inline execution on this box so agent() runs directly through cloud fetch.
    const controller = createExternalWorkflowController({
      sessionId: 'sess-root',
      directory: dir,
      stateDir: join(dir, 'workflows'),
      env: { KORTIX_SESSION_ID: 'sess-root' },
      cloudTeam: {
        apiUrl: 'https://api.example.test',
        projectId: 'proj-wf',
        token: 'tok-wf',
        sessionId: 'sess-root',
        depth: 0,
        maxDepth: 1,
        fetchImpl: fakeFetch,
        pollIntervalMs: 5,
      },
      asks,
      relayQuestion: async () => ({ answers: [['Run it']] }),
      pollIntervalMs: 5,
    })
    activeControllers.push(controller)

    expect(controller.listRuns()).toEqual([])

    const bridge = new HarnessMcpBridge({
      sessionId: 'sess-root',
      agentName: 'default',
      directory: dir,
      stateDir: dir,
      hostedTools: [],
      cloudTeam: false,
      workflows: controller,
      env: { KORTIX_SESSION_ID: 'sess-root' },
    })
    activeBridges.push(bridge)
    await bridge.reloadTools()

    expect(bridge.listTools().map((t) => t.name)).toContain('kortix_workflow')

    const script = `
      export const meta = {
        name: 'quick-count',
        description: 'Count items via subagent',
        phases: [{ title: 'Count' }],
        agents: ['Count matching files'],
      };
      phase('Count');
      const res = await agent('Count items and return JSON', {
        label: 'Counter',
        schema: { type: 'object', required: ['count'], properties: { count: { type: 'integer' } } },
      });
      return { total: res.count * args.multiplier };
    `

    const callResult = await bridge.invokeTool('kortix_workflow', {
      script,
      args: { multiplier: 3 },
      max_agents: 1,
    })

    expect(callResult.isError).toBe(false)
    const text = callResult.content[0]!.text
    expect(text).toContain('<workflow_result>')
    expect(text).toContain('"total": 6')
    expect(text).toContain('run_id:')

    // Approval step must pass { parkable: false } to ExternalAskBroker.askQuestions.
    expect(askCalls).toEqual([{ parkable: false }])
    expect(createdSessions).toHaveLength(1)

    // listRuns() reflects the completed run (no longer empty [] stub).
    const runs = controller.listRuns()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      title: 'Count items via subagent',
      name: 'quick-count',
      status: 'done',
      maxAgents: 1,
    })
    expect(runs[0]!.agents).toHaveLength(1)
    expect(runs[0]!.agents[0]).toMatchObject({
      label: 'Counter',
      status: 'done',
      structured: true,
    })
  })

  test('controlRun() pauses, resumes, and stops a live run, and returns 404 only for unknown runId', async () => {
    const dir = makeTempDir('ext-wf-ctrl-')
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let secondStarted = false
    let notifyFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve
    })

    const controller = createExternalWorkflowController({
      sessionId: 'sess-ctrl',
      directory: dir,
      stateDir: join(dir, 'workflows'),
      cloudTeam: false,
      env: { KORTIX_SESSION_ID: 'sess-ctrl', KORTIX_SESSION_CONTEXT: JSON.stringify({ 'kortix.subagent.depth': 1 }) },
      spawnSession: async (input) => {
        if (input.prompt.includes('step-1')) {
          input.onSession?.({ sessionId: 'child-1', model: { providerID: 'kortix', modelID: 'default' } })
          notifyFirstStarted()
          await firstGate
          if (input.signal?.aborted) {
            return { sessionId: 'child-1', status: 'aborted', text: '', model: { providerID: 'kortix', modelID: 'default' } }
          }
          return { sessionId: 'child-1', status: 'completed', text: 'one', model: { providerID: 'kortix', modelID: 'default' } }
        }
        secondStarted = true
        input.onSession?.({ sessionId: 'child-2', model: { providerID: 'kortix', modelID: 'default' } })
        return { sessionId: 'child-2', status: 'completed', text: 'two', model: { providerID: 'kortix', modelID: 'default' } }
      },
    })
    activeControllers.push(controller)

    const unknownCtrl = await controller.controlRun('missing-run-id', { action: 'pause' })
    expect(unknownCtrl).toMatchObject({ ok: false, status: 404 })

    const execPromise = controller.execute({
      script: `
        const a = await agent('step-1');
        const b = await agent('step-2');
        return [a, b];
      `,
    })

    await firstStarted
    const liveRuns = controller.listRuns()
    expect(liveRuns).toHaveLength(1)
    expect(liveRuns[0]!.status).toBe('running')
    const runId = liveRuns[0]!.runId

    // Pause before step-1 finishes: step-2 must stay held until resumed.
    const pausedRes = await controller.controlRun(runId, { action: 'pause' })
    expect(pausedRes).toMatchObject({ ok: true, paused: true })
    expect(controller.listRuns()[0]!.paused).toBe(true)

    releaseFirst()
    await Bun.sleep(40)
    expect(secondStarted).toBe(false)

    const resumedRes = await controller.controlRun(runId, { action: 'resume' })
    expect(resumedRes).toMatchObject({ ok: true, paused: false })

    const execResult = await execPromise
    expect(execResult.isError).toBeUndefined()
    expect(execResult.text).toContain('"one"')
    expect(execResult.text).toContain('"two"')
    expect(secondStarted).toBe(true)

    // Ended run returns 409 (not 404).
    const endedCtrl = await controller.controlRun(runId, { action: 'stop' })
    expect(endedCtrl).toMatchObject({ ok: false, status: 409 })
  })

  test('controlRun() stop aborts a live run and records stopped status', async () => {
    const dir = makeTempDir('ext-wf-stop-')
    let notifyStarted!: () => void
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve
    })

    const controller = createExternalWorkflowController({
      sessionId: 'sess-stop',
      directory: dir,
      stateDir: join(dir, 'workflows'),
      cloudTeam: false,
      env: { KORTIX_SESSION_ID: 'sess-stop', KORTIX_SESSION_CONTEXT: JSON.stringify({ 'kortix.subagent.depth': 1 }) },
      spawnSession: async (input) => {
        input.onSession?.({ sessionId: 'child-long', model: { providerID: 'kortix', modelID: 'default' } })
        notifyStarted()
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted) return resolve()
          input.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return { sessionId: 'child-long', status: 'aborted', text: '', model: { providerID: 'kortix', modelID: 'default' } }
      },
    })
    activeControllers.push(controller)

    const execPromise = controller.execute({
      script: `return await agent('long task');`,
    })
    await started
    const runId = controller.listRuns()[0]!.runId

    const stopRes = await controller.controlRun(runId, { action: 'stop' })
    expect(stopRes).toMatchObject({ ok: true })

    const finished = await execPromise
    expect(finished.text).toContain('stopped')
    expect(controller.listRuns()[0]!.status).toBe('stopped')
  })

  test('kortix_workflow respects allowedTools (workflow: false hides it) and savedCommands() lists checkout + bundled workflows', async () => {
    const dir = makeTempDir('ext-wf-filter-')
    mkdirSync(join(dir, '.git'), { recursive: true })
    mkdirSync(join(dir, 'workflows'), { recursive: true })
    writeFileSync(join(dir, 'workflows', 'audit-api.js'), 'return "ok";\n')

    const compiledConfig: CompiledAgentSet = {
      agent: {
        noWorkflow: { mode: 'primary', tools: { workflow: false } },
        withWorkflow: { mode: 'primary', tools: { workflow: true } },
      },
    }

    const controller = createExternalWorkflowController({
      sessionId: 'sess-filter',
      directory: dir,
      stateDir: join(dir, 'workflows-state'),
      compiledConfig,
      cloudTeam: false,
    })
    activeControllers.push(controller)

    const cmds = await controller.savedCommands()
    expect(cmds).toEqual([
      { name: 'audit-api', description: 'Run the saved workflow audit-api', source: 'workflow' },
      expect.objectContaining({ name: 'deep-research', source: 'workflow' }),
    ])

    const bridge = new HarnessMcpBridge({
      sessionId: 'sess-filter',
      agentName: 'noWorkflow',
      directory: dir,
      stateDir: dir,
      hostedTools: [],
      compiledConfig,
      cloudTeam: false,
      workflows: controller,
    })
    activeBridges.push(bridge)
    await bridge.reloadTools()
    expect(bridge.listTools().map((t) => t.name)).not.toContain('kortix_workflow')

    await bridge.reconfigure({ agentName: 'withWorkflow' })
    expect(bridge.listTools().map((t) => t.name)).toContain('kortix_workflow')

    await bridge.reconfigure({ allowedTools: ['read'] })
    expect(bridge.listTools().map((t) => t.name)).not.toContain('kortix_workflow')
  })

  test('turnStarted tracks turnOrigin, turnPrompt, turnIsFirstPrompt, and WORKSPACE_CORE_TOOLS enables agent({ tools: ["bash", "read"] })', async () => {
    const dir = makeTempDir('ext-wf-origin-')
    const compiled: CompiledAgentSet = {
      default_agent: 'coder',
      agent: {
        coder: {
          mode: 'primary',
          tools: { '*': false, bash: true, read: true, kortix_workflow: true },
        },
      },
    }

    const controller = createExternalWorkflowController({
      sessionId: 'sess-wf-origin',
      directory: dir,
      stateDir: join(dir, 'workflows'),
      cloudTeam: false,
      env: { KORTIX_SESSION_ID: 'sess-wf-origin', KORTIX_SESSION_CONTEXT: JSON.stringify({ 'kortix.subagent.depth': 1 }) },
      getToolNames: () => {
        const filter = resolveExternalToolFilter(compiled, 'coder')
        const workspaceTools = WORKSPACE_CORE_TOOLS.filter((name) => isExternalToolAllowed(name, filter))
        return [...new Set([...workspaceTools, 'kortix_workflow'])]
      },
      spawnSession: async (input) => {
        input.onSession?.({ sessionId: 'child-tools-1', model: { providerID: 'kortix', modelID: 'default' } })
        return {
          sessionId: 'child-tools-1',
          status: 'completed',
          text: `tools=${(input.tools ?? []).join(',')}`,
          model: { providerID: 'kortix', modelID: 'default' },
        }
      },
    })
    activeControllers.push(controller)

    // 1. Non-human origins (peer / trigger / notice) refuse workflow execution.
    for (const nonHumanPrompt of [
      '[message from reviewer · session 1234abcd · #m_1]\n\nCheck this',
      '[REMINDER reminder.0123456789ab — daily]\nCheck logs',
      'A background subagent you started has finished. This message is from the platform, not from the user.',
    ]) {
      controller.turnStarted(nonHumanPrompt)
      const refused = await controller.execute({ script: `return await agent('blocked');` })
      expect(refused.isError).toBe(true)
      expect(refused.text).toContain("A workflow starts")
    }

    // 2. Human turn updates turnOrigin='human', turnPrompt=prompt, and passes checkChildTools(['bash', 'read']).
    // Reset controller so we also verify first-turn vs subsequent-turn tracking.
    const firstTurnDir = makeTempDir('ext-wf-first-')
    const firstController = createExternalWorkflowController({
      sessionId: 'sess-wf-first',
      directory: firstTurnDir,
      stateDir: join(firstTurnDir, 'workflows'),
      cloudTeam: false,
      env: { KORTIX_SESSION_ID: 'sess-wf-first', KORTIX_SESSION_CONTEXT: JSON.stringify({ 'kortix.subagent.depth': 1 }) },
      getToolNames: () => {
        const filter = resolveExternalToolFilter(compiled, 'coder')
        const workspaceTools = WORKSPACE_CORE_TOOLS.filter((name) => isExternalToolAllowed(name, filter))
        return [...new Set([...workspaceTools, 'kortix_workflow'])]
      },
      spawnSession: async (input) => {
        input.onSession?.({ sessionId: 'child-first-1', model: { providerID: 'kortix', modelID: 'default' } })
        return {
          sessionId: 'child-first-1',
          status: 'completed',
          text: `tools=${(input.tools ?? []).join(',')}`,
          model: { providerID: 'kortix', modelID: 'default' },
        }
      },
    })
    activeControllers.push(firstController)

    const handoffPayload = JSON.stringify({
      run_id: 'run-first-1',
      mode: 'start',
      title: 'Runner first turn test',
      script: 'return await agent("run child", { tools: ["bash", "read"] });',
    })
    const { createHash } = await import('node:crypto')
    const digest = createHash('sha256').update(handoffPayload).digest('hex')
    const runnerEnv: NodeJS.ProcessEnv = {
      KORTIX_SESSION_ID: 'sess-runner-first',
      KORTIX_SESSION_CONTEXT: JSON.stringify({
        'kortix.subagent.depth': 1,
        'kortix.workflow.run_id': 'run-first-1',
        'kortix.workflow.handoff_sha256': digest,
      }),
    }
    const runnerCtrl = createExternalWorkflowController({
      sessionId: 'sess-runner-first',
      directory: firstTurnDir,
      stateDir: join(firstTurnDir, 'runner-workflows'),
      cloudTeam: false,
      env: runnerEnv,
      getToolNames: () => {
        const filter = resolveExternalToolFilter(compiled, 'coder')
        const workspaceTools = WORKSPACE_CORE_TOOLS.filter((name) => isExternalToolAllowed(name, filter))
        return [...new Set([...workspaceTools, 'kortix_workflow'])]
      },
      spawnSession: async (input) => {
        input.onSession?.({ sessionId: 'child-runner-1', model: { providerID: 'kortix', modelID: 'default' } })
        return {
          sessionId: 'child-runner-1',
          status: 'completed',
          text: `tools=${(input.tools ?? []).join(',')}`,
          model: { providerID: 'kortix', modelID: 'default' },
        }
      },
    })
    activeControllers.push(runnerCtrl)

    const firstPrompt = `<workflow_handoff chars="${handoffPayload.length}">\n${handoffPayload}\n</workflow_handoff>\nRun this workflow.`
    runnerCtrl.turnStarted(firstPrompt)
    const firstExec = await runnerCtrl.execute({ script: '' }, undefined, { turnMessageId: 'm-first-1' })
    expect(firstExec.isError).toBeUndefined()
    expect(firstExec.text).toContain('tools=bash,read')

    // Second turn on the same runner must see turnIsFirstPrompt() === false.
    runnerCtrl.turnStarted(firstPrompt)
    const secondExec = await runnerCtrl.execute({ script: '' }, undefined, { turnMessageId: 'm-second-1' })
    expect(secondExec.isError).toBe(true)
    expect(secondExec.text).toContain('already ran')

    // Also verify non-runner firstController with WORKSPACE_CORE_TOOLS allows ['bash', 'read'] and rejects ungranted ['write'].
    firstController.turnStarted('Inspect codebase')
    const okRes = await firstController.execute({
      script: `return await agent('inspect', { tools: ['bash', 'read'] });`,
    })
    expect(okRes.isError).toBeUndefined()
    expect(okRes.text).toContain('tools=bash,read')

    const deniedToolRes = await firstController.execute({
      script: `return await agent('mutate', { tools: ['write'] });`,
    })
    expect(deniedToolRes.isError).toBe(true)
    expect(deniedToolRes.text).toContain('"write"')
  })
})
