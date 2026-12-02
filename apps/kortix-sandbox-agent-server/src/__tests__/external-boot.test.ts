import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Config } from '@/lib/config/config'
import type { HarnessService } from '@/harness/harness'
import { runExternalHarnessBoot, type ExternalBootState } from '@/harness/shared/external-boot'
import { ExternalSessionLogAdapter } from '@/harness/shared/external-session-log'
import { stopSessionLogJournal } from '@/harness/shared/session-log-journal'
import { stopLlmProxy } from '@/services/llm-proxy/llm-proxy'
import { resetRuntimeTruthForTests } from '@/services/runtime-assets/runtime-truth'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'

const ENV_KEYS = [
  'KORTIX_SESSION_ID',
  'KORTIX_PROJECT_ID',
  'KORTIX_API_URL',
  'KORTIX_TOKEN',
  'KORTIX_RUNTIME_STATE_DIR',
  'KORTIX_LLM_BASE_URL',
  'KORTIX_LLM_PROXY_DISABLE',
  'KORTIX_BOOTSTRAP_RUNTIME_SESSION',
] as const

const savedEnv: Record<string, string | undefined> = {}
const tempDirs: string[] = []
let server: ReturnType<typeof Bun.serve> | null = null
let activeService: HarnessService | null = null

afterEach(async () => {
  await stopSessionLogJournal().catch(() => {})
  if (activeService) {
    await activeService.lifecycle.stop().catch(() => {})
    activeService = null
  }
  stopLlmProxy()
  resetRuntimeTruthForTests()
  resetKortixEventBusForTests()
  if (server) {
    await server.stop(true)
    server = null
  }
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('runExternalHarnessBoot', () => {
  test('starts service lifecycle before calling sessionLogPort when KORTIX_SESSION_ID is set', async () => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key]

    const dir = mkdtempSync(join(tmpdir(), 'ext-boot-order-'))
    tempDirs.push(dir)

    server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(JSON.stringify({ error: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      },
    })

    process.env.KORTIX_SESSION_ID = 'sess-boot-order'
    process.env.KORTIX_PROJECT_ID = 'proj-boot-order'
    process.env.KORTIX_API_URL = `http://127.0.0.1:${server.port}`
    process.env.KORTIX_TOKEN = 'test-token'
    process.env.KORTIX_RUNTIME_STATE_DIR = dir
    process.env.KORTIX_LLM_PROXY_DISABLE = '1'
    process.env.KORTIX_BOOTSTRAP_RUNTIME_SESSION = '0'

    const callOrder: string[] = []
    let started = false
    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: 'sess-boot-order',
      rootThreadId: 'thread-root-1',
      harness: 'deepseek-harness',
      harnessVersion: '0.0.0-test',
    })
    const runtimeHandle = { rootId: 'thread-root-1', sessionLog }

    type MockService = HarnessService & { runtime: () => typeof runtimeHandle | null }
    const bootState: ExternalBootState = {
      timeline: [],
      initialRuntimeSessionRequired: false,
      initialRuntimeSessionId: null,
      initialRuntimeSessionError: null,
    }
    const cfg = { workspace: dir, servicePort: 0 } as unknown as Config

    await runExternalHarnessBoot<MockService>(
      {
        cfg,
        bootTime: Date.now(),
        bootState,
        bootMark: (label) => bootState.timeline.push({ label, at: new Date().toISOString(), ms: 0 }),
        serve: () => ({
          server: {} as ReturnType<HarnessService['queries']['bind']> extends never ? never : any,
          shutdown: async () => {},
        }),
      },
      {
        harnessId: 'deepseek-harness',
        createService: ({ mcpBridge }) => {
          const service: MockService = {
            id: 'deepseek-harness',
            runtime: () => (started ? runtimeHandle : null),
            environment: { home: dir },
            lifecycle: {
              async start() {
                callOrder.push('lifecycle.start')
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
              readiness: async () => ({ ready: started }),
              forward: async () => ({ status: 404, statusText: 'Not Found', headers: new Headers(), body: '' }),
            },
            control: {
              convergenceInFlight: () => false,
              bind: () => ({
                applyEnvironment: async () => ({} as never),
                refresh: async () => ({} as never),
                abort: async () => ({ outcome: 'not-pinned', body: {} }),
              }),
            },
            diagnostics: {
              capabilities: async () => [],
              health: async () => ({} as never),
              report: async () => ({}),
              logSources: () => [],
              readLog: () => ({ label: 'daemon', text: null }),
            },
            queries: {
              bind: () => ({} as never),
            },
            turns: {} as never,
            background: { start: () => ({ latest: () => null, tick: async () => null, stop: () => {} }) as never },
            assets: {
              prepare: async () => ({ status: 'current', detail: null }),
              report: () => ({ status: 'current', detail: null }),
            } as never,
          }
          activeService = service
          return service
        },
        sessionLogPort: (service) => {
          callOrder.push('sessionLogPort')
          return service.runtime()!.sessionLog
        },
        rootSessionId: (service) => {
          callOrder.push('rootSessionId')
          return service.runtime()!.rootId
        },
        admitInitialTurn: async () => {},
        isBusy: () => false,
      },
    )

    expect(bootState.initialRuntimeSessionError).toBeNull()
    expect(bootState.runtimeStartError).toBeNull()
    expect(bootState.initialRuntimeSessionId).toBe('thread-root-1')
    expect(callOrder[0]).toBe('lifecycle.start')
    expect(callOrder).toContain('sessionLogPort')
    expect(callOrder).toContain('rootSessionId')
    expect(bootState.timeline.some((m) => m.label === 'runtime-ready')).toBe(true)

    await stopSessionLogJournal().catch(() => {})
    // Ensure mcpBridge created inside runExternalHarnessBoot is stopped via lifecycle.stop() hook if needed
    resetRuntimeTruthForTests()
  })
})
