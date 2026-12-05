import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { HARNESS_REGISTRY, type SubagentIsolation } from '@kortix/api-contract/harness-registry'
import type { Config } from '@/lib/config/config'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { normalizeExternalModelId, resolveIsolatedHarnessStateDir } from '../shared/external-env'

export const HERMES_ADAPTER_VERSION = '1.0.0'
export const DEFAULT_HERMES_BINARY_PATH = '/opt/kortix/hermes/venv/bin/hermes'

export interface HermesHarnessOptions {
  profile?: string
  enabled_toolsets?: string[]
  subagent_isolation?: SubagentIsolation
}

export interface HermesConfig {
  hermesHome: string
  hermesExecutablePath: string | null
  hermesHarnessOptions: HermesHarnessOptions
  hermesModel: string | null
}

/** Parse and validate `KORTIX_HARNESS_OPTIONS` against the canonical `hermes` schema. */
export function parseHermesHarnessOptions(raw: string | undefined): HermesHarnessOptions {
  if (!raw?.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  const checked = HARNESS_REGISTRY.hermes.optionsSchema.safeParse(parsed)
  if (!checked.success) return {}
  return checked.data as HermesHarnessOptions
}

function findOnPath(binaryName: string, pathEnv: string | undefined): string | null {
  for (const dir of (pathEnv ?? '').split(':')) {
    if (!dir) continue
    const candidate = join(dir, binaryName)
    if (existsSync(candidate)) return candidate
  }
  return null
}

export function resolveHermesExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.KORTIX_HERMES_PATH?.trim()
  if (override) return override
  if (existsSync(DEFAULT_HERMES_BINARY_PATH)) return DEFAULT_HERMES_BINARY_PATH
  return findOnPath('hermes', env.PATH)
}

/**
 * Resolve effective toolsets for `hermes acp` while enforcing ADR-9:
 * when `subagent_isolation === 'separate'`, native `delegate_task` is disabled
 * so subagents route through `HarnessMcpBridge` (`kortix_agent(session: "separate")`).
 */
export function resolveEffectiveHermesToolsets(opts: HermesHarnessOptions): {
  enabledToolsets: string[] | undefined
  disabledToolsets: string[]
  disableDelegateTask: boolean
} {
  const separate = opts.subagent_isolation === 'separate'
  const rawEnabled = opts.enabled_toolsets
  if (!separate) {
    return {
      enabledToolsets: rawEnabled ? [...rawEnabled] : undefined,
      disabledToolsets: [],
      disableDelegateTask: false,
    }
  }
  const filtered = rawEnabled?.filter((t) => {
    const lower = t.trim().toLowerCase()
    return lower !== 'delegate_task' && lower !== 'delegation'
  })
  return {
    enabledToolsets: filtered,
    disabledToolsets: ['delegate_task'],
    disableDelegateTask: true,
  }
}

export function loadHermesEnvironment(env: NodeJS.ProcessEnv = process.env): HermesConfig {
  const runtimeStateDir = resolveKortixRuntimeStateDirectory(env)
  const hermesHome = resolveIsolatedHarnessStateDir('hermes', runtimeStateDir)
  const hermesHarnessOptions = parseHermesHarnessOptions(env.KORTIX_HARNESS_OPTIONS)
  const hermesModel = normalizeExternalModelId(env.KORTIX_MODEL)
  return {
    hermesHome,
    hermesExecutablePath: resolveHermesExecutable(env),
    hermesHarnessOptions,
    hermesModel,
  }
}

export function requireHermesConfig(cfg: Config): Config & HermesConfig {
  return {
    ...loadHermesEnvironment(process.env),
    ...cfg,
  }
}
