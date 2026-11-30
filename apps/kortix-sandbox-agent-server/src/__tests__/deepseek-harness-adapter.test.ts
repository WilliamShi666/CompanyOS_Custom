import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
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
import {
  buildDshCliArgs,
  buildDshProfileConfig,
  DSH_CHECKPOINT_OFFLOAD_THRESHOLD_BYTES,
  DSH_CHECKPOINT_PREVIEW_MAX_BYTES,
  PREBAKED_DSH_PLUGINS,
  renderDshConfigYaml,
} from '@/harness/deepseek-harness/profile-config'
import type { DshJsonRpcServerRequest, DshNdjsonEvent } from '@/harness/deepseek-harness/mapper'
import type { DshTransport } from '@/harness/deepseek-harness/runtime'
import { createDeepSeekHarnessService } from '@/harness/deepseek-harness/service'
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

describe('deepseek-harness adapter', () => {
  test('registers deepseek-harness definition, protected path segments, and internal variables', () => {
    const def = resolveHarness({ harness: 'deepseek-harness' })
    expect(def.id).toBe('deepseek-harness')
    expect(harnessProtectedPathSegments()).toContain('/deepseek-harness/')
    expect(isHarnessInternalVariable('DSH_HOME')).toBe(true)
    expect(isHarnessInternalVariable('DSH_CONFIG_PATH')).toBe(true)
    expect(isHarnessInternalVariable('KORTIX_DSH_PATH')).toBe(true)
  })

  test('supports all 4 modes, prebaked plugin paths, rejects unknown plugins, and enforces ADR-7 & ADR-9', () => {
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
      mcpUrl: 'http://127.0.0.1:52000/mcp',
    })
    const parsedYaml = Bun.YAML.parse(yaml) as {
      mode: string
      disableAutoCompact: boolean
      plugins: string[]
      llm: { baseUrl: string; apiKey: string }
    }
    expect(parsedYaml.mode).toBe('code')
    expect(parsedYaml.disableAutoCompact).toBe(true)
    expect(parsedYaml.plugins).toEqual(['/opt/kortix/dsh/plugins/billion-context'])
    expect(parsedYaml.llm.baseUrl).toBe('http://127.0.0.1:4419/v1')
    expect(parsedYaml.llm.apiKey).toBe(LLM_PROXY_PLACEHOLDER_KEY)

    // Unknown plugin must be rejected (never downloaded at runtime).
    expect(() =>
      buildDshProfileConfig({
        mode: 'standard',
        plugins: ['evil-remote-plugin'],
        llmProxyPort: 4419,
      }),
    ).toThrow(/Unsupported DeepSeek Harness plugin/)

    // ADR-9 separate isolation disables in-process workers in config and CLI flags.
    const separateCfg = buildDshProfileConfig({
      mode: 'standard',
      plugins: ['dsh-agent-teams'],
      subagentIsolation: 'separate',
      llmProxyPort: 4419,
    })
    expect(separateCfg.disableAutoCompact).toBe(false)
    expect(separateCfg.agentTeams.enabled).toBe(false)
    expect(separateCfg.agentTeams.inProcessWorkers).toBe(false)
    expect(separateCfg.agentTeams.disableInProcessWorkers).toBe(true)
    const args = buildDshCliArgs({ configPath: '/tmp/dsh/config.yml', profileConfig: separateCfg })
    expect(args).toContain('--disable-in-process-workers')
  })

  test('executes full turn with dsh-agent-teams DAG/mailbox, billion-context >256KB offload, and stripped env', async () => {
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
      KORTIX_MODEL: 'deepseek/deepseek-chat',
      KORTIX_TOKEN: 'kortix_sbx_secret_should_strip',
      BASH_ENV: '/dev/shm/agent-env.sh',
      ENV: '/tmp/should-strip-env',
      DEEPSEEK_API_KEY: 'sk-deepseek-real-should-strip',
      OPENAI_API_KEY: 'sk-openai-real-should-strip',
    }
    const cfg = loadHostConfig(env)

    let spawnedEnv: Record<string, string> = {}
    let spawnedArgs: string[] = []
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
            async sendRequest(method) {
              if (method === 'session/start') {
                eventHandler?.({ type: 'session.init', session_id: 'dsh-native-1' })
                return { session_id: 'dsh-native-1' }
              }
              if (method === 'turn/start') {
                queueMicrotask(() => {
                  eventHandler?.({ type: 'turn.started', turn_id: 't-dsh-1' })
                  eventHandler?.({ type: 'reasoning_delta', delta: 'Planning DAG...' })
                  eventHandler?.({
                    type: 'tool_use',
                    call_id: 'tc-dsh-1',
                    name: 'bash',
                    input: { command: 'ls -la' },
                  })
                  eventHandler?.({
                    type: 'tool_result',
                    call_id: 'tc-dsh-1',
                    output: 'file.ts',
                    is_error: false,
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
                  eventHandler?.({ type: 'text_delta', delta: 'Finished team run.' })
                  eventHandler?.({ type: 'turn.completed', turn_id: 't-dsh-1', status: 'completed' })
                })
                return { turn_id: 't-dsh-1' }
              }
              return {}
            },
            async sendNotification() {},
            async sendResponse() {},
            onEvent(h) {
              eventHandler = h
            },
            onServerRequest(h) {
              reqHandler = h
            },
            onExit() {},
            async close() {},
          }
          void reqHandler
          return transport
        },
      },
    })

    await service.lifecycle.start()
    try {
      expect(spawnedArgs).toContain('--mode')
      expect(spawnedArgs).toContain('creator')
      expect(spawnedArgs).toContain('--disable-auto-compact')
      expect(spawnedArgs).not.toContain('--disable-in-process-workers')

      expect(spawnedEnv.KORTIX_TOKEN).toBeUndefined()
      expect(spawnedEnv.BASH_ENV).toBeUndefined()
      expect(spawnedEnv.ENV).toBeUndefined()
      expect(spawnedEnv.DEEPSEEK_API_KEY).toBeUndefined()
      expect(spawnedEnv.OPENAI_API_KEY).toBe(LLM_PROXY_PLACEHOLDER_KEY)
      expect(spawnedEnv.OPENAI_BASE_URL).toBe('http://127.0.0.1:4419/v1')
      expect(spawnedEnv.KORTIX_MCP_TOKEN).toBe(mcpInfo.token)
      expect(spawnedEnv.DSH_HOME).toBe(join(stateRoot, 'deepseek-harness'))

      const writtenConfig = readFileSync(join(stateRoot, 'deepseek-harness', 'config.yml'), 'utf8')
      expect(writtenConfig).toContain('disableAutoCompact: true')
      expect(writtenConfig).toContain('/opt/kortix/dsh/plugins/billion-context')
      expect(writtenConfig).toContain(mcpInfo.url)

      const promptRes = await service.turns.prompt('sess-dsh-1', {
        messageId: 'msg-dsh-1',
        parts: [{ type: 'text', text: 'Run creator team' }],
      })
      expect(promptRes.status).toBe(202)

      await turnEnded
      await Bun.sleep(0)
      expect(turnEndCalls).toEqual([{ status: 'idle', messageId: 'msg-dsh-1' }])
      expect(service.runtime()?.busy()).toBe(false)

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

  test('preserves crashed/oom_killed on exit code 137 during active turn, closes streaming on abort, and disables in-process workers for separate isolation', async () => {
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
              if (method === 'session/start') {
                handlers.onEvent?.({ type: 'session.init', session_id: 'dsh-oom-1' })
                return { session_id: 'dsh-oom-1' }
              }
              if (method === 'turn/start') {
                handlers.onEvent?.({ type: 'turn.started', turn_id: 't-oom-1' })
                return { turn_id: 't-oom-1' }
              }
              return {}
            },
            async sendNotification() {},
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
      expect(capturedArgs).toContain('--disable-in-process-workers')
      const yaml = readFileSync(join(stateRoot, 'deepseek-harness', 'config.yml'), 'utf8')
      expect(yaml).toContain('inProcessWorkers: false')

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

      // 2) Abort closes dangling streaming assistant message cleanly.
      turnEndPromise = new Promise<void>((resolve) => {
        resolveTurnEnd = resolve
      })
      await service.turns.prompt('sess-dsh-oom', {
        messageId: 'msg-dsh-abort-1',
        parts: [{ type: 'text', text: 'Abort test' }],
      })
      await Bun.sleep(10)
      handlers.onEvent?.({ type: 'text_delta', delta: 'Partial text' })
      await Bun.sleep(5)
      await service.turns.abort('sess-dsh-oom')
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
            if (method === 'session/start') return { session_id: 'dsh-blob-native' }
            if (method === 'turn/start') {
              queueMicrotask(() => {
                eventHandler?.({ type: 'turn.started', turn_id: 't-blob-1' })
                eventHandler?.({
                  type: 'billion_context.checkpoint',
                  checkpoint_id: 'ckpt-default-1',
                  tokens_before: 500_000,
                  payload: oversizedPayload,
                })
                eventHandler?.({ type: 'text_delta', delta: 'Checkpoint stored.' })
                eventHandler?.({ type: 'turn.completed', turn_id: 't-blob-1', status: 'completed' })
              })
              return { turn_id: 't-blob-1' }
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
            if (method === 'session/start') return { session_id: 'dsh-finally-native' }
            if (method === 'turn/start') {
              queueMicrotask(() => {
                eventHandler?.({ type: 'turn.started', turn_id: 't-fin-1' })
                eventHandler?.({ type: 'text_delta', delta: 'Done.' })
                eventHandler?.({ type: 'turn.completed', turn_id: 't-fin-1', status: 'completed' })
              })
              return { turn_id: 't-fin-1' }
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
})
