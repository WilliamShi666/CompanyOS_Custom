import { join } from 'node:path'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { LLM_PROXY_PLACEHOLDER_KEY } from '@/services/llm-proxy/llm-proxy'
import { KORTIX_SUPERVISOR_TOKEN_ENV } from './supervisor'

export const DEFAULT_MCP_TOKEN_ENV = 'KORTIX_MCP_TOKEN'

/**
 * Non-secret placeholder in the shape of a Claude subscription OAuth token.
 * The localhost `llm-proxy` strips incoming auth headers and injects the live
 * session `KORTIX_TOKEN` upstream to `<gateway>/claude-code`.
 */
export const CLAUDE_GATEWAY_PLACEHOLDER_TOKEN = 'sk-ant-oat01-kortix-gateway-placeholder'

const KORTIX_MODEL_PREFIX = 'kortix/'

/**
 * Strip only an internal leading `kortix/` route prefix while preserving
 * provider-qualified model IDs (e.g. `aicodewith/claude-sonnet-5-5`,
 * `deepseek/deepseek-flash`, `claude-agent/sonnet`).
 */
export function normalizeExternalModelId(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return null
  const normalized = trimmed.startsWith(KORTIX_MODEL_PREFIX)
    ? trimmed.slice(KORTIX_MODEL_PREFIX.length)
    : trimmed
  return normalized || null
}

/**
 * Resolve a `{ providerID, modelID }` turn model override to a clean wire model ID.
 * Combines `${providerID}/${modelID}` when `providerID !== 'kortix'` and `modelID`
 * is not already provider-qualified; otherwise strips only a leading `kortix/` prefix.
 */
export function resolvePromptModelId(
  model: { providerID: string; modelID: string } | null | undefined,
): string | null {
  if (!model) return null
  const providerID = model.providerID?.trim() ?? ''
  const modelID = model.modelID?.trim() ?? ''
  if (!modelID) return null
  if (providerID && providerID !== 'kortix' && !modelID.includes('/')) {
    return `${providerID}/${modelID}`
  }
  return normalizeExternalModelId(modelID)
}

/**
 * Secrets and auth credentials stripped from every external harness subprocess.
 * Real provider keys and control-plane credentials never enter child processes.
 */
export const FORBIDDEN_EXTERNAL_ENV_KEYS: ReadonlySet<string> = new Set([
  'KORTIX_TOKEN',
  'KORTIX_LLM_BASE_URL',
  'KORTIX_PROJECT_SECRET_NAMES',
  'BASH_ENV',
  'ENV',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'AICODEWITH_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
])

const BASE_SYSTEM_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TZ',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const

const SECRET_KEY_PATTERNS = [/_API_KEY$/i, /_SECRET(?:_KEY)?$/i, /_AUTH_TOKEN$/i, /^KORTIX_TOKEN/i]

function isForbiddenExtraKey(key: string): boolean {
  if (FORBIDDEN_EXTERNAL_ENV_KEYS.has(key)) return true
  if (key === KORTIX_SUPERVISOR_TOKEN_ENV || key === DEFAULT_MCP_TOKEN_ENV) return false
  return SECRET_KEY_PATTERNS.some((pattern) => pattern.test(key))
}

/** Resolve the isolated per-harness state directory under `<KORTIX_RUNTIME_STATE_DIR>/<harness>`. */
export function resolveIsolatedHarnessStateDir(harnessId: string, baseStateDir?: string): string {
  const root = baseStateDir?.trim() || resolveKortixRuntimeStateDirectory()
  return join(root, harnessId)
}

export interface BuildExternalHarnessEnvInput {
  harnessId: string
  runtimeStateDir?: string
  llmProxyPort: number
  supervisorToken?: string
  traceparent?: string
  mcpTokenEnv?: string
  mcpToken?: string
  baseEnv?: NodeJS.ProcessEnv | Record<string, string | undefined>
  extraAllowlistedEnv?: Record<string, string | undefined>
  /**
   * Route Anthropic SDK traffic to `${proxyOrigin}/claude-code` with the
   * non-secret OAuth placeholder token (omitting `ANTHROPIC_API_KEY`) so
   * `claude-agent/*` subscription models use the gateway's Claude Code passthrough.
   */
  claudeOAuthPassthrough?: boolean
}

/**
 * Build a strictly allowlisted environment for external harness subprocesses.
 * Strips `KORTIX_TOKEN` and all real provider API keys, pointing LLM traffic
 * strictly to the localhost `llm-proxy` with `LLM_PROXY_PLACEHOLDER_KEY`.
 */
export function buildExternalHarnessEnv(input: BuildExternalHarnessEnvInput): Record<string, string> {
  const base = input.baseEnv ?? process.env
  const env: Record<string, string> = {
    PATH: base.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: base.HOME ?? '/home/kortix',
    LANG: base.LANG ?? 'C.UTF-8',
    TERM: base.TERM ?? 'xterm-256color',
  }

  for (const key of BASE_SYSTEM_ALLOWLIST) {
    const value = base[key]
    if (typeof value === 'string' && value.length > 0) {
      env[key] = value
    }
  }

  const isolatedStateDir = resolveIsolatedHarnessStateDir(input.harnessId, input.runtimeStateDir)
  const proxyOrigin = `http://127.0.0.1:${input.llmProxyPort}`

  env.KORTIX_RUNTIME_STATE_DIR = isolatedStateDir
  if (input.claudeOAuthPassthrough) {
    env.ANTHROPIC_BASE_URL = `${proxyOrigin}/claude-code`
    env.CLAUDE_CODE_OAUTH_TOKEN = CLAUDE_GATEWAY_PLACEHOLDER_TOKEN
  } else {
    env.ANTHROPIC_BASE_URL = `${proxyOrigin}/anthropic`
    env.ANTHROPIC_API_KEY = LLM_PROXY_PLACEHOLDER_KEY
  }
  env.OPENAI_BASE_URL = `${proxyOrigin}/v1`
  env.OPENAI_API_KEY = LLM_PROXY_PLACEHOLDER_KEY

  if (input.supervisorToken?.trim()) {
    env[KORTIX_SUPERVISOR_TOKEN_ENV] = input.supervisorToken.trim()
  }
  if (input.traceparent?.trim()) {
    env.TRACEPARENT = input.traceparent.trim()
  }
  const mcpTokenEnv = input.mcpTokenEnv?.trim() || DEFAULT_MCP_TOKEN_ENV
  if (input.mcpToken?.trim()) {
    env[mcpTokenEnv] = input.mcpToken.trim()
  }

  if (input.extraAllowlistedEnv) {
    for (const [key, value] of Object.entries(input.extraAllowlistedEnv)) {
      if (value === undefined || key === mcpTokenEnv) continue
      if (isForbiddenExtraKey(key)) continue
      env[key] = value
    }
  }

  // Final defense in depth: ensure no secret key leaked via any input path.
  for (const forbidden of FORBIDDEN_EXTERNAL_ENV_KEYS) {
    if (forbidden === 'OPENAI_API_KEY') continue
    if (forbidden === 'ANTHROPIC_API_KEY' && !input.claudeOAuthPassthrough) continue
    if (forbidden === 'CLAUDE_CODE_OAUTH_TOKEN' && input.claudeOAuthPassthrough) continue
    delete env[forbidden]
  }

  return env
}
