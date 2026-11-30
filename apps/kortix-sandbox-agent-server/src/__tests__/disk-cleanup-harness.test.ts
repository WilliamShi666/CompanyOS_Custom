import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_CLAUDE_ORPHAN_JSONL_MAX_BYTES,
  DEFAULT_CODEX_STATE_MAX_BYTES,
  DEFAULT_DSH_BILLION_CONTEXT_MAX_BYTES,
  DEFAULT_HERMES_STATE_MAX_BYTES,
  enforceHarnessDiskQuotas,
  enforceLruQuota,
  pruneClaudeOrphanJsonl,
} from '@/services/resources/disk-cleanup'

let stateRoot: string

beforeEach(async () => {
  stateRoot = await mkdtemp(join(tmpdir(), 'harness-quotas-'))
})

afterEach(async () => {
  await rm(stateRoot, { recursive: true, force: true })
})

describe('per-harness disk quotas', () => {
  test('exposes documented default thresholds', () => {
    expect(DEFAULT_CLAUDE_ORPHAN_JSONL_MAX_BYTES).toBe(100 * 1024 * 1024)
    expect(DEFAULT_CODEX_STATE_MAX_BYTES).toBe(512 * 1024 * 1024)
    expect(DEFAULT_HERMES_STATE_MAX_BYTES).toBe(512 * 1024 * 1024)
    expect(DEFAULT_DSH_BILLION_CONTEXT_MAX_BYTES).toBe(1024 * 1024 * 1024)
  })

  test('prunes Claude orphan .jsonl files exceeding threshold while preserving active, small, non-jsonl, and symlink targets', async () => {
    const claudeDir = join(stateRoot, 'claude-code', 'projects', 'ws-1')
    const outsideDir = join(stateRoot, 'outside')
    await mkdir(claudeDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    const orphanLarge = join(claudeDir, 'orphan-large.jsonl')
    const orphanSmall = join(claudeDir, 'orphan-small.jsonl')
    const activeLarge = join(claudeDir, 'active-session.jsonl')
    const nonJsonlLarge = join(claudeDir, 'config.json')
    const outsideTarget = join(outsideDir, 'real.jsonl')
    const symlinkFile = join(claudeDir, 'linked.jsonl')

    await writeFile(orphanLarge, Buffer.alloc(1024, 1))
    await writeFile(orphanSmall, Buffer.alloc(128, 2))
    await writeFile(activeLarge, Buffer.alloc(1024, 3))
    await writeFile(nonJsonlLarge, Buffer.alloc(1024, 4))
    await writeFile(outsideTarget, Buffer.alloc(1024, 5))
    await symlink(outsideTarget, symlinkFile)

    const result = await pruneClaudeOrphanJsonl(join(stateRoot, 'claude-code'), {
      maxFileBytes: 256,
      activeFiles: new Set(['active-session']),
    })

    expect(result.freedBytes).toBe(1024)
    expect(result.deletedFiles).toEqual([orphanLarge])
    await expect(stat(orphanLarge)).rejects.toBeTruthy()
    await expect(stat(orphanSmall)).resolves.toBeTruthy()
    await expect(stat(activeLarge)).resolves.toBeTruthy()
    await expect(stat(nonJsonlLarge)).resolves.toBeTruthy()
    await expect(stat(outsideTarget)).resolves.toBeTruthy()
  })

  test('enforces LRU eviction cap on Codex, Hermes, and DSH billion-context directories', async () => {
    const codexDir = join(stateRoot, 'codex')
    const hermesDir = join(stateRoot, 'hermes')
    const dshCacheDir = join(stateRoot, 'deepseek-harness', 'billion-context')
    await mkdir(codexDir, { recursive: true })
    await mkdir(hermesDir, { recursive: true })
    await mkdir(dshCacheDir, { recursive: true })

    // Seed Codex with 3 files (each 200B = 600B total), cap 350B -> oldest 2 evicted, newest 1 kept.
    const cxOld = join(codexDir, 'old.bin')
    const cxMid = join(codexDir, 'mid.bin')
    const cxNew = join(codexDir, 'new.bin')
    await writeFile(cxOld, Buffer.alloc(200, 1))
    await writeFile(cxMid, Buffer.alloc(200, 2))
    await writeFile(cxNew, Buffer.alloc(200, 3))
    await utimes(cxOld, new Date(1_000_000), new Date(1_000_000))
    await utimes(cxMid, new Date(2_000_000), new Date(2_000_000))
    await utimes(cxNew, new Date(3_000_000), new Date(3_000_000))

    // Seed Hermes with 2 files (each 300B = 600B), cap 400B -> oldest 1 evicted.
    const hmOld = join(hermesDir, 'old.db')
    const hmNew = join(hermesDir, 'new.db')
    await writeFile(hmOld, Buffer.alloc(300, 1))
    await writeFile(hmNew, Buffer.alloc(300, 2))
    await utimes(hmOld, new Date(1_000_000), new Date(1_000_000))
    await utimes(hmNew, new Date(4_000_000), new Date(4_000_000))

    // Seed DSH billion-context cache with 3 files (each 500B = 1500B), cap 600B -> oldest 2 evicted.
    const dsh1 = join(dshCacheDir, 'ckpt-1.bin')
    const dsh2 = join(dshCacheDir, 'ckpt-2.bin')
    const dsh3 = join(dshCacheDir, 'ckpt-3.bin')
    await writeFile(dsh1, Buffer.alloc(500, 1))
    await writeFile(dsh2, Buffer.alloc(500, 2))
    await writeFile(dsh3, Buffer.alloc(500, 3))
    await utimes(dsh1, new Date(1_000_000), new Date(1_000_000))
    await utimes(dsh2, new Date(2_000_000), new Date(2_000_000))
    await utimes(dsh3, new Date(5_000_000), new Date(5_000_000))

    // Also verify Claude orphan cleanup inside unified enforceHarnessDiskQuotas.
    const claudeDir = join(stateRoot, 'claude-code')
    await mkdir(claudeDir, { recursive: true })
    const claudeOrphan = join(claudeDir, 'dead.jsonl')
    await writeFile(claudeOrphan, Buffer.alloc(400, 9))

    const report = await enforceHarnessDiskQuotas({
      runtimeStateDir: stateRoot,
      thresholds: {
        claudeOrphanJsonlMaxBytes: 256,
        codexStateMaxBytes: 350,
        hermesStateMaxBytes: 400,
        dshBillionContextMaxBytes: 600,
      },
    })

    expect(report.claude.deletedFiles).toEqual([claudeOrphan])
    expect(report.codex.deletedFiles).toEqual([cxOld, cxMid])
    expect(report.codex.remainingBytes).toBe(200)
    expect(report.hermes.deletedFiles).toEqual([hmOld])
    expect(report.hermes.remainingBytes).toBe(300)
    expect(report.deepseekHarness.deletedFiles).toEqual([dsh1, dsh2])
    expect(report.deepseekHarness.remainingBytes).toBe(500)
    expect(report.freedBytes).toBe(400 + 400 + 300 + 1000)

    await expect(stat(cxNew)).resolves.toBeTruthy()
    await expect(stat(hmNew)).resolves.toBeTruthy()
    await expect(stat(dsh3)).resolves.toBeTruthy()

    // No-op when already under quota.
    const second = await enforceLruQuota(codexDir, 350)
    expect(second.freedBytes).toBe(0)
    expect(second.deletedFiles).toEqual([])
  })

  test('protects config and credential files in codex and hermes state dirs while pruning cache and log files first', async () => {
    const codexDir = join(stateRoot, 'codex')
    const hermesDir = join(stateRoot, 'hermes')
    await mkdir(join(codexDir, 'logs'), { recursive: true })
    await mkdir(join(codexDir, 'cache'), { recursive: true })
    await mkdir(join(hermesDir, 'sessions'), { recursive: true })

    // Oldest critical config/auth files must never be evicted even when older than cache/log files.
    const codexConfig = join(codexDir, 'config.toml')
    const codexAuth = join(codexDir, 'auth.json')
    const codexEnv = join(codexDir, '.env.local')
    const codexKey = join(codexDir, 'device.key')
    const codexStateDb = join(codexDir, 'history.db')
    const codexLog = join(codexDir, 'logs', 'codex.log')
    const codexCache = join(codexDir, 'cache', 'tokens.bin')

    await writeFile(codexConfig, Buffer.alloc(100, 1))
    await writeFile(codexAuth, Buffer.alloc(100, 2))
    await writeFile(codexEnv, Buffer.alloc(50, 3))
    await writeFile(codexKey, Buffer.alloc(50, 4))
    await writeFile(codexStateDb, Buffer.alloc(200, 5))
    await writeFile(codexLog, Buffer.alloc(200, 6))
    await writeFile(codexCache, Buffer.alloc(200, 7))

    await utimes(codexConfig, new Date(100_000), new Date(100_000))
    await utimes(codexAuth, new Date(200_000), new Date(200_000))
    await utimes(codexEnv, new Date(250_000), new Date(250_000))
    await utimes(codexKey, new Date(260_000), new Date(260_000))
    await utimes(codexStateDb, new Date(300_000), new Date(300_000))
    await utimes(codexLog, new Date(400_000), new Date(400_000))
    await utimes(codexCache, new Date(500_000), new Date(500_000))

    const hermesConfig = join(hermesDir, 'config.yaml')
    const hermesCreds = join(hermesDir, 'credentials.json')
    const hermesPem = join(hermesDir, 'client.pem')
    const hermesSettings = join(hermesDir, 'settings.json')
    const hermesSession = join(hermesDir, 'sessions', 's1.jsonl')

    await writeFile(hermesConfig, Buffer.alloc(120, 1))
    await writeFile(hermesCreds, Buffer.alloc(120, 2))
    await writeFile(hermesPem, Buffer.alloc(60, 3))
    await writeFile(hermesSettings, Buffer.alloc(60, 4))
    await writeFile(hermesSession, Buffer.alloc(300, 5))

    await utimes(hermesConfig, new Date(100_000), new Date(100_000))
    await utimes(hermesCreds, new Date(150_000), new Date(150_000))
    await utimes(hermesPem, new Date(200_000), new Date(200_000))
    await utimes(hermesSettings, new Date(250_000), new Date(250_000))
    await utimes(hermesSession, new Date(900_000), new Date(900_000))

    // Codex total = 900B; cap 500B -> must evict logs/codex.log & cache/tokens.bin (400B) BEFORE touching history.db or protected files.
    // Hermes total = 660B; cap 400B -> must evict sessions/s1.jsonl (300B) while sparing all 4 protected files.
    const report = await enforceHarnessDiskQuotas({
      runtimeStateDir: stateRoot,
      thresholds: {
        codexStateMaxBytes: 500,
        hermesStateMaxBytes: 400,
      },
    })

    expect(report.codex.deletedFiles).toEqual([codexLog, codexCache])
    expect(report.codex.remainingBytes).toBe(500)
    expect(report.hermes.deletedFiles).toEqual([hermesSession])
    expect(report.hermes.remainingBytes).toBe(360)

    await expect(stat(codexConfig)).resolves.toBeTruthy()
    await expect(stat(codexAuth)).resolves.toBeTruthy()
    await expect(stat(codexEnv)).resolves.toBeTruthy()
    await expect(stat(codexKey)).resolves.toBeTruthy()
    await expect(stat(codexStateDb)).resolves.toBeTruthy()
    await expect(stat(codexLog)).rejects.toBeTruthy()
    await expect(stat(codexCache)).rejects.toBeTruthy()

    await expect(stat(hermesConfig)).resolves.toBeTruthy()
    await expect(stat(hermesCreds)).resolves.toBeTruthy()
    await expect(stat(hermesPem)).resolves.toBeTruthy()
    await expect(stat(hermesSettings)).resolves.toBeTruthy()
    await expect(stat(hermesSession)).rejects.toBeTruthy()
  })
})
