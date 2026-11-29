import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HarnessSupervisor, KORTIX_SUPERVISOR_TOKEN_ENV } from '@/harness/shared/supervisor'

const tempDirs: string[] = []
const supervisors: HarnessSupervisor[] = []

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kortix-sup-test-'))
  tempDirs.push(dir)
  return dir
}

async function waitForFileLines(path: string, minLines: number, timeoutMs = 4_000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const lines = readFileSync(path, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
      if (lines.length >= minLines) return lines
    }
    await Bun.sleep(20)
  }
  throw new Error(`Timed out waiting for ${minLines} lines in ${path}`)
}

function isPidInProc(pid: number): boolean {
  return existsSync(`/proc/${pid}`)
}

describe('HarnessSupervisor', () => {
  afterEach(async () => {
    for (const sup of supervisors.splice(0)) {
      await sup.stopAll()
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('spawns a 3-level process tree (parent -> child -> grandchild) ignoring SIGTERM and kills all PIDs with zero zombies', async () => {
    const stateDir = makeStateDir()
    const sup = new HarnessSupervisor({ stateDir, rpcCancelMs: 50, sigtermGraceMs: 150, killSettleMs: 2_000 })
    supervisors.push(sup)

    const pidFile = join(stateDir, 'tree-pids.txt')
    // Level 1 (parent bash) traps TERM and spawns Level 2 (child bash),
    // which also traps TERM and spawns Level 3 (grandchild sleep), writing all 3 PIDs + token.
    const script = [
      'trap "" TERM',
      `echo "parent:$$:$${KORTIX_SUPERVISOR_TOKEN_ENV}" >> "${pidFile}"`,
      `bash -c 'trap "" TERM; echo "child:$$:$${KORTIX_SUPERVISOR_TOKEN_ENV}" >> "${pidFile}"; sleep 60 & echo "grandchild:$!:$${KORTIX_SUPERVISOR_TOKEN_ENV}" >> "${pidFile}"; wait' &`,
      'wait',
    ].join('\n')

    const parent = sup.spawn(['bash', '-c', script], { cwd: stateDir, harnessId: 'claude-code' })
    const pgid = parent.pid
    const token = sup.getToken(pgid)
    expect(token).toBeString()
    expect(token!.length).toBeGreaterThanOrEqual(16)

    const lines = await waitForFileLines(pidFile, 3)
    const parsed = Object.fromEntries(
      lines.map((line) => {
        const [role, pidStr, envTok] = line.split(':')
        return [role!, { pid: Number(pidStr), envTok }]
      }),
    ) as Record<'parent' | 'child' | 'grandchild', { pid: number; envTok: string }>

    expect(parsed.parent.pid).toBe(pgid)
    expect(parsed.child.pid).toBeGreaterThan(0)
    expect(parsed.grandchild.pid).toBeGreaterThan(0)
    expect(parsed.parent.envTok).toBe(token!)
    expect(parsed.child.envTok).toBe(token!)
    expect(parsed.grandchild.envTok).toBe(token!)

    // All 3 PIDs are alive in /proc before teardown, and PGID is persisted.
    expect(isPidInProc(parsed.parent.pid)).toBe(true)
    expect(isPidInProc(parsed.child.pid)).toBe(true)
    expect(isPidInProc(parsed.grandchild.pid)).toBe(true)
    expect(sup.readPersistedGroups().some((g) => g.pgid === pgid)).toBe(true)

    let rpcCancelCalled = false
    await sup.stopGroup(pgid, async () => {
      rpcCancelCalled = true
      await Bun.sleep(10)
    })
    expect(rpcCancelCalled).toBe(true)

    // Every PID in the 3-level tree must be dead and reaped (not even a zombie in /proc).
    expect(isPidInProc(parsed.parent.pid)).toBe(false)
    expect(isPidInProc(parsed.child.pid)).toBe(false)
    expect(isPidInProc(parsed.grandchild.pid)).toBe(false)
    expect(sup.readPersistedGroups().some((g) => g.pgid === pgid)).toBe(false)
  })

  test('kills a grandchild that escaped the process group via setsid using /proc KORTIX_SUPERVISOR_TOKEN sweep', async () => {
    const stateDir = makeStateDir()
    const sup = new HarnessSupervisor({ stateDir, rpcCancelMs: 20, sigtermGraceMs: 80, killSettleMs: 2_000 })
    supervisors.push(sup)

    const pidFile = join(stateDir, 'escaped-pid.txt')
    const script = [
      'trap "" TERM',
      `setsid bash -c 'echo "$$" > "${pidFile}"; exec sleep 60' >/dev/null 2>&1 &`,
      'wait',
    ].join('\n')

    const parent = sup.spawn(['bash', '-c', script], { cwd: stateDir, harnessId: 'codex' })
    const lines = await waitForFileLines(pidFile, 1)
    const escapedPid = Number(lines[0])
    expect(escapedPid).toBeGreaterThan(0)
    expect(isPidInProc(escapedPid)).toBe(true)

    await sup.stopGroup(parent.pid)

    expect(isPidInProc(parent.pid)).toBe(false)
    expect(isPidInProc(escapedPid)).toBe(false)
  })

  test('reapStaleGroups cleans up orphaned process groups persisted from an earlier supervisor', async () => {
    const stateDir = makeStateDir()
    const first = new HarnessSupervisor({ stateDir, killSettleMs: 2_000 })
    const orphan = first.spawn(['sleep', '60'], { cwd: stateDir, harnessId: 'hermes' })
    const orphanPid = orphan.pid
    expect(isPidInProc(orphanPid)).toBe(true)

    // Simulate a fresh daemon boot reading the persisted supervisor-pgids.json.
    const second = new HarnessSupervisor({ stateDir, killSettleMs: 2_000 })
    supervisors.push(second)
    const reaped = await second.reapStaleGroups()
    expect(reaped).toBe(1)

    await orphan.exited
    expect(second.readPersistedGroups()).toEqual([])
    expect(isPidInProc(orphanPid)).toBe(false)
  })
})
