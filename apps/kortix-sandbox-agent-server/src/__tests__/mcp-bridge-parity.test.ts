import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CompiledAgentSet } from '@kortix/api-contract/runtime-relay'
import { createClaudeCodeHarnessService } from '@/harness/claude-code/service'
import { createCodexHarnessService } from '@/harness/codex/service'
import { createDeepSeekHarnessService } from '@/harness/deepseek-harness/service'
import type { HarnessService } from '@/harness/harness'
import { createHermesHarnessService } from '@/harness/hermes/service'
import { createCloudTeamBridgeTools, SUBAGENT_DEPTH_KEY, SUBAGENT_TOOLS_KEY } from '@/harness/shared/cloud-team-bridge'
import { ExternalAskBroker } from '@/harness/shared/external-asks'
import { runExternalHarnessBoot, type ExternalBootState } from '@/harness/shared/external-boot'
import {
  HarnessMcpBridge,
  isExternalToolAllowed,
  resolveExternalAllowedTools,
  type BridgeToolDescriptor,
} from '@/harness/shared/mcp-bridge'
import { stopSessionLogJournal } from '@/harness/shared/session-log-journal'
import { loadHostConfig, type Config } from '@/lib/config/config'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { stopLlmProxy } from '@/services/llm-proxy/llm-proxy'
import { resetRuntimeTruthForTests } from '@/services/runtime-assets/runtime-truth'
import type { HostedTool } from '@/services/tools/host'

const tempDirs: string[] = []
const activeBridges: HarnessMcpBridge[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await stopSessionLogJournal().catch(() => {})
  while (activeBridges.length > 0) {
    await activeBridges.pop()!.stop().catch(() => {})
  }
  stopLlmProxy()
  resetRuntimeTruthForTests()
  resetKortixEventBusForTests()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function stubHostedTool(name: string): HostedTool {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: 'object', properties: {} },
    source: 'kortix',
    execute: async () => name,
  }
}

function stubExtraTool(name: string): BridgeToolDescriptor {
  return {
    name,
    description: `${name} extra tool`,
    inputSchema: { type: 'object', properties: {} },
    sideEffecting: false,
    execute: async () => ({ text: name, isError: false }),
  }
}

describe('resolveExternalAllowedTools & isExternalToolAllowed', () => {
  test('returns null when agent and session context are unrestricted', () => {
    const compiled: CompiledAgentSet = {
      agent: { coder: { mode: 'primary' } },
    }
    expect(resolveExternalAllowedTools(compiled, 'coder', {})).toBeNull()
  })

  test('enforces boolean tools map, permission deny rules, and kortix.subagent.tools intersection', () => {
    const compiled: CompiledAgentSet = {
      agent: {
        restricted: {
          mode: 'primary',
          tools: { web_search: false, scrape_webpage: true, kortix_agent: true },
          permission: { scrape_webpage: 'deny', bash: { 'rm -rf *': 'deny', '*': 'allow' } },
        },
        allowlistOnly: {
          mode: 'primary',
          tools: { '*': false, web_search: true, kortix_agent: true },
        },
      },
    }

    const denied = resolveExternalAllowedTools(compiled, 'restricted', {})!
    expect(denied).toBeInstanceOf(Set)
    expect(denied.has('web_search')).toBe(false)
    expect(denied.has('scrape_webpage')).toBe(false)
    expect(denied.has('kortix_agent')).toBe(true)

    const intersected = resolveExternalAllowedTools(compiled, 'restricted', {
      KORTIX_SESSION_CONTEXT: JSON.stringify({
        [SUBAGENT_TOOLS_KEY]: 'web_search,scrape_webpage,kortix_agent,bash',
      }),
    })!
    expect([...intersected].sort()).toEqual(['bash', 'kortix_agent'])

    const onlyTwo = resolveExternalAllowedTools(compiled, 'allowlistOnly', {})!
    expect([...onlyTwo].sort()).toEqual(['kortix_agent', 'web_search'])
    expect(isExternalToolAllowed('agent', onlyTwo)).toBe(true)
    expect(isExternalToolAllowed('image_search', onlyTwo)).toBe(false)
  })
})

describe('HarnessMcpBridge parity: filtering, reconfigure, and kortix_question', () => {
  test('filters hosted tools, cloudTeam tools, and extraTools via allowedTools and compiledConfig', async () => {
    const dir = makeTempDir('mcp-filter-')
    const compiledConfig: CompiledAgentSet = {
      agent: {
        researcher: {
          mode: 'primary',
          tools: { web_search: true, image_search: false, custom_extra: false },
          permission: { kortix_task_stop: 'deny' },
        },
      },
    }

    const bridge = new HarnessMcpBridge({
      sessionId: 'sess-filter',
      agentName: 'researcher',
      directory: dir,
      stateDir: dir,
      hostedTools: [stubHostedTool('web_search'), stubHostedTool('image_search'), stubHostedTool('kortix_agents')],
      compiledConfig,
      cloudTeam: {
        apiUrl: 'https://api.example.test',
        projectId: 'proj-1',
        token: 'tok-1',
      },
      extraTools: [stubExtraTool('custom_extra'), stubExtraTool('allowed_extra')],
    })

    await bridge.reloadTools()
    const names = bridge.listTools().map((t) => t.name)
    expect(names).toContain('web_search')
    expect(names).toContain('kortix_agents')
    expect(names).toContain('kortix_agent')
    expect(names).toContain('allowed_extra')
    expect(names).not.toContain('image_search')
    expect(names).not.toContain('custom_extra')
    expect(names).not.toContain('kortix_task_stop')
  })

  test('reconfigure() updates agentName, rebuilds tools, and emits notifications/tools/list_changed over MCP SSE', async () => {
    const dir = makeTempDir('mcp-reconfig-')
    const compiledConfig: CompiledAgentSet = {
      agent: {
        full: { mode: 'primary' },
        reader: { mode: 'primary', tools: { '*': false, web_search: true } },
      },
    }

    const bridge = new HarnessMcpBridge({
      sessionId: 'sess-reconfig',
      agentName: 'full',
      directory: dir,
      stateDir: dir,
      hostedTools: [stubHostedTool('web_search'), stubHostedTool('image_search')],
      compiledConfig,
      cloudTeam: false,
      extraTools: [stubExtraTool('extra_tool')],
    })

    const info = await bridge.start()
    const abort = new AbortController()
    let sseReader: { cancel: () => Promise<unknown> } | null = null
    try {
      const initRes = await fetch(info.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${info.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '1.0.0' },
          },
        }),
      })
      await initRes.text()
      const mcpSessionId = initRes.headers.get('mcp-session-id')!
      expect(mcpSessionId).toBeTruthy()

      const sseRes = await fetch(info.url, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${info.token}`,
          accept: 'text/event-stream',
          'mcp-session-id': mcpSessionId,
        },
        signal: abort.signal,
      })
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      sseReader = reader
      const decoder = new TextDecoder()

      expect(bridge.listTools().map((t) => t.name).sort()).toEqual(['extra_tool', 'image_search', 'web_search'])

      await bridge.reconfigure({ agentName: 'reader' })
      expect(bridge.agentName).toBe('reader')
      expect(bridge.listTools().map((t) => t.name)).toEqual(['web_search'])

      let received = ''
      for (let i = 0; i < 10 && !received.includes('notifications/tools/list_changed'); i += 1) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE read timeout')), 1500)),
        ])
        if (chunk.done) break
        received += decoder.decode(chunk.value, { stream: true })
      }
      expect(received).toContain('notifications/tools/list_changed')
    } finally {
      await sseReader?.cancel().catch(() => {})
      abort.abort()
      await bridge.stop()
    }
  })

  test('kortix_question resolves with user answers, handles dismissal, and omits in child sessions', async () => {
    const dir = makeTempDir('mcp-question-')
    const asks = new ExternalAskBroker()
    const relayedCalls: Array<{ parkable: boolean; questionCount: number }> = []

    const bridge = new HarnessMcpBridge({
      sessionId: 'sess-q',
      agentName: 'mykortix',
      directory: dir,
      stateDir: dir,
      hostedTools: [],
      cloudTeam: false,
      asks,
      relayQuestion: async (req, opts) => {
        relayedCalls.push({ parkable: opts.parkable, questionCount: req.questions.length })
        return null
      },
    })
    await bridge.reloadTools()
    expect(bridge.listTools().map((t) => t.name)).toContain('kortix_question')

    // 1. Answered question
    const answerCall = bridge.invokeTool('kortix_question', {
      questions: [
        {
          header: 'Database',
          question: 'Which database should we use?',
          options: [
            { label: 'Postgres', description: 'Use PostgreSQL' },
            { label: 'SQLite', description: 'Use SQLite' },
          ],
        },
      ],
    })
    await new Promise((r) => setTimeout(r, 15))
    const [pending1] = asks.listQuestions()
    expect(pending1).toBeDefined()
    expect(relayedCalls[0]).toEqual({ parkable: true, questionCount: 1 })
    asks.replyQuestion(pending1!.id, [['Postgres']])
    const answered = await answerCall
    expect(answered.isError).toBe(false)
    expect(answered.content[0]?.text).toBe('User answered:\nDatabase: Postgres')

    // 2. Rejected / dismissed question
    const rejectCall = bridge.invokeTool('kortix_question', {
      questions: [
        {
          header: 'Deploy',
          question: 'Proceed to deploy?',
          options: [{ label: 'Yes', description: 'Deploy now' }],
        },
      ],
    })
    await new Promise((r) => setTimeout(r, 15))
    const [pending2] = asks.listQuestions()
    expect(pending2).toBeDefined()
    asks.rejectQuestion(pending2!.id)
    const rejected = await rejectCall
    expect(rejected.isError).toBe(false)
    expect(rejected.content[0]?.text).toBe('User dismissed/rejected the question.')

    // 3. Omitted in child sessions
    await bridge.reconfigure({
      env: {
        KORTIX_SESSION_CONTEXT: JSON.stringify({ [SUBAGENT_DEPTH_KEY]: 1 }),
      },
    })
    expect(bridge.listTools().map((t) => t.name)).not.toContain('kortix_question')

    // 4. ExternalAskBroker supports parkable: false
    const nonParkableCall = asks.askQuestions(
      {
        id: 'que_wf_1',
        sessionID: 'sess-q',
        questions: [
          {
            header: 'Approve',
            question: 'Approve workflow?',
            options: [{ label: 'Run', description: 'Start run' }],
          },
        ],
      },
      async (_req, ask) => {
        relayedCalls.push({ parkable: ask?.parkable ?? false, questionCount: 1 })
        return null
      },
      { parkable: false },
    )
    await new Promise((r) => setTimeout(r, 15))
    asks.replyQuestion('que_wf_1', [['Run']])
    expect(await nonParkableCall).toEqual([['Run']])
    expect(relayedCalls.at(-1)).toEqual({ parkable: false, questionCount: 1 })
  })

  test('denylist-only agent preserves workspace core tools, extraTools in HarnessMcpBridge, and inline agent tools', async () => {
    const dir = makeTempDir('mcp-denylist-')
    const compiledConfig: CompiledAgentSet = {
      agent: {
        denylistOnly: {
          mode: 'primary',
          tools: { image_gen: false },
          permission: { web_search: 'deny' },
        },
      },
    }

    const allowed = resolveExternalAllowedTools(compiledConfig, 'denylistOnly', {})!
    expect(allowed).toBeInstanceOf(Set)
    for (const coreTool of ['bash', 'read', 'write', 'edit', 'glob', 'grep', 'question', 'kortix_question']) {
      expect(allowed.has(coreTool)).toBe(true)
    }
    expect(allowed.has('image_gen')).toBe(false)
    expect(allowed.has('web_search')).toBe(false)

    // Without passing a closed allowedTools allowlist, HarnessMcpBridge keeps extraTools on denylist-only agents.
    const bridge = new HarnessMcpBridge({
      sessionId: 'sess-denylist',
      agentName: 'denylistOnly',
      directory: dir,
      stateDir: dir,
      compiledConfig,
      hostedTools: [stubHostedTool('web_search'), stubHostedTool('image_gen'), stubHostedTool('kortix_agents')],
      cloudTeam: {
        apiUrl: 'https://api.example.test',
        projectId: 'proj-1',
        token: 'tok-1',
      },
      extraTools: [stubExtraTool('extra_custom'), stubExtraTool('image_gen')],
    })
    activeBridges.push(bridge)
    await bridge.reloadTools()

    const names = bridge.listTools().map((t) => t.name)
    expect(names).toContain('extra_custom')
    expect(names).toContain('kortix_agents')
    expect(names).toContain('kortix_agent')
    expect(names).not.toContain('image_gen')
    expect(names).not.toContain('web_search')

    // Inline subagent requesting workspace tools ['read', 'grep'] must pass parent tool intersection.
    let spawnedBody: Record<string, unknown> | undefined
    const cloudTools = createCloudTeamBridgeTools({
      apiUrl: 'https://api.example.test',
      projectId: 'proj-1',
      token: 'tok-1',
      sessionId: 'sess-denylist',
      parentAgent: 'denylistOnly',
      coordinator: true,
      anyProjectAgent: true,
      getAllowedTools: () => [...resolveExternalAllowedTools(compiledConfig, 'denylistOnly', {})!],
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        if (method === 'GET' && url.includes('/sessions?parent=')) {
          return new Response(JSON.stringify([]), { status: 200 })
        }
        if (method === 'POST' && url.endsWith('/sessions')) {
          spawnedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
          return new Response(JSON.stringify({ session_id: 'child-denylist' }), { status: 201 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    const agentTool = cloudTools.find((t) => t.name === 'kortix_agent')!
    const okRes = await agentTool.execute({
      description: 'Inspect repo',
      prompt: 'Read files',
      agent: { instructions: 'Read and grep only', tools: ['read', 'grep'] },
    })
    expect(okRes.ok).toBe(true)
    expect((spawnedBody?.runtime_context as Record<string, unknown>)[SUBAGENT_TOOLS_KEY]).toBe('read,grep')

    const deniedRes = await agentTool.execute({
      description: 'Denied image gen',
      prompt: 'Generate image',
      agent: { instructions: 'Generate images', tools: ['image_gen'] },
    })
    expect(deniedRes.ok).toBe(false)
    expect(deniedRes.error?.kind).toBe('denied')

    // kortix.subagent.tools also filters kortix_question via isToolPermitted().
    const asks = new ExternalAskBroker()
    await bridge.reconfigure({
      asks,
      env: { KORTIX_SESSION_CONTEXT: JSON.stringify({ [SUBAGENT_TOOLS_KEY]: 'read,grep' }) },
    })
    expect(bridge.listTools().map((t) => t.name)).not.toContain('kortix_question')
  })

  test('external services expose service.asks before lifecycle.start() so kortix_question is in mcpBridge.listTools() prior to subprocess boot', async () => {
    const dir = makeTempDir('mcp-prestart-asks-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: dir,
      KORTIX_PROJECT_TARGET: dir,
      KORTIX_RUNTIME_STATE_DIR: dir,
      KORTIX_CLAUDE_PATH: '/usr/bin/env',
      KORTIX_CODEX_PATH: '/usr/bin/env',
      KORTIX_DSH_PATH: '/usr/bin/env',
      KORTIX_HERMES_PATH: '/usr/bin/env',
    }
    const cfg = loadHostConfig(env)

    const factories = [
      {
        name: 'claude-code',
        create: (mcpBridge: HarnessMcpBridge) => createClaudeCodeHarnessService(cfg, undefined, { sessionId: 'sess-cc', mcpBridge, env }),
      },
      {
        name: 'codex',
        create: (mcpBridge: HarnessMcpBridge) => createCodexHarnessService(cfg, undefined, { sessionId: 'sess-cx', mcpBridge, env }),
      },
      {
        name: 'deepseek-harness',
        create: (mcpBridge: HarnessMcpBridge) => createDeepSeekHarnessService(cfg, undefined, { sessionId: 'sess-dsh', mcpBridge, env }),
      },
      {
        name: 'hermes',
        create: (mcpBridge: HarnessMcpBridge) => createHermesHarnessService(cfg, undefined, { sessionId: 'sess-hm', mcpBridge, env }),
      },
    ]

    for (const entry of factories) {
      const mcpBridge = new HarnessMcpBridge({
        sessionId: `sess-${entry.name}`,
        agentName: 'default',
        directory: dir,
        stateDir: join(dir, entry.name),
        hostedTools: [],
        cloudTeam: false,
      })
      activeBridges.push(mcpBridge)
      await mcpBridge.start()
      expect(mcpBridge.listTools().map((t) => t.name)).not.toContain('kortix_question')

      const service = entry.create(mcpBridge)
      // Before lifecycle.start(), service.runtime() is null, yet service.asks is already exposed.
      expect(service.runtime()).toBeNull()
      expect(service.asks).toBeInstanceOf(ExternalAskBroker)

      await mcpBridge.reconfigure({ asks: service.asks })
      expect(mcpBridge.listTools().map((t) => t.name)).toContain('kortix_question')
    }
  })

  test('runExternalHarnessBoot registers kortix_question and preserves extraTools/workspace tools before lifecycle.start()', async () => {
    const dir = makeTempDir('mcp-boot-prestart-')
    const savedEnv: Record<string, string | undefined> = {}
    const keys = [
      'KORTIX_SESSION_ID',
      'KORTIX_PROJECT_ID',
      'KORTIX_API_URL',
      'KORTIX_TOKEN',
      'KORTIX_RUNTIME_STATE_DIR',
      'KORTIX_LLM_BASE_URL',
      'KORTIX_LLM_PROXY_DISABLE',
      'KORTIX_COMPILED_AGENT_CONFIG',
      'KORTIX_AGENT',
    ]
    for (const k of keys) savedEnv[k] = process.env[k]

    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
      },
    })

    let toolsAtStart: string[] = []
    let bridgeRef: HarnessMcpBridge | null = null
    try {
      delete process.env.KORTIX_SESSION_ID
      process.env.KORTIX_RUNTIME_STATE_DIR = dir
      process.env.KORTIX_LLM_PROXY_DISABLE = '1'
      process.env.KORTIX_AGENT = 'denylistAgent'
      process.env.KORTIX_COMPILED_AGENT_CONFIG = JSON.stringify({
        agent: { denylistAgent: { mode: 'primary', tools: { image_gen: false } } },
      })

      const bootState: ExternalBootState = {
        timeline: [],
        initialRuntimeSessionRequired: false,
        initialRuntimeSessionId: null,
        initialRuntimeSessionError: null,
      }
      const asks = new ExternalAskBroker()
      let started = false
      const cfg = { workspace: dir, servicePort: 0 } as unknown as Config

      await runExternalHarnessBoot<HarnessService & { asks: ExternalAskBroker; runtime: () => null }>(
        {
          cfg,
          bootTime: Date.now(),
          bootState,
          bootMark: (label) => bootState.timeline.push({ label, atMs: 0 }),
          serve: () => ({ server: {} as any, shutdown: async () => {} }),
        },
        {
          harnessId: 'codex',
          createService: ({ mcpBridge }) => {
            bridgeRef = mcpBridge
            activeBridges.push(mcpBridge)
            return {
              id: 'codex',
              asks,
              runtime: () => null,
              environment: { home: dir },
              lifecycle: {
                async start() {
                  await mcpBridge.reconfigure({ extraTools: [stubExtraTool('extra_boot_tool')] })
                  toolsAtStart = mcpBridge.listTools().map((t) => t.name)
                  started = true
                },
                async stop() {
                  started = false
                  await mcpBridge.stop().catch(() => {})
                },
                async restart() {
                  started = true
                },
                getState: () => (started ? 'ok' : 'down'),
              },
              proxy: {
                blockedPorts: () => [],
                readiness: async () => (started ? { ready: true } : { ready: false, phase: 'down', details: {} }),
                forward: async () => ({ status: 404, statusText: 'Not Found', headers: new Headers(), body: '' }),
              },
              control: { convergenceInFlight: () => false, bind: () => ({}) as never },
              diagnostics: {
                capabilities: async () => [],
                health: async () => ({}) as never,
                report: async () => ({}) as never,
                logSources: () => [],
                readLog: () => ({ label: 'daemon', text: null }),
              },
              queries: { bind: () => ({}) as never },
              turns: {} as never,
              background: { start: () => ({}) as never },
              assets: { prepare: async () => ({ status: 'current', detail: null }), report: () => ({ status: 'current', detail: null }) } as never,
            }
          },
          sessionLogPort: () => ({}) as never,
          rootSessionId: () => 'root-1',
          admitInitialTurn: async () => {},
          isBusy: () => false,
          asks: (service) => service.asks,
        },
      )

      expect(toolsAtStart).toContain('kortix_question')
      expect(toolsAtStart).toContain('extra_boot_tool')
      expect(bridgeRef).not.toBeNull()
    } finally {
      await server.stop(true)
      for (const k of keys) {
        if (savedEnv[k] === undefined) delete process.env[k]
        else process.env[k] = savedEnv[k]
      }
    }
  })
})
