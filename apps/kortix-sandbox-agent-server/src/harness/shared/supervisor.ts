import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { logger } from '@/lib/log/logger'
import { setSupervisedProcesses } from '@/lib/metrics'

const DEFAULT_RPC_CANCEL_MS = 3_000
const DEFAULT_SIGTERM_GRACE_MS = 5_000
const DEFAULT_KILL_SETTLE_MS = 2_000
const POLL_INTERVAL_MS = 25
const SUPERVISOR_PGIDS_FILENAME = 'supervisor-pgids.json'
export const KORTIX_SUPERVISOR_TOKEN_ENV = 'KORTIX_SUPERVISOR_TOKEN'

export interface PersistedSupervisorGroup {
  pgid: number
  harnessId: string
  token: string
  startedAt: number
}

interface SupervisorStateFile {
  entries: PersistedSupervisorGroup[]
}

export interface HarnessSupervisorOptions {
  stateDir?: string
  rpcCancelMs?: number
  sigtermGraceMs?: number
  killSettleMs?: number
}

export interface SupervisorSpawnOptions {
  cwd: string
  harnessId: string
  env?: Record<string, string | undefined>
  /** When true, do not copy `process.env` before applying `opts.env` (for strict allowlisted external envs). */
  replaceEnv?: boolean
  stdin?: 'pipe' | 'ignore' | 'inherit' | null
  stdout?: 'pipe' | 'ignore' | 'inherit' | null
  stderr?: 'pipe' | 'ignore' | 'inherit' | null
}

type SupervisedChild = ReturnType<typeof Bun.spawn>

interface TrackedGroup extends PersistedSupervisorGroup {
  child: SupervisedChild
}

interface ProcEntry {
  pid: number
  state: string
  ppid: number
  pgrp: number
}

function readProcStat(pid: number): ProcEntry | null {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const rparen = raw.lastIndexOf(')')
    if (rparen === -1) return null
    const fields = raw.slice(rparen + 2).trim().split(/\s+/)
    if (fields.length < 4) return null
    const state = fields[0]!
    const ppid = Number(fields[1])
    const pgrp = Number(fields[2])
    if (!Number.isInteger(ppid) || !Number.isInteger(pgrp)) return null
    return { pid, state, ppid, pgrp }
  } catch {
    return null
  }
}

function readProcSupervisorToken(pid: number): string | null {
  try {
    const raw = readFileSync(`/proc/${pid}/environ`, 'utf8')
    for (const entry of raw.split('\0')) {
      if (entry.startsWith(`${KORTIX_SUPERVISOR_TOKEN_ENV}=`)) {
        return entry.slice(KORTIX_SUPERVISOR_TOKEN_ENV.length + 1)
      }
    }
    return null
  } catch {
    return null
  }
}

function listMatchingProcEntries(pgid: number, token?: string): ProcEntry[] {
  let names: string[]
  try {
    names = readdirSync('/proc')
  } catch {
    return []
  }
  const matches: ProcEntry[] = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid <= 1 || pid === process.pid) continue
    const stat = readProcStat(pid)
    if (!stat) continue
    if (stat.pgrp === pgid) {
      matches.push(stat)
      continue
    }
    if (token && readProcSupervisorToken(pid) === token) {
      matches.push(stat)
    }
  }
  return matches
}

function listProcEntriesByToken(token: string): ProcEntry[] {
  let names: string[]
  try {
    names = readdirSync('/proc')
  } catch {
    return []
  }
  const matches: ProcEntry[] = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid <= 1 || pid === process.pid) continue
    if (readProcSupervisorToken(pid) !== token) continue
    const stat = readProcStat(pid)
    if (stat) matches.push(stat)
  }
  return matches
}

function isZombieState(state: string): boolean {
  return state === 'Z' || state === 'X'
}

/**
 * Manages detached external harness process groups (`detached: true`, own PGID = child.pid),
 * persists active PGIDs to `${stateDir}/supervisor-pgids.json`, stamps `KORTIX_SUPERVISOR_TOKEN`,
 * and executes staged teardown (`rpcCancel` -> `SIGTERM` -> `SIGKILL` + `/proc` sweep + `waitpid`).
 */
export class HarnessSupervisor {
  readonly stateDir: string
  readonly pgidsFilePath: string
  private readonly rpcCancelMs: number
  private readonly sigtermGraceMs: number
  private readonly killSettleMs: number
  private readonly tracked = new Map<number, TrackedGroup>()
  private readonly stopping = new Map<number, Promise<void>>()

  constructor(options: HarnessSupervisorOptions = {}) {
    this.stateDir = options.stateDir?.trim() || resolveKortixRuntimeStateDirectory()
    this.pgidsFilePath = join(this.stateDir, SUPERVISOR_PGIDS_FILENAME)
    this.rpcCancelMs = options.rpcCancelMs ?? DEFAULT_RPC_CANCEL_MS
    this.sigtermGraceMs = options.sigtermGraceMs ?? DEFAULT_SIGTERM_GRACE_MS
    this.killSettleMs = options.killSettleMs ?? DEFAULT_KILL_SETTLE_MS
  }

  /** Read persisted active PGIDs from `${stateDir}/supervisor-pgids.json`. */
  readPersistedGroups(): PersistedSupervisorGroup[] {
    if (!existsSync(this.pgidsFilePath)) return []
    try {
      const parsed = JSON.parse(readFileSync(this.pgidsFilePath, 'utf8')) as Partial<SupervisorStateFile>
      if (!Array.isArray(parsed.entries)) return []
      return parsed.entries.filter(
        (entry): entry is PersistedSupervisorGroup =>
          !!entry &&
          typeof entry.pgid === 'number' &&
          Number.isInteger(entry.pgid) &&
          entry.pgid > 1 &&
          typeof entry.harnessId === 'string' &&
          typeof entry.token === 'string' &&
          typeof entry.startedAt === 'number',
      )
    } catch {
      return []
    }
  }

  private writePersistedGroups(entries: PersistedSupervisorGroup[]): void {
    mkdirSync(dirname(this.pgidsFilePath), { recursive: true })
    const tmp = `${this.pgidsFilePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
    writeFileSync(tmp, JSON.stringify({ entries }, null, 2), 'utf8')
    renameSync(tmp, this.pgidsFilePath)
  }

  private persistGroup(entry: PersistedSupervisorGroup): void {
    const current = this.readPersistedGroups().filter((item) => item.pgid !== entry.pgid)
    current.push(entry)
    this.writePersistedGroups(current)
  }

  private unpersistGroup(pgid: number): void {
    const current = this.readPersistedGroups()
    const next = current.filter((item) => item.pgid !== pgid)
    if (next.length !== current.length) this.writePersistedGroups(next)
  }

  /**
   * Spawn an external harness process in its own detached process group (`pgid = child.pid`)
   * with `KORTIX_SUPERVISOR_TOKEN` injected and persisted to `supervisor-pgids.json`.
   */
  spawn(cmd: string[], opts: SupervisorSpawnOptions): SupervisedChild {
    const token = randomBytes(16).toString('hex')
    const mergedEnv: Record<string, string> = {}
    if (!opts.replaceEnv) {
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) mergedEnv[k] = v
      }
    }
    if (opts.env) {
      for (const [k, v] of Object.entries(opts.env)) {
        if (v === undefined) delete mergedEnv[k]
        else mergedEnv[k] = v
      }
    }
    mergedEnv[KORTIX_SUPERVISOR_TOKEN_ENV] = token

    const child = Bun.spawn(cmd, {
      cwd: opts.cwd,
      env: mergedEnv,
      detached: true,
      stdin: opts.stdin ?? 'pipe',
      stdout: opts.stdout ?? 'pipe',
      stderr: opts.stderr ?? 'pipe',
    })

    const pgid = child.pid
    const record: TrackedGroup = {
      pgid,
      harnessId: opts.harnessId,
      token,
      startedAt: Date.now(),
      child,
    }
    this.tracked.set(pgid, record)
    setSupervisedProcesses(this.tracked.size)
    this.persistGroup({
      pgid: record.pgid,
      harnessId: record.harnessId,
      token: record.token,
      startedAt: record.startedAt,
    })

    void child.exited.then(() => {
      if (!this.stopping.has(pgid) && this.tracked.get(pgid) === record) {
        this.tracked.delete(pgid)
        setSupervisedProcesses(this.tracked.size)
        this.unpersistGroup(pgid)
      }
    })

    return child
  }

  getToken(pgid: number): string | undefined {
    return this.tracked.get(pgid)?.token
  }

  /**
   * Reap any stale process groups recorded in `${stateDir}/supervisor-pgids.json` from a
   * previous daemon run. Matches `KORTIX_SUPERVISOR_TOKEN` in `/proc` before signaling to
   * avoid touching an unrelated process whose PID was recycled.
   */
  async reapStaleGroups(): Promise<number> {
    const persisted = this.readPersistedGroups()
    if (persisted.length === 0) return 0
    let reaped = 0
    for (const entry of persisted) {
      if (this.tracked.has(entry.pgid)) continue
      const matching = listProcEntriesByToken(entry.token)
      if (matching.length > 0) {
        reaped += 1
        logger.warn('[supervisor] reaping stale process group from prior run', {
          pgid: entry.pgid,
          harnessId: entry.harnessId,
          pids: matching.map((p) => p.pid),
        })
        await this.forceKillGroup(entry.pgid, entry.token, undefined)
      }
      this.unpersistGroup(entry.pgid)
    }
    return reaped
  }

  /**
   * Staged teardown of a process group:
   * 1. Optional `rpcCancel` bounded by `rpcCancelMs` (default 3s)
   * 2. `SIGTERM` to `-pgid`, wait up to `sigtermGraceMs` (default 5s)
   * 3. `SIGKILL` to `-pgid` + `/proc` sweep by PGID & `KORTIX_SUPERVISOR_TOKEN` + `waitpid`
   */
  async stopGroup(pgid: number, rpcCancel?: () => Promise<void>): Promise<void> {
    const existing = this.stopping.get(pgid)
    if (existing) return existing

    const run = this.executeStopGroup(pgid, rpcCancel).finally(() => {
      this.stopping.delete(pgid)
    })
    this.stopping.set(pgid, run)
    return run
  }

  trackedCount(): number {
    return this.tracked.size
  }

  async stopAll(): Promise<void> {
    const pgids = [...this.tracked.keys()]
    await Promise.all(pgids.map((pgid) => this.stopGroup(pgid)))
  }

  /** Alias for daemon shutdown lifecycle (`src/app/shutdown.ts`). */
  async shutdownAll(): Promise<void> {
    await this.stopAll()
  }

  private async executeStopGroup(pgid: number, rpcCancel?: () => Promise<void>): Promise<void> {
    const record = this.tracked.get(pgid) ?? this.readPersistedGroups().find((g) => g.pgid === pgid)
    const token = record?.token
    const child = this.tracked.get(pgid)?.child

    try {
      if (rpcCancel) {
        await Promise.race([rpcCancel().catch(() => {}), Bun.sleep(this.rpcCancelMs)])
      }

      if (await this.isGroupCleared(pgid, token, child)) return

      try {
        process.kill(-pgid, 'SIGTERM')
      } catch {}

      if (await this.waitGroupCleared(pgid, token, child, this.sigtermGraceMs)) return

      await this.forceKillGroup(pgid, token, child)
    } finally {
      this.tracked.delete(pgid)
      setSupervisedProcesses(this.tracked.size)
      this.unpersistGroup(pgid)
    }
  }

  private async forceKillGroup(pgid: number, token: string | undefined, child: SupervisedChild | undefined): Promise<void> {
    try {
      process.kill(-pgid, 'SIGKILL')
    } catch {}

    this.killSurvivorsInProc(pgid, token)

    if (child) {
      await Promise.race([child.exited.catch(() => {}), Bun.sleep(this.killSettleMs)])
    }

    const deadline = Date.now() + this.killSettleMs
    while (Date.now() < deadline) {
      const remaining = listMatchingProcEntries(pgid, token)
      if (remaining.length === 0) return
      for (const proc of remaining) {
        if (!isZombieState(proc.state)) {
          try {
            process.kill(proc.pid, 'SIGKILL')
          } catch {}
        }
      }
      await Bun.sleep(POLL_INTERVAL_MS)
    }
  }

  private killSurvivorsInProc(pgid: number, token?: string): void {
    for (const proc of listMatchingProcEntries(pgid, token)) {
      if (isZombieState(proc.state)) continue
      try {
        process.kill(proc.pid, 'SIGKILL')
      } catch {}
    }
  }

  private async isGroupCleared(pgid: number, token: string | undefined, child: SupervisedChild | undefined): Promise<boolean> {
    if (child) {
      const settled = await Promise.race([child.exited.then(() => true), Bun.sleep(0).then(() => false)])
      if (!settled) return false
    }
    return listMatchingProcEntries(pgid, token).length === 0
  }

  private async waitGroupCleared(
    pgid: number,
    token: string | undefined,
    child: SupervisedChild | undefined,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    if (child) {
      const remainingMs = Math.max(0, deadline - Date.now())
      const childExited = await Promise.race([child.exited.then(() => true), Bun.sleep(remainingMs).then(() => false)])
      if (!childExited) return false
    }
    while (Date.now() <= deadline) {
      const remaining = listMatchingProcEntries(pgid, token)
      if (remaining.length === 0) return true
      await Bun.sleep(POLL_INTERVAL_MS)
    }
    return listMatchingProcEntries(pgid, token).length === 0
  }
}

let daemonSupervisor: HarnessSupervisor | null = null

/** Return the process-wide `HarnessSupervisor` singleton for daemon boot and shutdown. */
export function getDaemonSupervisor(): HarnessSupervisor {
  daemonSupervisor ??= new HarnessSupervisor()
  return daemonSupervisor
}

/** Reap any orphaned process groups left on disk by an earlier daemon run. */
export async function reapStaleSupervisorGroups(): Promise<number> {
  return getDaemonSupervisor().reapStaleGroups()
}

/** Tear down all currently tracked supervised process groups during daemon shutdown. */
export async function shutdownAllSupervisedProcesses(): Promise<void> {
  if (!daemonSupervisor || daemonSupervisor.trackedCount() === 0) return
  await daemonSupervisor.shutdownAll()
}

/** Test seam: replace or clear the process-wide `HarnessSupervisor` singleton. */
export function setDaemonSupervisorForTests(supervisor: HarnessSupervisor | null): void {
  daemonSupervisor = supervisor
  setSupervisedProcesses(supervisor?.trackedCount() ?? 0)
}
