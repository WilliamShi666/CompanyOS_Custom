import { join } from 'node:path'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { LLM_PROXY_PLACEHOLDER_KEY } from '@/services/llm-proxy/llm-proxy'
import { KORTIX_SUPERVISOR_TOKEN_ENV } from './supervisor'

export const DEFAULT_MCP_TOKEN_ENV = 'KORTIX_MCP_TOKEN'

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
  env.ANTHROPIC_BASE_URL = `${proxyOrigin}/anthropic`
  env.ANTHROPIC_API_KEY = LLM_PROXY_PLACEHOLDER_KEY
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
    if (forbidden === 'ANTHROPIC_API_KEY' || forbidden === 'OPENAI_API_KEY') continue
    delete env[forbidden]
  }

  return env
}
