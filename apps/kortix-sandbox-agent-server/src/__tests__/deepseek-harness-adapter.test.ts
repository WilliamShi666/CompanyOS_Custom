import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
import {
  buildDshCliArgs,
  buildDshProfileConfig,
  DSH_CHECKPOINT_OFFLOAD_THRESHOLD_BYTES,
  DSH_CHECKPOINT_PREVIEW_MAX_BYTES,
  PREBAKED_DSH_PLUGINS,
  renderDshConfigYaml,
  writeDshConfigYaml,
} from '@/harness/deepseek-harness/profile-config'
import type { DshJsonRpcServerRequest, DshNdjsonEvent } from '@/harness/deepseek-harness/mapper'
import type { DshTransport } from '@/harness/deepseek-harness/runtime'
import { createDeepSeekHarnessService } from '@/harness/deepseek-harness/service'
import { HarnessMcpBridge } from '@/harness/shared/mcp-bridge'
import { HarnessSupervisor } from '@/harness/shared/supervisor'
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

describe('deepseek-harness adapter', () => {
  test('registers deepseek-harness definition, protected path segments, and internal variables', () => {
    const def = resolveHarness({ harness: 'deepseek-harness' })
    expect(def.id).toBe('deepseek-harness')
    expect(harnessProtectedPathSegments()).toContain('/deepseek-harness/')
    expect(isHarnessInternalVariable('DSH_HOME')).toBe(true)
    expect(isHarnessInternalVariable('DSH_CONFIG_PATH')).toBe(true)
    expect(isHarnessInternalVariable('KORTIX_DSH_PATH')).toBe(true)
  })

  test('renders real dsh --profile acp Cordis patches, enforces prebaked plugins, ADR-7 & ADR-9', () => {
    for (const mode of ['standard', 'code', 'minimal', 'creator'] as const) {
      const cfg = buildDshProfileConfig({
        mode,
        plugins: ['dsh-agent-teams', 'billion-context'],
        subagentIsolation: 'auto',
        llmProxyPort: 4419,
        model: 'deepseek/deepseek-reasoner',
        mcpUrl: 'http://127.0.0.1:52000/mcp',
      })
      expect(cfg.mode).toBe(mode)
      expect(cfg.plugins).toEqual([
        PREBAKED_DSH_PLUGINS['dsh-agent-teams'],
        PREBAKED_DSH_PLUGINS['billion-context'],
      ])
      expect(cfg.disableAutoCompact).toBe(true)
      expect(cfg.billionContext.checkpointOffloadThresholdBytes).toBe(256 * 1024)
      expect(cfg.billionContext.previewMaxBytes).toBe(16 * 1024)
      expect(cfg.agentTeams.enabled).toBe(true)
      expect(cfg.agentTeams.inProcessWorkers).toBe(true)
      expect(cfg.llm.baseUrl).toBe('http://127.0.0.1:4419/v1')
      expect(cfg.llm.apiKey).toBe(LLM_PROXY_PLACEHOLDER_KEY)
      expect(cfg.mcpServers?.kortix.url).toBe('http://127.0.0.1:52000/mcp')
    }

    const yaml = renderDshConfigYaml({
      mode: 'code',
      plugins: ['billion-context'],
      llmProxyPort: 4419,
      model: 'kortix/deepseek/deepseek-flash',
      workspaceRoot: '/workspace',
      skillsDir: '/tmp/dsh-state/skills',
    })
    const patches = Bun.YAML.parse(yaml) as Array<{ id: string; disabled?: boolean; config?: Record<string, unknown> }>
    const byId = new Map(patches.map((row) => [row.id, row]))
    expect(byId.get('llm-deepseek')?.disabled).toBe(true)
    expect(byId.get('llm-deepseek-account')?.disabled).toBe(true)
    expect(byId.get('acp')?.config).toEqual({ provider: 'kortix', model: 'deepseek/deepseek-flash' })
    expect(byId.get('compaction-basic')?.config).toEqual({ auto: false })
    expect(byId.get('command-compact')?.disabled).toBe(true)
    expect(byId.get('sandbox-policy')?.config).toEqual({ mode: 'workspace-write', workspaceRoot: '/workspace' })
    expect(byId.get('skill-filesystem')?.config).toEqual({
      includeDefaultRoots: false,
      customSkillDirs: ['/tmp/dsh-state/skills'],
    })
    const piAi = byId.get('llm-pi-ai')?.config as { providers: { kortix: { baseURL: string; apiKeyEnv: string; api: string } } }
    expect(piAi.providers.kortix.baseURL).toBe('http://127.0.0.1:4419/v1')
    expect(piAi.providers.kortix.apiKeyEnv).toBe('OPENAI_API_KEY')
    expect(piAi.providers.kortix.api).toBe('openai-completions')

    // Unknown plugin must be rejected (never downloaded at runtime).
    expect(() =>
      buildDshProfileConfig({
        mode: 'standard',
        plugins: ['evil-remote-plugin'],
        llmProxyPort: 4419,
      }),
    ).toThrow(/Unsupported DeepSeek Harness plugin/)

    // ADR-9 separate isolation disables in-process subagent/team rows and produces valid dsh --profile acp --patch args.
    const separateDir = makeTempDir('dsh-sep-')
    const separateWritten = writeDshConfigYaml(separateDir, {
      mode: 'standard',
      plugins: ['dsh-agent-teams'],
      subagentIsolation: 'separate',
      llmProxyPort: 4419,
    })
    expect(separateWritten.config.disableAutoCompact).toBe(false)
    expect(separateWritten.config.agentTeams.enabled).toBe(false)
    expect(separateWritten.config.agentTeams.inProcessWorkers).toBe(false)
    expect(separateWritten.config.agentTeams.disableInProcessWorkers).toBe(true)
    const separatePatches = Bun.YAML.parse(separateWritten.yaml) as Array<{ id: string; disabled?: boolean }>
    expect(separatePatches.find((r) => r.id === 'tool-subagent')?.disabled).toBe(true)
    expect(separatePatches.find((r) => r.id === 'tool-agent-team')?.disabled).toBe(true)
    const args = buildDshCliArgs({ configPath: separateWritten.path, profileConfig: separateWritten.config })
    expect(args).toEqual(['--profile', 'acp', '--patch', separateWritten.path])
  })

  test('executes ACP v1 turn with session/update, permission allow-once, team DAG/mailbox, billion-context >256KB offload, and stripped env', async () => {
    const workspace = makeTempDir('dsh-ws-')
    const stateRoot = makeTempDir('dsh-state-')
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-dsh-1',
      agentName: 'default',
      directory: workspace,
      stateDir: join(stateRoot, 'deepseek-harness'),
      hostedTools: [],
      cloudTeam: false,
    })
    const mcpInfo = await mcpBridge.start()

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'deepseek-harness',
      KORTIX_DSH_PATH: '/usr/bin/env',
      KORTIX_HARNESS_OPTIONS: JSON.stringify({
        mode: 'creator',
        plugins: ['dsh-agent-teams', 'billion-context'],
        subagent_isolation: 'auto',
      }),
      KORTIX_MODEL: 'deepseek/deepseek-flash',
      KORTIX_TOKEN: 'kortix_sbx_secret_should_strip',
      BASH_ENV: '/dev/shm/agent-env.sh',
      ENV: '/tmp/should-strip-env',
      DEEPSEEK_API_KEY: 'sk-deepseek-real-should-strip',
      OPENAI_API_KEY: 'sk-openai-real-should-strip',
    }
    const cfg = loadHostConfig(env)

    let spawnedEnv: Record<string, string> = {}
    let spawnedArgs: string[] = []
    const sentRequests: Array<{ method: string; params?: Record<string, unknown> }> = []
    const sentResponses: Array<{ id: number | string; result: unknown }> = []
    const offloadedBlobs: Array<{ bytes: number; checkpointId: string }> = []
    const turnEndCalls: Array<{ status: string; messageId: string | null }> = []
    let resolveTurnEnded!: () => void
    const turnEnded = new Promise<void>((resolve) => {
      resolveTurnEnded = resolve
    })
    let eventHandler: ((e: DshNdjsonEvent) => void) | null = null
    let reqHandler: ((r: DshJsonRpcServerRequest) => void) | null = null

    const oversizedPayload = 'C'.repeat(DSH_CHECKPOINT_OFFLOAD_THRESHOLD_BYTES + 4096)

    const service = createDeepSeekHarnessService(cfg, undefined, {
      sessionId: 'sess-dsh-1',
      llmProxyPort: 4419,
      mcpBridge,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async (info) => {
          turnEndCalls.push({ status: info.status, messageId: info.messageId })
          resolveTurnEnded()
          return true
        },
        offloadBlob: async (bytes, meta) => {
          offloadedBlobs.push({ bytes: bytes.byteLength, checkpointId: meta.checkpointId })
          return `s3://kortix-blobs/${meta.sessionId}/${meta.checkpointId}`
        },
        createTransport: async ({ args, env: subEnv }) => {
          spawnedArgs = args
          spawnedEnv = subEnv
          const transport: DshTransport = {
            pid: 5151,
            async sendRequest(method, params) {
              sentRequests.push({ method, params })
              if (method === 'initialize') {
                return { protocolVersion: 1, agentInfo: { name: 'deepseek-harness-acp', version: '0.0.1' } }
              }
              if (method === 'session/new') {
                return { sessionId: 'dsh-native-1', configOptions: [] }
              }
              if (method === 'session/prompt') {
                eventHandler?.({
                  method: 'session/update',
                  params: {
                    sessionId: 'dsh-native-1',
                    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning DAG...' } },
                  },
                })
                eventHandler?.({
                  method: 'session/update',
                  params: {
                    sessionId: 'dsh-native-1',
                    update: {
                      sessionUpdate: 'tool_call',
                      toolCallId: 'tc-dsh-1',
                      title: 'bash',
                      kind: 'execute',
                      status: 'in_progress',
                      rawInput: { command: 'ls -la' },
                    },
                  },
                })
                // Trigger ACP permission prompt -> answer with optionId: 'allow-once'.
                reqHandler?.({
                  id: 77,
                  method: 'session/request_permission',
                  params: {
                    sessionId: 'dsh-native-1',
                    toolCall: { toolCallId: 'tc-dsh-1', title: 'bash' },
                    options: [
                      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
                      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
                    ],
                  },
                })
                await Bun.sleep(5)
                const pendingPerms = service.runtime()!.asks.listPermissions()
                for (const p of pendingPerms) {
                  service.runtime()!.asks.replyPermission(p.id, 'always')
                }
                await Bun.sleep(5)

                eventHandler?.({
                  method: 'session/update',
                  params: {
                    sessionId: 'dsh-native-1',
                    update: {
                      sessionUpdate: 'tool_call_update',
                      toolCallId: 'tc-dsh-1',
                      status: 'completed',
                      content: [{ type: 'content', content: { type: 'text', text: 'file.ts' } }],
                    },
                  },
                })
                eventHandler?.({
                  type: 'team.worker_started',
                  worker_id: 'worker-1',
                  handle: 'coder-1',
                  name: 'Coder 1',
                  current_action: 'Implementing module',
                })
                eventHandler?.({
                  type: 'team.task_created',
                  task: {
                    id: '1',
                    seq: 1,
                    subject: 'Design API',
                    status: 'completed',
                    depends_on: [],
                    owner_agent_id: 'sess-dsh-1',
                    summary: 'Schema finalized',
                  },
                })
                eventHandler?.({
                  type: 'team.task_created',
                  task: {
                    id: '2',
                    seq: 2,
                    subject: 'Implement handler',
                    status: 'failed',
                    depends_on: [1],
                    owner_agent_id: 'worker-1',
                    summary: 'Type mismatch in handler',
                  },
                })
                eventHandler?.({
                  type: 'team.mailbox_held',
                  message: {
                    id: 'mbx-1',
                    from_id: 'worker-1',
                    from_handle: 'coder-1',
                    to_id: 'sess-dsh-1',
                    to_handle: 'lead',
                    type: 'message',
                    summary: 'Need approval for schema update',
                    body: 'Please approve adding index on sessions.',
                  },
                })
                eventHandler?.({
                  type: 'billion_context.checkpoint',
                  checkpoint_id: 'ckpt-huge-1',
                  tokens_before: 420_000,
                  payload: oversizedPayload,
                })
                eventHandler?.({
                  method: 'session/update',
                  params: {
                    sessionId: 'dsh-native-1',
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      messageId: 'm-1',
                      content: { type: 'text', text: 'Finished team run.' },
                    },
                  },
                })
                eventHandler?.({
                  method: 'session/update',
                  params: {
                    sessionId: 'dsh-native-1',
                    update: { sessionUpdate: 'usage_update', used: 1200, size: 1000000 },
                  },
                })
                return { stopReason: 'end_turn' }
              }
              return {}
            },
            async sendNotification() {},
            async sendResponse(id, result) {
              sentResponses.push({ id, result })
            },
            onEvent(h) {
              eventHandler = h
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
      const expectedPatchPath = join(stateRoot, 'deepseek-harness', 'kortix.patch.yml')
      expect(spawnedArgs).toEqual(['--profile', 'acp', '--patch', expectedPatchPath])

      expect(spawnedEnv.KORTIX_TOKEN).toBeUndefined()
      expect(spawnedEnv.BASH_ENV).toBeUndefined()
      expect(spawnedEnv.ENV).toBeUndefined()
      expect(spawnedEnv.DEEPSEEK_API_KEY).toBeUndefined()
      expect(spawnedEnv.OPENAI_API_KEY).toBe(LLM_PROXY_PLACEHOLDER_KEY)
      expect(spawnedEnv.OPENAI_BASE_URL).toBe('http://127.0.0.1:4419/v1')
      expect(spawnedEnv.KORTIX_MCP_TOKEN).toBe(mcpInfo.token)
      expect(spawnedEnv.DSH_HOME).toBe(join(stateRoot, 'deepseek-harness'))
      expect(spawnedEnv.DSH_TELEMETRY_DISABLED).toBe('1')
      expect(spawnedEnv.DSH_PERMISSION_MODE).toBe('workspace-write')

      const writtenPatch = readFileSync(expectedPatchPath, 'utf8')
      expect(writtenPatch).toContain('auto: false')
      expect(writtenPatch).toContain('deepseek/deepseek-flash')

      const sessionNewReq = sentRequests.find((r) => r.method === 'session/new')
      expect(sessionNewReq?.params).toEqual({
        cwd: workspace,
        mcpServers: [
          {
            name: 'kortix',
            type: 'http',
            url: mcpInfo.url,
            headers: [{ name: 'Authorization', value: `Bearer ${mcpInfo.token}` }],
          },
        ],
      })

      const promptRes = await service.turns.prompt('sess-dsh-1', {
        messageId: 'msg-dsh-1',
        parts: [{ type: 'text', text: 'Run creator team' }],
      })
      expect(promptRes.status).toBe(202)

      await turnEnded
      await Bun.sleep(0)
      expect(turnEndCalls).toEqual([{ status: 'idle', messageId: 'msg-dsh-1' }])
      expect(service.runtime()?.busy()).toBe(false)

      // dsh-acp permission response must use optionId: 'allow-once'.
      expect(sentResponses).toContainEqual({
        id: 77,
        result: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
      })

      // Check >256KB blob offload + <=16KB preview in session log.
      expect(offloadedBlobs).toEqual([
        { bytes: DSH_CHECKPOINT_OFFLOAD_THRESHOLD_BYTES + 4096, checkpointId: 'ckpt-huge-1' },
      ])
      const snap = service.runtime()!.sessionLog.buildSnapshotLog()
      const rootThread = snap.threads.find((t) => t.thread_id === 'sess-dsh-1')
      const compactionMsg = rootThread?.messages.find((m) => m.kind === 'compaction')
      const compactionBlock = compactionMsg?.blocks[0]
      expect(compactionBlock?.type).toBe('compaction')
      if (compactionBlock?.type === 'compaction') {
        expect(Buffer.byteLength(compactionBlock.summary ?? '', 'utf8')).toBeLessThanOrEqual(
          DSH_CHECKPOINT_PREVIEW_MAX_BYTES,
        )
        const dshExt = compactionBlock.ext?.['deepseek-harness']?.data as Record<string, unknown>
        expect(dshExt.offloaded).toBe(true)
        expect(dshExt.blob_ref).toBe('s3://kortix-blobs/sess-dsh-1/ckpt-huge-1')
      }

      // Check MultiAgentProjection tasks (depends_on, failed, summary, owner_agent_id) & peer_handoffs (held).
      const state = service.runtime()!.stateDoc() as {
        multi_agent: {
          agents: Array<{ id: string; role: string; liveness: string }>
          tasks: Array<{
            id: string
            depends_on: number[]
            status: string
            summary: string | null
            owner_agent_id: string | null
          }>
          peer_handoffs: Array<{ id: string; status: string; requires_approval: boolean }>
        }
      }
      expect(state.multi_agent.agents.some((a) => a.id === 'worker-1' && a.role === 'teammate')).toBe(true)
      const failedTask = state.multi_agent.tasks.find((t) => t.id === '2')
      expect(failedTask).toMatchObject({
        id: '2',
        depends_on: [1],
        status: 'failed',
        summary: 'Type mismatch in handler',
        owner_agent_id: 'worker-1',
      })
      const heldHandoff = state.multi_agent.peer_handoffs.find((h) => h.id === 'mbx-1')
      expect(heldHandoff).toMatchObject({
        id: 'mbx-1',
        status: 'held',
        requires_approval: true,
      })
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('preserves crashed/oom_killed on exit code 137 during active turn, sends session/cancel on abort, and disables in-process workers for separate isolation', async () => {
    const workspace = makeTempDir('dsh-oom-ws-')
    const stateRoot = makeTempDir('dsh-oom-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'deepseek-harness',
      KORTIX_DSH_PATH: '/usr/bin/env',
      KORTIX_HARNESS_OPTIONS: JSON.stringify({
        mode: 'code',
        plugins: ['dsh-agent-teams'],
        subagent_isolation: 'separate',
      }),
    }
    const cfg = loadHostConfig(env)

    const handlers: {
      onEvent: ((e: DshNdjsonEvent) => void) | null
      onExit: ((info: { exitCode: number | null; signal: string | null }) => void) | null
    } = { onEvent: null, onExit: null }
    let resolveTurnEnd!: () => void
    let turnEndPromise = new Promise<void>((resolve) => {
      resolveTurnEnd = resolve
    })
    const turnEndStatuses: string[] = []
    const sentNotifications: Array<{ method: string; params?: Record<string, unknown> }> = []
    let capturedArgs: string[] = []

    const service = createDeepSeekHarnessService(cfg, undefined, {
      sessionId: 'sess-dsh-oom',
      llmProxyPort: 4419,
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
            pid: 9191,
            async sendRequest(method) {
              if (method === 'initialize') return { protocolVersion: 1 }
              if (method === 'session/new') return { sessionId: 'dsh-oom-1' }
              if (method === 'session/prompt') {
                // Leave pending until OOM exit or abort resolves it.
                return new Promise(() => {})
              }
              return {}
            },
            async sendNotification(method, params) {
              sentNotifications.push({ method, params })
            },
            async sendResponse() {},
            onEvent(h) {
              handlers.onEvent = h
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
      const expectedPatchPath = join(stateRoot, 'deepseek-harness', 'kortix.patch.yml')
      expect(capturedArgs).toEqual(['--profile', 'acp', '--patch', expectedPatchPath])
      const patch = readFileSync(expectedPatchPath, 'utf8')
      expect(patch).toContain('id: "tool-agent-team"')
      expect(patch).toContain('disabled: true')
      const profileManifest = JSON.parse(
        readFileSync(join(stateRoot, 'deepseek-harness', 'profiles', 'acp', 'package.json'), 'utf8'),
      ) as { dsh: { profile: { bundles: string[] } } }
      expect(profileManifest.dsh.profile.bundles).not.toContain('@nanmicoder/dsh-agent-teams')

      // 1) Exit code 137 during active turn -> crashed / oom_killed preserved.
      await service.turns.prompt('sess-dsh-oom', {
        messageId: 'msg-dsh-oom-1',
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
      const leadNode = crashedState.multi_agent.agents.find((a) => a.id === 'sess-dsh-oom')
      expect(leadNode?.liveness).toBe('crashed')
      expect(leadNode?.error_code).toBe('oom_killed')

      // 2) Abort sends ACP session/cancel notification and closes dangling streaming message cleanly.
      turnEndPromise = new Promise<void>((resolve) => {
        resolveTurnEnd = resolve
      })
      await service.turns.prompt('sess-dsh-oom', {
        messageId: 'msg-dsh-abort-1',
        parts: [{ type: 'text', text: 'Abort test' }],
      })
      await Bun.sleep(10)
      handlers.onEvent?.({
        method: 'session/update',
        params: {
          sessionId: 'dsh-oom-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial text' } },
        },
      })
      await Bun.sleep(5)
      await service.turns.abort('sess-dsh-oom')
      await turnEndPromise
      await Bun.sleep(0)

      expect(sentNotifications).toContainEqual({
        method: 'session/cancel',
        params: { sessionId: 'dsh-oom-1' },
      })
      expect(service.runtime()?.busy()).toBe(false)
      const logRes = await service.turns.readLog({ threadId: null, afterSeq: null, beforeSeq: null, limit: 20 })
      const msgs = (logRes.body as { messages: Array<{ role: string; status: string }> }).messages
      const lastAssistant = msgs.filter((m) => m.role === 'assistant').at(-1)
      expect(lastAssistant?.status).toBe('aborted')
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('persists >256KB billion-context checkpoint to local blob store by default and serves exact bytes via readBlob', async () => {
    const workspace = makeTempDir('dsh-blob-ws-')
    const stateRoot = makeTempDir('dsh-blob-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'deepseek-harness',
      KORTIX_DSH_PATH: '/usr/bin/env',
      KORTIX_HARNESS_OPTIONS: JSON.stringify({
        mode: 'standard',
        plugins: ['billion-context'],
      }),
    }
    const cfg = loadHostConfig(env)

    const oversizedPayload = JSON.stringify({
      checkpoint: 'ckpt-default-store',
      content: 'B'.repeat(DSH_CHECKPOINT_OFFLOAD_THRESHOLD_BYTES + 8192),
    })
    const expectedBytes = Buffer.from(oversizedPayload, 'utf8')
    const expectedSha256 = createHash('sha256').update(expectedBytes).digest('hex')

    let eventHandler: ((e: DshNdjsonEvent) => void) | null = null
    let resolveTurnEnded!: () => void
    const turnEnded = new Promise<void>((resolve) => {
      resolveTurnEnded = resolve
    })

    const service = createDeepSeekHarnessService(cfg, undefined, {
      sessionId: 'sess-dsh-blob',
      llmProxyPort: 4419,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => {
          resolveTurnEnded()
          return true
        },
        createTransport: async () => ({
          pid: 5252,
          async sendRequest(method) {
            if (method === 'initialize') return { protocolVersion: 1 }
            if (method === 'session/new') return { sessionId: 'dsh-blob-native' }
            if (method === 'session/prompt') {
              eventHandler?.({
                type: 'billion_context.checkpoint',
                checkpoint_id: 'ckpt-default-1',
                tokens_before: 500_000,
                payload: oversizedPayload,
              })
              eventHandler?.({
                method: 'session/update',
                params: {
                  sessionId: 'dsh-blob-native',
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checkpoint stored.' } },
                },
              })
              return { stopReason: 'end_turn' }
            }
            return {}
          },
          async sendNotification() {},
          async sendResponse() {},
          onEvent(h) {
            eventHandler = h
          },
          onServerRequest() {},
          onExit() {},
          async close() {},
        }),
      },
    })

    await service.lifecycle.start()
    try {
      const promptRes = await service.turns.prompt('sess-dsh-blob', {
        messageId: 'msg-dsh-blob-1',
        parts: [{ type: 'text', text: 'Persist checkpoint' }],
      })
      expect(promptRes.status).toBe(202)

      await turnEnded
      await Bun.sleep(0)
      expect(service.runtime()?.busy()).toBe(false)

      // 1) Full payload written to <runtimeStateDir>/blobs/<sha256>.bin on disk.
      const diskBytes = readFileSync(join(stateRoot, 'blobs', `${expectedSha256}.bin`))
      expect(diskBytes.equals(expectedBytes)).toBe(true)

      // 2) Session log compaction block holds <= 16 KiB preview and verifiable blob_ref.
      const snap = service.runtime()!.sessionLog.buildSnapshotLog()
      const rootThread = snap.threads.find((t) => t.thread_id === 'sess-dsh-blob')
      const compactionBlock = rootThread?.messages.find((m) => m.kind === 'compaction')?.blocks[0]
      expect(compactionBlock?.type).toBe('compaction')
      let blobRef = ''
      if (compactionBlock?.type === 'compaction') {
        expect(Buffer.byteLength(compactionBlock.summary ?? '', 'utf8')).toBeLessThanOrEqual(
          DSH_CHECKPOINT_PREVIEW_MAX_BYTES,
        )
        const dshExt = compactionBlock.ext?.['deepseek-harness']?.data as Record<string, unknown>
        expect(dshExt.offloaded).toBe(true)
        expect(dshExt.sha256).toBe(expectedSha256)
        blobRef = String(dshExt.blob_ref)
        expect(blobRef).toContain(expectedSha256)
      }

      // 3) readBlob resolves exact original bytes by sha256 and by blobRef, and rejects traversal.
      const bySha = await service.turns.readBlob(expectedSha256)
      expect(bySha).not.toBeNull()
      expect(bySha?.mime).toBe('application/json')
      expect(Buffer.from(bySha!.bytes).equals(expectedBytes)).toBe(true)

      const byRef = await service.turns.readBlob(blobRef)
      expect(byRef).not.toBeNull()
      expect(Buffer.from(byRef!.bytes).equals(expectedBytes)).toBe(true)

      expect(await service.turns.readBlob('../etc/passwd')).toBeNull()
      expect(await service.turns.readBlob(`kortix-blob://local/../../${expectedSha256}`)).toBeNull()
      expect(await service.turns.readBlob('0'.repeat(64))).toBeNull()
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('clears activeTurn and busy() even when onTurnEnd throws', async () => {
    const workspace = makeTempDir('dsh-err-ws-')
    const stateRoot = makeTempDir('dsh-err-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'deepseek-harness',
      KORTIX_DSH_PATH: '/usr/bin/env',
    }
    const cfg = loadHostConfig(env)

    let eventHandler: ((e: DshNdjsonEvent) => void) | null = null
    let resolveTurnEndHit!: () => void
    const turnEndHit = new Promise<void>((resolve) => {
      resolveTurnEndHit = resolve
    })

    const service = createDeepSeekHarnessService(cfg, undefined, {
      sessionId: 'sess-dsh-finally',
      llmProxyPort: 4419,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => {
          resolveTurnEndHit()
          throw new Error('simulated relay end failure')
        },
        createTransport: async () => ({
          pid: 5353,
          async sendRequest(method) {
            if (method === 'initialize') return { protocolVersion: 1 }
            if (method === 'session/new') return { sessionId: 'dsh-finally-native' }
            if (method === 'session/prompt') {
              eventHandler?.({
                method: 'session/update',
                params: {
                  sessionId: 'dsh-finally-native',
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
                },
              })
              return { stopReason: 'end_turn' }
            }
            return {}
          },
          async sendNotification() {},
          async sendResponse() {},
          onEvent(h) {
            eventHandler = h
          },
          onServerRequest() {},
          onExit() {},
          async close() {},
        }),
      },
    })

    await service.lifecycle.start()
    try {
      await service.turns.prompt('sess-dsh-finally', {
        messageId: 'msg-dsh-fin-1',
        parts: [{ type: 'text', text: 'Fail end hook' }],
      })
      await turnEndHit
      await Bun.sleep(10)
      expect(service.runtime()?.busy()).toBe(false)
    } finally {
      await service.lifecycle.stop()
    }
  })

  test('reloads profile config to register cross-harness model overrides without failing session/set_config_option', async () => {
    const workspace = makeTempDir('dsh-model-ws-')
    const stateRoot = makeTempDir('dsh-model-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'deepseek-harness',
      KORTIX_DSH_PATH: '/usr/bin/env',
      KORTIX_MODEL: 'kortix/deepseek/deepseek-flash',
    }
    const cfg = loadHostConfig(env)

    let spawnCount = 0
    const sentRequests: Array<{ spawn: number; method: string; params?: Record<string, unknown> }> = []
    let resolveTurnEnd!: () => void
    let turnEndPromise = new Promise<void>((resolve) => {
      resolveTurnEnd = resolve
    })
    const turnStatuses: string[] = []

    const service = createDeepSeekHarnessService(cfg, undefined, {
      sessionId: 'sess-dsh-model',
      llmProxyPort: 4419,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async (info) => {
          turnStatuses.push(info.status)
          resolveTurnEnd()
          return true
        },
        createTransport: async () => {
          spawnCount += 1
          const mySpawn = spawnCount
          let myEventHandler: ((e: DshNdjsonEvent) => void) | null = null
          let myExitHandler: ((info: { exitCode: number | null; signal: string | null }) => void) | null = null
          return {
            pid: 5500 + mySpawn,
            async sendRequest(method, params) {
              sentRequests.push({ spawn: mySpawn, method, params })
              if (method === 'initialize') return { protocolVersion: 1 }
              if (method === 'session/new') return { sessionId: `dsh-m-${mySpawn}` }
              if (method === 'session/set_config_option') return { ok: true }
              if (method === 'session/prompt') {
                const sharedUuid = `uuid-turn-${mySpawn}`
                myEventHandler?.({
                  method: 'session/update',
                  params: {
                    sessionId: `dsh-m-${mySpawn}`,
                    update: {
                      sessionUpdate: 'agent_thought_chunk',
                      messageId: sharedUuid,
                      content: { type: 'text', text: 'Reasoning...' },
                    },
                  },
                })
                myEventHandler?.({
                  method: 'session/update',
                  params: {
                    sessionId: `dsh-m-${mySpawn}`,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      messageId: sharedUuid,
                      content: { type: 'text', text: `Reply from spawn ${mySpawn}` },
                    },
                  },
                })
                return { stopReason: 'end_turn' }
              }
              return {}
            },
            async sendNotification() {},
            async sendResponse() {},
            onEvent(h) {
              myEventHandler = h
            },
            onServerRequest() {},
            onExit(h) {
              myExitHandler = h
            },
            async close() {
              // Simulate real subprocess exit notification on close; must NOT fail active turn or mark crashed.
              myExitHandler?.({ exitCode: 0, signal: 'SIGTERM' })
            },
          }
        },
      },
    })

    const readPatchModels = () => {
      const yaml = readFileSync(join(stateRoot, 'deepseek-harness', 'kortix.patch.yml'), 'utf8')
      const patches = Bun.YAML.parse(yaml) as Array<{ id: string; config?: Record<string, unknown> }>
      const piAi = patches.find((p) => p.id === 'llm-pi-ai')?.config as {
        providers: { kortix: { models: Array<{ id: string }> } }
      }
      const acp = patches.find((p) => p.id === 'acp')?.config as { model: string }
      return {
        activeModel: acp.model,
        models: piAi.providers.kortix.models.map((m) => m.id),
      }
    }

    await service.lifecycle.start()
    try {
      expect(spawnCount).toBe(1)
      expect(readPatchModels()).toEqual({
        activeModel: 'deepseek/deepseek-flash',
        models: ['deepseek/deepseek-flash'],
      })

      // 1) Turn 1 requests unregistered cross-harness model `aicodewith/gpt-6.2-sol` -> reloads config & registers both.
      await service.turns.prompt('sess-dsh-model', {
        messageId: 'msg-dsh-m-1',
        parts: [{ type: 'text', text: 'Use aicodewith' }],
        model: { providerID: 'aicodewith', modelID: 'gpt-6.2-sol' },
      })
      await turnEndPromise
      await Bun.sleep(0)

      expect(spawnCount).toBe(2)
      expect(turnStatuses).toEqual(['idle'])
      expect(readPatchModels()).toEqual({
        activeModel: 'aicodewith/gpt-6.2-sol',
        models: ['aicodewith/gpt-6.2-sol', 'deepseek/deepseek-flash'],
      })
      expect(sentRequests.filter((r) => r.method === 'session/set_config_option')).toHaveLength(0)

      // 2) Turn 2 switches back to already-registered `deepseek/deepseek-flash` -> uses session/set_config_option without restarting.
      turnEndPromise = new Promise<void>((resolve) => {
        resolveTurnEnd = resolve
      })
      await service.turns.prompt('sess-dsh-model', {
        messageId: 'msg-dsh-m-2',
        parts: [{ type: 'text', text: 'Back to deepseek' }],
        model: { providerID: 'deepseek', modelID: 'deepseek-flash' },
      })
      await turnEndPromise
      await Bun.sleep(0)

      expect(spawnCount).toBe(2)
      expect(turnStatuses).toEqual(['idle', 'idle'])
      const setConfigCalls = sentRequests.filter((r) => r.method === 'session/set_config_option')
      expect(setConfigCalls).toHaveLength(1)
      expect(setConfigCalls[0]?.params?.value).toBe(JSON.stringify(['kortix', 'deepseek/deepseek-flash']))

      // 3) Turn 3 switches to another unregistered model `openai/gpt-6.1-sol` -> preserves all 3 in profile config.
      turnEndPromise = new Promise<void>((resolve) => {
        resolveTurnEnd = resolve
      })
      await service.turns.prompt('sess-dsh-model', {
        messageId: 'msg-dsh-m-3',
        parts: [{ type: 'text', text: 'Use openai' }],
        model: { providerID: 'openai', modelID: 'gpt-6.1-sol' },
      })
      await turnEndPromise
      await Bun.sleep(0)

      expect(spawnCount).toBe(3)
      expect(turnStatuses).toEqual(['idle', 'idle', 'idle'])
      expect(readPatchModels().activeModel).toBe('openai/gpt-6.1-sol')
      expect(readPatchModels().models).toEqual([
        'openai/gpt-6.1-sol',
        'deepseek/deepseek-flash',
        'aicodewith/gpt-6.2-sol',
      ])

      // Verify assistant messages preserved both reasoning and text blocks with strictly unique block IDs.
      const logRes = await service.turns.readLog({ threadId: null, afterSeq: null, beforeSeq: null, limit: 20 })
      const msgs = (logRes.body as { messages: Array<{ role: string; blocks: Array<{ id: string; type: string }> }> }).messages
      const assistantMsgs = msgs.filter((m) => m.role === 'assistant')
      expect(assistantMsgs).toHaveLength(3)
      for (const m of assistantMsgs) {
        const ids = m.blocks.map((b) => b.id)
        expect(new Set(ids).size).toBe(ids.length)
        expect(m.blocks.some((b) => b.type === 'reasoning')).toBe(true)
        expect(m.blocks.some((b) => b.type === 'text')).toBe(true)
      }
    } finally {
      await service.lifecycle.stop()
    }
  })
})

const REAL_DSH_BIN = existsSync('/opt/kortix/dsh/bin/dsh')
  ? '/opt/kortix/dsh/bin/dsh'
  : existsSync('/tmp/dsh-inspect/inst/node_modules/.bin/dsh')
    ? '/tmp/dsh-inspect/inst/node_modules/.bin/dsh'
    : null

describe.skipIf(!REAL_DSH_BIN)('deepseek-harness real dsh@0.2.2-rc.5 stdio smoke', () => {
  test('spawns real dsh --profile acp --patch, connects over stdio, and completes a real tool turn via mock llm-proxy', async () => {
    const workspace = makeTempDir('dsh-real-ws-')
    const stateRoot = makeTempDir('dsh-real-state-')

    let step = 0
    const mockServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url)
        if (!url.pathname.endsWith('/chat/completions')) {
          return new Response('not found', { status: 404 })
        }
        step += 1
        const encoder = new TextEncoder()
        const stream = new ReadableStream({
          start(controller) {
            const push = (obj: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`))
            if (step === 1) {
              push({
                id: 'c1',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'deepseek/deepseek-flash',
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_real_1',
                          type: 'function',
                          function: {
                            name: 'write',
                            arguments: JSON.stringify({
                              file_path: join(workspace, 'hello-dsh.md'),
                              content: '# DeepSeek Harness Smoke\n',
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              })
              push({
                id: 'c1',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'deepseek/deepseek-flash',
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              })
            } else {
              push({
                id: 'c2',
                object: 'chat.completion.chunk',
                created: 2,
                model: 'deepseek/deepseek-flash',
                choices: [{ index: 0, delta: { role: 'assistant', content: 'Created hello-dsh.md.' }, finish_reason: null }],
              })
              push({
                id: 'c2',
                object: 'chat.completion.chunk',
                created: 2,
                model: 'deepseek/deepseek-flash',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 15, completion_tokens: 6, total_tokens: 21 },
              })
            }
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            controller.close()
          },
        })
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
      },
    })

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'deepseek-harness',
      KORTIX_DSH_PATH: REAL_DSH_BIN!,
      KORTIX_HARNESS_OPTIONS: JSON.stringify({
        mode: 'standard',
        plugins: ['dsh-agent-teams', 'billion-context'],
      }),
      KORTIX_MODEL: 'deepseek/deepseek-flash',
    }
    const cfg = loadHostConfig(env)

    let resolveTurnEnded!: () => void
    const turnEnded = new Promise<void>((resolve) => {
      resolveTurnEnded = resolve
    })
    const turnStatuses: string[] = []

    const service = createDeepSeekHarnessService(cfg, undefined, {
      sessionId: 'sess-dsh-real',
      llmProxyPort: mockServer.port,
      supervisor: new HarnessSupervisor({ stateDir: stateRoot }),
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async (info) => {
          turnStatuses.push(info.status)
          resolveTurnEnded()
          return true
        },
      },
    })

    try {
      await service.lifecycle.start()
      expect(service.lifecycle.getState()).toBe('ok')
      expect(service.runtime()?.pid()).not.toBeNull()

      const res = await service.turns.prompt('sess-dsh-real', {
        messageId: 'msg-dsh-real-1',
        parts: [{ type: 'text', text: 'Create hello-dsh.md' }],
      })
      expect(res.status).toBe(202)

      await turnEnded
      await Bun.sleep(10)
      expect(turnStatuses).toEqual(['idle'])
      expect(readFileSync(join(workspace, 'hello-dsh.md'), 'utf8')).toBe('# DeepSeek Harness Smoke\n')
    } finally {
      await service.lifecycle.stop()
      mockServer.stop(true)
    }
  }, 30_000)

  test('keeps HarnessMcpBridge alive across reconfigure and restart without throwing HarnessMcpBridge has not started', async () => {
    const workspace = makeTempDir('dsh-reconf-ws-')
    const stateRoot = makeTempDir('dsh-reconf-state-')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'deepseek-harness',
      KORTIX_DSH_PATH: '/usr/bin/env',
      KORTIX_MODEL: 'deepseek/deepseek-flash',
    }
    const cfg = loadHostConfig(env)
    const mcpBridge = new HarnessMcpBridge({
      sessionId: 'sess-dsh-reconf',
      agentName: 'default',
      directory: workspace,
      stateDir: join(stateRoot, 'deepseek-harness'),
      cloudTeam: false,
    })
    const initialMcp = await mcpBridge.start()
    let startCount = 0
    const seenSessionNewUrls: string[] = []

    const service = createDeepSeekHarnessService(cfg, undefined, {
      sessionId: 'sess-dsh-reconf',
      llmProxyPort: 4413,
      mcpBridge,
      env,
      hooks: {
        createTransport: async () => {
          startCount += 1
          return {
            pid: 9100 + startCount,
            async sendRequest(method, params) {
              if (method === 'initialize') return { protocolVersion: 1 }
              if (method === 'session/new') {
                const servers = params?.mcpServers as Array<{ url?: string }> | undefined
                if (servers?.[0]?.url) seenSessionNewUrls.push(servers[0].url)
                return { sessionId: `dsh-reconf-${startCount}` }
              }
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

    await service.lifecycle.start()
    try {
      env.KORTIX_MODEL = 'deepseek/deepseek-chat'
      await service.runtime()!.reconfigure()
      expect(startCount).toBe(2)
      expect(service.lifecycle.getState()).toBe('ok')
      expect(mcpBridge.url).toBe(initialMcp.url)
      expect(seenSessionNewUrls).toEqual([initialMcp.url, initialMcp.url])
      const yaml = readFileSync(join(stateRoot, 'deepseek-harness', 'kortix.patch.yml'), 'utf8')
      expect(yaml).toContain('deepseek/deepseek-chat')
    } finally {
      await service.lifecycle.stop()
    }
  })
})
