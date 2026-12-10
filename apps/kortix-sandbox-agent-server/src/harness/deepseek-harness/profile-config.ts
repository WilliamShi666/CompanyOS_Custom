import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { SubagentIsolation } from '@kortix/api-contract/harness-registry'
import { LLM_PROXY_PLACEHOLDER_KEY } from '@/services/llm-proxy/llm-proxy'
import { subagentIsolationInstruction } from '../shared/cloud-team-bridge'
import { DEFAULT_MCP_TOKEN_ENV, normalizeExternalModelId } from '../shared/external-env'
import { DSH_MODES, type DeepSeekMode, type DeepSeekPluginName } from './config'

export const DSH_CHECKPOINT_OFFLOAD_THRESHOLD_BYTES = 256 * 1024
export const DSH_CHECKPOINT_PREVIEW_MAX_BYTES = 16 * 1024
export const DEFAULT_DSH_MODEL_ID = 'deepseek/deepseek-flash'
export const DSH_ACP_PROFILE_NAME = 'acp'
export const DSH_LLM_PROVIDER_ID = 'kortix'

const DSH_CORE_ACP_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] as const

/** Prebaked read-only plugin paths inside the sandbox image. Runtime downloads are forbidden. */
export const PREBAKED_DSH_PLUGINS: Readonly<Record<DeepSeekPluginName, string>> = {
  'dsh-agent-teams': '/opt/kortix/dsh/plugins/dsh-agent-teams',
  'billion-context': '/opt/kortix/dsh/plugins/billion-context',
}

/** Package names corresponding to prebaked DSH plugin bundles. */
export const DSH_PLUGIN_PACKAGES: Readonly<Record<DeepSeekPluginName, string>> = {
  'dsh-agent-teams': '@nanmicoder/dsh-agent-teams',
  'billion-context': 'billion-context',
}

export interface BuildDshProfileConfigOptions {
  mode?: DeepSeekMode
  plugins?: readonly string[]
  subagentIsolation?: SubagentIsolation
  llmProxyPort: number
  model?: string | null
  extraModels?: readonly string[]
  workspaceRoot?: string
  dshExecutablePath?: string | null
  mcpUrl?: string
  mcpTokenEnv?: string
  billionContextCacheDir?: string
  systemPrompt?: string
  skillsDir?: string
}

export interface DshProfileConfig {
  mode: DeepSeekMode
  plugins: string[]
  pluginNames: DeepSeekPluginName[]
  disableAutoCompact: boolean
  billionContext: {
    enabled: boolean
    cacheDir?: string
    checkpointOffloadThresholdBytes: number
    previewMaxBytes: number
  }
  agentTeams: {
    enabled: boolean
    inProcessWorkers: boolean
    disableInProcessWorkers: boolean
    subagentIsolation: SubagentIsolation
  }
  llm: {
    provider: 'openai-compatible'
    baseUrl: string
    apiKey: string
    model?: string
  }
  skillsDir?: string
  mcpServers?: {
    kortix: {
      transport: 'http'
      url: string
      bearerTokenEnv: string
      headers: {
        Authorization: string
      }
    }
  }
}

/** Strip only an internal `kortix/` route prefix; keep `<provider>/<model>` intact for the gateway. */
export function normalizeDshModelId(model?: string | null): string {
  return normalizeExternalModelId(model) ?? DEFAULT_DSH_MODEL_ID
}

/** Collect deduplicated normalized model IDs registered under `llm-pi-ai.providers.kortix.models`. */
export function collectDshRegisteredModels(model?: string | null, extraModels: readonly string[] = []): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const candidates = [model, ...extraModels, DEFAULT_DSH_MODEL_ID]
  for (const candidate of candidates) {
    const id = normalizeDshModelId(candidate)
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/** Validate requested plugin names strictly against prebaked image paths. */
export function resolvePrebakedPlugins(
  plugins: readonly string[] | undefined,
): Array<{ name: DeepSeekPluginName; path: string }> {
  if (!plugins || plugins.length === 0) return []
  const resolved: Array<{ name: DeepSeekPluginName; path: string }> = []
  const seen = new Set<DeepSeekPluginName>()
  for (const rawName of plugins) {
    const name = rawName.trim()
    if (!Object.hasOwn(PREBAKED_DSH_PLUGINS, name)) {
      throw new Error(`Unsupported DeepSeek Harness plugin "${rawName}": only prebaked image plugins are allowed`)
    }
    const typed = name as DeepSeekPluginName
    if (seen.has(typed)) continue
    seen.add(typed)
    resolved.push({ name: typed, path: PREBAKED_DSH_PLUGINS[typed] })
  }
  return resolved
}

/**
 * Build the normalized DeepSeek Harness runtime profile configuration:
 * - Enforces prebaked read-only plugin paths (never downloads at runtime).
 * - ADR-7: `billion-context` owns compaction exclusively (`disableAutoCompact: true`,
 *   `checkpointOffloadThresholdBytes = 256 * 1024`, `previewMaxBytes = 16 * 1024`).
 * - ADR-9: `subagent_isolation === 'separate'` disables in-process workers so teammates
 *   route through `HarnessMcpBridge` (`kortix_agent(session: "separate")`).
 */
export function buildDshProfileConfig(opts: BuildDshProfileConfigOptions): DshProfileConfig {
  const mode = opts.mode ?? 'standard'
  if (!DSH_MODES.includes(mode)) {
    throw new Error(`Unsupported DeepSeek Harness mode: ${String(mode)}`)
  }
  const resolvedPlugins = resolvePrebakedPlugins(opts.plugins)
  const pluginNames = resolvedPlugins.map((p) => p.name)
  const hasBillionContext = pluginNames.includes('billion-context')
  const hasAgentTeams = pluginNames.includes('dsh-agent-teams')
  const subagentIsolation = opts.subagentIsolation ?? 'auto'
  const separateIsolation = subagentIsolation === 'separate'
  const mcpTokenEnv = opts.mcpTokenEnv?.trim() || DEFAULT_MCP_TOKEN_ENV

  return {
    mode,
    plugins: resolvedPlugins.map((p) => p.path),
    pluginNames,
    disableAutoCompact: hasBillionContext,
    billionContext: {
      enabled: hasBillionContext,
      ...(opts.billionContextCacheDir ? { cacheDir: opts.billionContextCacheDir } : {}),
      checkpointOffloadThresholdBytes: DSH_CHECKPOINT_OFFLOAD_THRESHOLD_BYTES,
      previewMaxBytes: DSH_CHECKPOINT_PREVIEW_MAX_BYTES,
    },
    agentTeams: {
      enabled: hasAgentTeams && !separateIsolation,
      inProcessWorkers: !separateIsolation,
      disableInProcessWorkers: separateIsolation,
      subagentIsolation,
    },
    llm: {
      provider: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${opts.llmProxyPort}/v1`,
      apiKey: LLM_PROXY_PLACEHOLDER_KEY,
      ...(opts.model?.trim() ? { model: opts.model.trim() } : {}),
    },
    ...(opts.skillsDir?.trim() ? { skillsDir: opts.skillsDir.trim() } : {}),
    ...(opts.mcpUrl?.trim()
      ? {
          mcpServers: {
            kortix: {
              transport: 'http',
              url: opts.mcpUrl.trim(),
              bearerTokenEnv: mcpTokenEnv,
              headers: {
                Authorization: `Bearer \${${mcpTokenEnv}}`,
              },
            },
          },
        }
      : {}),
  }
}

function renderYamlScalar(value: string | number | boolean): string {
  if (typeof value === 'string') return JSON.stringify(value)
  return String(value)
}

function renderYamlLines(value: unknown, indent = 0): string[] {
  const pad = ' '.repeat(indent)
  if (value === null || value === undefined) return [`${pad}null`]
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return [`${pad}${renderYamlScalar(value)}`]
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}[]`]
    const out: string[] = []
    for (const item of value) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const nested = renderYamlLines(item, indent + 2)
        out.push(`${pad}- ${nested[0]!.trimStart()}`, ...nested.slice(1))
      } else {
        out.push(`${pad}- ${renderYamlLines(item, 0)[0]}`)
      }
    }
    return out
  }
  const record = value as Record<string, unknown>
  const entries = Object.entries(record).filter(([, v]) => v !== undefined)
  if (entries.length === 0) return [`${pad}{}`]
  const out: string[] = []
  for (const [key, val] of entries) {
    if (val !== null && typeof val === 'object') {
      if (Array.isArray(val) && val.length === 0) {
        out.push(`${pad}${key}: []`)
      } else if (!Array.isArray(val) && Object.keys(val).length === 0) {
        out.push(`${pad}${key}: {}`)
      } else {
        out.push(`${pad}${key}:`)
        out.push(...renderYamlLines(val, indent + 2))
      }
    } else {
      out.push(`${pad}${key}: ${renderYamlScalar(val as string | number | boolean)}`)
    }
  }
  return out
}

type CordisPatchEntry = Record<string, unknown>

function collectModelEntries(config: DshProfileConfig, extraModels: readonly string[] = []): Array<{ id: string }> {
  return collectDshRegisteredModels(config.llm.model, extraModels).map((id) => ({ id }))
}

/** Escape `{{` / `}}` in caller-supplied prompt prose so `@deepseek-ai/dsh-system-prompt` does not parse them as template variables. */
export function escapeDshPromptTemplate(text: string): string {
  return text.replaceAll('{{', '{ {').replaceAll('}}', '} }')
}

/** Build the ordered Cordis patch list (`--patch`) consumed by `dsh --profile acp`. */
export function buildDshCordisPatchEntries(opts: BuildDshProfileConfigOptions): CordisPatchEntry[] {
  const config = buildDshProfileConfig(opts)
  const activeModel = normalizeDshModelId(config.llm.model)
  const modelEntries = collectModelEntries(config, opts.extraModels)
  const personaPrefix = opts.systemPrompt?.trim()
    ? escapeDshPromptTemplate(opts.systemPrompt.trim())
    : [
        'You are a coding agent powered by the {{model}} model.',
        subagentIsolationInstruction(config.agentTeams.subagentIsolation),
      ].join('\n\n')

  const entries: CordisPatchEntry[] = [
    // Route all LLM requests strictly through Kortix localhost llm-proxy (no direct DeepSeek upstream).
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          [DSH_LLM_PROVIDER_ID]: {
            apiKeyEnv: 'OPENAI_API_KEY',
            api: 'openai-completions',
            baseURL: config.llm.baseUrl,
            compat: {
              supportsDeveloperRole: false,
              supportsStore: false,
              supportsUsageInStreaming: true,
              maxTokensField: 'max_tokens',
            },
            models: modelEntries,
          },
        },
      },
    },
    {
      id: 'agent-default-model',
      config: {
        provider: DSH_LLM_PROVIDER_ID,
        model: activeModel,
      },
    },
    {
      id: 'acp',
      config: {
        provider: DSH_LLM_PROVIDER_ID,
        model: activeModel,
      },
    },
    {
      id: 'system-prompt',
      config: {
        personaPrefix,
      },
    },
  ]

  if (opts.workspaceRoot?.trim()) {
    entries.push({
      id: 'sandbox-policy',
      config: {
        mode: 'workspace-write',
        workspaceRoot: opts.workspaceRoot.trim(),
      },
    })
  }

  if (config.skillsDir) {
    entries.push({
      id: 'skill-filesystem',
      config: {
        includeDefaultRoots: false,
        customSkillDirs: [config.skillsDir],
      },
    })
  }

  if (config.disableAutoCompact) {
    entries.push(
      { id: 'compaction-basic', config: { auto: false } },
      { id: 'command-compact', disabled: true },
    )
  }

  if (config.agentTeams.disableInProcessWorkers) {
    entries.push(
      { id: 'agent-team', disabled: true },
      { id: 'tool-agent-team', disabled: true },
      { id: 'subagent', disabled: true },
      { id: 'subagent-spawn-in-process', disabled: true },
      { id: 'subagent-fork-in-process', disabled: true },
      { id: 'tool-subagent', disabled: true },
      { id: 'tool-subagent-fork', disabled: true },
      { id: 'tool-subagent-control', disabled: true },
      { id: 'tool-workflow', disabled: true },
      { id: 'workflow-ptc', disabled: true },
    )
  }

  if (config.mode === 'minimal') {
    entries.push(
      { id: 'tool-web', disabled: true },
      { id: 'tool-goal', disabled: true },
      { id: 'tool-todo', disabled: true },
      { id: 'tool-workflow', disabled: true },
      { id: 'workflow-ptc', disabled: true },
    )
  }

  return entries
}

/** Render the Cordis `--patch` YAML overlay for `dsh --profile acp`. */
export function renderDshConfigYaml(opts: BuildDshProfileConfigOptions): string {
  const patches = buildDshCordisPatchEntries(opts)
  return `# Generated by kortixd for isolated DeepSeek Harness ACP runtime\n${renderYamlLines(patches).join('\n')}\n`
}

function writeFileAtomic(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.tmp.${process.pid}`
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, targetPath)
}

function resolvePrebakedPluginDirectory(
  pluginName: DeepSeekPluginName,
  dshExecutablePath?: string | null,
): string | null {
  const canonicalPath = PREBAKED_DSH_PLUGINS[pluginName]
  if (existsSync(join(canonicalPath, 'package.json'))) return canonicalPath

  const pkgName = DSH_PLUGIN_PACKAGES[pluginName]
  if (dshExecutablePath?.trim()) {
    try {
      const binReal = realpathSync(dshExecutablePath.trim())
      // Search up from resolved binary for node_modules/<pkgName> (supports /opt/kortix/dsh and test prefixes).
      let cur = dirname(binReal)
      for (let i = 0; i < 6; i++) {
        const candidate = join(cur, 'node_modules', ...pkgName.split('/'))
        if (existsSync(join(candidate, 'package.json'))) return candidate
        const parent = dirname(cur)
        if (parent === cur) break
        cur = parent
      }
    } catch {
      // Ignore unresolvable binary override in unit tests (e.g. /usr/bin/env).
    }
  }
  return null
}

function ensurePluginSymlink(linkPath: string, targetDir: string): void {
  mkdirSync(dirname(linkPath), { recursive: true, mode: 0o700 })
  try {
    lstatSync(linkPath)
    rmSync(linkPath, { recursive: true, force: true })
  } catch {
    // Link does not exist yet.
  }
  symlinkSync(targetDir, linkPath, 'dir')
}

/**
 * Atomically prepare the isolated `dsh` state directory:
 * - Writes `<dshStateDir>/profiles/acp/package.json` with `dsh.profile.bundles`
 *   and links prebaked image plugins (when present on disk) without running pnpm.
 * - Writes `<dshStateDir>/kortix.patch.yml` (loaded via `dsh --profile acp --patch`).
 */
export function writeDshConfigYaml(
  dshStateDir: string,
  opts: BuildDshProfileConfigOptions,
): { path: string; config: DshProfileConfig; yaml: string; registeredModels: string[] } {
  mkdirSync(dshStateDir, { recursive: true, mode: 0o700 })
  const config = buildDshProfileConfig(opts)
  const yaml = renderDshConfigYaml(opts)
  const registeredModels = collectDshRegisteredModels(config.llm.model, opts.extraModels)

  const profileDir = join(dshStateDir, 'profiles', DSH_ACP_PROFILE_NAME)
  const profileModulesDir = join(profileDir, 'node_modules')
  mkdirSync(profileModulesDir, { recursive: true, mode: 0o700 })

  const bundles: string[] = [...DSH_CORE_ACP_BUNDLES]
  const dependencies: Record<string, string> = {}
  for (const pluginName of config.pluginNames) {
    if (pluginName === 'dsh-agent-teams' && config.agentTeams.disableInProcessWorkers) {
      continue
    }
    const resolvedDir = resolvePrebakedPluginDirectory(pluginName, opts.dshExecutablePath)
    if (!resolvedDir) continue
    const pkgName = DSH_PLUGIN_PACKAGES[pluginName]
    ensurePluginSymlink(join(profileModulesDir, ...pkgName.split('/')), resolvedDir)
    dependencies[pkgName] = '*'
    bundles.push(pkgName)
  }

  writeFileAtomic(
    join(profileDir, 'package.json'),
    `${JSON.stringify(
      {
        name: `dsh-profile-${DSH_ACP_PROFILE_NAME}`,
        private: true,
        ...(Object.keys(dependencies).length > 0 ? { dependencies } : {}),
        dsh: {
          profile: {
            bundles,
          },
        },
      },
      null,
      2,
    )}\n`,
  )

  const targetPath = join(dshStateDir, 'kortix.patch.yml')
  writeFileAtomic(targetPath, yaml)
  return { path: targetPath, config, yaml, registeredModels }
}

/** Build real `dsh@0.2.2-rc.5` CLI flags for the automation ACP profile. */
export function buildDshCliArgs(opts: {
  configPath: string
  profileConfig?: DshProfileConfig
  profileName?: string
}): string[] {
  const profile = opts.profileName?.trim() || DSH_ACP_PROFILE_NAME
  return ['--profile', profile, '--patch', opts.configPath]
}
