import { homedir } from 'node:os'
import type { Config } from '@/lib/config/config'
import type { ProjectEnvStore } from '@/services/sandbox-env/project-env'
import type { HarnessDefinition, HarnessService, HarnessStartupOptions } from '../harness'
import type { ExternalAskBroker } from '../shared/external-asks'
import type { ExternalBootState } from '../shared/external-boot'
import { parseExternalCompiledConfig } from '../shared/external-prompt'
import { resolveExternalSkillDirectories } from '../shared/external-skills'
import {
  createExternalAssetsService,
  createExternalBackgroundMonitor,
  createExternalControlService,
  createExternalDiagnosticsService,
  createExternalProxyService,
  createExternalQueryService,
  createExternalTurnService,
} from '../shared/external-service'
import type { HarnessMcpBridge } from '../shared/mcp-bridge'
import { registerRuntimeStateReader } from '../shared/projection-relay'
import { stopSessionLogJournal } from '../shared/session-log-journal'
import {
  CLAUDE_CODE_ADAPTER_VERSION,
  loadClaudeCodeEnvironment,
  requireClaudeCodeConfig,
  type ClaudeCodeConfig,
} from './config'
import { ClaudeCodeRuntime, type ClaudeCodeRuntimeHooks } from './runtime'

export interface ClaudeCodeHarnessService extends HarnessService {
  readonly id: 'claude-code'
  readonly runtime: () => ClaudeCodeRuntime | null
  readonly asks: ExternalAskBroker
}

export function createClaudeCodeHarnessService(
  cfg: Config & Partial<ClaudeCodeConfig>,
  _projectEnv?: ProjectEnvStore,
  options: HarnessStartupOptions & {
    sessionId?: string
    llmProxyPort?: number
    mcpBridge?: HarnessMcpBridge
    hooks?: ClaudeCodeRuntimeHooks
    env?: NodeJS.ProcessEnv
  } = {},
): ClaudeCodeHarnessService {
  const env = options.env ?? process.env
  const sessionId = (options.sessionId ?? env.KORTIX_SESSION_ID ?? '').trim() || 'session-local'
  const runtime = new ClaudeCodeRuntime({
    cfg,
    sessionId,
    llmProxyPort: options.llmProxyPort,
    mcpBridge: options.mcpBridge,
    hooks: options.hooks,
    env,
  })
  let started = false
  const live = () => (started ? runtime : null)

  registerRuntimeStateReader(async () => {
    const rt = live()
    if (!rt) return null
    const doc = rt.stateDoc()
    return { doc, etag: rt.stateEtag(doc) }
  })

  return {
    id: 'claude-code',
    runtime: live,
    asks: runtime.asks,
    environment: { home: homedir() },
    lifecycle: {
      async start() {
        await runtime.start()
        started = true
        options.onStartupMark?.('claude-code-ready')
      },
      async stop() {
        await stopSessionLogJournal()
        started = false
        await runtime.stop()
      },
      async restart() {
        await runtime.restart()
        started = true
      },
      getState: () => runtime.getState(),
    },
    proxy: createExternalProxyService(live, 'claude-code'),
    control: createExternalControlService(live),
    diagnostics: createExternalDiagnosticsService(live, () => runtime.lastStartError, 'claude-code', CLAUDE_CODE_ADAPTER_VERSION),
    queries: createExternalQueryService(live, 'claude-code', CLAUDE_CODE_ADAPTER_VERSION),
    turns: createExternalTurnService(live),
    background: { start: (currentCfg) => createExternalBackgroundMonitor(live, currentCfg) },
    assets: createExternalAssetsService('claude-code', CLAUDE_CODE_ADAPTER_VERSION),
  }
}

/** Full-featured native Claude Code adapter definition (`id: 'claude-code'`). */
export const claudeCodeDefinition: HarnessDefinition = {
  id: 'claude-code',
  assets: createExternalAssetsService('claude-code', CLAUDE_CODE_ADAPTER_VERSION),
  environment: {
    isInternalVariable: (name) =>
      name === 'CLAUDE_CONFIG_DIR' ||
      name.startsWith('CLAUDE_CODE_') ||
      name === 'KORTIX_CLAUDE_PATH',
    protectedPathSegments: ['/claude-code/'],
  },
  resolveSkillDirectories: async (cfg) =>
    resolveExternalSkillDirectories(
      parseExternalCompiledConfig(process.env),
      cfg.projectTarget || cfg.workspace || '/workspace',
    ),
  loadConfig: (env) => loadClaudeCodeEnvironment(env),
  createBootState: (): ExternalBootState => ({
    timeline: [],
    initialRuntimeSessionRequired: (process.env.KORTIX_BOOTSTRAP_RUNTIME_SESSION ?? '').trim() === '1',
    initialRuntimeSessionId: null,
    initialRuntimeSessionError: null,
  }),
  bootDetails: (cfg) => {
    const cc = requireClaudeCodeConfig(cfg)
    return {
      harness: 'claude-code',
      claudeConfigDir: cc.claudeConfigDir,
      claudeExecutablePath: cc.claudeExecutablePath,
      options: cc.claudeHarnessOptions,
    }
  },
  createService: (cfg, projectEnv, options) => createClaudeCodeHarnessService(requireClaudeCodeConfig(cfg), projectEnv, options),
  run: async (context) => (await import('./boot')).runClaudeCode(context),
}
