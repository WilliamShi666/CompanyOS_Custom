import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  HARNESS_REGISTRY,
  type HermesApprovalPolicy,
  type SubagentIsolation,
} from '@kortix/api-contract/harness-registry'
import type { Config } from '@/lib/config/config'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { normalizeExternalModelId, resolveIsolatedHarnessStateDir } from '../shared/external-env'

export const HERMES_ADAPTER_VERSION = '1.0.0'
export const DEFAULT_HERMES_BINARY_PATH = '/opt/kortix/hermes/venv/bin/hermes'

export interface HermesHarnessOptions {
  profile?: string
  enabled_toolsets?: string[]
  approval_policy?: HermesApprovalPolicy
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

const HERMES_EDIT_OR_READ_KINDS = new Set(['edit', 'read', 'search'])
const HERMES_EDIT_OR_READ_TOOL_NAMES = new Set([
  'edit',
  'edit_file',
  'file_edit',
  'write',
  'write_file',
  'file_write',
  'create_file',
  'patch',
  'apply_patch',
  'str_replace',
  'str_replace_editor',
  'read',
  'read_file',
  'file_read',
  'list_dir',
  'search_files',
  'grep',
  'glob',
  'approve edit',
])

/** Pick the matching ACP permission optionId from `params.options`, falling back to `fallback`. */
export function pickHermesPermissionOptionId(
  params: Record<string, unknown>,
  preferredKinds: readonly string[],
  fallback: string,
): string {
  const options = Array.isArray(params.options) ? params.options : []
  for (const kind of preferredKinds) {
    for (const raw of options) {
      if (!raw || typeof raw !== 'object') continue
      const entry = raw as Record<string, unknown>
      const optId = typeof entry.optionId === 'string' ? entry.optionId.trim() : ''
      const optKind = typeof entry.kind === 'string' ? entry.kind.trim() : ''
      if (optId && (optKind === kind || optId === kind)) return optId
    }
  }
  return fallback
}

function isHermesControlledEditOrReadRequest(params: Record<string, unknown>): boolean {
  const toolCall = (params.toolCall && typeof params.toolCall === 'object'
    ? (params.toolCall as Record<string, unknown>)
    : params) as Record<string, unknown>
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : ''
  if (kind) {
    return HERMES_EDIT_OR_READ_KINDS.has(kind)
  }
  const candidates = [
    typeof toolCall.name === 'string' ? toolCall.name : '',
    typeof toolCall.title === 'string' ? toolCall.title : '',
    typeof params.permission === 'string' ? params.permission : '',
  ]
  for (const raw of candidates) {
    const normalized = raw.trim().toLowerCase()
    if (!normalized) continue
    if (HERMES_EDIT_OR_READ_TOOL_NAMES.has(normalized)) return true
    if (normalized.startsWith('approve edit') || normalized.startsWith('edit ') || normalized.startsWith('write ')) {
      return true
    }
  }
  return false
}

export type HermesPermissionDecision =
  | { decision: 'allow'; optionId: string }
  | { decision: 'ask' }

/**
 * Decide whether an incoming Hermes ACP `session/request_permission` prompt should be
 * auto-approved under `policy` or escalated interactively to the user:
 * - `'on-request'` (default): always ask interactively.
 * - `'accept-edits'`: auto-approve controlled file edit/write/read tool requests; ask for shell/other tools.
 * - `'never'`: auto-approve all tool permission requests inside the sandbox.
 */
export function decideHermesPermission(
  policy: HermesApprovalPolicy | undefined,
  params: Record<string, unknown>,
): HermesPermissionDecision {
  const effective: HermesApprovalPolicy = policy ?? 'on-request'
  if (effective === 'never') {
    return {
      decision: 'allow',
      optionId: pickHermesPermissionOptionId(params, ['allow_always', 'allow_once'], 'allow_always'),
    }
  }
  if (effective === 'accept-edits' && isHermesControlledEditOrReadRequest(params)) {
    return {
      decision: 'allow',
      optionId: pickHermesPermissionOptionId(params, ['allow_once', 'allow_always'], 'allow_once'),
    }
  }
  return { decision: 'ask' }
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
