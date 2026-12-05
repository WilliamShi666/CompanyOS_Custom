import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, resolveHarness } from '@/harness/harness'
import { requirePiConfig } from '@/harness/pi/config'
import { createPiHarnessService, piDefinition, piMinimalDefinition } from '@/harness/pi/service'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function startFakeOpenAiGateway(opts?: { callTool?: { name: string; args: Record<string, unknown> } }) {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'chatcmpl-min', object: 'chat.completion.chunk', created: 0, model: 'test-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (req.method === 'GET' && url.pathname.endsWith('/models') && url.searchParams.get('scope') === 'picker') {
        return Response.json({ models: { 'test-model': { name: 'Test Model', limit: { context: 128_000, output: 4_096 } } } })
      }
      if (req.method === 'POST' && url.pathname.endsWith('/chat/completions')) {
        const reqBody = (await req.json().catch(() => ({}))) as { messages?: Array<{ role?: string }> }
        const hasToolResult = Array.isArray(reqBody.messages) && reqBody.messages.some((m) => m.role === 'tool')
        if (opts?.callTool && !hasToolResult) {
          const body = [
            chunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_min_1',
                  type: 'function',
                  function: { name: opts.callTool.name, arguments: JSON.stringify(opts.callTool.args) },
                },
              ],
            }),
            chunk({}, 'tool_calls'),
            'data: [DONE]\n\n',
          ].join('')
          return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
        }
        const body = [
          chunk({ role: 'assistant', content: 'minimal ok' }),
          chunk({}, 'stop'),
          'data: [DONE]\n\n',
        ].join('')
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response('not found', { status: 404 })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) }
}

describe('PI (pi) vs PI Minimal (pi-minimal) profile split', () => {
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) {
      await fn()
    }
    resetKortixEventBusForTests()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('resolveHarness resolves pi and pi-minimal distinctly', () => {
    const fullDef = resolveHarness(undefined, 'pi')
    const minDef = resolveHarness(undefined, 'pi-minimal')
    expect(fullDef).toBe(piDefinition)
    expect(minDef).toBe(piMinimalDefinition)
    expect(fullDef.id).toBe('pi')
    expect(minDef.id).toBe('pi-minimal')

    const cfg = loadConfig({ KORTIX_HARNESS: 'pi-minimal', KORTIX_PROJECT_AUTO_CLONE: '0' })
    expect(cfg.harness).toBe('pi-minimal')
    expect(requirePiConfig(cfg).piProfile).toBe('minimal')
    expect(resolveHarness(cfg).id).toBe('pi-minimal')
  })

  test('pi-minimal skips all 13 custom extensions and project packages while keeping native workspace tools and core turn loop', async () => {
    const gateway = startFakeOpenAiGateway()
    cleanups.push(() => gateway.stop())

    const workspace = makeTempDir('kortix-pi-min-ws-')
    const stateDir = makeTempDir('kortix-pi-min-state-')
    const agentDir = makeTempDir('kortix-pi-min-agent-')
    const packagesDir = makeTempDir('kortix-pi-min-pkgs-')

    const env: NodeJS.ProcessEnv = {
      KORTIX_HARNESS: 'pi-minimal',
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_PI_STATE_DIR: stateDir,
      KORTIX_PI_AGENT_DIR: agentDir,
      KORTIX_PI_PACKAGES_DIR: packagesDir,
      KORTIX_PI_PACKAGES: JSON.stringify(['npm:fake-heavy-pkg@1.0.0']),
      KORTIX_LLM_BASE_URL: gateway.url,
      KORTIX_TOKEN: 'test-token',
      KORTIX_MODEL: 'kortix/test-model',
      KORTIX_SESSION_ID: 'ses_minimal_test',
    }

    const cfg = loadConfig(env)
    const turnBegins: string[] = []
    const turnEnds: string[] = []
    const service = createPiHarnessService(requirePiConfig(cfg), undefined, {
      profile: 'minimal',
      sessionId: 'ses_minimal_test',
      env,
      hooks: {
        onTurnBegin: ({ messageId }) => turnBegins.push(messageId),
        onTurnEnd: ({ messageId }) => turnEnds.push(messageId),
      },
    })
    cleanups.push(() => service.lifecycle.stop())

    expect(service.id).toBe('pi-minimal')
    expect(service.profile).toBe('minimal')

    await service.lifecycle.start()
    const rt = service.runtime()!
    expect(rt).not.toBeNull()
    expect(rt.profile).toBe('minimal')

    // All 13 custom extensions & project packages must be skipped.
    const extStatus = rt.extensionStatus()
    expect(extStatus.loaded).toEqual([])
    expect(extStatus.failed).toEqual([])

    // Only native workspace tools (+ question) are registered — no subagent, workflow, codemode, or hosted extensions.
    const tools = rt.toolNames()
    expect(tools).toEqual(expect.arrayContaining(['bash', 'read', 'write', 'edit', 'glob', 'grep', 'question']))
    for (const excluded of [
      'agent',
      'task',
      'workflow',
      'codemode',
      'send_message',
      'web_search',
      'show',
      'kortix_session_search',
      'kortix_session_read',
    ]) {
      expect(tools).not.toContain(excluded)
    }

    // Capabilities & health reflect pi-minimal without subagents or context_record.
    const caps = await service.diagnostics.capabilities()
    expect(caps).toContain('session.compact')
    expect(caps).toContain('session.steer')
    expect(caps).toContain('session.log.v2')
    expect(caps).not.toContain('session.subagents')
    expect(caps).not.toContain('session.context_record')

    const health = await service.diagnostics.health(
      { cfg, bootTime: 0, bootState: { timeline: [] }, staticWebPort: null, resources: () => null },
      {},
    )
    expect(health.harness.id).toBe('pi-minimal')

    // /kortix/runtime/state identity reflects pi-minimal rather than hardcoded pi.
    const state = rt.stateDoc() as { identity: { harness: string } }
    expect(state.identity.harness).toBe('pi-minimal')
    const queriedState = await service.queries.bind({ cfg }).readState()
    expect((queriedState.doc as { identity: { harness: string } }).identity.harness).toBe('pi-minimal')

    // Real prompt turn completes through the core loop and invokes turn hooks.
    const admitted = rt.admit({ text: 'hello minimal', files: [] })
    const outcome = await admitted.done
    expect(outcome).toBe('completed')
    expect(turnBegins).toEqual([admitted.messageId])
    expect(turnEnds).toEqual([admitted.messageId])
  })

  test('pi (PI) loads full custom extensions unlike pi-minimal', async () => {
    const gateway = startFakeOpenAiGateway()
    cleanups.push(() => gateway.stop())

    const workspace = makeTempDir('kortix-pi-full-ws-')
    const stateDir = makeTempDir('kortix-pi-full-state-')
    const agentDir = makeTempDir('kortix-pi-full-agent-')
    const packagesDir = makeTempDir('kortix-pi-full-pkgs-')

    const env: NodeJS.ProcessEnv = {
      KORTIX_HARNESS: 'pi',
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_PI_STATE_DIR: stateDir,
      KORTIX_PI_AGENT_DIR: agentDir,
      KORTIX_PI_PACKAGES_DIR: packagesDir,
      KORTIX_LLM_BASE_URL: gateway.url,
      KORTIX_TOKEN: 'test-token',
      KORTIX_MODEL: 'kortix/test-model',
      KORTIX_SESSION_ID: 'ses_full_test',
    }

    const cfg = loadConfig(env)
    const service = createPiHarnessService(requirePiConfig(cfg), undefined, {
      profile: 'full',
      sessionId: 'ses_full_test',
      env,
    })
    cleanups.push(() => service.lifecycle.stop())

    expect(service.id).toBe('pi')
    expect(service.profile).toBe('full')

    await service.lifecycle.start()
    const rt = service.runtime()!
    expect(rt.profile).toBe('full')
    expect(rt.extensionStatus().loaded.length).toBeGreaterThan(0)
    expect(rt.toolNames()).toContain('codemode')
  })

  test('pi-minimal with KORTIX_META_AGENT=1 and My Kortix config mounts lightweight platform + cloud delegation tools without heavy Pi extensions', async () => {
    const gateway = startFakeOpenAiGateway({ callTool: { name: 'kortix_list_agents', args: { scope: 'mine' } } })
    cleanups.push(() => gateway.stop())

    const reachableRequests: string[] = []
    const controlPlane = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.pathname === '/v1/workspaces/proj_min_meta/sessions/ses_min_meta/reachable') {
          reachableRequests.push(`${url.pathname}${url.search}`)
          return Response.json({ self: null, reachable: [] })
        }
        return new Response('not found', { status: 404 })
      },
    })
    cleanups.push(() => controlPlane.stop(true))

    const workspace = makeTempDir('kortix-pi-min-meta-ws-')
    const stateDir = makeTempDir('kortix-pi-min-meta-state-')
    const agentDir = makeTempDir('kortix-pi-min-meta-agent-')
    const packagesDir = makeTempDir('kortix-pi-min-meta-pkgs-')

    const env: NodeJS.ProcessEnv = {
      KORTIX_HARNESS: 'pi-minimal',
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_PI_STATE_DIR: stateDir,
      KORTIX_PI_AGENT_DIR: agentDir,
      KORTIX_PI_PACKAGES_DIR: packagesDir,
      KORTIX_PI_PACKAGES: JSON.stringify(['npm:fake-heavy-pkg@1.0.0']),
      KORTIX_LLM_BASE_URL: gateway.url,
      KORTIX_API_URL: `http://127.0.0.1:${controlPlane.port}/v1`,
      KORTIX_PROJECT_ID: 'proj_min_meta',
      KORTIX_TOKEN: 'test-token',
      KORTIX_MODEL: 'kortix/test-model',
      KORTIX_SESSION_ID: 'ses_min_meta',
      KORTIX_META_AGENT: '1',
      KORTIX_AGENT_NAME: 'mykortix',
      KORTIX_COMPILED_AGENT_CONFIG: JSON.stringify({
        agent: {
          mykortix: {
            mode: 'primary',
            prompt: 'You are My Kortix.',
          },
        },
        kortix_tools: [
          'web_search',
          'kortix_agents',
          'kortix_sessions',
          'kortix_session_search',
          'kortix_session_read',
        ],
      }),
    }

    const cfg = loadConfig(env)
    const service = createPiHarnessService(requirePiConfig(cfg), undefined, {
      profile: 'minimal',
      sessionId: 'ses_min_meta',
      env,
    })
    cleanups.push(() => service.lifecycle.stop())

    await service.lifecycle.start()
    const rt = service.runtime()!
    expect(rt.profile).toBe('minimal')

    // Heavy Pi extensions and project packages remain skipped.
    const extStatus = rt.extensionStatus()
    expect(extStatus.loaded).toEqual([])
    expect(extStatus.failed).toEqual([])

    const tools = rt.toolNames()
    expect(tools).toEqual(
      expect.arrayContaining([
        'bash',
        'read',
        'write',
        'edit',
        'glob',
        'grep',
        'question',
        'web_search',
        'kortix_agents',
        'kortix_sessions',
        'kortix_session_search',
        'kortix_session_read',
        'kortix_agent',
        'kortix_task_stop',
        'kortix_send_message',
        'kortix_list_agents',
      ]),
    )
    for (const excluded of ['codemode', 'workflow', 'agent', 'task', 'send_message', 'list_agents', 'show', 'image_gen']) {
      expect(tools).not.toContain(excluded)
    }

    const caps = await service.diagnostics.capabilities()
    expect(caps).toContain('session.compact')
    expect(caps).toContain('session.steer')
    expect(caps).toContain('session.log.v2')
    expect(caps).not.toContain('session.subagents')
    expect(caps).not.toContain('session.context_record')

    // Adapted cloud delegation tool executes cleanly inside pi-minimal's turn loop.
    const admitted = rt.admit({ text: 'list reachable agents', files: [] })
    expect(await admitted.done).toBe('completed')
    expect(reachableRequests).toEqual(['/v1/workspaces/proj_min_meta/sessions/ses_min_meta/reachable?scope=mine'])
  })

  test('pi-minimal with explicit kortix_tools mounts configured platform tools without cloud delegation or heavy extensions', async () => {
    const gateway = startFakeOpenAiGateway()
    cleanups.push(() => gateway.stop())

    const workspace = makeTempDir('kortix-pi-min-ktools-ws-')
    const stateDir = makeTempDir('kortix-pi-min-ktools-state-')
    const agentDir = makeTempDir('kortix-pi-min-ktools-agent-')
    const packagesDir = makeTempDir('kortix-pi-min-ktools-pkgs-')

    const env: NodeJS.ProcessEnv = {
      KORTIX_HARNESS: 'pi-minimal',
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_PI_STATE_DIR: stateDir,
      KORTIX_PI_AGENT_DIR: agentDir,
      KORTIX_PI_PACKAGES_DIR: packagesDir,
      KORTIX_LLM_BASE_URL: gateway.url,
      KORTIX_TOKEN: 'test-token',
      KORTIX_MODEL: 'kortix/test-model',
      KORTIX_SESSION_ID: 'ses_min_ktools',
      KORTIX_COMPILED_AGENT_CONFIG: JSON.stringify({
        agent: { build: { mode: 'primary' } },
        kortix_tools: ['web_search'],
      }),
    }

    const cfg = loadConfig(env)
    const service = createPiHarnessService(requirePiConfig(cfg), undefined, {
      profile: 'minimal',
      sessionId: 'ses_min_ktools',
      env,
    })
    cleanups.push(() => service.lifecycle.stop())

    await service.lifecycle.start()
    const rt = service.runtime()!
    expect(rt.extensionStatus().loaded).toEqual([])
    expect(rt.extensionStatus().failed).toEqual([])

    const tools = rt.toolNames()
    expect(tools).toEqual(expect.arrayContaining(['bash', 'read', 'write', 'edit', 'glob', 'grep', 'question', 'web_search']))
    for (const excluded of ['kortix_agent', 'kortix_task_stop', 'kortix_send_message', 'kortix_list_agents', 'codemode', 'workflow', 'show']) {
      expect(tools).not.toContain(excluded)
    }
  })
})
