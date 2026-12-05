import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { HARNESS_REGISTRY, type SubagentIsolation } from '@kortix/api-contract/harness-registry'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import type { Config } from '@/lib/config/config'
import { normalizeExternalModelId, resolveIsolatedHarnessStateDir } from '../shared/external-env'

export const CLAUDE_CODE_ADAPTER_VERSION = '1.0.0'
export const DEFAULT_CLAUDE_BINARY_PATH = '/opt/kortix/claude/bin/claude'

export interface ClaudeCodeHarnessOptions {
  permission_mode?: 'default' | 'acceptEdits' | 'plan'
  max_turns?: number
  thinking_budget?: number
  subagent_isolation?: SubagentIsolation
}

export interface ClaudeCodeConfig {
  claudeConfigDir: string
  claudeExecutablePath: string | null
  claudeHarnessOptions: ClaudeCodeHarnessOptions
  claudeModel: string | null
}

/** Parse and validate `KORTIX_HARNESS_OPTIONS` against the canonical `claude-code` schema. */
export function parseClaudeCodeHarnessOptions(raw: string | undefined): ClaudeCodeHarnessOptions {
  if (!raw?.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  const checked = HARNESS_REGISTRY['claude-code'].optionsSchema.safeParse(parsed)
  if (!checked.success) return {}
  return checked.data as ClaudeCodeHarnessOptions
}

function findOnPath(binaryName: string, pathEnv: string | undefined): string | null {
  for (const dir of (pathEnv ?? '').split(':')) {
    if (!dir) continue
    const candidate = join(dir, binaryName)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Resolve the native Claude Code binary without touching `src/harness/pi/claude/`. */
export function resolveClaudeCodeExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.KORTIX_CLAUDE_PATH?.trim()
  if (override) return override
  if (existsSync(DEFAULT_CLAUDE_BINARY_PATH)) return DEFAULT_CLAUDE_BINARY_PATH
  return findOnPath('claude', env.PATH)
}

export function loadClaudeCodeEnvironment(env: NodeJS.ProcessEnv = process.env): ClaudeCodeConfig {
  const runtimeStateDir = resolveKortixRuntimeStateDirectory(env)
  const claudeConfigDir = resolveIsolatedHarnessStateDir('claude-code', runtimeStateDir)
  const claudeHarnessOptions = parseClaudeCodeHarnessOptions(env.KORTIX_HARNESS_OPTIONS)
  const claudeModel = normalizeExternalModelId(env.KORTIX_MODEL)
  return {
    claudeConfigDir,
    claudeExecutablePath: resolveClaudeCodeExecutable(env),
    claudeHarnessOptions,
    claudeModel,
  }
}

export function requireClaudeCodeConfig(cfg: Config): Config & ClaudeCodeConfig {
  return {
    ...loadClaudeCodeEnvironment(process.env),
    ...cfg,
  }
}
