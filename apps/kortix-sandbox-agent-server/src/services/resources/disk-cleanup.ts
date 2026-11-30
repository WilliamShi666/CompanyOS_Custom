/**
 * The in-VM remediation for disk pressure: what the daemon may delete, and
 * what it frees (KRTX-2593 — Platinum dev VMs sat at 96-100% rootfs with no
 * remediation while the control plane only kept alarming).
 *
 * The target set is the safety check. Every target is regenerable by design —
 * a package cache the tool rebuilds on its next run, a workspace build cache
 * the bundler rebuilds on demand, or an unreferenced pnpm store object (no
 * hardlink outside the store). Nothing else is ever touched: no project
 * files, no `.git`, no session state, and a symlinked cache entry is removed
 * as a link — its target outside the set is never followed and never deleted.
 */
import { lstat, readdir, rm } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'

export const DEFAULT_CLAUDE_ORPHAN_JSONL_MAX_BYTES = 100 * 1024 * 1024
export const DEFAULT_CODEX_STATE_MAX_BYTES = 512 * 1024 * 1024
export const DEFAULT_HERMES_STATE_MAX_BYTES = 512 * 1024 * 1024
export const DEFAULT_DSH_BILLION_CONTEXT_MAX_BYTES = 1024 * 1024 * 1024

export interface HarnessQuotaThresholds {
  claudeOrphanJsonlMaxBytes?: number
  codexStateMaxBytes?: number
  hermesStateMaxBytes?: number
  dshBillionContextMaxBytes?: number
  activeClaudeFiles?: ReadonlySet<string>
}

export interface HarnessQuotaResult {
  dir: string
  freedBytes: number
  deletedFiles: string[]
  remainingBytes: number
}

export interface HarnessQuotaReport {
  freedBytes: number
  freedMb: number
  claude: HarnessQuotaResult
  codex: HarnessQuotaResult
  hermes: HarnessQuotaResult
  deepseekHarness: HarnessQuotaResult
}

export interface CleanupTarget {
  path: string
  /**
   * 1 = package caches, wiped on any pressure crossing. 2 = workspace build
   * caches and pnpm store prune, only at the deep threshold (the control
   * plane's critical band, 95%).
   */
  tier: 1 | 2
  /**
   * `wipe` (default) deletes every child of the target. `prune` deletes only
   * files whose hardlink count is 1 — a store object no project links.
   */
  mode?: 'wipe' | 'prune'
}

/** The deep threshold: the control plane alarms "critical" from 95% used. */
export const DEEP_DISK_CLEANUP_PCT = 95

const MB = 1024 * 1024

class Skip extends Error {
  reason: string
  constructor(reason: string, detail: string) {
    super(detail)
    this.reason = reason
  }
}

/** Absolute targets of first-level subdirectories of `dir`, when `dir` exists. */
async function childrenOf(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).map((entry) => join(dir, entry))
  } catch {
    return []
  }
}

/**
 * The known-safe set for a session: package caches under the session user's
 * home, workspace build caches at the workspace root and one level down (a
 * repo cloned into the root or a subdirectory), and the pnpm stores.
 */
export async function knownSafeTargets(home: string, workspaceRoot?: string): Promise<CleanupTarget[]> {
  const targets: CleanupTarget[] = [
    { path: join(home, '.cache/uv'), tier: 1 },
    { path: join(home, '.cache/pnpm'), tier: 1 },
    { path: join(home, '.npm/_cacache'), tier: 1 },
    { path: join(home, '.bun/install/cache'), tier: 1 },
  ]
  if (workspaceRoot) {
    for (const root of [workspaceRoot, ...(await childrenOf(workspaceRoot))]) {
      targets.push({ path: join(root, 'node_modules/.cache'), tier: 2 })
      targets.push({ path: join(root, '.turbo/cache'), tier: 2 })
      targets.push({ path: join(root, '.next/cache'), tier: 2 })
    }
  }
  // Store prune at the deep threshold only. ponytail: pruning an object
  // between pnpm's rename-into-store and its hardlink out (nlink 1) makes the
  // running install re-fetch that one object; recoverable, and at >=95% the
  // install is out of disk anyway. Ceiling: no store lock is taken.
  targets.push({ path: join(home, '.local/share/pnpm/store'), tier: 2, mode: 'prune' })
  return targets
}

export interface CleanedTarget {
  path: string
  freedMb: number
  files: number
}

export interface SkippedTarget {
  path: string
  reason: string
}

export interface CleanupReport {
  freedMb: number
  cleaned: CleanedTarget[]
  skipped: SkippedTarget[]
}

const MB_ROUND = (bytes: number) => Math.round(bytes / MB)

/**
 * Sum of file sizes under `path`, lstat only: a symlink counts its own link
 * bytes and is never followed into its target.
 */
async function measureTree(path: string): Promise<{ bytes: number; files: number }> {
  const stat = await lstat(path)
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { bytes: stat.size, files: 1 }
  let bytes = 0
  let files = 0
  for (const entry of await readdir(path)) {
    try {
      const child = await measureTree(join(path, entry))
      bytes += child.bytes
      files += child.files
    } catch {
      // unreadable children are neither measured nor counted
    }
  }
  return { bytes, files }
}

/** Delete every child of `path` (the directory itself stays). */
async function wipe(path: string): Promise<{ bytes: number; files: number }> {
  let entries: string[]
  try {
    entries = await readdir(path)
  } catch (err) {
    throw new Skip('unreadable', (err as Error).message)
  }
  let bytes = 0
  let files = 0
  for (const entry of entries) {
    const child = join(path, entry)
    try {
      const measured = await measureTree(child)
      bytes += measured.bytes
      files += measured.files
    } catch {
      // vanished or unreadable mid-walk: rm below still removes what it can
    }
    try {
      // rm never follows symlinks: a link inside the cache is unlinked, its
      // target outside the target set survives.
      await rm(child, { recursive: true, force: true })
    } catch (err) {
      throw new Skip('deletion refused', (err as Error).message)
    }
  }
  return { bytes, files }
}

/** Delete files in `path` whose hardlink count is 1 (no project links them). */
async function prune(path: string): Promise<{ bytes: number; files: number }> {
  let entries: string[]
  try {
    entries = await readdir(path)
  } catch (err) {
    throw new Skip('unreadable', (err as Error).message)
  }
  let bytes = 0
  let files = 0
  for (const entry of entries) {
    const child = join(path, entry)
    let stat
    try {
      stat = await lstat(child)
    } catch {
      continue // vanished mid-walk
    }
    if (stat.isDirectory()) {
      const nested = await prune(child)
      bytes += nested.bytes
      files += nested.files
      continue
    }
    if (stat.isSymbolicLink() || stat.nlink !== 1) continue
    try {
      await rm(child, { force: true })
      bytes += stat.size
      files += 1
    } catch (err) {
      throw new Skip('deletion refused', (err as Error).message)
    }
  }
  return { bytes, files }
}

/**
 * Clean the targets whose tier is at or below `maxTier`. Best effort: a
 * target that cannot be read or deleted is skipped, not thrown.
 */
export async function runDiskCleanup(targets: readonly CleanupTarget[], opts: { maxTier: 1 | 2 }): Promise<CleanupReport> {
  const cleaned: CleanedTarget[] = []
  const skipped: SkippedTarget[] = []
  let totalBytes = 0
  for (const target of targets) {
    if (target.tier > opts.maxTier) continue
    try {
      const stat = await lstat(target.path)
      if (!stat.isDirectory()) {
        skipped.push({ path: target.path, reason: 'not a directory' })
        continue
      }
      const result = target.mode === 'prune' ? await prune(target.path) : await wipe(target.path)
      if (result.files > 0) {
        cleaned.push({ path: target.path, freedMb: MB_ROUND(result.bytes), files: result.files })
        totalBytes += result.bytes
      }
    } catch (err) {
      if (err instanceof Skip) skipped.push({ path: target.path, reason: `${err.reason}: ${err.message}` })
      else skipped.push({ path: target.path, reason: 'missing' })
    }
  }
  return { freedMb: MB_ROUND(totalBytes), cleaned, skipped }
}

interface RegularFileEntry {
  path: string
  size: number
  lastUsedMs: number
}

async function collectRegularFiles(dir: string): Promise<RegularFileEntry[]> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }
  const files: RegularFileEntry[] = []
  for (const entry of entries) {
    const child = join(dir, entry)
    let st
    try {
      st = await lstat(child)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      files.push(...(await collectRegularFiles(child)))
    } else if (st.isFile()) {
      files.push({
        path: child,
        size: st.size,
        lastUsedMs: Math.max(st.atimeMs, st.mtimeMs),
      })
    }
  }
  return files
}

/**
 * Prune orphan `.jsonl` files under a Claude state directory that individually
 * exceed `maxFileBytes` (default 100 MiB). Never follows symlinks and keeps any
 * file listed in `activeFiles` (by full path, filename, or session ID stem).
 */
export async function pruneClaudeOrphanJsonl(
  claudeDir: string,
  opts: { maxFileBytes?: number; activeFiles?: ReadonlySet<string> } = {},
): Promise<HarnessQuotaResult> {
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_CLAUDE_ORPHAN_JSONL_MAX_BYTES
  const active = opts.activeFiles
  const files = await collectRegularFiles(claudeDir)
  let freedBytes = 0
  let remainingBytes = 0
  const deletedFiles: string[] = []

  for (const file of files) {
    const name = basename(file.path)
    const stem = name.endsWith('.jsonl') ? name.slice(0, -'.jsonl'.length) : name
    const isActive = Boolean(active && (active.has(file.path) || active.has(name) || active.has(stem)))
    if (name.endsWith('.jsonl') && !isActive && file.size > maxFileBytes) {
      try {
        await rm(file.path, { force: true })
        freedBytes += file.size
        deletedFiles.push(file.path)
        continue
      } catch {
        // best-effort: keep counting remaining bytes if removal was refused
      }
    }
    remainingBytes += file.size
  }

  return { dir: claudeDir, freedBytes, deletedFiles, remainingBytes }
}

const PROTECTED_LRU_BASENAMES = new Set([
  'config.toml',
  'config.yaml',
  'config.yml',
  'config.json',
  'settings.json',
  'auth.json',
  'credentials.json',
  '.env',
])

function isProtectedLruFile(filePath: string): boolean {
  const name = basename(filePath).toLowerCase()
  if (PROTECTED_LRU_BASENAMES.has(name)) return true
  if (name.startsWith('.env.')) return true
  return name.endsWith('.key') || name.endsWith('.pem')
}

const PREFERRED_LRU_SEGMENTS = new Set(['cache', '.cache', 'caches', 'log', 'logs', 'session', 'sessions', 'tmp', 'temp'])

function isPreferredLruCandidate(filePath: string, rootDir: string): boolean {
  const rel = relative(rootDir, filePath).toLowerCase()
  const segments = rel.split(/[\\/]+/).filter(Boolean)
  if (segments.slice(0, -1).some((seg) => PREFERRED_LRU_SEGMENTS.has(seg))) return true
  const name = segments.at(-1) ?? ''
  return (
    name.endsWith('.log') ||
    /\.log\.\d+$/.test(name) ||
    name.endsWith('.jsonl') ||
    name.endsWith('.cache') ||
    name.endsWith('.tmp')
  )
}

/**
 * Enforce an LRU byte cap on `dir`, evicting least-recently-used non-protected
 * regular files (preferring cache/log/session files first) until total retained
 * size is at or below `maxBytes`. Never follows symlinks and never deletes
 * critical config or credential files.
 */
export async function enforceLruQuota(dir: string, maxBytes: number): Promise<HarnessQuotaResult> {
  const files = await collectRegularFiles(dir)
  let totalBytes = files.reduce((sum, f) => sum + f.size, 0)
  if (totalBytes <= maxBytes) {
    return { dir, freedBytes: 0, deletedFiles: [], remainingBytes: totalBytes }
  }

  const ordered = files
    .filter((f) => !isProtectedLruFile(f.path))
    .map((f) => ({ file: f, rank: isPreferredLruCandidate(f.path, dir) ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.file.lastUsedMs - b.file.lastUsedMs || a.file.path.localeCompare(b.file.path))
  let freedBytes = 0
  const deletedFiles: string[] = []

  for (const { file } of ordered) {
    if (totalBytes <= maxBytes) break
    try {
      await rm(file.path, { force: true })
      totalBytes -= file.size
      freedBytes += file.size
      deletedFiles.push(file.path)
    } catch {
      // skip files that cannot be removed
    }
  }

  return { dir, freedBytes, deletedFiles, remainingBytes: totalBytes }
}

/**
 * Enforce per-harness disk quotas across isolated runtime state directories:
 * - `claude`: prune orphan `.jsonl` files exceeding 100 MiB
 * - `codex` & `hermes`: 512 MiB LRU eviction cap on state directories
 * - `deepseek-harness`: 1 GiB LRU eviction cap on `billion-context` cache directory
 */
export async function enforceHarnessDiskQuotas(opts: {
  runtimeStateDir: string
  thresholds?: HarnessQuotaThresholds
  claudeDir?: string
  codexDir?: string
  hermesDir?: string
  dshBillionContextDir?: string
}): Promise<HarnessQuotaReport> {
  const t = opts.thresholds ?? {}
  const claudeMax = t.claudeOrphanJsonlMaxBytes ?? DEFAULT_CLAUDE_ORPHAN_JSONL_MAX_BYTES
  const codexMax = t.codexStateMaxBytes ?? DEFAULT_CODEX_STATE_MAX_BYTES
  const hermesMax = t.hermesStateMaxBytes ?? DEFAULT_HERMES_STATE_MAX_BYTES
  const dshMax = t.dshBillionContextMaxBytes ?? DEFAULT_DSH_BILLION_CONTEXT_MAX_BYTES

  const primaryClaudeDir = opts.claudeDir ?? join(opts.runtimeStateDir, 'claude-code')
  const claudePrimary = await pruneClaudeOrphanJsonl(primaryClaudeDir, {
    maxFileBytes: claudeMax,
    activeFiles: t.activeClaudeFiles,
  })
  const claudeLegacy =
    opts.claudeDir === undefined
      ? await pruneClaudeOrphanJsonl(join(opts.runtimeStateDir, 'claude'), {
          maxFileBytes: claudeMax,
          activeFiles: t.activeClaudeFiles,
        })
      : null

  const claude: HarnessQuotaResult = claudeLegacy
    ? {
        dir: claudePrimary.dir,
        freedBytes: claudePrimary.freedBytes + claudeLegacy.freedBytes,
        deletedFiles: [...claudePrimary.deletedFiles, ...claudeLegacy.deletedFiles],
        remainingBytes: claudePrimary.remainingBytes + claudeLegacy.remainingBytes,
      }
    : claudePrimary

  const codex = await enforceLruQuota(opts.codexDir ?? join(opts.runtimeStateDir, 'codex'), codexMax)
  const hermes = await enforceLruQuota(opts.hermesDir ?? join(opts.runtimeStateDir, 'hermes'), hermesMax)
  const deepseekHarness = await enforceLruQuota(
    opts.dshBillionContextDir ?? join(opts.runtimeStateDir, 'deepseek-harness', 'billion-context'),
    dshMax,
  )

  const freedBytes = claude.freedBytes + codex.freedBytes + hermes.freedBytes + deepseekHarness.freedBytes
  return {
    freedBytes,
    freedMb: MB_ROUND(freedBytes),
    claude,
    codex,
    hermes,
    deepseekHarness,
  }
}
