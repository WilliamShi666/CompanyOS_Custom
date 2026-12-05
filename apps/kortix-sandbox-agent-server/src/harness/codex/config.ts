import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { HARNESS_REGISTRY, type SubagentIsolation } from '@kortix/api-contract/harness-registry'
import type { Config } from '@/lib/config/config'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { normalizeExternalModelId, resolveIsolatedHarnessStateDir } from '../shared/external-env'

export const CODEX_ADAPTER_VERSION = '1.0.0'
export const DEFAULT_CODEX_BINARY_PATH = '/opt/kortix/codex/bin/codex'

export interface CodexHarnessOptions {
  approval_policy?: 'on-request' | 'never'
  sandbox_mode?: 'workspace-write' | 'danger-full-access'
  reasoning_effort?: 'low' | 'medium' | 'high'
  subagent_isolation?: SubagentIsolation
}

export interface CodexConfig {
  codexHome: string
  codexExecutablePath: string | null
  codexHarnessOptions: CodexHarnessOptions
  codexModel: string | null
}

/** Parse and validate `KORTIX_HARNESS_OPTIONS` against the canonical `codex` schema. */
export function parseCodexHarnessOptions(raw: string | undefined): CodexHarnessOptions {
  if (!raw?.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  const checked = HARNESS_REGISTRY.codex.optionsSchema.safeParse(parsed)
  if (!checked.success) return {}
  return checked.data as CodexHarnessOptions
}

function findOnPath(binaryName: string, pathEnv: string | undefined): string | null {
  for (const dir of (pathEnv ?? '').split(':')) {
    if (!dir) continue
    const candidate = join(dir, binaryName)
    if (existsSync(candidate)) return candidate
  }
  return null
}

export function resolveCodexExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.KORTIX_CODEX_PATH?.trim()
  if (override) return override
  if (existsSync(DEFAULT_CODEX_BINARY_PATH)) return DEFAULT_CODEX_BINARY_PATH
  return findOnPath('codex', env.PATH)
}

export function loadCodexEnvironment(env: NodeJS.ProcessEnv = process.env): CodexConfig {
  const runtimeStateDir = resolveKortixRuntimeStateDirectory(env)
  const codexHome = resolveIsolatedHarnessStateDir('codex', runtimeStateDir)
  const codexHarnessOptions = parseCodexHarnessOptions(env.KORTIX_HARNESS_OPTIONS)
  const codexModel = normalizeExternalModelId(env.KORTIX_MODEL)
  return {
    codexHome,
    codexExecutablePath: resolveCodexExecutable(env),
    codexHarnessOptions,
    codexModel,
  }
}

export function requireCodexConfig(cfg: Config): Config & CodexConfig {
  return {
    ...loadCodexEnvironment(process.env),
    ...cfg,
  }
}
