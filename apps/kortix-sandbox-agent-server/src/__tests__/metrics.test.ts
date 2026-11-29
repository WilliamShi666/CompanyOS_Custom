import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDaemonApp } from '@/app/server'
import { installShutdownHandlers } from '@/app/shutdown'
import { loadConfig, type HarnessService } from '@/harness/harness'
import type { HarnessQueryService } from '@/harness/contract/queries'
import {
  HarnessSupervisor,
  reapStaleSupervisorGroups,
  setDaemonSupervisorForTests,
} from '@/harness/shared/supervisor'
import { KORTIX_USER_CONTEXT_HEADER } from '@/lib/kortix-api/kortix-user-context'
import {
  observeToolDuration,
  recordHarnessRestart,
  renderPrometheusMetrics,
  resetMetricsForTests,
  setCgroupWorkingSetRatio,
  setJournalDirtyEntries,
  setSupervisedProcesses,
} from '@/lib/metrics'
import { resetDaemonShutdownStateForTests } from '@/lib/shutdown-state'

const tempDirs: string[] = []

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kortix-metrics-sup-'))
  tempDirs.push(dir)
  return dir
}

function signUserContext(secret: string): string {
  const now = Math.floor(Date.now() / 1000)
  const payload = Buffer.from(
    JSON.stringify({
      userId: 'user_test',
      sandboxId: 'sbx_test',
      sandboxRole: 'owner',
      scopes: ['*'],
      iat: now,
      exp: now + 60,
    }),
  )
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  const sig = createHmac('sha256', secret)
    .update(payload)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  return `${payload}.${sig}`
}

function createStubHarness(): HarnessService {
  const unexpected = (): never => {
    throw new Error('unused in metrics test')
  }
  const queries: HarnessQueryService = {
    readState: unexpected,
    readMessages: unexpected,
    events: { epoch: 'test', headSeq: 0, firstSeq: 0, subscribe: unexpected },
    attachments: { read: unexpected },
  }
  return {
    id: 'pi',
    environment: { home: '/tmp' },
    lifecycle: { start: async () => {}, stop: async () => {}, restart: async () => {}, getState: () => 'ok' },
    proxy: { blockedPorts: () => [], readiness: async () => ({ ready: true }), forward: unexpected },
    control: { bind: () => ({ applyEnvironment: unexpected, refresh: unexpected, abort: unexpected }) },
    diagnostics: {
      capabilities: async () => [],
      health: async () => ({
        harness: { id: 'pi', version: '1.0.0', state: 'ok', ready: true, error: null, session: { id: 'ses_1', required: false }, turn: null, details: {} },
      }),
      report: unexpected,
      logSources: () => [],
      readLog: unexpected,
    },
    queries: { bind: () => queries },
    turns: {
      prompt: unexpected,
      steer: unexpected,
      abort: unexpected,
      retractMessage: unexpected,
      agents: unexpected,
      replyPermission: unexpected,
      replyQuestion: unexpected,
      rejectQuestion: unexpected,
      parkAsks: unexpected,
      compact: unexpected,
      command: unexpected,
      setGrants: unexpected,
      commands: unexpected,
      pending: unexpected,
      readLog: unexpected,
      readLogMessage: unexpected,
      readBlob: unexpected,
      workflows: unexpected,
      controlWorkflow: unexpected,
    },
    background: { start: unexpected },
    assets: { harness: 'pi', componentNames: [], reconcile: async () => ({ components: {}, reasons: {}, state: {} }) },
  }
}

describe('kortixd Prometheus metrics & supervisor lifecycle', () => {
  beforeEach(() => {
    resetMetricsForTests()
    resetDaemonShutdownStateForTests()
    setDaemonSupervisorForTests(null)
  })

  afterEach(() => {
    setDaemonSupervisorForTests(null)
    resetMetricsForTests()
    resetDaemonShutdownStateForTests()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('renders bounded-cardinality Prometheus exposition format for all 5 required metrics', () => {
    recordHarnessRestart('pi-minimal')
    recordHarnessRestart('unbounded-custom-harness-xyz')
    observeToolDuration(0.12, 'bash', false)
    observeToolDuration(1.5, 'custom_unbounded_mcp_tool_123', true)
    setCgroupWorkingSetRatio(0.625)
    setJournalDirtyEntries(4)
    setSupervisedProcesses(2)

    const text = renderPrometheusMetrics()

    expect(text).toContain('# TYPE kortixd_harness_restarts_total counter')
    expect(text).toContain('kortixd_harness_restarts_total{harness="pi-minimal"} 1')
    expect(text).toContain('kortixd_harness_restarts_total{harness="other"} 1')
    expect(text).not.toContain('unbounded-custom-harness-xyz')

    expect(text).toContain('# TYPE kortixd_tool_duration_seconds histogram')
    expect(text).toContain('kortixd_tool_duration_seconds_bucket{status="ok",tool="bash",le="0.25"} 1')
    expect(text).toContain('kortixd_tool_duration_seconds_count{status="ok",tool="bash"} 1')
    expect(text).toContain('kortixd_tool_duration_seconds_count{status="error",tool="other"} 1')
    expect(text).not.toContain('custom_unbounded_mcp_tool_123')

    expect(text).toContain('# TYPE kortixd_cgroup_working_set_ratio gauge')
    expect(text).toContain('kortixd_cgroup_working_set_ratio 0.625')

    expect(text).toContain('# TYPE kortixd_journal_dirty_entries gauge')
    expect(text).toContain('kortixd_journal_dirty_entries 4')

    expect(text).toContain('# TYPE kortixd_supervised_processes gauge')
    expect(text).toContain('kortixd_supervised_processes 2')
  })

  test('GET /kortix/metrics enforces auth and serves valid Prometheus text format', async () => {
    const unconfiguredCfg = loadConfig({ KORTIX_PROJECT_AUTO_CLONE: '0', KORTIX_TOKEN: '' })
    const unconfiguredApp = buildDaemonApp(unconfiguredCfg, createStubHarness(), 0)
    const unconfiguredRes = await unconfiguredApp.request('/kortix/metrics')
    expect(unconfiguredRes.status).toBe(503)

    const token = 'test-metrics-secret'
    const cfg = loadConfig({ KORTIX_PROJECT_AUTO_CLONE: '0', KORTIX_TOKEN: token })
    const app = buildDaemonApp(cfg, createStubHarness(), 0)

    const unauthorizedRes = await app.request('/kortix/metrics')
    expect(unauthorizedRes.status).toBe(401)

    recordHarnessRestart('pi')
    setJournalDirtyEntries(3)

    const bearerRes = await app.request('/kortix/metrics', {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(bearerRes.status).toBe(200)
    expect(bearerRes.headers.get('content-type')).toContain('text/plain; version=0.0.4')
    const bearerBody = await bearerRes.text()
    expect(bearerBody).toContain('kortixd_harness_restarts_total{harness="pi"} 1')
    expect(bearerBody).toContain('kortixd_journal_dirty_entries 3')
    expect(bearerBody).toContain('# TYPE kortixd_cgroup_working_set_ratio gauge')
    expect(bearerBody).toContain('# TYPE kortixd_tool_duration_seconds histogram')
    expect(bearerBody).toContain('# TYPE kortixd_supervised_processes gauge')

    const userCtxRes = await app.request('/kortix/metrics', {
      headers: { [KORTIX_USER_CONTEXT_HEADER]: signUserContext(token) },
    })
    expect(userCtxRes.status).toBe(200)
  })

  test('supervisor boot reapStaleGroups and shutdown hooks clean up process trees and update gauge', async () => {
    const stateDir = makeStateDir()

    // 1. Simulate a stale orphaned process left behind by a prior daemon run.
    const prior = new HarnessSupervisor({ stateDir, killSettleMs: 2_000 })
    const orphan = prior.spawn(['sleep', '60'], { cwd: stateDir, harnessId: 'hermes' })
    expect(existsSync(`/proc/${orphan.pid}`)).toBe(true)

    const bootSup = new HarnessSupervisor({ stateDir, rpcCancelMs: 20, sigtermGraceMs: 80, killSettleMs: 2_000 })
    setDaemonSupervisorForTests(bootSup)

    const reaped = await reapStaleSupervisorGroups()
    expect(reaped).toBe(1)
    await orphan.exited
    expect(existsSync(`/proc/${orphan.pid}`)).toBe(false)

    // 2. Spawn a supervised child on the active daemon supervisor and verify shutdown tears it down.
    const activeChild = bootSup.spawn(['sleep', '60'], { cwd: stateDir, harnessId: 'codex' })
    expect(existsSync(`/proc/${activeChild.pid}`)).toBe(true)
    expect(renderPrometheusMetrics()).toContain('kortixd_supervised_processes 1')

    let exitCode: number | null = null
    let doneResolve!: () => void
    const done = new Promise<void>((resolve) => {
      doneResolve = resolve
    })
    const shutdown = installShutdownHandlers(
      { stop: async () => {} },
      { port: 0, reload: () => {}, stop: async () => {} },
      undefined,
      {
        exit: (code) => {
          exitCode = code
          doneResolve()
        },
      },
    )
    shutdown({ reason: 'SIGTERM', exitCode: 0, signal: 'SIGTERM' })
    await done

    expect(exitCode as number | null).toBe(0)
    await activeChild.exited
    expect(existsSync(`/proc/${activeChild.pid}`)).toBe(false)
    expect(bootSup.trackedCount()).toBe(0)
    expect(renderPrometheusMetrics()).toContain('kortixd_supervised_processes 0')
  })
})
