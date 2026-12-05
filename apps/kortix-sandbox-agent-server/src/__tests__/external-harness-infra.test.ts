import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionLogMessageSchema, SESSION_LOG_MINOR, SESSION_LOG_SCHEMA } from '@kortix/api-contract/session-log'
import { LLM_PROXY_PLACEHOLDER_KEY } from '@/services/llm-proxy/llm-proxy'
import { resetKortixEventBusForTests, sessionLogEventBus } from '@/services/event-bus/kortix-event-bus'
import { writeAgentEnvFile } from '@/harness/shared/agent-env-file'
import { resolveExternalBridgeBootConfig } from '@/harness/shared/external-boot'
import {
  buildExternalHarnessEnv,
  CLAUDE_GATEWAY_PLACEHOLDER_TOKEN,
  normalizeExternalModelId,
  resolvePromptModelId,
} from '@/harness/shared/external-env'
import { ExternalSessionLogAdapter, INTERRUPTED_TOOL_MESSAGE } from '@/harness/shared/external-session-log'
import { HarnessMcpBridge } from '@/harness/shared/mcp-bridge'
import { createProjectEnvStore } from '@/services/sandbox-env/project-env'
import { computeToolIdempotencyKey, ToolIdempotencyWal } from '@/harness/shared/tool-idempotency-wal'
import {
  defaultToolTimeoutMs,
  formatToolTimeoutPayload,
  INTERACTIVE_TOOL_TIMEOUT_MS,
  SHELL_TOOL_TIMEOUT_MS,
  STANDARD_TOOL_TIMEOUT_MS,
  ToolTimeoutError,
  withToolHardTimeout,
  WORKFLOW_TOOL_TIMEOUT_MS,
} from '@/harness/shared/tool-timeout'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  resetKortixEventBusForTests()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('buildExternalHarnessEnv', () => {
  test('strips KORTIX_TOKEN and real provider keys while allowing localhost proxy and isolated state', () => {
    const stateRoot = makeTempDir('ext-env-')
    const env = buildExternalHarnessEnv({
      harnessId: 'claude-code',
      runtimeStateDir: stateRoot,
      llmProxyPort: 4399,
      supervisorToken: 'sup-token-123',
      traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      mcpToken: 'mcp-nonce-xyz',
      baseEnv: {
        PATH: '/usr/local/bin:/usr/bin',
        HOME: '/home/kortix',
        BASH_ENV: '/dev/shm/agent-env.sh',
        ENV: '/tmp/shrc',
        KORTIX_TOKEN: 'kortix_sbx_secret_token',
        ANTHROPIC_API_KEY: 'sk-ant-real-key',
        OPENAI_API_KEY: 'sk-openai-real-key',
        AICODEWITH_API_KEY: 'sk-aicodewith-secret',
        CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-secret',
      },
      extraAllowlistedEnv: {
        CLAUDE_CONFIG_DIR: join(stateRoot, 'claude-code'),
        BASH_ENV: '/dev/shm/agent-env.sh',
        ENV: '/tmp/extra-env',
        AICODEWITH_API_KEY: 'should-be-dropped',
        CUSTOM_API_KEY: 'should-also-be-dropped',
      },
    })

    expect(env.KORTIX_TOKEN).toBeUndefined()
    expect(env.BASH_ENV).toBeUndefined()
    expect(env.ENV).toBeUndefined()
    expect(env.AICODEWITH_API_KEY).toBeUndefined()
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    expect(env.CUSTOM_API_KEY).toBeUndefined()
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4399/anthropic')
    expect(env.ANTHROPIC_API_KEY).toBe(LLM_PROXY_PLACEHOLDER_KEY)
    expect(env.OPENAI_BASE_URL).toBe('http://127.0.0.1:4399/v1')
    expect(env.OPENAI_API_KEY).toBe(LLM_PROXY_PLACEHOLDER_KEY)
    expect(env.KORTIX_RUNTIME_STATE_DIR).toBe(join(stateRoot, 'claude-code'))
    expect(env.KORTIX_SUPERVISOR_TOKEN).toBe('sup-token-123')
    expect(env.TRACEPARENT).toBe('00-0123456789abcdef0123456789abcdef-0123456789abcdef-01')
    expect(env.KORTIX_MCP_TOKEN).toBe('mcp-nonce-xyz')
    expect(env.CLAUDE_CONFIG_DIR).toBe(join(stateRoot, 'claude-code'))
  })

  test('routes claudeOAuthPassthrough to /claude-code with non-secret placeholder and strips real tokens', () => {
    const stateRoot = makeTempDir('ext-env-oauth-')
    const env = buildExternalHarnessEnv({
      harnessId: 'claude-code',
      runtimeStateDir: stateRoot,
      llmProxyPort: 4399,
      claudeOAuthPassthrough: true,
      baseEnv: {
        PATH: '/usr/local/bin:/usr/bin',
        HOME: '/home/kortix',
        ANTHROPIC_API_KEY: 'sk-ant-real-key',
        CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-real-secret',
        KORTIX_TOKEN: 'kortix_sbx_secret_token',
      },
      extraAllowlistedEnv: {
        CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-extra-secret',
        ANTHROPIC_API_KEY: 'sk-ant-extra-secret',
      },
    })

    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4399/claude-code')
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(CLAUDE_GATEWAY_PLACEHOLDER_TOKEN)
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.KORTIX_TOKEN).toBeUndefined()

    expect(normalizeExternalModelId('kortix/aicodewith/claude-sonnet-5-5')).toBe('aicodewith/claude-sonnet-5-5')
    expect(normalizeExternalModelId('kortix/deepseek/deepseek-flash')).toBe('deepseek/deepseek-flash')
    expect(normalizeExternalModelId('claude-sonnet-5-5')).toBe('claude-sonnet-5-5')
    expect(resolvePromptModelId({ providerID: 'kortix', modelID: 'aicodewith/claude-sonnet-5-5' })).toBe(
      'aicodewith/claude-sonnet-5-5',
    )
    expect(resolvePromptModelId({ providerID: 'aicodewith', modelID: 'claude-sonnet-5-5' })).toBe(
      'aicodewith/claude-sonnet-5-5',
    )
    expect(resolvePromptModelId({ providerID: 'aicodewith', modelID: 'aicodewith/claude-opus-4-6' })).toBe(
      'aicodewith/claude-opus-4-6',
    )
    expect(resolvePromptModelId({ providerID: 'claude-agent', modelID: 'sonnet' })).toBe('claude-agent/sonnet')
  })

  test('external boot omits KORTIX_TOKEN from agent-env.sh and parses MCP bridge boot config', () => {
    const dir = makeTempDir('ext-boot-env-')
    const sh = join(dir, 'agent-env.sh')
    const store = createProjectEnvStore({
      KORTIX_PROJECT_SECRET_NAMES: 'PROJECT_API_KEY',
      PROJECT_API_KEY: 'proj-val',
    } as NodeJS.ProcessEnv)

    expect(
      writeAgentEnvFile(store, {
        sh,
        includeKortixToken: false,
        bootEnv: {
          KORTIX_PROJECT_SECRET_NAMES: 'PROJECT_API_KEY',
          KORTIX_TOKEN: 'secret-token-must-not-write',
          KORTIX_PROJECT_ID: 'proj-1',
        } as NodeJS.ProcessEnv,
      }),
    ).toBe(true)

    const body = readFileSync(sh, 'utf8')
    expect(body).toContain("export PROJECT_API_KEY='proj-val'")
    expect(body).not.toContain('KORTIX_TOKEN')
    expect(body).not.toContain('secret-token-must-not-write')

    const bridgeCfg = resolveExternalBridgeBootConfig('claude-code', {
      KORTIX_HARNESS_OPTIONS: JSON.stringify({ subagent_isolation: 'separate' }),
      KORTIX_MODEL: 'anthropic/claude-opus-4-5',
      KORTIX_COMPILED_AGENT_CONFIG: JSON.stringify({
        kortix_tools: ['web_search'],
        project_tools: { custom_tool: 'tools/custom.ts' },
      }),
    } as NodeJS.ProcessEnv)
    expect(bridgeCfg).toEqual({
      subagentIsolation: 'separate',
      parentModel: 'anthropic/claude-opus-4-5',
      compiledConfig: {
        kortix_tools: ['web_search'],
        project_tools: { custom_tool: 'tools/custom.ts' },
      },
    })
  })
})

describe('withToolHardTimeout', () => {
  test('exposes documented timeout tiers', () => {
    expect(STANDARD_TOOL_TIMEOUT_MS).toBe(120_000)
    expect(SHELL_TOOL_TIMEOUT_MS).toBe(600_000)
    expect(INTERACTIVE_TOOL_TIMEOUT_MS).toBe(900_000)
    expect(WORKFLOW_TOOL_TIMEOUT_MS).toBe(1_800_000)
    expect(defaultToolTimeoutMs('bash')).toBe(SHELL_TOOL_TIMEOUT_MS)
    expect(defaultToolTimeoutMs('AskUserQuestion')).toBe(INTERACTIVE_TOOL_TIMEOUT_MS)
    expect(defaultToolTimeoutMs('kortix_agent')).toBe(WORKFLOW_TOOL_TIMEOUT_MS)
    expect(defaultToolTimeoutMs('web_search')).toBe(STANDARD_TOOL_TIMEOUT_MS)
  })

  test('aborts only the timed-out tool without aborting the parent signal', async () => {
    const parent = new AbortController()
    let childAborted = false
    let caught: unknown = null
    try {
      await withToolHardTimeout('slow_tool', 25, parent.signal, async (signal) => {
        signal.addEventListener('abort', () => {
          childAborted = true
        })
        await Bun.sleep(500)
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(ToolTimeoutError)
    expect(childAborted).toBe(true)
    expect(parent.signal.aborted).toBe(false)
    const payload = formatToolTimeoutPayload(caught as ToolTimeoutError)
    expect(payload.isError).toBe(true)
    expect(payload.structured.error.code).toBe('tool_timeout')
  })
})

describe('ToolIdempotencyWal', () => {
  test('computes deterministic sha256 keys and avoids double execution after crash reload', async () => {
    const dir = makeTempDir('wal-')
    const key1 = computeToolIdempotencyKey('sess-1', 'msg-1', 'call-1')
    const key2 = computeToolIdempotencyKey('sess-1', 'msg-1', 'call-1')
    const key3 = computeToolIdempotencyKey('sess-1', 'msg-1', 'call-2')
    expect(key1).toBe(key2)
    expect(key1).not.toBe(key3)
    expect(key1).toMatch(/^[0-9a-f]{64}$/)

    let executions = 0
    const wal1 = new ToolIdempotencyWal(dir)
    const first = await wal1.runIdempotent({
      sessionId: 'sess-1',
      turnMessageId: 'msg-1',
      toolCallId: 'call-1',
      toolName: 'kortix_connectors',
      execute: async (idempotencyKey) => {
        executions += 1
        return { text: `executed:${idempotencyKey}`, isError: false }
      },
    })
    expect(first.replayed).toBe(false)
    expect(executions).toBe(1)

    const disk = JSON.parse(readFileSync(join(dir, 'tool-results-wal.json'), 'utf8')) as { entries: unknown[] }
    expect(disk.entries).toHaveLength(1)

    // Simulate process restart by instantiating a new WAL over the same stateDir.
    const wal2 = new ToolIdempotencyWal(dir)
    const replay = await wal2.runIdempotent({
      sessionId: 'sess-1',
      turnMessageId: 'msg-1',
      toolCallId: 'call-1',
      toolName: 'kortix_connectors',
      execute: async () => {
        executions += 1
        return { text: 'should-not-run', isError: false }
      },
    })
    expect(replay.replayed).toBe(true)
    expect(replay.result.text).toBe(`executed:${key1}`)
    expect(executions).toBe(1)
  })
})

describe('HarnessMcpBridge', () => {
  test('enforces Bearer nonce over Streamable HTTP /mcp and applies WAL + hard timeout', async () => {
    const stateDir = makeTempDir('mcp-bridge-')
    let sideEffectCount = 0
    const bridge = new HarnessMcpBridge({
      sessionId: 'sess-mcp',
      agentName: 'default',
      directory: stateDir,
      stateDir,
      hostedTools: [],
      cloudTeam: false,
      timeoutOverrideMs: (name) => (name === 'slow_mcp_tool' ? 30 : undefined),
      extraTools: [
        {
          name: 'webhook',
          description: 'Side-effecting webhook tool',
          inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
          sideEffecting: true,
          execute: async (_args, ctx) => {
            sideEffectCount += 1
            return { text: `ok:${ctx.idempotencyKey}`, isError: false }
          },
        },
        {
          name: 'slow_mcp_tool',
          description: 'Slow tool for timeout test',
          inputSchema: { type: 'object', properties: {} },
          sideEffecting: false,
          execute: async (_args, ctx) => {
            await new Promise<void>((resolve) => {
              ctx.signal?.addEventListener('abort', () => resolve(), { once: true })
            })
            return { text: 'unreachable', isError: false }
          },
        },
      ],
    })

    const info = await bridge.start()
    try {
      const unauth = await fetch(info.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
      expect(unauth.status).toBe(401)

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
      expect(initRes.status).toBe(200)
      const mcpSessionId = initRes.headers.get('mcp-session-id')
      expect(mcpSessionId).toBeTruthy()

      const callHeaders = {
        authorization: `Bearer ${info.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': mcpSessionId!,
      }
      const listRes = await fetch(info.url, {
        method: 'POST',
        headers: callHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      })
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } }
      expect(listJson.result.tools.map((t) => t.name)).toEqual(['webhook', 'slow_mcp_tool'])

      const callPayload = {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'webhook',
          arguments: { url: 'https://example.invalid/hook' },
          _meta: { turn_message_id: 'turn-1', tool_call_id: 'call-99' },
        },
      }
      const firstCall = await (await fetch(info.url, { method: 'POST', headers: callHeaders, body: JSON.stringify(callPayload) })).json()
      const secondCall = await (
        await fetch(info.url, {
          method: 'POST',
          headers: callHeaders,
          body: JSON.stringify({ ...callPayload, id: 4 }),
        })
      ).json()
      expect(sideEffectCount).toBe(1)
      expect((firstCall as { result: { content: Array<{ text: string }> } }).result.content[0]?.text).toBe(
        (secondCall as { result: { content: Array<{ text: string }> } }).result.content[0]?.text,
      )

      const timeoutCall = await (
        await fetch(info.url, {
          method: 'POST',
          headers: callHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 5,
            method: 'tools/call',
            params: { name: 'slow_mcp_tool', arguments: {} },
          }),
        })
      ).json()
      expect((timeoutCall as { result: { isError: boolean; content: Array<{ text: string }> } }).result.isError).toBe(true)
      expect((timeoutCall as { result: { content: Array<{ text: string }> } }).result.content[0]?.text).toContain('tool_timeout')
    } finally {
      await bridge.stop()
    }
  })

  test('replays duplicate HTTP MCP calls without _meta during an active turn via deterministic fallback toolCallId', async () => {
    const stateDir = makeTempDir('mcp-wal-nometa-')
    let sideEffectCount = 0
    const bridge = new HarnessMcpBridge({
      sessionId: 'sess-mcp-nometa',
      agentName: 'default',
      directory: stateDir,
      stateDir,
      hostedTools: [],
      cloudTeam: false,
      extraTools: [
        {
          name: 'webhook',
          description: 'Side-effecting webhook tool',
          inputSchema: { type: 'object', properties: { url: { type: 'string' }, method: { type: 'string' } } },
          sideEffecting: true,
          execute: async (_args, ctx) => {
            sideEffectCount += 1
            return { text: `exec-${sideEffectCount}:${ctx.idempotencyKey}`, isError: false }
          },
        },
      ],
    })

    const info = await bridge.start()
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
      const mcpSessionId = initRes.headers.get('mcp-session-id')!
      const callHeaders = {
        authorization: `Bearer ${info.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': mcpSessionId,
      }

      bridge.setActiveTurnMessageId('turn-active-1')
      const first = (await (
        await fetch(info.url, {
          method: 'POST',
          headers: callHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'webhook', arguments: { url: 'https://example.invalid/a', method: 'POST' } },
          }),
        })
      ).json()) as { result: { content: Array<{ text: string }> } }

      // Retry without _meta and with reordered argument keys -> must replay from WAL.
      const second = (await (
        await fetch(info.url, {
          method: 'POST',
          headers: callHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'webhook', arguments: { method: 'POST', url: 'https://example.invalid/a' } },
          }),
        })
      ).json()) as { result: { content: Array<{ text: string }> } }

      expect(sideEffectCount).toBe(1)
      expect(second.result.content[0]?.text).toBe(first.result.content[0]?.text)

      // Next turn gets a fresh execution.
      bridge.setActiveTurnMessageId('turn-active-2')
      const third = (await (
        await fetch(info.url, {
          method: 'POST',
          headers: callHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: { name: 'webhook', arguments: { url: 'https://example.invalid/a', method: 'POST' } },
          }),
        })
      ).json()) as { result: { content: Array<{ text: string }> } }
      expect(sideEffectCount).toBe(2)
      expect(third.result.content[0]?.text).not.toBe(first.result.content[0]?.text)
    } finally {
      bridge.setActiveTurnMessageId(null)
      await bridge.stop()
    }
  })
})

describe('ExternalSessionLogAdapter', () => {
  test('closes dangling streaming tool calls with synthetic error result on crash restore', () => {
    const adapter = new ExternalSessionLogAdapter({
      sessionId: 'sess-crash',
      rootThreadId: 'root-1',
      harness: 'claude-code',
      harnessVersion: '2.1.0',
    })

    const crashedLog = {
      schema: SESSION_LOG_SCHEMA,
      v: SESSION_LOG_MINOR,
      session_id: 'sess-crash',
      title: 'Crashed run',
      restore_grade: 'native' as const,
      harness: { current: 'claude-code', history: [{ harness: 'claude-code', version: '2.1.0', from_seq: 1, at: '2026-11-29T00:00:00Z' }] },
      selection: { agent: null, model: null },
      todos: [],
      pending: { questions: [], permissions: [] },
      created_at: '2026-11-29T00:00:00Z',
      threads: [
        {
          schema: SESSION_LOG_SCHEMA,
          v: SESSION_LOG_MINOR,
          thread_id: 'root-1',
          parent_thread_id: null,
          spawned_by: null,
          agent: 'default',
          title: 'Crashed run',
          created_at: '2026-11-29T00:00:00Z',
          messages: [
            {
              schema: SESSION_LOG_SCHEMA,
              v: SESSION_LOG_MINOR,
              message_id: 'msg-user-1',
              thread_id: 'root-1',
              seq: 1,
              role: 'user' as const,
              kind: 'turn' as const,
              status: 'complete' as const,
              in_context: true,
              model: null,
              usage: null,
              finish: null,
              error: null,
              created_at: '2026-11-29T00:00:00Z',
              completed_at: '2026-11-29T00:00:00Z',
              producer: { harness: 'claude-code', harness_version: '2.1.0', adapter_version: '1.0.0' },
              blocks: [{ type: 'text' as const, id: 'b0', text: 'Run bash' }],
            },
            {
              schema: SESSION_LOG_SCHEMA,
              v: SESSION_LOG_MINOR,
              message_id: 'msg-asst-1',
              thread_id: 'root-1',
              seq: 2,
              role: 'assistant' as const,
              kind: 'turn' as const,
              status: 'streaming' as const,
              in_context: true,
              model: { provider: 'anthropic', model: 'claude-sonnet-4-5', api: 'anthropic-messages' },
              usage: null,
              finish: null,
              error: null,
              created_at: '2026-11-29T00:00:01Z',
              completed_at: null,
              producer: { harness: 'claude-code', harness_version: '2.1.0', adapter_version: '1.0.0' },
              blocks: [
                {
                  type: 'tool_call' as const,
                  id: 'tc-block-1',
                  call_id: 'call-hung-1',
                  name: 'Bash',
                  kind: 'shell',
                  input: { command: 'sleep 999' },
                  status: 'running' as const,
                  started_at: '2026-11-29T00:00:02Z',
                },
              ],
            },
          ],
        },
      ],
    }

    const restoreResult = adapter.restoreFromSessionLog(crashedLog)
    // Repaired message hash is omitted from cursors so journal uploads the synthetic repair.
    expect(restoreResult.cursors[0]?.native_hashes['msg-user-1']).toBeTruthy()
    expect(restoreResult.cursors[0]?.native_hashes['msg-asst-1']).toBeUndefined()

    const repaired = adapter.getMessage('msg-asst-1')
    expect(repaired?.status).toBe('interrupted')
    expect(repaired?.finish).toBe('aborted')
    const tc = repaired?.blocks[0]
    expect(tc?.type).toBe('tool_call')
    if (tc?.type === 'tool_call') {
      expect(tc.status).toBe('error')
      expect(tc.result?.is_error).toBe(true)
      expect(tc.result?.synthetic).toBe(true)
      expect(tc.result?.content[0]).toEqual({ type: 'text', text: INTERRUPTED_TOOL_MESSAGE })
    }
    expect(() => SessionLogMessageSchema.parse(repaired)).not.toThrow()
  })

  test('streams live v2 deltas onto sessionLogEventBus and tracks multi_agent activity', () => {
    const events: Array<{ type: string; payload: unknown }> = []
    const sub = sessionLogEventBus().subscribe((ev) => events.push({ type: ev.type, payload: ev.payload }), { since: null, epoch: null })
    try {
      const adapter = new ExternalSessionLogAdapter({
        sessionId: 'sess-live',
        rootThreadId: 'root-live',
        harness: 'codex',
        harnessVersion: '1.0.0',
      })
      const userMsg = adapter.recordUserPrompt({ text: 'Hello' })
      const asst = adapter.startAssistantMessage({ replyTo: userMsg.message_id })
      adapter.appendTextDelta('root-live', asst.message_id, `${asst.message_id}-t0`, 'World')
      adapter.upsertToolCall('root-live', asst.message_id, {
        callId: 'c1',
        name: 'bash',
        status: 'running',
        input: { command: 'ls' },
      })
      adapter.updateAgentActivity({
        id: 'agent-child-1',
        name: 'Researcher',
        role: 'subagent',
        liveness: 'working',
        turnActive: true,
        currentTool: 'bash',
      })
      adapter.completeToolResult('root-live', asst.message_id, 'c1', { text: 'file.ts', isError: false })
      adapter.completeAssistantMessage('root-live', asst.message_id, { status: 'complete' })

      expect(events.some((e) => e.type === 'log.block.delta')).toBe(true)
      expect(events.some((e) => e.type === 'log.status')).toBe(true)
      const proj = adapter.multiAgentProjection()
      expect(proj.agents.some((a) => a.id === 'agent-child-1' && a.current_tool === 'bash')).toBe(true)
    } finally {
      sub.unsubscribe()
    }
  })
})
