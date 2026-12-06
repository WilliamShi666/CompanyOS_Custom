import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options as ClaudeSdkOptions, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { loadHostConfig } from '@/lib/config/config'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { LLM_PROXY_PLACEHOLDER_KEY } from '@/services/llm-proxy/llm-proxy'
import {
  harnessProtectedPathSegments,
  isHarnessInternalVariable,
  resolveHarness,
} from '@/harness/harness'
import { createClaudeCodeHarnessService } from '@/harness/claude-code/service'
import { CLAUDE_GATEWAY_PLACEHOLDER_TOKEN } from '@/harness/shared/external-env'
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

describe('claude-code adapter', () => {
  test('registers claude-code definition, protected path segments, and internal variables', () => {
    const def = resolveHarness({ harness: 'claude-code' })
    expect(def.id).toBe('claude-code')
    expect(harnessProtectedPathSegments()).toContain('/claude-code/')
    expect(isHarnessInternalVariable('CLAUDE_CONFIG_DIR')).toBe(true)
    expect(isHarnessInternalVariable('CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS')).toBe(true)
  })

  test('executes full native turn with isolated env, MCP bridge, CLAUDE.md, and multi_agent projection', async () => {
    const workspace = makeTempDir('cc-ws-')
    const stateRoot = makeTempDir('cc-state-')
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-cc-1',
      agentName: 'default',
      directory: workspace,
      stateDir: join(stateRoot, 'claude-code'),
      hostedTools: [],
      cloudTeam: false,
    })
    const mcpInfo = await mcpBridge.start()

    let capturedOptions: ClaudeSdkOptions | undefined
    let capturedPrompt = ''

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'claude-code',
      KORTIX_HARNESS_OPTIONS: JSON.stringify({
        permission_mode: 'acceptEdits',
        max_turns: 12,
        thinking_budget: 4096,
        subagent_isolation: 'separate',
      }),
      KORTIX_MODEL: 'anthropic/claude-opus-4-5',
      KORTIX_TOKEN: 'kortix_sbx_secret_should_strip',
      BASH_ENV: '/dev/shm/agent-env.sh',
      ENV: '/tmp/should-strip-env',
      ANTHROPIC_API_KEY: 'sk-ant-real-should-strip',
      AICODEWITH_API_KEY: 'sk-aicodewith-should-strip',
    }
    const cfg = loadHostConfig(env)
    const turnEndCalls: Array<{ status: string; messageId: string | null }> = []
    let resolveTurnEnded!: () => void
    const turnEnded = new Promise<void>((resolve) => {
      resolveTurnEnded = resolve
    })

    const service = createClaudeCodeHarnessService(cfg, undefined, {
      sessionId: 'sess-cc-1',
      llmProxyPort: 4391,
      mcpBridge,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async (info) => {
          turnEndCalls.push({ status: info.status, messageId: info.messageId })
          resolveTurnEnded()
          return true
        },
        queryFn: ({ prompt, options }) => {
          capturedPrompt = prompt
          capturedOptions = options
          async function* stream(): AsyncGenerator<SDKMessage> {
            yield {
              type: 'system',
              subtype: 'init',
              apiKeySource: 'none',
              claude_code_version: '2.1.316',
              cwd: workspace,
              tools: ['Read', 'Write', 'Edit', 'Bash', 'Agent', 'TodoWrite', 'Skill'],
              mcp_servers: [{ name: 'kortix', status: 'connected' }],
              model: 'claude-opus-4-5',
              permissionMode: 'acceptEdits',
              slash_commands: [],
              output_style: 'default',
              skills: [],
              plugins: [],
              uuid: '00000000-0000-0000-0000-000000000001',
              session_id: 'claude-native-1',
            }
            yield {
              type: 'stream_event',
              event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
              parent_tool_use_id: null,
              uuid: '00000000-0000-0000-0000-000000000002',
              session_id: 'claude-native-1',
            } as unknown as SDKMessage
            yield {
              type: 'stream_event',
              event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking repo...' } },
              parent_tool_use_id: null,
              uuid: '00000000-0000-0000-0000-000000000003',
              session_id: 'claude-native-1',
            } as unknown as SDKMessage
            yield {
              type: 'system',
              subtype: 'task_started',
              task_id: 'sub-1',
              tool_use_id: 'tu-agent-1',
              description: 'Explore auth layer',
              subagent_type: 'explore',
              uuid: '00000000-0000-0000-0000-000000000004',
              session_id: 'claude-native-1',
            }
            yield {
              type: 'system',
              subtype: 'task_progress',
              task_id: 'sub-1',
              description: 'Explore auth layer',
              last_tool_name: 'Grep',
              summary: 'Scanning auth middleware',
              usage: { total_tokens: 120, tool_uses: 2, duration_ms: 400 },
              uuid: '00000000-0000-0000-0000-000000000005',
              session_id: 'claude-native-1',
            }
            yield {
              type: 'system',
              subtype: 'task_notification',
              task_id: 'sub-1',
              status: 'completed',
              output_file: '/tmp/out.txt',
              summary: 'Auth verified',
              uuid: '00000000-0000-0000-0000-000000000006',
              session_id: 'claude-native-1',
            }
            yield {
              type: 'stream_event',
              event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
              parent_tool_use_id: null,
              uuid: '00000000-0000-0000-0000-000000000007',
              session_id: 'claude-native-1',
            } as unknown as SDKMessage
            yield {
              type: 'stream_event',
              event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Done reviewing auth.' } },
              parent_tool_use_id: null,
              uuid: '00000000-0000-0000-0000-000000000008',
              session_id: 'claude-native-1',
            } as unknown as SDKMessage
            yield {
              type: 'result',
              subtype: 'success',
              duration_ms: 250,
              duration_api_ms: 200,
              is_error: false,
              num_turns: 1,
              result: 'Done reviewing auth.',
              stop_reason: 'end_turn',
              total_cost_usd: 0.01,
              usage: {
                input_tokens: 100,
                output_tokens: 25,
                cache_read_input_tokens: 10,
                cache_creation_input_tokens: 0,
              },
              modelUsage: {},
              permission_denials: [],
              uuid: '00000000-0000-0000-0000-000000000009',
              session_id: 'claude-native-1',
            } as unknown as SDKMessage
          }
          return stream()
        },
      },
    })

    await service.lifecycle.start()
    try {
      const promptRes = await service.turns.prompt('sess-cc-1', {
        messageId: 'msg-user-cc-1',
        parts: [{ type: 'text', text: 'Review auth module' }],
      })
      expect(promptRes.status).toBe(202)
      expect(capturedPrompt).toBe('Review auth module')

      await turnEnded
      await Bun.sleep(0)
      expect(turnEndCalls).toEqual([{ status: 'idle', messageId: 'msg-user-cc-1' }])
      expect(service.runtime()?.busy()).toBe(false)

      expect(capturedOptions).toBeDefined()
      expect(capturedOptions?.tools).toEqual({ type: 'preset', preset: 'claude_code' })
      expect(capturedOptions?.disallowedTools).toEqual(['Agent', 'Task'])
      expect(capturedOptions?.settingSources).toEqual(['project', 'local'])
      expect(capturedOptions?.permissionMode).toBe('acceptEdits')
      expect(capturedOptions?.maxTurns).toBe(12)
      expect(capturedOptions?.thinking).toEqual({ type: 'enabled', budgetTokens: 4096 })
      expect((capturedOptions?.systemPrompt as { append?: string })?.append).toContain('isolated cloud sandbox')
      expect(capturedOptions?.mcpServers?.kortix).toEqual({
        type: 'http',
        url: mcpInfo.url,
        headers: { Authorization: `Bearer ${mcpInfo.token}` },
      })

      const childEnv = capturedOptions?.env ?? {}
      expect(childEnv.KORTIX_TOKEN).toBeUndefined()
      expect(childEnv.BASH_ENV).toBeUndefined()
      expect(childEnv.ENV).toBeUndefined()
      expect(childEnv.AICODEWITH_API_KEY).toBeUndefined()
      expect(childEnv.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4391/anthropic')
      expect(childEnv.ANTHROPIC_API_KEY).toBe(LLM_PROXY_PLACEHOLDER_KEY)
      expect(childEnv.CLAUDE_CONFIG_DIR).toBe(join(stateRoot, 'claude-code'))
      expect(childEnv.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS).toBe('1')

      const logRes = await service.turns.readLog({
        threadId: null,
        afterSeq: null,
        beforeSeq: null,
        limit: 20,
      })
      expect(logRes.status).toBe(200)
      const logBody = logRes.body as { messages: Array<{ role: string; status: string; blocks: Array<{ type: string; text?: string }> }> }
      expect(logBody.messages).toHaveLength(2)
      expect(logBody.messages[1]?.role).toBe('assistant')
      expect(logBody.messages[1]?.status).toBe('complete')
      expect(logBody.messages[1]?.blocks.some((b) => b.type === 'text' && b.text === 'Done reviewing auth.')).toBe(true)

      const state = service.runtime()!.stateDoc() as { multi_agent: { agents: Array<{ id: string; liveness: string; summary?: string }> } }
      const subNode = state.multi_agent.agents.find((a) => a.id === 'sub-1')
      expect(subNode?.liveness).toBe('completed')
      expect(subNode?.summary).toBe('Auth verified')
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('bridges canUseTool approval prompts via ExternalAskBroker and transitions waiting_approval', async () => {
    const workspace = makeTempDir('cc-ask-')
    const stateRoot = makeTempDir('cc-ask-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'claude-code',
    }
    const cfg = loadHostConfig(env)
    let permissionAllowed = false
    let resolveTurnEnded!: () => void
    const turnEnded = new Promise<void>((resolve) => {
      resolveTurnEnded = resolve
    })

    const service = createClaudeCodeHarnessService(cfg, undefined, {
      sessionId: 'sess-cc-ask',
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => {
          resolveTurnEnded()
          return true
        },
        queryFn: ({ options }) => {
          async function* stream(): AsyncGenerator<SDKMessage> {
            const ac = new AbortController()
            const resPromise = options!.canUseTool!('Bash', { command: 'rm -rf tmp' }, {
              signal: ac.signal,
              toolUseID: 'req-perm-1',
              requestId: 'req-perm-1',
            })
            // Wait a tick for the permission request to register in ExternalAskBroker.
            await Bun.sleep(10)
            const pending = await service.turns.pending()
            expect((pending.body as { permissions: Array<{ id: string }> }).permissions).toHaveLength(1)
            await service.turns.replyPermission('req-perm-1', { reply: 'once' })
            const permResult = await resPromise
            permissionAllowed = permResult?.behavior === 'allow'

            yield {
              type: 'result',
              subtype: 'success',
              duration_ms: 10,
              duration_api_ms: 5,
              is_error: false,
              num_turns: 1,
              result: permissionAllowed ? 'Allowed' : 'Denied',
              stop_reason: 'end_turn',
              total_cost_usd: 0,
              usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              modelUsage: {},
              permission_denials: [],
              uuid: '00000000-0000-0000-0000-000000000010',
              session_id: 'claude-ask-1',
            } as unknown as SDKMessage
          }
          return stream()
        },
      },
    })

    await service.lifecycle.start()
    try {
      await service.turns.prompt('sess-cc-ask', {
        messageId: 'msg-ask-1',
        parts: [{ type: 'text', text: 'Run bash' }],
      })
      await turnEnded
      await Bun.sleep(0)
      expect(service.runtime()?.busy()).toBe(false)
      expect(permissionAllowed).toBe(true)
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('emits subagent thread messages, deduplicates tool_progress nodes, and assigns unique multi-chunk text block IDs', async () => {
    const workspace = makeTempDir('cc-sub-ws-')
    const stateRoot = makeTempDir('cc-sub-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'claude-code',
    }
    const cfg = loadHostConfig(env)
    let resolveTurnEnded!: () => void
    const turnEnded = new Promise<void>((resolve) => {
      resolveTurnEnded = resolve
    })
    let progressToolSeen: string | null | undefined

    const service = createClaudeCodeHarnessService(cfg, undefined, {
      sessionId: 'sess-cc-sub',
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => {
          resolveTurnEnded()
          return true
        },
        queryFn: () => {
          async function* stream(): AsyncGenerator<SDKMessage> {
            // Root chunk 1 (stream_event index 0)
            yield {
              type: 'stream_event',
              event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
              parent_tool_use_id: null,
              uuid: 'u-1',
              session_id: 'claude-sub-1',
            } as unknown as SDKMessage
            yield {
              type: 'stream_event',
              event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Chunk 1' } },
              parent_tool_use_id: null,
              uuid: 'u-2',
              session_id: 'claude-sub-1',
            } as unknown as SDKMessage

            // Subagent starts
            yield {
              type: 'system',
              subtype: 'task_started',
              task_id: 'sub-1',
              tool_use_id: 'tu-agent-1',
              description: 'Inspect files',
              subagent_type: 'explore',
              uuid: '00000000-0000-0000-0000-000000000103',
              session_id: 'claude-sub-1',
            }

            // tool_progress WITHOUT task_id, only parent_tool_use_id -> must update sub-1, not create tu-agent-1
            yield {
              type: 'tool_progress',
              tool_use_id: 'tu-child-grep',
              tool_name: 'Grep',
              parent_tool_use_id: 'tu-agent-1',
              elapsed_time_seconds: 2,
              uuid: 'u-4',
              session_id: 'claude-sub-1',
            } as unknown as SDKMessage
            progressToolSeen = (
              service.runtime()!.stateDoc() as {
                multi_agent: { agents: Array<{ id: string; current_tool?: string | null }> }
              }
            ).multi_agent.agents.find((a) => a.id === 'sub-1')?.current_tool

            // Subagent stream_event, assistant tool_use, and user tool_result
            yield {
              type: 'stream_event',
              event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
              parent_tool_use_id: 'tu-agent-1',
              uuid: 'u-5',
              session_id: 'claude-sub-1',
            } as unknown as SDKMessage
            yield {
              type: 'stream_event',
              event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Subagent searching' } },
              parent_tool_use_id: 'tu-agent-1',
              uuid: 'u-6',
              session_id: 'claude-sub-1',
            } as unknown as SDKMessage
            yield {
              type: 'assistant',
              message: {
                role: 'assistant',
                content: [{ type: 'tool_use', id: 'sub-tc-1', name: 'Read', input: { file_path: 'a.ts' } }],
              },
              parent_tool_use_id: 'tu-agent-1',
              uuid: 'u-7',
              session_id: 'claude-sub-1',
            } as unknown as SDKMessage
            yield {
              type: 'user',
              message: {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'sub-tc-1', content: 'file contents', is_error: false }],
              },
              parent_tool_use_id: 'tu-agent-1',
              uuid: 'u-8',
              session_id: 'claude-sub-1',
            } as unknown as SDKMessage
            yield {
              type: 'system',
              subtype: 'task_notification',
              task_id: 'sub-1',
              status: 'completed',
              output_file: '/tmp/sub.out',
              summary: 'Subagent finished',
              uuid: '00000000-0000-0000-0000-000000000109',
              session_id: 'claude-sub-1',
            }

            // Root chunk 2 (reusing index: 0 in a second API stream chunk)
            yield {
              type: 'stream_event',
              event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
              parent_tool_use_id: null,
              uuid: 'u-10',
              session_id: 'claude-sub-1',
            } as unknown as SDKMessage
            yield {
              type: 'stream_event',
              event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Chunk 2' } },
              parent_tool_use_id: null,
              uuid: 'u-11',
              session_id: 'claude-sub-1',
            } as unknown as SDKMessage

            // Root chunk 3 via non-stream assistant frame with index 0
            yield {
              type: 'assistant',
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'Chunk 3' }],
              },
              parent_tool_use_id: null,
              uuid: 'u-12',
              session_id: 'claude-sub-1',
            } as unknown as SDKMessage

            yield {
              type: 'result',
              subtype: 'success',
              duration_ms: 100,
              duration_api_ms: 80,
              is_error: false,
              num_turns: 1,
              result: 'Chunk 3',
              stop_reason: 'end_turn',
              total_cost_usd: 0,
              usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              modelUsage: {},
              permission_denials: [],
              uuid: 'u-13',
              session_id: 'claude-sub-1',
            } as unknown as SDKMessage
          }
          return stream()
        },
      },
    })

    await service.lifecycle.start()
    try {
      await service.turns.prompt('sess-cc-sub', {
        messageId: 'msg-sub-root',
        parts: [{ type: 'text', text: 'Run subagent and multi-chunk' }],
      })
      await turnEnded
      await Bun.sleep(0)
      expect(service.runtime()?.busy()).toBe(false)

      // 1) Subagent thread received emitted assistant message + completed tool call
      const subLogRes = await service.turns.readLog({ threadId: 'claude-task:sub-1', afterSeq: null, beforeSeq: null, limit: 20 })
      expect(subLogRes.status).toBe(200)
      const subMsgs = (subLogRes.body as {
        messages: Array<{ status: string; blocks: Array<{ type: string; text?: string; status?: string }> }>
      }).messages
      expect(subMsgs).toHaveLength(1)
      expect(subMsgs[0]?.status).toBe('complete')
      expect(subMsgs[0]?.blocks.some((b) => b.type === 'text' && b.text === 'Subagent searching')).toBe(true)
      expect(subMsgs[0]?.blocks.some((b) => b.type === 'tool_call' && b.status === 'complete')).toBe(true)

      // 2) tool_progress resolved parent_tool_use_id to sub-1 without creating duplicate tu-agent-1 node
      expect(progressToolSeen).toBe('Grep')
      const state = service.runtime()!.stateDoc() as {
        multi_agent: { agents: Array<{ id: string; liveness: string }> }
      }
      expect(state.multi_agent.agents.some((a) => a.id === 'tu-agent-1')).toBe(false)
      expect(state.multi_agent.agents.filter((a) => a.id === 'sub-1')).toHaveLength(1)

      // 3) Root assistant message kept all 3 chunks under distinct text block IDs
      const rootLogRes = await service.turns.readLog({ threadId: null, afterSeq: null, beforeSeq: null, limit: 20 })
      const rootMsgs = (rootLogRes.body as {
        messages: Array<{ role: string; blocks: Array<{ type: string; id: string; text?: string }> }>
      }).messages
      const rootTextBlocks = rootMsgs[1]?.blocks.filter((b) => b.type === 'text') ?? []
      expect(rootTextBlocks.map((b) => b.text)).toEqual(['Chunk 1', 'Chunk 2', 'Chunk 3'])
      expect(new Set(rootTextBlocks.map((b) => b.id)).size).toBe(3)
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('preserves provider-qualified models, strips only leading kortix/ prefix, and routes claude-agent/* to /claude-code', async () => {
    const workspace = makeTempDir('cc-model-ws-')
    const stateRoot = makeTempDir('cc-model-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'claude-code',
      KORTIX_MODEL: 'kortix/aicodewith/claude-sonnet-5-5',
    }
    const cfg = loadHostConfig(env)
    const seenTurns: Array<{ model: string | undefined; env: Record<string, string | undefined> | undefined }> = []
    let resolveTurnEnded!: () => void
    let turnEnded = new Promise<void>((resolve) => {
      resolveTurnEnded = resolve
    })

    const service = createClaudeCodeHarnessService(cfg, undefined, {
      sessionId: 'sess-cc-model-strip',
      llmProxyPort: 4415,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => {
          resolveTurnEnded()
          return true
        },
        queryFn: ({ options }) => {
          seenTurns.push({ model: options?.model, env: options?.env })
          async function* stream(): AsyncGenerator<SDKMessage> {
            yield {
              type: 'result',
              subtype: 'success',
              duration_ms: 5,
              duration_api_ms: 2,
              is_error: false,
              num_turns: 1,
              result: 'ok',
              session_id: 'cc-model-native',
              total_cost_usd: 0,
              usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
              modelUsage: {},
              permission_denials: [],
              uuid: 'res-model-1' as `${string}-${string}-${string}-${string}-${string}`,
            } as unknown as SDKMessage
          }
          return Object.assign(stream(), {
            interrupt: async () => {},
            setPermissionMode: async () => {},
            setModel: async () => {},
          }) as unknown as ReturnType<NonNullable<Parameters<typeof createClaudeCodeHarnessService>[2]>['hooks'] extends { queryFn?: infer Q } ? Q extends (...a: never[]) => infer R ? R : never : never>
        },
      },
    })

    const nextTurnEnd = () => {
      turnEnded = new Promise<void>((resolve) => {
        resolveTurnEnded = resolve
      })
    }

    await service.lifecycle.start()
    try {
      // 1) Default from KORTIX_MODEL strips leading kortix/ only.
      await service.turns.prompt('sess-cc-model-strip', {
        messageId: 'msg-cc-model-1',
        parts: [{ type: 'text', text: 'Default model' }],
      })
      await turnEnded
      expect(seenTurns[0]?.model).toBe('aicodewith/claude-sonnet-5-5')
      expect(seenTurns[0]?.env?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4415/anthropic')
      expect(seenTurns[0]?.env?.ANTHROPIC_API_KEY).toBe(LLM_PROXY_PLACEHOLDER_KEY)
      expect(seenTurns[0]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()

      // 2) Turn override with { providerID: 'aicodewith', modelID: 'claude-opus-4-6' } combines cleanly.
      nextTurnEnd()
      await service.turns.prompt('sess-cc-model-strip', {
        messageId: 'msg-cc-model-2',
        parts: [{ type: 'text', text: 'Combined provider/model' }],
        model: { providerID: 'aicodewith', modelID: 'claude-opus-4-6' },
      })
      await turnEnded
      expect(seenTurns[1]?.model).toBe('aicodewith/claude-opus-4-6')
      expect(seenTurns[1]?.env?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4415/anthropic')

      // 3) Turn override with { providerID: 'kortix', modelID: 'deepseek/deepseek-flash' } preserves provider/model.
      nextTurnEnd()
      await service.turns.prompt('sess-cc-model-strip', {
        messageId: 'msg-cc-model-3',
        parts: [{ type: 'text', text: 'Kortix gateway cross-provider model' }],
        model: { providerID: 'kortix', modelID: 'deepseek/deepseek-flash' },
      })
      await turnEnded
      expect(seenTurns[2]?.model).toBe('deepseek/deepseek-flash')
      expect(seenTurns[2]?.env?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4415/anthropic')

      // 4) Turn override with { providerID: 'claude-agent', modelID: 'sonnet' } routes to /claude-code with OAuth placeholder.
      nextTurnEnd()
      await service.turns.prompt('sess-cc-model-strip', {
        messageId: 'msg-cc-model-4',
        parts: [{ type: 'text', text: 'Claude subscription model' }],
        model: { providerID: 'claude-agent', modelID: 'sonnet' },
      })
      await turnEnded
      expect(seenTurns[3]?.model).toBe('sonnet')
      expect(seenTurns[3]?.env?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4415/claude-code')
      expect(seenTurns[3]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(CLAUDE_GATEWAY_PLACEHOLDER_TOKEN)
      expect(seenTurns[3]?.env?.ANTHROPIC_API_KEY).toBeUndefined()

      // 5) Bare model without provider prefix stays intact.
      nextTurnEnd()
      await service.turns.prompt('sess-cc-model-strip', {
        messageId: 'msg-cc-model-5',
        parts: [{ type: 'text', text: 'Bare model' }],
        model: { providerID: 'kortix', modelID: 'claude-sonnet-5-5' },
      })
      await turnEnded
      expect(seenTurns[4]?.model).toBe('claude-sonnet-5-5')
      expect(seenTurns[4]?.env?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4415/anthropic')
      expect(seenTurns[4]?.env?.ANTHROPIC_API_KEY).toBe(LLM_PROXY_PLACEHOLDER_KEY)
      expect(seenTurns[4]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('keeps HarnessMcpBridge alive across restart and reconfigure', async () => {
    const workspace = makeTempDir('cc-reconf-ws-')
    const stateRoot = makeTempDir('cc-reconf-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'claude-code',
      KORTIX_MODEL: 'anthropic/claude-sonnet-4-6',
    }
    const cfg = loadHostConfig(env)
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-cc-reconf',
      agentName: 'default',
      directory: workspace,
      stateDir: join(stateRoot, 'claude-code'),
      cloudTeam: false,
    })
    const initialMcp = await mcpBridge.start()

    const service = createClaudeCodeHarnessService(cfg, undefined, {
      sessionId: 'sess-cc-reconf',
      llmProxyPort: 4411,
      mcpBridge,
      env,
    })

    await service.lifecycle.start()
    try {
      await service.lifecycle.restart()
      expect(mcpBridge.url).toBe(initialMcp.url)
      expect(service.lifecycle.getState()).toBe('ok')

      env.KORTIX_MODEL = 'anthropic/claude-opus-4-6'
      await service.runtime()!.reconfigure()
      expect(mcpBridge.url).toBe(initialMcp.url)
      expect(service.runtime()?.selectedModel()).toBe('anthropic/claude-opus-4-6')
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('auto-allows mcp__kortix__* and ToolSearch after toolGuardCheck and disallows local Agent/Task in KORTIX_META_AGENT=1 mode', async () => {
    const workspace = makeTempDir('cc-meta-ws-')
    const stateRoot = makeTempDir('cc-meta-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'claude-code',
      KORTIX_META_AGENT: '1',
      KORTIX_HARNESS_OPTIONS: JSON.stringify({ subagent_isolation: 'auto' }),
    }
    const cfg = loadHostConfig(env)
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-cc-meta',
      agentName: 'mykortix',
      directory: workspace,
      stateDir: join(stateRoot, 'claude-code'),
      cloudTeam: false,
    })
    await mcpBridge.start()

    let capturedOptions: ClaudeSdkOptions | undefined
    let resolveTurnEnded!: () => void
    const turnEnded = new Promise<void>((resolve) => {
      resolveTurnEnded = resolve
    })

    const service = createClaudeCodeHarnessService(cfg, undefined, {
      sessionId: 'sess-cc-meta',
      llmProxyPort: 4416,
      mcpBridge,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => {
          resolveTurnEnded()
          return true
        },
        queryFn: ({ options }) => {
          capturedOptions = options
          async function* stream(): AsyncGenerator<SDKMessage> {
            yield {
              type: 'result',
              subtype: 'success',
              duration_ms: 5,
              duration_api_ms: 2,
              is_error: false,
              num_turns: 1,
              result: 'ok',
              session_id: 'cc-meta-native',
              total_cost_usd: 0,
              usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
              modelUsage: {},
              permission_denials: [],
              uuid: '00000000-0000-0000-0000-000000000099',
            } as unknown as SDKMessage
          }
          return stream()
        },
      },
    })

    await service.lifecycle.start()
    try {
      await service.turns.prompt('sess-cc-meta', {
        messageId: 'msg-cc-meta-1',
        parts: [{ type: 'text', text: 'Delegate work' }],
      })
      await turnEnded
      await Bun.sleep(0)

      expect(capturedOptions?.disallowedTools).toEqual(['Agent', 'Task'])
      const canUseTool = capturedOptions?.canUseTool
      expect(canUseTool).toBeDefined()

      const ac = new AbortController()
      const kortixRes = await canUseTool!(
        'mcp__kortix__kortix_agent',
        { prompt: 'Subagent task' },
        { signal: ac.signal, toolUseID: 'tu-kortix-1', requestId: 'req-kortix-1' },
      )
      expect(kortixRes).toEqual({ behavior: 'allow', updatedInput: { prompt: 'Subagent task' } })

      const searchRes = await canUseTool!(
        'ToolSearch',
        { query: 'kortix_agent' },
        { signal: ac.signal, toolUseID: 'tu-search-1', requestId: 'req-search-1' },
      )
      expect(searchRes).toEqual({ behavior: 'allow', updatedInput: { query: 'kortix_agent' } })
      expect(service.runtime()!.asks.listPermissions()).toHaveLength(0)

      // Goal-mode / toolGuardCheck still runs BEFORE auto-allow.
      let guardCalledWith: unknown = null
      service.runtime()!.setToolGuardCheck?.((toolInput) => {
        guardCalledWith = toolInput
        return 'Goal guard blocked tool'
      })
      const guardedRes = await canUseTool!(
        'mcp__kortix__kortix_agent',
        { prompt: 'Blocked task' },
        { signal: ac.signal, toolUseID: 'tu-kortix-2', requestId: 'req-kortix-2' },
      )
      expect(guardCalledWith).toEqual({ prompt: 'Blocked task' })
      expect(guardedRes).toEqual({ behavior: 'deny', message: 'Goal guard blocked tool' })
    } finally {
      await service.lifecycle.stop()
    }
  })
})
