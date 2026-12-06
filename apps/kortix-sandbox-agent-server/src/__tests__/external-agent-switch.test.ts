import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options as ClaudeSdkOptions, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import {
  COMPILED_AGENT_CONFIG_ENV,
  COMPILED_AGENT_CONFIG_GZ_PARTS_ENV,
  compiledAgentConfigGzPartEnv,
} from '@kortix/api-contract/compiled-agent-config-env'
import type { CompiledAgentSet } from '@kortix/api-contract/runtime-relay'
import { loadHostConfig } from '@/lib/config/config'
import { ClaudeCodeRuntime } from '@/harness/claude-code/runtime'
import { CodexRuntime, type CodexJsonRpcTransport } from '@/harness/codex/runtime'
import { DeepSeekHarnessRuntime, type DshTransport } from '@/harness/deepseek-harness/runtime'
import { HermesRuntime, type HermesAcpTransport } from '@/harness/hermes/runtime'
import { ExternalAskBroker } from '@/harness/shared/external-asks'
import { ExternalSessionLogAdapter } from '@/harness/shared/external-session-log'
import {
  createExternalControlService,
  createExternalTurnService,
  type ExternalRuntimeHandle,
} from '@/harness/shared/external-service'
import { HarnessMcpBridge } from '@/harness/shared/mcp-bridge'
import { compiledAgentConfigFromEnv } from '@/services/config-provider/compiled-agent-config'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { createProjectEnvStore } from '@/services/sandbox-env/project-env'
import type { HostedTool } from '@/services/tools/host'

const tempDirs: string[] = []
const activeBridges: HarnessMcpBridge[] = []
const activeStops: Array<() => Promise<void>> = []
const savedCompiledProcessEnv: Record<string, string | undefined> = {}

function saveProcessEnvSnapshot(): void {
  for (const key of Object.keys(process.env)) {
    if (
      key.startsWith(COMPILED_AGENT_CONFIG_ENV) ||
      key === 'KORTIX_AGENT_NAME' ||
      key === 'KORTIX_MODEL' ||
      key === 'KORTIX_META_AGENT'
    ) {
      savedCompiledProcessEnv[key] = process.env[key]
    }
  }
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function stubHostedTool(name: string): HostedTool {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: 'object', properties: {} },
    source: 'kortix',
    execute: async () => name,
  }
}

function compiledFixture(): CompiledAgentSet {
  return {
    default_agent: 'coder',
    agent: {
      coder: {
        mode: 'primary',
        description: 'Writes and tests code',
        model: 'anthropic/claude-sonnet-4-6',
        prompt: 'You are the coder agent. Build cleanly.',
        tools: { '*': false, web_search: true, memory: true },
      },
      reviewer: {
        mode: 'primary',
        description: 'Audits diffs for correctness',
        model: 'anthropic/claude-opus-4-6',
        prompt: 'You are the reviewer agent. Never edit files.',
        tools: { '*': false, web_search: true },
      },
      helper: {
        mode: 'subagent',
        description: 'Internal subagent',
        prompt: 'Subagent only.',
      },
      retired: {
        mode: 'primary',
        disable: true,
        description: 'Disabled agent',
        prompt: 'Disabled.',
      },
    },
  }
}

afterEach(async () => {
  while (activeStops.length > 0) {
    await activeStops.pop()!().catch(() => {})
  }
  while (activeBridges.length > 0) {
    await activeBridges.pop()!.stop().catch(() => {})
  }
  resetKortixEventBusForTests()
  for (const key of Object.keys(process.env)) {
    if (
      key.startsWith(COMPILED_AGENT_CONFIG_ENV) ||
      key === 'KORTIX_AGENT_NAME' ||
      key === 'KORTIX_MODEL' ||
      key === 'KORTIX_META_AGENT'
    ) {
      if (savedCompiledProcessEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedCompiledProcessEnv[key]
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('createExternalTurnService.agents()', () => {
  test('returns compiled primary agents (filtering disabled and subagent entries) and falls back to default when absent', async () => {
    const dir = makeTempDir('ext-agents-')
    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: 'sess-agents',
      rootThreadId: 'sess-agents',
      harness: 'codex',
      harnessVersion: '1.0.0',
    })
    const env: NodeJS.ProcessEnv = {
      [COMPILED_AGENT_CONFIG_ENV]: JSON.stringify(compiledFixture()),
    }
    const rt: ExternalRuntimeHandle = {
      rootId: 'sess-agents',
      harnessId: 'codex',
      harnessVersion: '1.0.0',
      sessionLog,
      asks: new ExternalAskBroker(),
      env,
      getState: () => 'ok',
      busy: () => false,
      pid: () => null,
      selectedModel: () => null,
      admit: async () => ({ messageId: 'm1' }),
      steer: async () => 'no_turn',
      abort: async () => {},
      compact: async () => {},
      reconfigure: async () => {},
      stateDoc: () => ({}),
      stateEtag: () => '"etag"',
      turnProbe: () => ({ inFlight: false, end: null, orphanedPrompt: false }),
    }

    const turns = createExternalTurnService(() => rt)
    const populated = await turns.agents(dir)
    expect(populated.status).toBe(200)
    expect(populated.body).toEqual({
      agents: [
        {
          name: 'coder',
          description: 'Writes and tests code',
          mode: 'primary',
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
        },
        {
          name: 'reviewer',
          description: 'Audits diffs for correctness',
          mode: 'primary',
          model: { providerID: 'anthropic', modelID: 'claude-opus-4-6' },
        },
      ],
    })

    delete env[COMPILED_AGENT_CONFIG_ENV]
    const fallback = await turns.agents(dir)
    expect(fallback.status).toBe(200)
    expect(fallback.body).toEqual({
      agents: [{ name: 'default', description: 'codex native runtime', mode: 'primary' }],
    })
  })
})

describe('createExternalControlService.applyEnvironment()', () => {
  test('stores >128 KiB KORTIX_COMPILED_AGENT_CONFIG via setCompiledAgentConfigEnv, hot-reloads mcpBridge, and defers reconfigure while busy', async () => {
    saveProcessEnvSnapshot()
    const dir = makeTempDir('ext-apply-env-')
    const workspace = join(dir, 'ws')
    const cfg = loadHostConfig({ ...process.env, KORTIX_WORKSPACE: workspace, KORTIX_PROJECT_TARGET: workspace })
    const projectEnv = createProjectEnvStore({})
    const rtEnv: NodeJS.ProcessEnv = {
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
    }
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-apply-env',
      agentName: 'coder',
      directory: workspace,
      stateDir: join(dir, 'mcp'),
      hostedTools: [stubHostedTool('web_search'), stubHostedTool('memory')],
      cloudTeam: false,
      env: rtEnv,
    })
    activeBridges.push(mcpBridge)
    await mcpBridge.start()

    let isBusy = true
    let reconfigureCalls = 0
    let deferredCalls = 0
    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: 'sess-apply-env',
      rootThreadId: 'sess-apply-env',
      harness: 'codex',
      harnessVersion: '1.0.0',
    })
    const rt: ExternalRuntimeHandle = {
      rootId: 'sess-apply-env',
      harnessId: 'codex',
      harnessVersion: '1.0.0',
      sessionLog,
      asks: new ExternalAskBroker(),
      mcpBridge,
      env: rtEnv,
      getState: () => 'ok',
      busy: () => isBusy,
      pid: () => 4242,
      selectedModel: () => 'anthropic/claude-sonnet-4-6',
      activeAgentName: () => 'reviewer',
      deferReconfigure: () => {
        deferredCalls += 1
      },
      admit: async () => ({ messageId: 'm1' }),
      steer: async () => 'no_turn',
      abort: async () => {},
      compact: async () => {},
      reconfigure: async () => {
        reconfigureCalls += 1
      },
      stateDoc: () => ({}),
      stateEtag: () => '"etag"',
      turnProbe: () => ({ inFlight: isBusy, end: null, orphanedPrompt: false }),
    }

    const control = createExternalControlService(() => rt).bind({
      cfg,
      projectEnv,
      agentEnvFile: join(dir, 'agent-env.sh'),
    })

    // Build an oversized >128 KiB compiled config (random-ish non-repeating filler so raw env > 128 KiB).
    const baseCompiled = compiledFixture()
    baseCompiled.agent.reviewer!.prompt = `You are the reviewer agent. ${'x'.repeat(140_000)}`
    const oversizedJson = JSON.stringify(baseCompiled)
    expect(Buffer.byteLength(oversizedJson, 'utf8')).toBeGreaterThan(128 * 1024)

    const busyRes = await control.applyEnvironment({
      revision: 'rev-1',
      env: {},
      runtimeEnv: {
        [COMPILED_AGENT_CONFIG_ENV]: oversizedJson,
      },
    })

    expect(busyRes.ok).toBe(true)
    expect(busyRes.runtime_reload).toBe('kept-old')
    expect(busyRes.runtime_turn_ended).toBe(false)
    expect(reconfigureCalls).toBe(0)
    expect(deferredCalls).toBe(1)

    // Must be stored chunked/gzipped, never as a >128 KiB raw env string.
    expect(process.env[COMPILED_AGENT_CONFIG_ENV]).toBeUndefined()
    expect(rtEnv[COMPILED_AGENT_CONFIG_ENV]).toBeUndefined()
    expect(Number(rtEnv[COMPILED_AGENT_CONFIG_GZ_PARTS_ENV])).toBeGreaterThanOrEqual(1)
    expect(rtEnv[compiledAgentConfigGzPartEnv(0)]).toBeTruthy()
    expect(compiledAgentConfigFromEnv(rtEnv)).toBe(oversizedJson)

    // mcpBridge hot-reloaded immediately for active agent `reviewer` (only `web_search` allowed).
    expect(mcpBridge.agentName).toBe('reviewer')
    expect(mcpBridge.listTools().map((t) => t.name)).toEqual(['web_search'])

    // Now idle with a small config: clears stale chunk vars and calls reconfigure().
    isBusy = false
    const smallJson = JSON.stringify({
      ...compiledFixture(),
      agent: {
        ...compiledFixture().agent,
        reviewer: { ...compiledFixture().agent.reviewer!, tools: { '*': false, memory: true } },
      },
    })
    const idleRes = await control.applyEnvironment({
      revision: 'rev-2',
      env: {},
      runtimeEnv: {
        [COMPILED_AGENT_CONFIG_ENV]: smallJson,
      },
    })
    expect(idleRes.runtime_reload).toBe('restarted')
    expect(reconfigureCalls).toBe(1)
    expect(rtEnv[COMPILED_AGENT_CONFIG_GZ_PARTS_ENV]).toBeUndefined()
    expect(rtEnv[compiledAgentConfigGzPartEnv(0)]).toBeUndefined()
    expect(compiledAgentConfigFromEnv(rtEnv)).toBe(smallJson)
    expect(mcpBridge.listTools().map((t) => t.name)).toEqual(['memory'])
  })

  test('ignores incoming KORTIX_COMPILED_AGENT_CONFIG lacking mykortix when KORTIX_META_AGENT=1, preserving mykortix and kortix_tools in mcpBridge', async () => {
    saveProcessEnvSnapshot()
    const dir = makeTempDir('ext-meta-guard-')
    const workspace = join(dir, 'ws')
    const cfg = loadHostConfig({ ...process.env, KORTIX_WORKSPACE: workspace, KORTIX_PROJECT_TARGET: workspace })
    const projectEnv = createProjectEnvStore({})

    const initialMetaConfig: CompiledAgentSet = {
      agent: {
        mykortix: {
          mode: 'primary',
          description: 'Platform meta agent',
          prompt: 'You are My Kortix.',
        },
      },
      kortix_tools: ['web_search', 'kortix_agent'],
    }
    const initialJson = JSON.stringify(initialMetaConfig)
    process.env[COMPILED_AGENT_CONFIG_ENV] = initialJson
    const rtEnv: NodeJS.ProcessEnv = {
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_META_AGENT: '1',
      [COMPILED_AGENT_CONFIG_ENV]: initialJson,
    }

    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-meta-guard',
      agentName: 'mykortix',
      directory: workspace,
      stateDir: join(dir, 'mcp'),
      compiledConfig: initialMetaConfig,
      hostedTools: [stubHostedTool('web_search'), stubHostedTool('memory')],
      cloudTeam: false,
      env: rtEnv,
    })
    activeBridges.push(mcpBridge)
    await mcpBridge.start()

    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: 'sess-meta-guard',
      rootThreadId: 'sess-meta-guard',
      harness: 'codex',
      harnessVersion: '1.0.0',
    })
    const rt: ExternalRuntimeHandle = {
      rootId: 'sess-meta-guard',
      harnessId: 'codex',
      harnessVersion: '1.0.0',
      sessionLog,
      asks: new ExternalAskBroker(),
      mcpBridge,
      env: rtEnv,
      getState: () => 'ok',
      busy: () => false,
      pid: () => 4343,
      selectedModel: () => 'anthropic/claude-sonnet-4-6',
      activeAgentName: () => 'mykortix',
      admit: async () => ({ messageId: 'm1' }),
      steer: async () => 'no_turn',
      abort: async () => {},
      compact: async () => {},
      reconfigure: async () => {},
      stateDoc: () => ({}),
      stateEtag: () => '"etag"',
      turnProbe: () => ({ inFlight: false, end: null, orphanedPrompt: false }),
    }

    const control = createExternalControlService(() => rt).bind({
      cfg,
      projectEnv,
      agentEnvFile: join(dir, 'agent-env.sh'),
    })

    // Incoming env-sync pushes a project config lacking `mykortix` (plus a project env var to trigger mcpBridge.reconfigure).
    const clobberJson = JSON.stringify({
      default_agent: 'coder',
      agent: {
        coder: {
          mode: 'primary',
          prompt: 'Coder only',
          tools: { '*': false },
        },
      },
      kortix_tools: [],
    })

    const res = await control.applyEnvironment({
      revision: 'rev-clobber',
      env: { FOO: 'bar' },
      runtimeEnv: {
        [COMPILED_AGENT_CONFIG_ENV]: clobberJson,
      },
    })
    expect(res.ok).toBe(true)
    expect(compiledAgentConfigFromEnv(rtEnv)).toBe(initialJson)
    expect(compiledAgentConfigFromEnv(process.env)).toBe(initialJson)
    expect(mcpBridge.currentCompiledConfig?.agent?.mykortix?.prompt).toBe('You are My Kortix.')
    expect(mcpBridge.currentCompiledConfig?.kortix_tools).toEqual(['web_search', 'kortix_agent'])
    expect(mcpBridge.listTools().map((t) => t.name).sort()).toEqual(['memory', 'web_search'])

    // Null overwrite is also ignored in KORTIX_META_AGENT=1 mode.
    await control.applyEnvironment({
      revision: 'rev-null',
      env: {},
      runtimeEnv: {
        [COMPILED_AGENT_CONFIG_ENV]: null,
      },
    })
    expect(compiledAgentConfigFromEnv(rtEnv)).toBe(initialJson)
    expect(mcpBridge.currentCompiledConfig?.agent?.mykortix).toBeDefined()
    expect(mcpBridge.currentCompiledConfig?.kortix_tools).toEqual(['web_search', 'kortix_agent'])
  })
})

describe('mid-session agent switching across all 4 external runtimes', () => {
  test('ClaudeCodeRuntime switches activeAgent, mcpBridge tools, model, systemPrompt, and stateDoc().agents', async () => {
    const workspace = makeTempDir('cc-switch-ws-')
    const stateRoot = makeTempDir('cc-switch-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'claude-code',
      [COMPILED_AGENT_CONFIG_ENV]: JSON.stringify(compiledFixture()),
    }
    const cfg = loadHostConfig(env)
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-cc-switch',
      agentName: 'coder',
      directory: workspace,
      stateDir: join(stateRoot, 'claude-code'),
      hostedTools: [stubHostedTool('web_search'), stubHostedTool('memory')],
      cloudTeam: false,
      env,
    })
    activeBridges.push(mcpBridge)
    await mcpBridge.start()

    const captured: Array<{ prompt: string; options?: ClaudeSdkOptions }> = []
    const rt = new ClaudeCodeRuntime({
      cfg,
      sessionId: 'sess-cc-switch',
      llmProxyPort: 4411,
      mcpBridge,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        queryFn: ({ prompt, options }) => {
          captured.push({ prompt, options })
          const stream = (async function* (): AsyncIterable<SDKMessage> {
            yield {
              type: 'system',
              subtype: 'init',
              session_id: 'cc-sess-1',
              model: options?.model ?? 'anthropic/claude-sonnet-4-6',
              claude_code_version: '2.1.0',
            } as unknown as SDKMessage
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: `ok:${prompt}`,
              session_id: 'cc-sess-1',
              total_cost_usd: 0,
              duration_ms: 5,
              duration_api_ms: 4,
              num_turns: 1,
              usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
              modelUsage: {},
              permission_denials: [],
              uuid: '00000000-0000-4000-a000-000000000001',
            } as unknown as SDKMessage
          })()
          return Object.assign(stream, { interrupt: async () => {}, close: () => {} })
        },
      },
    })
    activeStops.push(() => rt.stop())
    await rt.start()

    expect(rt.activeAgentName()).toBe('coder')
    expect(mcpBridge.listTools().map((t) => t.name).sort()).toEqual(['memory', 'web_search'])

    await rt.admit({ messageId: 'cc-m1', parts: [{ type: 'text', text: 'Implement feature' }] })
    while (rt.busy()) await Bun.sleep(5)

    // Switch to reviewer mid-session without specifying input.model.
    await rt.admit({
      messageId: 'cc-m2',
      parts: [{ type: 'text', text: 'Review diff' }],
      agent: 'reviewer',
      system: 'Focus on error handling.',
    })
    expect(rt.activeAgentName()).toBe('reviewer')
    expect(mcpBridge.agentName).toBe('reviewer')
    expect(mcpBridge.listTools().map((t) => t.name)).toEqual(['web_search'])
    expect(rt.selectedModel()).toContain('anthropic/claude-opus-4-6')
    while (rt.busy()) await Bun.sleep(5)

    expect(captured).toHaveLength(2)
    expect(captured[0]?.options?.model).toBe('anthropic/claude-sonnet-4-6')
    expect((captured[0]?.options?.systemPrompt as { append?: string })?.append).toContain('coder agent')
    expect(captured[1]?.options?.model).toBe('anthropic/claude-opus-4-6')
    const revAppend = (captured[1]?.options?.systemPrompt as { append?: string })?.append ?? ''
    expect(revAppend).toContain('You are the reviewer agent. Never edit files.')
    expect(revAppend).toContain('Focus on error handling.')

    // Subagent and disabled agent targets are rejected gracefully.
    await rt.admit({ messageId: 'cc-m3', parts: [{ type: 'text', text: 'Bad switch' }], agent: 'helper' })
    expect(rt.activeAgentName()).toBe('reviewer')
    while (rt.busy()) await Bun.sleep(5)

    const state = rt.stateDoc() as { agents: { current: string; value: Array<{ name: string }> } }
    expect(state.agents.current).toBe('reviewer')
    expect(state.agents.value.map((a) => a.name)).toEqual(['coder', 'reviewer'])
  })

  test('CodexRuntime switches agent, updates mcpBridge/model, injects prompt delta on turn/start, and defers reconfigure while busy', async () => {
    const workspace = makeTempDir('cx-switch-ws-')
    const stateRoot = makeTempDir('cx-switch-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'codex',
      KORTIX_CODEX_PATH: '/usr/bin/env',
      [COMPILED_AGENT_CONFIG_ENV]: JSON.stringify(compiledFixture()),
    }
    const cfg = loadHostConfig(env)
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-cx-switch',
      agentName: 'coder',
      directory: workspace,
      stateDir: join(stateRoot, 'codex'),
      hostedTools: [stubHostedTool('web_search'), stubHostedTool('memory')],
      cloudTeam: false,
      env,
    })
    activeBridges.push(mcpBridge)
    await mcpBridge.start()

    const sentRequests: Array<{ method: string; params?: Record<string, unknown> }> = []
    let startCount = 0
    let closeCount = 0
    let notifHandler: ((n: { method: string; params?: Record<string, unknown> }) => void) | null = null
    let releaseBusyTurn!: () => void
    let holdBusyTurn = false

    const rt = new CodexRuntime({
      cfg,
      sessionId: 'sess-cx-switch',
      llmProxyPort: 4412,
      mcpBridge,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        createTransport: async () => {
          startCount += 1
          return {
            pid: 9000 + startCount,
            async sendRequest(method, params) {
              sentRequests.push({ method, params })
              if (method === 'thread/start') return { thread: { id: `cx-thr-${startCount}` } }
              if (method === 'turn/start') {
                if (holdBusyTurn) {
                  void new Promise<void>((resolve) => {
                    releaseBusyTurn = resolve
                  }).then(() => {
                    notifHandler?.({ method: 'turn/completed', params: { turn: { id: 't-busy', status: 'completed' } } })
                  })
                } else {
                  queueMicrotask(() => {
                    notifHandler?.({ method: 'turn/completed', params: { turn: { id: 't-1', status: 'completed' } } })
                  })
                }
              }
              return {}
            },
            async sendNotification() {},
            async sendResponse() {},
            onNotification(h) {
              notifHandler = h
            },
            onServerRequest() {},
            onExit() {},
            async close() {
              closeCount += 1
            },
          } satisfies CodexJsonRpcTransport
        },
      },
    })
    activeStops.push(() => rt.stop())
    await rt.start()

    expect(rt.activeAgentName()).toBe('coder')
    const threadStart = sentRequests.find((r) => r.method === 'thread/start')
    expect(String(threadStart?.params?.developerInstructions ?? '')).toContain('coder agent')

    // Turn 1 on initial agent: no redundant agent-switch delta.
    await rt.admit({ messageId: 'cx-m1', parts: [{ type: 'text', text: 'First turn' }] })
    while (rt.busy()) await Bun.sleep(5)

    // Turn 2 switches to reviewer (hold turn busy to test deferred reconfigure).
    holdBusyTurn = true
    await rt.admit({
      messageId: 'cx-m2',
      parts: [{ type: 'text', text: 'Audit changes' }],
      agent: 'reviewer',
      system: 'Check edge cases.',
    })
    expect(rt.activeAgentName()).toBe('reviewer')
    expect(mcpBridge.agentName).toBe('reviewer')
    expect(mcpBridge.listTools().map((t) => t.name)).toEqual(['web_search'])
    expect(rt.selectedModel()).toBe('anthropic/claude-opus-4-6')

    // While busy, calling reconfigure() or deferReconfigure() must NOT close transport mid-turn.
    await rt.reconfigure()
    expect(closeCount).toBe(0)
    expect(startCount).toBe(1)

    releaseBusyTurn()
    while (rt.busy()) await Bun.sleep(5)
    // Deferred reconfigure ran cleanly once idle.
    await Bun.sleep(10)
    expect(closeCount).toBe(1)
    expect(startCount).toBe(2)

    const turnStarts = sentRequests.filter((r) => r.method === 'turn/start')
    expect(turnStarts).toHaveLength(2)
    expect((turnStarts[0]?.params?.input as Array<{ text: string }>)[0]?.text).toBe('First turn')
    const turn2Text = (turnStarts[1]?.params?.input as Array<{ text: string }>)[0]?.text ?? ''
    expect(turn2Text).toContain('Active agent switched to "reviewer"')
    expect(turn2Text).toContain('You are the reviewer agent. Never edit files.')
    expect(turn2Text).toContain('Check edge cases.')
    expect(turnStarts[1]?.params?.model).toBe('anthropic/claude-opus-4-6')

    // After restart/reconfigure, thread/start uses the active agent `reviewer`.
    const secondThreadStart = sentRequests.filter((r) => r.method === 'thread/start')[1]
    expect(String(secondThreadStart?.params?.developerInstructions ?? '')).toContain('You are the reviewer agent')
    const state = rt.stateDoc() as { agents: { current: string; value: Array<{ name: string }> } }
    expect(state.agents.current).toBe('reviewer')
  })

  test('DeepSeekHarnessRuntime switches agent in-place, updates kortix.patch.yml, mcpBridge, model, and session/prompt delta', async () => {
    const workspace = makeTempDir('dsh-switch-ws-')
    const stateRoot = makeTempDir('dsh-switch-state-')
    const compiled = compiledFixture()
    compiled.agent.coder!.model = 'deepseek/deepseek-flash'
    compiled.agent.reviewer!.model = 'deepseek/deepseek-chat'
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'deepseek-harness',
      KORTIX_DSH_PATH: '/usr/bin/env',
      [COMPILED_AGENT_CONFIG_ENV]: JSON.stringify(compiled),
    }
    const cfg = loadHostConfig(env)
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-dsh-switch',
      agentName: 'coder',
      directory: workspace,
      stateDir: join(stateRoot, 'deepseek-harness'),
      hostedTools: [stubHostedTool('web_search'), stubHostedTool('memory')],
      cloudTeam: false,
      env,
    })
    activeBridges.push(mcpBridge)
    await mcpBridge.start()

    const sentRequests: Array<{ method: string; params?: Record<string, unknown> }> = []
    let spawnCount = 0

    const rt = new DeepSeekHarnessRuntime({
      cfg,
      sessionId: 'sess-dsh-switch',
      llmProxyPort: 4413,
      mcpBridge,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        createTransport: async () => {
          spawnCount += 1
          return {
            pid: 9100 + spawnCount,
            async sendRequest(method, params) {
              sentRequests.push({ method, params })
              if (method === 'initialize') return { protocolVersion: 1 }
              if (method === 'session/new') return { sessionId: `dsh-s-${spawnCount}` }
              if (method === 'session/set_config_option') return { ok: true }
              if (method === 'session/prompt') return { stopReason: 'end_turn' }
              return {}
            },
            async sendNotification() {},
            async sendResponse() {},
            onEvent() {},
            onServerRequest() {},
            onExit() {},
            async close() {},
          } satisfies DshTransport
        },
      },
    })
    activeStops.push(() => rt.stop())
    await rt.start()

    expect(rt.activeAgentName()).toBe('coder')
    expect(spawnCount).toBe(1)

    await rt.admit({ messageId: 'dsh-m1', parts: [{ type: 'text', text: 'Write code' }] })
    while (rt.busy()) await Bun.sleep(5)

    // Switch to reviewer mid-session without restarting subprocess.
    await rt.admit({
      messageId: 'dsh-m2',
      parts: [{ type: 'text', text: 'Audit PR' }],
      agent: 'reviewer',
      system: 'Report security issues.',
    })
    expect(rt.activeAgentName()).toBe('reviewer')
    expect(mcpBridge.agentName).toBe('reviewer')
    expect(mcpBridge.listTools().map((t) => t.name)).toEqual(['web_search'])
    while (rt.busy()) await Bun.sleep(5)

    expect(spawnCount).toBe(1)
    expect(rt.selectedModel()).toBe('deepseek/deepseek-chat')
    const setConfig = sentRequests.find((r) => r.method === 'session/set_config_option')
    expect(setConfig?.params?.value).toBe(JSON.stringify(['kortix', 'deepseek/deepseek-chat']))

    const yaml = readFileSync(join(stateRoot, 'deepseek-harness', 'kortix.patch.yml'), 'utf8')
    expect(yaml).toContain('You are the reviewer agent. Never edit files.')

    const prompts = sentRequests.filter((r) => r.method === 'session/prompt')
    expect(prompts).toHaveLength(2)
    expect((prompts[0]?.params?.prompt as Array<{ text: string }>)[0]?.text).toBe('Write code')
    const prompt2Text = (prompts[1]?.params?.prompt as Array<{ text: string }>)[0]?.text ?? ''
    expect(prompt2Text).toContain('Active agent switched to "reviewer"')
    expect(prompt2Text).toContain('You are the reviewer agent. Never edit files.')
    expect(prompt2Text).toContain('Report security issues.')

    const state = rt.stateDoc() as { agents: { current: string; value: Array<{ name: string }> } }
    expect(state.agents.current).toBe('reviewer')
  })

  test('HermesRuntime switches agent, updates mcpBridge/model, injects prompt delta on session/prompt, and updates stateDoc().agents', async () => {
    const workspace = makeTempDir('hm-switch-ws-')
    const stateRoot = makeTempDir('hm-switch-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'hermes',
      KORTIX_HERMES_PATH: '/usr/bin/env',
      [COMPILED_AGENT_CONFIG_ENV]: JSON.stringify(compiledFixture()),
    }
    const cfg = loadHostConfig(env)
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-hm-switch',
      agentName: 'coder',
      directory: workspace,
      stateDir: join(stateRoot, 'hermes'),
      hostedTools: [stubHostedTool('web_search'), stubHostedTool('memory')],
      cloudTeam: false,
      env,
    })
    activeBridges.push(mcpBridge)
    await mcpBridge.start()

    const sentRequests: Array<{ method: string; params?: Record<string, unknown> }> = []
    const rt = new HermesRuntime({
      cfg,
      sessionId: 'sess-hm-switch',
      llmProxyPort: 4414,
      mcpBridge,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        createTransport: async () => ({
          pid: 9200,
          async sendRequest(method, params) {
            sentRequests.push({ method, params })
            if (method === 'session/new') return { sessionId: 'hm-s-1' }
            if (method === 'session/prompt') return { stopReason: 'end_turn' }
            return {}
          },
          async sendNotification() {},
          async sendResponse() {},
          onNotification() {},
          onServerRequest() {},
          onExit() {},
          async close() {},
        } satisfies HermesAcpTransport),
      },
    })
    activeStops.push(() => rt.stop())
    await rt.start()

    expect(rt.activeAgentName()).toBe('coder')
    const sessionNew = sentRequests.find((r) => r.method === 'session/new')
    expect(String(sessionNew?.params?.developerInstructions ?? '')).toContain('coder agent')

    await rt.admit({ messageId: 'hm-m1', parts: [{ type: 'text', text: 'Plan change' }] })
    while (rt.busy()) await Bun.sleep(5)

    await rt.admit({
      messageId: 'hm-m2',
      parts: [{ type: 'text', text: 'Review PR' }],
      agent: 'reviewer',
      system: 'Check concurrency.',
    })
    expect(rt.activeAgentName()).toBe('reviewer')
    expect(mcpBridge.agentName).toBe('reviewer')
    expect(mcpBridge.listTools().map((t) => t.name)).toEqual(['web_search'])
    expect(rt.selectedModel()).toBe('anthropic/claude-opus-4-6')
    while (rt.busy()) await Bun.sleep(5)

    const prompts = sentRequests.filter((r) => r.method === 'session/prompt')
    expect(prompts).toHaveLength(2)
    expect((prompts[0]?.params?.prompt as Array<{ text: string }>)[0]?.text).toBe('Plan change')
    const prompt2Text = (prompts[1]?.params?.prompt as Array<{ text: string }>)[0]?.text ?? ''
    expect(prompt2Text).toContain('Active agent switched to "reviewer"')
    expect(prompt2Text).toContain('You are the reviewer agent. Never edit files.')
    expect(prompt2Text).toContain('Check concurrency.')
    expect(prompts[1]?.params?.model).toBe('anthropic/claude-opus-4-6')

    const state = rt.stateDoc() as { agents: { current: string; value: Array<{ name: string }> } }
    expect(state.agents.current).toBe('reviewer')
  })
})
