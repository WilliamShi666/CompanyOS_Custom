import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SubagentIsolation } from '@kortix/api-contract/harness-registry'
import { LLM_PROXY_PLACEHOLDER_KEY } from '@/services/llm-proxy/llm-proxy'
import { DEFAULT_MCP_TOKEN_ENV } from '../shared/external-env'
import { DSH_MODES, type DeepSeekMode, type DeepSeekPluginName } from './config'

export const DSH_CHECKPOINT_OFFLOAD_THRESHOLD_BYTES = 256 * 1024
export const DSH_CHECKPOINT_PREVIEW_MAX_BYTES = 16 * 1024

/** Prebaked read-only plugin paths inside the sandbox image. Runtime downloads are forbidden. */
export const PREBAKED_DSH_PLUGINS: Readonly<Record<DeepSeekPluginName, string>> = {
  'dsh-agent-teams': '/opt/kortix/dsh/plugins/dsh-agent-teams',
  'billion-context': '/opt/kortix/dsh/plugins/billion-context',
}

export interface BuildDshProfileConfigOptions {
  mode?: DeepSeekMode
  plugins?: readonly string[]
  subagentIsolation?: SubagentIsolation
  llmProxyPort: number
  model?: string | null
  mcpUrl?: string
  mcpTokenEnv?: string
  billionContextCacheDir?: string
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
 * Build the normalized Cordis/DSH runtime profile configuration:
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

/** Render isolated DSH `config.yml` as block YAML. */
export function renderDshConfigYaml(opts: BuildDshProfileConfigOptions): string {
  const config = buildDshProfileConfig(opts)
  return `# Generated by kortixd for isolated DeepSeek Harness runtime\n${renderYamlLines(config).join('\n')}\n`
}

/** Atomically write `config.yml` inside the isolated DSH state directory. */
export function writeDshConfigYaml(
  dshStateDir: string,
  opts: BuildDshProfileConfigOptions,
): { path: string; config: DshProfileConfig; yaml: string } {
  mkdirSync(dshStateDir, { recursive: true, mode: 0o700 })
  const config = buildDshProfileConfig(opts)
  const yaml = `# Generated by kortixd for isolated DeepSeek Harness runtime\n${renderYamlLines(config).join('\n')}\n`
  const targetPath = join(dshStateDir, 'config.yml')
  const tmpPath = `${targetPath}.tmp.${process.pid}`
  writeFileSync(tmpPath, yaml, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, targetPath)
  return { path: targetPath, config, yaml }
}

/** Build Cordis/DSH CLI flags aligned with the generated profile config. */
export function buildDshCliArgs(opts: {
  configPath: string
  profileConfig: DshProfileConfig
}): string[] {
  const args = ['--mode', opts.profileConfig.mode, '--config', opts.configPath]
  for (const pluginPath of opts.profileConfig.plugins) {
    args.push('--plugin', pluginPath)
  }
  if (opts.profileConfig.disableAutoCompact) {
    args.push('--disable-auto-compact')
  }
  if (opts.profileConfig.agentTeams.disableInProcessWorkers) {
    args.push('--disable-in-process-workers')
  }
  return args
}
