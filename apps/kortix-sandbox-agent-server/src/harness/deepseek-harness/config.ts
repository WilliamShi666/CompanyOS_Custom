import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { HARNESS_REGISTRY, type SubagentIsolation } from '@kortix/api-contract/harness-registry'
import type { Config } from '@/lib/config/config'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { normalizeExternalModelId, resolveIsolatedHarnessStateDir } from '../shared/external-env'

export const DEEPSEEK_HARNESS_ADAPTER_VERSION = '1.0.0'
export const DEFAULT_DSH_BINARY_PATH = '/opt/kortix/dsh/bin/dsh'

export const DSH_MODES = ['standard', 'code', 'minimal', 'creator'] as const
export type DeepSeekMode = (typeof DSH_MODES)[number]

export const DSH_PLUGIN_NAMES = ['dsh-agent-teams', 'billion-context'] as const
export type DeepSeekPluginName = (typeof DSH_PLUGIN_NAMES)[number]

export interface DeepSeekHarnessOptions {
  mode?: DeepSeekMode
  plugins?: DeepSeekPluginName[]
  subagent_isolation?: SubagentIsolation
}

export interface DeepSeekHarnessConfig {
  dshStateDir: string
  dshConfigPath: string
  dshBillionContextCacheDir: string
  dshExecutablePath: string | null
  dshHarnessOptions: DeepSeekHarnessOptions
  dshModel: string | null
}

/** Parse and validate `KORTIX_HARNESS_OPTIONS` against the canonical `deepseek-harness` schema. */
export function parseDeepSeekHarnessOptions(raw: string | undefined): DeepSeekHarnessOptions {
  if (!raw?.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  const checked = HARNESS_REGISTRY['deepseek-harness'].optionsSchema.safeParse(parsed)
  if (!checked.success) return {}
  return checked.data as DeepSeekHarnessOptions
}

function findOnPath(binaryName: string, pathEnv: string | undefined): string | null {
  for (const dir of (pathEnv ?? '').split(':')) {
    if (!dir) continue
    const candidate = join(dir, binaryName)
    if (existsSync(candidate)) return candidate
  }
  return null
}

export function resolveDshExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.KORTIX_DSH_PATH?.trim()
  if (override) return override
  if (existsSync(DEFAULT_DSH_BINARY_PATH)) return DEFAULT_DSH_BINARY_PATH
  return findOnPath('dsh', env.PATH)
}

export function loadDeepSeekHarnessEnvironment(env: NodeJS.ProcessEnv = process.env): DeepSeekHarnessConfig {
  const runtimeStateDir = resolveKortixRuntimeStateDirectory(env)
  const dshStateDir = resolveIsolatedHarnessStateDir('deepseek-harness', runtimeStateDir)
  const dshConfigPath = join(dshStateDir, 'kortix.patch.yml')
  const dshBillionContextCacheDir = join(dshStateDir, 'billion-context')
  const dshHarnessOptions = parseDeepSeekHarnessOptions(env.KORTIX_HARNESS_OPTIONS)
  const dshModel = normalizeExternalModelId(env.KORTIX_MODEL)
  return {
    dshStateDir,
    dshConfigPath,
    dshBillionContextCacheDir,
    dshExecutablePath: resolveDshExecutable(env),
    dshHarnessOptions,
    dshModel,
  }
}

export function requireDeepSeekHarnessConfig(cfg: Config): Config & DeepSeekHarnessConfig {
  return {
    ...loadDeepSeekHarnessEnvironment(process.env),
    ...cfg,
  }
}
