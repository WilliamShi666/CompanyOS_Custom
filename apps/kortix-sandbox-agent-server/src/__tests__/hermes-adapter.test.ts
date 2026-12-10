import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COMPILED_AGENT_CONFIG_ENV } from '@kortix/api-contract/compiled-agent-config-env'
import { loadHostConfig } from '@/lib/config/config'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { LLM_PROXY_PLACEHOLDER_KEY } from '@/services/llm-proxy/llm-proxy'
import {
  harnessProtectedPathSegments,
  isHarnessInternalVariable,
  resolveHarness,
} from '@/harness/harness'
import type { HermesJsonRpcNotification, HermesJsonRpcServerRequest } from '@/harness/hermes/mapper'
import type { HermesAcpTransport } from '@/harness/hermes/runtime'
import { createHermesHarnessService } from '@/harness/hermes/service'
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

describe('hermes adapter', () => {
  test('registers hermes definition, protected path segments, and internal variables', () => {
    const def = resolveHarness({ harness: 'hermes' })
    expect(def.id).toBe('hermes')
    expect(harnessProtectedPathSegments()).toContain('/hermes/')
    expect(isHarnessInternalVariable('HERMES_HOME')).toBe(true)
    expect(isHarnessInternalVariable('KORTIX_HERMES_PATH')).toBe(true)
  })

  test('executes hermes acp JSON-RPC turn, forwards profile/toolsets/mcpServers, normalizes delegate_task, and strips secrets', async () => {
    const workspace = makeTempDir('hm-ws-')
    const stateRoot = makeTempDir('hm-state-')
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-hm-1',
      agentName: 'default',
      directory: workspace,
      stateDir: join(stateRoot, 'hermes'),
      hostedTools: [],
      cloudTeam: false,
    })
    const mcpInfo = await mcpBridge.start()

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'hermes',
      KORTIX_HERMES_PATH: '/usr/bin/env',
      KORTIX_HARNESS_OPTIONS: JSON.stringify({
        profile: 'coding-fast',
        enabled_toolsets: ['terminal', 'file', 'delegate_task'],
        subagent_isolation: 'auto',
      }),
      KORTIX_MODEL: 'qwen/qwen3-coder',
      KORTIX_TOKEN: 'kortix_sbx_secret_should_strip',
      BASH_ENV: '/dev/shm/agent-env.sh',
      ENV: '/tmp/should-strip-env',
      OPENAI_API_KEY: 'sk-openai-real-should-strip',
    }
    const cfg = loadHostConfig(env)

    let spawnedEnv: Record<string, string> = {}
    let spawnedArgs: string[] = []
    const sentRequests: Array<{ method: string; params?: Record<string, unknown> }> = []
    const sentResponses: Array<{ id: number | string; result: unknown }> = []
    const turnEndCalls: Array<{ status: string; messageId: string | null }> = []
    let resolveTurnEnded!: () => void
    const turnEnded = new Promise<void>((resolve) => {
      resolveTurnEnded = resolve
    })
    let notifHandler: ((n: HermesJsonRpcNotification) => void) | null = null
    let reqHandler: ((r: HermesJsonRpcServerRequest) => void) | null = null

    const service = createHermesHarnessService(cfg, undefined, {
      sessionId: 'sess-hm-1',
      llmProxyPort: 4422,
      mcpBridge,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async (info) => {
          turnEndCalls.push({ status: info.status, messageId: info.messageId })
          resolveTurnEnded()
          return true
        },
        createTransport: async ({ args, env: subEnv }) => {
          spawnedArgs = args
          spawnedEnv = subEnv
          const transport: HermesAcpTransport = {
            pid: 6262,
            async sendRequest(method, params) {
              sentRequests.push({ method, params })
              if (method === 'session/new') {
                return { sessionId: 'hermes-acp-sess-1' }
              }
              if (method === 'session/prompt') {
                notifHandler?.({
                  method: 'session/update',
                  params: {
                    sessionId: 'hermes-acp-sess-1',
                    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Analyzing task...' } },
                  },
                })
                notifHandler?.({
                  method: 'session/update',
                  params: {
                    sessionId: 'hermes-acp-sess-1',
                    update: {
                      sessionUpdate: 'tool_call',
                      toolCallId: 'tc-hm-1',
                      title: 'delegate_task',
                      toolName: 'delegate_task',
                      kind: 'task',
                      rawInput: { name: 'researcher', goal: 'Inspect logs' },
                    },
                  },
                })
                reqHandler?.({
                  id: 'hm-appr-1',
                  method: 'session/request_permission',
                  params: { toolCall: { toolCallId: 'tc-hm-1', title: 'delegate_task' } },
                })
                await Bun.sleep(15)
                await service.turns.replyPermission('hm-appr-1', { reply: 'once' })
                notifHandler?.({
                  method: 'session/update',
                  params: {
                    sessionId: 'hermes-acp-sess-1',
                    update: {
                      sessionUpdate: 'tool_call_update',
                      toolCallId: 'tc-hm-1',
                      status: 'completed',
                      rawOutput: 'Logs clean',
                    },
                  },
                })
                notifHandler?.({
                  method: 'session/update',
                  params: {
                    sessionId: 'hermes-acp-sess-1',
                    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hermes finished.' } },
                  },
                })
                return { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20 } }
              }
              return {}
            },
            async sendNotification() {},
            async sendResponse(id, result) {
              sentResponses.push({ id, result })
            },
            onNotification(h) {
              notifHandler = h
            },
            onServerRequest(h) {
              reqHandler = h
            },
            onExit() {},
            async close() {},
          }
          return transport
        },
      },
    })

    await service.lifecycle.start()
    try {
      expect(spawnedArgs).toEqual(['acp', '--accept-hooks'])
      expect(spawnedEnv.KORTIX_TOKEN).toBeUndefined()
      expect(spawnedEnv.BASH_ENV).toBeUndefined()
      expect(spawnedEnv.ENV).toBeUndefined()
      expect(spawnedEnv.OPENAI_API_KEY).toBe(LLM_PROXY_PLACEHOLDER_KEY)
      expect(spawnedEnv.OPENAI_BASE_URL).toBe('http://127.0.0.1:4422/v1')
      expect(spawnedEnv.HERMES_INFERENCE_PROVIDER).toBe('custom')
      expect(spawnedEnv.CUSTOM_BASE_URL).toBe('http://127.0.0.1:4422/v1')
      expect(spawnedEnv.KORTIX_MCP_TOKEN).toBe(mcpInfo.token)
      expect(spawnedEnv.HERMES_HOME).toBe(join(stateRoot, 'hermes'))
      const configYamlPath = join(stateRoot, 'hermes', 'config.yaml')
      expect(existsSync(configYamlPath)).toBe(true)
      const configYaml = readFileSync(configYamlPath, 'utf8')
      expect(configYaml).toContain('provider: custom')
      expect(configYaml).toContain('base_url: http://127.0.0.1:4422/v1')
      expect(configYaml).toContain(`api_key: ${LLM_PROXY_PLACEHOLDER_KEY}`)
      expect(configYaml).toContain('api_mode: chat_completions')

      const sessionNew = sentRequests.find((r) => r.method === 'session/new')
      expect(sessionNew?.params?.profile).toBe('coding-fast')
      expect(sessionNew?.params?.enabled_toolsets).toEqual(['terminal', 'file', 'delegate_task'])
      expect(sessionNew?.params?.mcpServers).toEqual([
        {
          name: 'kortix',
          type: 'http',
          url: mcpInfo.url,
          headers: [{ name: 'Authorization', value: `Bearer ${mcpInfo.token}` }],
        },
      ])

      const promptRes = await service.turns.prompt('sess-hm-1', {
        messageId: 'msg-hm-1',
        parts: [{ type: 'text', text: 'Inspect logs' }],
      })
      expect(promptRes.status).toBe(202)

      await turnEnded
      await Bun.sleep(0)
      expect(turnEndCalls).toEqual([{ status: 'idle', messageId: 'msg-hm-1' }])
      expect(service.runtime()?.busy()).toBe(false)
      expect(sentResponses).toContainEqual({
        id: 'hm-appr-1',
        result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
      })

      const logRes = await service.turns.readLog({ threadId: null, afterSeq: null, beforeSeq: null, limit: 20 })
      const msgs = (logRes.body as { messages: Array<{ role: string; status: string; blocks: Array<{ type: string; text?: string }> }> }).messages
      expect(msgs).toHaveLength(2)
      expect(msgs[1]?.status).toBe('complete')
      expect(msgs[1]?.blocks.some((b) => b.type === 'text' && b.text === 'Hermes finished.')).toBe(true)

      const state = service.runtime()!.stateDoc() as {
        multi_agent: { agents: Array<{ id: string; role: string; liveness: string; summary?: string }> }
      }
      const delegateNode = state.multi_agent.agents.find((a) => a.id === 'tc-hm-1')
      expect(delegateNode).toMatchObject({
        id: 'tc-hm-1',
        role: 'subagent',
        liveness: 'completed',
        summary: 'Logs clean',
      })
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('enforces separate subagent isolation, preserves crashed/oom_killed on exit 137, and closes streaming on abort', async () => {
    const workspace = makeTempDir('hm-oom-ws-')
    const stateRoot = makeTempDir('hm-oom-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'hermes',
      KORTIX_HERMES_PATH: '/usr/bin/env',
      KORTIX_HARNESS_OPTIONS: JSON.stringify({
        profile: 'strict',
        enabled_toolsets: ['terminal', 'delegate_task', 'file'],
        subagent_isolation: 'separate',
      }),
    }
    const cfg = loadHostConfig(env)

    const handlers: {
      onNotification: ((n: HermesJsonRpcNotification) => void) | null
      onExit: ((info: { exitCode: number | null; signal: string | null }) => void) | null
    } = { onNotification: null, onExit: null }
    let resolveTurnEnd!: () => void
    let turnEndPromise = new Promise<void>((resolve) => {
      resolveTurnEnd = resolve
    })
    const turnEndStatuses: string[] = []
    let capturedArgs: string[] = []
    let capturedSessionNewParams: Record<string, unknown> | undefined

    const service = createHermesHarnessService(cfg, undefined, {
      sessionId: 'sess-hm-oom',
      llmProxyPort: 4422,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async (info) => {
          turnEndStatuses.push(info.status)
          resolveTurnEnd()
          return true
        },
        createTransport: async ({ args }) => {
          capturedArgs = args
          return {
            pid: 8383,
            async sendRequest(method, params) {
              if (method === 'session/new') {
                capturedSessionNewParams = params
                return { sessionId: 'hm-oom-sess' }
              }
              if (method === 'session/prompt') {
                // Keep pending until exit or abort.
                return new Promise(() => {})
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
          }
        },
      },
    })

    await service.lifecycle.start()
    try {
      expect(capturedArgs).toEqual(['acp', '--accept-hooks'])
      expect(capturedSessionNewParams?.enabled_toolsets).toEqual(['terminal', 'file'])
      expect(capturedSessionNewParams?.disabled_toolsets).toEqual(['delegate_task'])
      expect(String(capturedSessionNewParams?.developerInstructions ?? '')).toContain('isolated cloud sandbox')

      // 1) Exit code 137 during active turn -> crashed / oom_killed preserved.
      await service.turns.prompt('sess-hm-oom', {
        messageId: 'msg-hm-oom-1',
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
      const leadNode = crashedState.multi_agent.agents.find((a) => a.id === 'sess-hm-oom')
      expect(leadNode?.liveness).toBe('crashed')
      expect(leadNode?.error_code).toBe('oom_killed')

      // 2) Abort closes dangling streaming assistant message.
      turnEndPromise = new Promise<void>((resolve) => {
        resolveTurnEnd = resolve
      })
      await service.turns.prompt('sess-hm-oom', {
        messageId: 'msg-hm-abort-1',
        parts: [{ type: 'text', text: 'Abort me' }],
      })
      await Bun.sleep(10)
      handlers.onNotification?.({
        method: 'session/update',
        params: {
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial Hermes' } },
        },
      })
      await service.turns.abort('sess-hm-oom')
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

  test('clears activeTurn and busy() even when onTurnEnd throws', async () => {
    const workspace = makeTempDir('hm-fin-ws-')
    const stateRoot = makeTempDir('hm-fin-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'hermes',
      KORTIX_HERMES_PATH: '/usr/bin/env',
    }
    const cfg = loadHostConfig(env)

    let resolveTurnEndHit!: () => void
    const turnEndHit = new Promise<void>((resolve) => {
      resolveTurnEndHit = resolve
    })

    const service = createHermesHarnessService(cfg, undefined, {
      sessionId: 'sess-hm-finally',
      llmProxyPort: 4422,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => {
          resolveTurnEndHit()
          throw new Error('simulated hermes relay end failure')
        },
        createTransport: async () => ({
          pid: 8484,
          async sendRequest(method) {
            if (method === 'session/new') return { sessionId: 'hm-fin-sess' }
            if (method === 'session/prompt') {
              return { stopReason: 'end_turn' }
            }
            return {}
          },
          async sendNotification() {},
          async sendResponse() {},
          onNotification() {},
          onServerRequest() {},
          onExit() {},
          async close() {},
        }),
      },
    })

    await service.lifecycle.start()
    try {
      await service.turns.prompt('sess-hm-finally', {
        messageId: 'msg-hm-fin-1',
        parts: [{ type: 'text', text: 'Fail end hook' }],
      })
      await turnEndHit
      await Bun.sleep(10)
      expect(service.runtime()?.busy()).toBe(false)
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('keeps HarnessMcpBridge alive across reconfigure and restart and updates config.yaml', async () => {
    const workspace = makeTempDir('hm-reconf-ws-')
    const stateRoot = makeTempDir('hm-reconf-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'hermes',
      KORTIX_HERMES_PATH: '/usr/bin/env',
      KORTIX_MODEL: 'deepseek/deepseek-flash',
    }
    const cfg = loadHostConfig(env)
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-hm-reconf',
      agentName: 'default',
      directory: workspace,
      stateDir: join(stateRoot, 'hermes'),
      cloudTeam: false,
    })
    const initialMcp = await mcpBridge.start()
    let startCount = 0
    const seenSessionNewUrls: string[] = []

    const service = createHermesHarnessService(cfg, undefined, {
      sessionId: 'sess-hm-reconf',
      llmProxyPort: 4414,
      mcpBridge,
      env,
      hooks: {
        createTransport: async () => {
          startCount += 1
          return {
            pid: 9200 + startCount,
            async sendRequest(method, params) {
              if (method === 'session/new') {
                const servers = params?.mcpServers as Array<{ url?: string }> | undefined
                if (servers?.[0]?.url) seenSessionNewUrls.push(servers[0].url)
                return { sessionId: `hm-reconf-${startCount}` }
              }
              return {}
            },
            async sendNotification() {},
            async sendResponse() {},
            onNotification() {},
            onServerRequest() {},
            onExit() {},
            async close() {},
          } satisfies HermesAcpTransport
        },
      },
    })

    await service.lifecycle.start()
    try {
      env.KORTIX_MODEL = 'anthropic/claude-sonnet-4-6'
      await service.runtime()!.reconfigure()
      expect(startCount).toBe(2)
      expect(service.lifecycle.getState()).toBe('ok')
      expect(mcpBridge.url).toBe(initialMcp.url)
      expect(seenSessionNewUrls).toEqual([initialMcp.url, initialMcp.url])
      const configYaml = readFileSync(join(stateRoot, 'hermes', 'config.yaml'), 'utf8')
      expect(configYaml).toContain('default: "anthropic/claude-sonnet-4-6"')
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('normalizes kortix/ prefix consistently across config.yaml, session/new, and session/prompt', async () => {
    const workspace = makeTempDir('hm-norm-ws-')
    const stateRoot = makeTempDir('hm-norm-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'hermes',
      KORTIX_HERMES_PATH: '/usr/bin/env',
      KORTIX_MODEL: 'kortix/deepseek/deepseek-flash',
    }
    const cfg = loadHostConfig(env)

    const sentRequests: Array<{ method: string; params?: Record<string, unknown> }> = []
    let resolveTurnEnd!: () => void
    let turnEndPromise = new Promise<void>((resolve) => {
      resolveTurnEnd = resolve
    })

    const service = createHermesHarnessService(cfg, undefined, {
      sessionId: 'sess-hm-norm',
      llmProxyPort: 4414,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => {
          resolveTurnEnd()
          return true
        },
        createTransport: async () => ({
          pid: 9400,
          async sendRequest(method, params) {
            sentRequests.push({ method, params })
            if (method === 'session/new') return { sessionId: 'hm-norm-sess' }
            if (method === 'session/prompt') return { stopReason: 'end_turn' }
            return {}
          },
          async sendNotification() {},
          async sendResponse() {},
          onNotification() {},
          onServerRequest() {},
          onExit() {},
          async close() {},
        }),
      },
    })

    await service.lifecycle.start()
    try {
      const configYaml = readFileSync(join(stateRoot, 'hermes', 'config.yaml'), 'utf8')
      expect(configYaml).toContain('default: "deepseek/deepseek-flash"')
      expect(sentRequests.find((r) => r.method === 'session/new')?.params?.model).toBe('deepseek/deepseek-flash')

      await service.turns.prompt('sess-hm-norm', {
        messageId: 'msg-hm-norm-1',
        parts: [{ type: 'text', text: 'Turn 1' }],
        model: { providerID: 'aicodewith', modelID: 'gpt-6.2-sol' },
      })
      await turnEndPromise

      turnEndPromise = new Promise<void>((resolve) => {
        resolveTurnEnd = resolve
      })
      await service.turns.prompt('sess-hm-norm', {
        messageId: 'msg-hm-norm-2',
        parts: [{ type: 'text', text: 'Turn 2' }],
        model: { providerID: 'kortix', modelID: 'openai/gpt-6.1-sol' },
      })
      await turnEndPromise

      const promptModels = sentRequests.filter((r) => r.method === 'session/prompt').map((r) => r.params?.model)
      expect(promptModels).toEqual(['aicodewith/gpt-6.2-sol', 'openai/gpt-6.1-sol'])
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('writes SOUL.md, config.yaml mcp_servers.kortix, and answers HEAD /mcp preflight with 200', async () => {
    const workspace = makeTempDir('hm-soul-ws-')
    const stateRoot = makeTempDir('hm-soul-state-')
    const compiled = {
      agent: {
        mykortix: {
          mode: 'primary' as const,
          prompt: 'You are My Kortix on Hermes.',
        },
      },
      kortix_tools: ['web_search', 'kortix_agent'],
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'hermes',
      KORTIX_HERMES_PATH: '/usr/bin/env',
      KORTIX_META_AGENT: '1',
      KORTIX_MODEL: 'deepseek/deepseek-flash',
      [COMPILED_AGENT_CONFIG_ENV]: JSON.stringify(compiled),
    }
    const cfg = loadHostConfig(env)
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-hm-soul',
      agentName: 'mykortix',
      directory: workspace,
      stateDir: join(stateRoot, 'hermes'),
      cloudTeam: false,
      env,
    })

    const service = createHermesHarnessService(cfg, undefined, {
      sessionId: 'sess-hm-soul',
      llmProxyPort: 4424,
      mcpBridge,
      env,
      hooks: {
        createTransport: async () => ({
          pid: 9450,
          async sendRequest(method) {
            if (method === 'session/new') return { sessionId: 'hm-soul-sess' }
            return {}
          },
          async sendNotification() {},
          async sendResponse() {},
          onNotification() {},
          onServerRequest() {},
          onExit() {},
          async close() {},
        }),
      },
    })

    // Leave mcpBridge unstarted before lifecycle.start() to verify start() starts mcpBridge before writeConfig().
    await service.lifecycle.start()
    try {
      const hermesHome = join(stateRoot, 'hermes')
      const soulPath = join(hermesHome, 'SOUL.md')
      expect(existsSync(soulPath)).toBe(true)
      const soulMd = readFileSync(soulPath, 'utf8')
      expect(soulMd).toContain('You are My Kortix on Hermes.')

      const configYaml = readFileSync(join(hermesHome, 'config.yaml'), 'utf8')
      const parsedYaml = Bun.YAML.parse(configYaml) as {
        mcp_servers?: {
          kortix?: {
            url?: string
            headers?: { Authorization?: string }
            timeout?: number
            skip_preflight?: boolean
          }
        }
      }
      expect(parsedYaml.mcp_servers?.kortix).toEqual({
        url: mcpBridge.url,
        headers: { Authorization: `Bearer ${mcpBridge.token}` },
        timeout: 180,
        skip_preflight: true,
      })

      // HEAD /mcp with valid Bearer token succeeds with 200 + text/event-stream; GET without session ID remains 405.
      const headRes = await fetch(mcpBridge.url, {
        method: 'HEAD',
        headers: { Authorization: `Bearer ${mcpBridge.token}` },
      })
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get('content-type')).toBe('text/event-stream')

      const getRes = await fetch(mcpBridge.url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${mcpBridge.token}` },
      })
      expect(getRes.status).toBe(405)
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('enforces hermes approval_policy: on-request prompts, accept-edits auto-approves file edits while prompting shell, never auto-approves all, and tool guards still block', async () => {
    const runPermissionProbe = async (
      approvalPolicy: 'on-request' | 'accept-edits' | 'never' | undefined,
      requests: Array<{ id: number; params: Record<string, unknown> }>,
      options: { blockWithGuard?: boolean } = {},
    ) => {
      const workspace = makeTempDir('hm-perm-ws-')
      const stateRoot = makeTempDir('hm-perm-state-')
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        KORTIX_WORKSPACE: workspace,
        KORTIX_PROJECT_TARGET: workspace,
        KORTIX_RUNTIME_STATE_DIR: stateRoot,
        KORTIX_HARNESS: 'hermes',
        KORTIX_HERMES_PATH: '/usr/bin/env',
        ...(approvalPolicy ? { KORTIX_HARNESS_OPTIONS: JSON.stringify({ approval_policy: approvalPolicy }) } : {}),
      }
      const cfg = loadHostConfig(env)
      const responses: Array<{ id: number | string; result: unknown }> = []
      const handlers: { onServerReq?: (req: HermesJsonRpcServerRequest) => void } = {}

      const service = createHermesHarnessService(cfg, undefined, {
        sessionId: `sess-hm-perm-${approvalPolicy ?? 'default'}`,
        llmProxyPort: 4425,
        env,
        hooks: {
          onTurnBegin: async () => {},
          onTurnEnd: async () => true,
          createTransport: async () => ({
            pid: 9500,
            async sendRequest(method) {
              if (method === 'session/new') return { sessionId: 'hm-perm-sess' }
              return {}
            },
            async sendNotification() {},
            async sendResponse(id, result) {
              responses.push({ id, result })
            },
            onNotification() {},
            onServerRequest(h) {
              handlers.onServerReq = h
            },
            onExit() {},
            async close() {},
          }),
        },
      })

      await service.lifecycle.start()
      try {
        if (options.blockWithGuard) {
          service.runtime()!.setToolGuardCheck(() => 'blocked by turn guard')
        }
        for (const req of requests) {
          handlers.onServerReq?.({ id: req.id, method: 'session/request_permission', params: req.params })
        }
        await Bun.sleep(20)
        return {
          responses: [...responses],
          pendingPermissions: service.asks.listPermissions().map((p) => p.permission),
        }
      } finally {
        await service.lifecycle.stop()
      }
    }

    const editReq = {
      id: 1,
      params: {
        toolCall: { toolCallId: 'tc-edit-1', title: 'Approve edit', kind: 'edit' },
        options: [
          { optionId: 'allow_once', kind: 'allow_once' },
          { optionId: 'allow_always', kind: 'allow_always' },
          { optionId: 'reject_once', kind: 'reject_once' },
        ],
      },
    }
    const bashReq = {
      id: 2,
      params: {
        toolCall: { toolCallId: 'tc-bash-1', title: 'terminal', kind: 'execute' },
        options: [
          { optionId: 'allow_once', kind: 'allow_once' },
          { optionId: 'allow_always', kind: 'allow_always' },
        ],
      },
    }

    // 1. Default (on-request): edit prompts interactively (safe explicit default).
    const defaultOutcome = await runPermissionProbe(undefined, [editReq])
    expect(defaultOutcome.responses).toEqual([])
    expect(defaultOutcome.pendingPermissions).toEqual(['Approve edit'])

    // 2. accept-edits (autonomous Goal default): edit auto-approves without prompting; shell still asks.
    const acceptEditsOutcome = await runPermissionProbe('accept-edits', [editReq, bashReq])
    expect(acceptEditsOutcome.responses).toEqual([
      { id: 1, result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } },
    ])
    expect(acceptEditsOutcome.pendingPermissions).toEqual(['terminal'])

    // 3. never: both edit and shell auto-approve cleanly.
    const neverOutcome = await runPermissionProbe('never', [editReq, bashReq])
    expect(neverOutcome.responses).toEqual([
      { id: 1, result: { outcome: { outcome: 'selected', optionId: 'allow_always' } } },
      { id: 2, result: { outcome: { outcome: 'selected', optionId: 'allow_always' } } },
    ])
    expect(neverOutcome.pendingPermissions).toEqual([])

    // 4. Turn guard still blocks even under never policy.
    const guardedOutcome = await runPermissionProbe('never', [editReq], { blockWithGuard: true })
    expect(guardedOutcome.responses).toEqual([
      { id: 1, result: { outcome: { outcome: 'cancelled' } } },
    ])
    expect(guardedOutcome.pendingPermissions).toEqual([])
  })
})
