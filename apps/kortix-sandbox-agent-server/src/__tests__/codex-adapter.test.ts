import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadHostConfig } from '@/lib/config/config'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { LLM_PROXY_PLACEHOLDER_KEY } from '@/services/llm-proxy/llm-proxy'
import {
  harnessProtectedPathSegments,
  isHarnessInternalVariable,
  resolveHarness,
} from '@/harness/harness'
import { renderCodexConfigToml } from '@/harness/codex/config-gen'
import type { JsonRpcNotification, JsonRpcServerRequest } from '@/harness/codex/mapper'
import type { CodexJsonRpcTransport } from '@/harness/codex/runtime'
import { createCodexHarnessService } from '@/harness/codex/service'
import { HarnessMcpBridge } from '@/harness/shared/mcp-bridge'
import { resetTurnBeginRelaysForTests } from '@/harness/shared/turn-relay'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  resetKortixEventBusForTests()
  resetTurnBeginRelaysForTests()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('codex adapter', () => {
  test('registers codex definition, protected path segments, and internal variables', () => {
    const def = resolveHarness({ harness: 'codex' })
    expect(def.id).toBe('codex')
    expect(harnessProtectedPathSegments()).toContain('/codex/')
    expect(isHarnessInternalVariable('CODEX_HOME')).toBe(true)
    expect(isHarnessInternalVariable('KORTIX_CODEX_PATH')).toBe(true)
  })

  test('renders config.toml with localhost llm-proxy responses API, MCP bridge, and harness options', () => {
    const toml = renderCodexConfigToml({
      llmProxyPort: 4412,
      mcpUrl: 'http://127.0.0.1:51234/mcp',
      mcpTokenEnv: 'KORTIX_MCP_TOKEN',
      model: 'gpt-5.3-codex',
      approvalPolicy: 'never',
      sandboxMode: 'danger-full-access',
      reasoningEffort: 'high',
    })

    expect(toml).toContain('model = "gpt-5.3-codex"')
    expect(toml).toContain('model_provider = "kortix"')
    expect(toml).toContain('approval_policy = "never"')
    expect(toml).toContain('sandbox_mode = "danger-full-access"')
    expect(toml).toContain('model_reasoning_effort = "high"')
    expect(toml).toContain('base_url = "http://127.0.0.1:4412/v1"')
    expect(toml).toContain('wire_api = "responses"')
    expect(toml).toContain('env_key = "OPENAI_API_KEY"')
    expect(toml).toContain('[mcp_servers.kortix]')
    expect(toml).toContain('url = "http://127.0.0.1:51234/mcp"')
    expect(toml).toContain('bearer_token_env_var = "KORTIX_MCP_TOKEN"')
  })

  test('executes full mocked app-server JSON-RPC turn, approvals, collab agents, and OOM crash detection', async () => {
    const workspace = makeTempDir('cx-ws-')
    const stateRoot = makeTempDir('cx-state-')
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-cx-1',
      agentName: 'default',
      directory: workspace,
      stateDir: join(stateRoot, 'codex'),
      hostedTools: [],
      cloudTeam: false,
    })
    const mcpInfo = await mcpBridge.start()

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'codex',
      KORTIX_CODEX_PATH: '/usr/bin/env',
      KORTIX_HARNESS_OPTIONS: JSON.stringify({
        approval_policy: 'on-request',
        sandbox_mode: 'workspace-write',
        reasoning_effort: 'high',
        subagent_isolation: 'auto',
      }),
      KORTIX_MODEL: 'openai/gpt-5.3-codex',
      KORTIX_TOKEN: 'kortix_sbx_secret_should_strip',
      BASH_ENV: '/dev/shm/agent-env.sh',
      ENV: '/tmp/should-strip-env',
      OPENAI_API_KEY: 'sk-openai-real-should-strip',
    }
    const cfg = loadHostConfig(env)

    let spawnedEnv: Record<string, string> = {}
    const sentRequests: Array<{ method: string; params?: Record<string, unknown> }> = []
    const sentResponses: Array<{ id: number | string; result: unknown }> = []
    const turnEndCalls: Array<{ status: string; messageId: string | null }> = []
    let resolveTurnEnded!: () => void
    const turnEnded = new Promise<void>((resolve) => {
      resolveTurnEnded = resolve
    })
    let notifHandler: ((n: JsonRpcNotification) => void) | null = null
    let reqHandler: ((r: JsonRpcServerRequest) => void) | null = null
    const handlers: { onExit: ((info: { exitCode: number | null; signal: string | null }) => void) | null } = { onExit: null }

    const service = createCodexHarnessService(cfg, undefined, {
      sessionId: 'sess-cx-1',
      llmProxyPort: 4412,
      mcpBridge,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async (info) => {
          turnEndCalls.push({ status: info.status, messageId: info.messageId })
          resolveTurnEnded()
          return true
        },
        createTransport: async ({ env: subEnv }) => {
          spawnedEnv = subEnv
          const transport: CodexJsonRpcTransport = {
            pid: 4242,
            async sendRequest(method, params) {
              sentRequests.push({ method, params })
              if (method === 'thread/start') {
                notifHandler?.({ method: 'thread/started', params: { thread: { id: 'thr-codex-1' } } })
                return { thread: { id: 'thr-codex-1' } }
              }
              if (method === 'turn/start') {
                queueMicrotask(async () => {
                  notifHandler?.({ method: 'turn/started', params: { turn: { id: 'turn-cx-1' } } })
                  notifHandler?.({
                    method: 'item/reasoning/delta',
                    params: { itemId: 'rsn-1', delta: 'Planning refactor...' },
                  })
                  notifHandler?.({
                    method: 'item/commandExecution/started',
                    params: { itemId: 'cmd-1', command: 'bun test', cwd: workspace },
                  })
                  // Trigger approval server request and resolve via turns.replyPermission.
                  reqHandler?.({
                    id: 'appr-1',
                    method: 'item/commandExecution/requestApproval',
                    params: { itemId: 'cmd-1', command: 'bun test' },
                  })
                  await Bun.sleep(15)
                  await service.turns.replyPermission('appr-1', { reply: 'once' })
                  notifHandler?.({
                    method: 'item/commandExecution/completed',
                    params: { itemId: 'cmd-1', exitCode: 0, aggregatedOutput: 'All passed' },
                  })
                  notifHandler?.({
                    method: 'item/started',
                    params: {
                      item: {
                        type: 'collabAgentToolCall',
                        id: 'col-1',
                        tool: 'spawn_agent',
                        receiverThreadIds: ['sub-thr-1'],
                        prompt: 'Audit tests',
                      },
                    },
                  })
                  notifHandler?.({
                    method: 'item/completed',
                    params: {
                      item: {
                        type: 'collabAgentToolCall',
                        id: 'col-1',
                        tool: 'spawn_agent',
                        receiverThreadIds: ['sub-thr-1'],
                        agentsStates: { 'sub-thr-1': { status: 'completed', message: 'Tests audited' } },
                      },
                    },
                  })
                  notifHandler?.({
                    method: 'item/agentMessage/delta',
                    params: { itemId: 'am-1', delta: 'All checks passed.' },
                  })
                  notifHandler?.({
                    method: 'turn/completed',
                    params: { turn: { id: 'turn-cx-1', status: 'completed' } },
                  })
                })
                return { turn: { id: 'turn-cx-1' } }
              }
              return {}
            },
            async sendNotification() {},
            async sendResponse(id, result) {
              sentResponses.push({ id, result })
            },
            onNotification(handler) {
              notifHandler = handler
            },
            onServerRequest(handler) {
              reqHandler = handler
            },
            onExit(handler) {
              handlers.onExit = handler
            },
            async close() {},
          }
          return transport
        },
      },
    })

    await service.lifecycle.start()
    try {
      expect(spawnedEnv.KORTIX_TOKEN).toBeUndefined()
      expect(spawnedEnv.BASH_ENV).toBeUndefined()
      expect(spawnedEnv.ENV).toBeUndefined()
      expect(spawnedEnv.OPENAI_API_KEY).toBe(LLM_PROXY_PLACEHOLDER_KEY)
      expect(spawnedEnv.OPENAI_BASE_URL).toBe('http://127.0.0.1:4412/v1')
      expect(spawnedEnv.KORTIX_MCP_TOKEN).toBe(mcpInfo.token)
      expect(spawnedEnv.CODEX_HOME).toBe(join(stateRoot, 'codex'))

      const writtenToml = readFileSync(join(stateRoot, 'codex', 'config.toml'), 'utf8')
      expect(writtenToml).toContain('wire_api = "responses"')
      expect(writtenToml).toContain(mcpInfo.url)

      const promptRes = await service.turns.prompt('sess-cx-1', {
        messageId: 'msg-cx-1',
        parts: [{ type: 'text', text: 'Run checks' }],
      })
      expect(promptRes.status).toBe(202)

      await turnEnded
      await Bun.sleep(0)
      expect(turnEndCalls).toEqual([{ status: 'idle', messageId: 'msg-cx-1' }])
      expect(service.runtime()?.busy()).toBe(false)

      expect(sentRequests.some((r) => r.method === 'initialize')).toBe(true)
      expect(sentRequests.some((r) => r.method === 'thread/start')).toBe(true)
      expect(sentResponses).toContainEqual({ id: 'appr-1', result: { decision: 'accept' } })

      const logRes = await service.turns.readLog({ threadId: null, afterSeq: null, beforeSeq: null, limit: 20 })
      expect(logRes.status).toBe(200)
      const msgs = (logRes.body as { messages: Array<{ role: string; status: string; blocks: Array<{ type: string; text?: string }> }> }).messages
      expect(msgs).toHaveLength(2)
      expect(msgs[1]?.status).toBe('complete')
      expect(msgs[1]?.blocks.some((b) => b.type === 'text' && b.text === 'All checks passed.')).toBe(true)
      expect(msgs[1]?.blocks.some((b) => b.type === 'tool_call')).toBe(true)

      const rt = service.runtime()!
      const state = rt.stateDoc() as { multi_agent: { agents: Array<{ id: string; liveness: string; summary?: string }> } }
      const collabNode = state.multi_agent.agents.find((a) => a.id === 'sub-thr-1')
      expect(collabNode?.liveness).toBe('completed')
      expect(collabNode?.summary).toBe('Tests audited')

      // Simulate SIGKILL / exit 137 OOM crash -> liveness becomes crashed + oom_killed.
      handlers.onExit?.({ exitCode: 137, signal: null })
      const crashedState = rt.stateDoc() as { multi_agent: { agents: Array<{ id: string; liveness: string; error_code?: string }> } }
      const leadNode = crashedState.multi_agent.agents.find((a) => a.id === 'sess-cx-1')
      expect(leadNode?.liveness).toBe('crashed')
      expect(leadNode?.error_code).toBe('oom_killed')
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('preserves crashed/oom_killed on exit 137 during active turn, closes streaming message on abort, and enforces separate isolation', async () => {
    const workspace = makeTempDir('cx-oom-ws-')
    const stateRoot = makeTempDir('cx-oom-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'codex',
      KORTIX_CODEX_PATH: '/usr/bin/env',
      KORTIX_HARNESS_OPTIONS: JSON.stringify({ subagent_isolation: 'separate' }),
    }
    const cfg = loadHostConfig(env)

    const handlers: {
      onNotification: ((n: JsonRpcNotification) => void) | null
      onExit: ((info: { exitCode: number | null; signal: string | null }) => void) | null
    } = { onNotification: null, onExit: null }
    let resolveTurnEnd!: () => void
    let turnEndPromise = new Promise<void>((resolve) => {
      resolveTurnEnd = resolve
    })
    const turnEndStatuses: string[] = []
    const threadStartParams: Array<Record<string, unknown> | undefined> = []

    const service = createCodexHarnessService(cfg, undefined, {
      sessionId: 'sess-cx-oom',
      llmProxyPort: 4412,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async (info) => {
          turnEndStatuses.push(info.status)
          resolveTurnEnd()
          return true
        },
        createTransport: async () => ({
          pid: 9999,
          async sendRequest(method, params) {
            if (method === 'thread/start') {
              threadStartParams.push(params)
              handlers.onNotification?.({ method: 'thread/started', params: { thread: { id: 'thr-oom' } } })
              return { thread: { id: 'thr-oom' } }
            }
            if (method === 'turn/start') {
              handlers.onNotification?.({ method: 'turn/started', params: { turn: { id: 'turn-oom' } } })
              return { turn: { id: 'turn-oom' } }
            }
            return {}
          },
          async sendNotification() {},
          async sendResponse() {},
          onNotification(h) {
            handlers.onNotification = h
          },
          onServerRequest() {},
          onExit(h) {
            handlers.onExit = h
          },
          async close() {},
        }),
      },
    })

    await service.lifecycle.start()
    try {
      const writtenToml = readFileSync(join(stateRoot, 'codex', 'config.toml'), 'utf8')
      expect(writtenToml).toContain('[features]\nmulti_agent = false')
      expect(String(threadStartParams[0]?.developerInstructions ?? '')).toContain('isolated cloud sandbox')

      // 1) Simulate exit code 137 while turn is actively awaiting outcomePromise.
      await service.turns.prompt('sess-cx-oom', {
        messageId: 'msg-oom-1',
        parts: [{ type: 'text', text: 'Trigger OOM' }],
      })
      await Bun.sleep(10)
      handlers.onExit?.({ exitCode: 137, signal: null })
      await turnEndPromise
      await Bun.sleep(0)

      expect(service.runtime()?.busy()).toBe(false)
      expect(turnEndStatuses).toEqual(['error'])
      const crashedState = service.runtime()!.stateDoc() as {
        multi_agent: { agents: Array<{ id: string; liveness: string; error_code?: string }> }
      }
      const leadNode = crashedState.multi_agent.agents.find((a) => a.id === 'sess-cx-oom')
      expect(leadNode?.liveness).toBe('crashed')
      expect(leadNode?.error_code).toBe('oom_killed')

      // 2) Restart and test abort() closes still-streaming assistant message.
      turnEndPromise = new Promise<void>((resolve) => {
        resolveTurnEnd = resolve
      })
      await service.turns.prompt('sess-cx-oom', {
        messageId: 'msg-abort-1',
        parts: [{ type: 'text', text: 'Run until aborted' }],
      })
      await Bun.sleep(10)
      handlers.onNotification?.({ method: 'item/agentMessage/delta', params: { itemId: 'am-a1', delta: 'Partial output' } })
      await service.turns.abort('sess-cx-oom')
      await turnEndPromise
      await Bun.sleep(0)

      expect(service.runtime()?.busy()).toBe(false)
      const logRes = await service.turns.readLog({ threadId: null, afterSeq: null, beforeSeq: null, limit: 20 })
      const msgs = (logRes.body as { messages: Array<{ role: string; status: string }> }).messages
      const lastAssistant = msgs.filter((m) => m.role === 'assistant').at(-1)
      expect(lastAssistant?.status).toBe('aborted')
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('keeps HarnessMcpBridge alive across reconfigure and restart without throwing HarnessMcpBridge has not started', async () => {
    const workspace = makeTempDir('cx-reconf-ws-')
    const stateRoot = makeTempDir('cx-reconf-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'codex',
      KORTIX_CODEX_PATH: '/usr/bin/env',
      KORTIX_MODEL: 'openai/gpt-5.4',
    }
    const cfg = loadHostConfig(env)
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-cx-reconf',
      agentName: 'default',
      directory: workspace,
      stateDir: join(stateRoot, 'codex'),
      cloudTeam: false,
    })
    const initialMcp = await mcpBridge.start()
    let startCount = 0

    const service = createCodexHarnessService(cfg, undefined, {
      sessionId: 'sess-cx-reconf',
      llmProxyPort: 4412,
      mcpBridge,
      env,
      hooks: {
        createTransport: async () => {
          startCount += 1
          return {
            pid: 9000 + startCount,
            async sendRequest(method) {
              if (method === 'thread/start') return { thread: { id: `cx-reconf-${startCount}` } }
              return {}
            },
            async sendNotification() {},
            async sendResponse() {},
            onNotification() {},
            onServerRequest() {},
            onExit() {},
            async close() {},
          } satisfies CodexJsonRpcTransport
        },
      },
    })

    await service.lifecycle.start()
    try {
      env.KORTIX_MODEL = 'openai/codex-mini-latest'
      await service.runtime()!.reconfigure()
      expect(startCount).toBe(2)
      expect(service.lifecycle.getState()).toBe('ok')
      expect(mcpBridge.url).toBe(initialMcp.url)
      const toml = readFileSync(join(stateRoot, 'codex', 'config.toml'), 'utf8')
      expect(toml).toContain(initialMcp.url)
      expect(toml).toContain('model = "openai/codex-mini-latest"')
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('normalizes kortix/ prefix consistently across config.toml, thread/start, and turn/start', async () => {
    const workspace = makeTempDir('cx-norm-ws-')
    const stateRoot = makeTempDir('cx-norm-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'codex',
      KORTIX_CODEX_PATH: '/usr/bin/env',
      KORTIX_MODEL: 'kortix/openai/gpt-6.2-sol',
    }
    const cfg = loadHostConfig(env)

    let notifHandler: ((n: JsonRpcNotification) => void) | null = null
    const sentRequests: Array<{ method: string; params?: Record<string, unknown> }> = []
    let resolveTurnEnd!: () => void
    let turnEndPromise = new Promise<void>((resolve) => {
      resolveTurnEnd = resolve
    })

    const service = createCodexHarnessService(cfg, undefined, {
      sessionId: 'sess-cx-norm',
      llmProxyPort: 4412,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => {
          resolveTurnEnd()
          return true
        },
        createTransport: async () => ({
          pid: 9300,
          async sendRequest(method, params) {
            sentRequests.push({ method, params })
            if (method === 'thread/start') return { thread: { id: 'thr-norm-1' } }
            if (method === 'turn/start') {
              queueMicrotask(() => {
                notifHandler?.({
                  method: 'turn/completed',
                  params: { turn: { id: 'turn-norm', status: 'completed' } },
                })
              })
              return { turn: { id: 'turn-norm' } }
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
          async close() {},
        }),
      },
    })

    expect(
      renderCodexConfigToml({
        llmProxyPort: 4412,
        model: 'kortix/aicodewith/gpt-6.2-sol',
      }),
    ).toContain('model = "aicodewith/gpt-6.2-sol"')

    await service.lifecycle.start()
    try {
      const toml = readFileSync(join(stateRoot, 'codex', 'config.toml'), 'utf8')
      expect(toml).toContain('model = "openai/gpt-6.2-sol"')
      expect(sentRequests.find((r) => r.method === 'thread/start')?.params?.model).toBe('openai/gpt-6.2-sol')

      await service.turns.prompt('sess-cx-norm', {
        messageId: 'msg-cx-norm-1',
        parts: [{ type: 'text', text: 'Turn 1' }],
        model: { providerID: 'deepseek', modelID: 'deepseek-flash' },
      })
      await turnEndPromise

      turnEndPromise = new Promise<void>((resolve) => {
        resolveTurnEnd = resolve
      })
      await service.turns.prompt('sess-cx-norm', {
        messageId: 'msg-cx-norm-2',
        parts: [{ type: 'text', text: 'Turn 2' }],
        model: { providerID: 'kortix', modelID: 'aicodewith/gpt-6.2-sol' },
      })
      await turnEndPromise

      turnEndPromise = new Promise<void>((resolve) => {
        resolveTurnEnd = resolve
      })
      await service.turns.prompt('sess-cx-norm', {
        messageId: 'msg-cx-norm-3',
        parts: [{ type: 'text', text: 'Turn 3' }],
        model: { providerID: 'aicodewith', modelID: 'gpt-6.2-sol' },
      })
      await turnEndPromise

      const turnModels = sentRequests.filter((r) => r.method === 'turn/start').map((r) => r.params?.model)
      expect(turnModels).toEqual(['deepseek/deepseek-flash', 'aicodewith/gpt-6.2-sol', 'aicodewith/gpt-6.2-sol'])
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('handles mcpServer/elicitation/request for kortix immediately and routes external MCP servers through ExternalAskBroker', async () => {
    const workspace = makeTempDir('cx-mcp-elig-ws-')
    const stateRoot = makeTempDir('cx-mcp-elig-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'codex',
      KORTIX_CODEX_PATH: '/usr/bin/env',
      KORTIX_HARNESS_OPTIONS: JSON.stringify({ approval_policy: 'on-request' }),
    }
    const cfg = loadHostConfig(env)

    const sentResponses: Array<{ id: number | string; result: unknown }> = []
    const handlers: { onServerRequest: ((r: JsonRpcServerRequest) => void) | null } = { onServerRequest: null }

    const service = createCodexHarnessService(cfg, undefined, {
      sessionId: 'sess-cx-mcp-elig',
      llmProxyPort: 4412,
      env,
      hooks: {
        createTransport: async () => ({
          pid: 9500,
          async sendRequest(method) {
            if (method === 'thread/start') return { thread: { id: 'thr-mcp-elig' } }
            return {}
          },
          async sendNotification() {},
          async sendResponse(id, result) {
            sentResponses.push({ id, result })
          },
          onNotification() {},
          onServerRequest(h) {
            handlers.onServerRequest = h
          },
          onExit() {},
          async close() {},
        }),
      },
    })

    await service.lifecycle.start()
    try {
      // 1) Trusted platform 'kortix' MCP bridge server auto-accepts immediately.
      handlers.onServerRequest?.({
        id: 'elic-kortix-1',
        method: 'mcpServer/elicitation/request',
        params: { serverName: 'kortix', message: 'Allow kortix tool' },
      })
      await Bun.sleep(5)
      expect(sentResponses).toContainEqual({ id: 'elic-kortix-1', result: { action: 'accept' } })
      expect(service.runtime()!.asks.listPermissions()).toHaveLength(0)

      // 2) External MCP server routes through ExternalAskBroker: 'once' -> accept.
      handlers.onServerRequest?.({
        id: 'elic-ext-allow',
        method: 'mcpServer/elicitation/request',
        params: { serverName: 'github', message: 'Create issue' },
      })
      await Bun.sleep(10)
      expect(service.runtime()!.asks.listPermissions().map((p) => p.id)).toContain('elic-ext-allow')
      await service.turns.replyPermission('elic-ext-allow', { reply: 'once' })
      await Bun.sleep(5)
      expect(sentResponses).toContainEqual({ id: 'elic-ext-allow', result: { action: 'accept' } })

      // 3) External MCP server routes through ExternalAskBroker: 'reject' -> decline.
      handlers.onServerRequest?.({
        id: 'elic-ext-deny',
        method: 'mcpServer/elicitation/request',
        params: { server: 'github', message: 'Delete repo' },
      })
      await Bun.sleep(10)
      expect(service.runtime()!.asks.listPermissions().map((p) => p.id)).toContain('elic-ext-deny')
      await service.turns.replyPermission('elic-ext-deny', { reply: 'reject' })
      await Bun.sleep(5)
      expect(sentResponses).toContainEqual({ id: 'elic-ext-deny', result: { action: 'decline' } })

      // 4) item/permissions/requestApproval maps 'always' -> session scope and 'reject' -> empty permissions.
      handlers.onServerRequest?.({
        id: 'perm-req-allow',
        method: 'item/permissions/requestApproval',
        params: { permissions: { network: { enabled: true } } },
      })
      await Bun.sleep(10)
      expect(service.runtime()!.asks.listPermissions().map((p) => p.id)).toContain('perm-req-allow')
      await service.turns.replyPermission('perm-req-allow', { reply: 'always' })
      await Bun.sleep(5)
      expect(sentResponses).toContainEqual({
        id: 'perm-req-allow',
        result: { permissions: { network: { enabled: true } }, scope: 'session' },
      })
    } finally {
      await service.lifecycle.stop()
    }
  })
})
