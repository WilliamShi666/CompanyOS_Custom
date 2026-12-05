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
import type { HarnessSupervisor } from '../shared/supervisor'
import { CODEX_ADAPTER_VERSION, loadCodexEnvironment, requireCodexConfig, type CodexConfig } from './config'
import { CodexRuntime, type CodexRuntimeHooks } from './runtime'

export interface CodexHarnessService extends HarnessService {
  readonly id: 'codex'
  readonly runtime: () => CodexRuntime | null
  readonly asks: ExternalAskBroker
}

export function createCodexHarnessService(
  cfg: Config & Partial<CodexConfig>,
  _projectEnv?: ProjectEnvStore,
  options: HarnessStartupOptions & {
    sessionId?: string
    llmProxyPort?: number
    mcpBridge?: HarnessMcpBridge
    supervisor?: HarnessSupervisor
    hooks?: CodexRuntimeHooks
    env?: NodeJS.ProcessEnv
  } = {},
): CodexHarnessService {
  const env = options.env ?? process.env
  const sessionId = (options.sessionId ?? env.KORTIX_SESSION_ID ?? '').trim() || 'session-local'
  const runtime = new CodexRuntime({
    cfg,
    sessionId,
    llmProxyPort: options.llmProxyPort,
    mcpBridge: options.mcpBridge,
    supervisor: options.supervisor,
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
    id: 'codex',
    runtime: live,
    asks: runtime.asks,
    environment: { home: homedir() },
    lifecycle: {
      async start() {
        await runtime.start()
        started = true
        options.onStartupMark?.('codex-ready')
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
    proxy: createExternalProxyService(live, 'codex'),
    control: createExternalControlService(live),
    diagnostics: createExternalDiagnosticsService(live, () => runtime.lastStartError, 'codex', CODEX_ADAPTER_VERSION),
    queries: createExternalQueryService(live, 'codex', CODEX_ADAPTER_VERSION),
    turns: createExternalTurnService(live),
    background: { start: (currentCfg) => createExternalBackgroundMonitor(live, currentCfg) },
    assets: createExternalAssetsService('codex', CODEX_ADAPTER_VERSION),
  }
}

/** Full-featured Codex adapter definition (`id: 'codex'`). */
export const codexDefinition: HarnessDefinition = {
  id: 'codex',
  assets: createExternalAssetsService('codex', CODEX_ADAPTER_VERSION),
  environment: {
    isInternalVariable: (name) => name === 'CODEX_HOME' || name.startsWith('CODEX_') || name === 'KORTIX_CODEX_PATH',
    protectedPathSegments: ['/codex/'],
  },
  resolveSkillDirectories: async (cfg) =>
    resolveExternalSkillDirectories(
      parseExternalCompiledConfig(process.env),
      cfg.projectTarget || cfg.workspace || '/workspace',
    ),
  loadConfig: (env) => loadCodexEnvironment(env),
  createBootState: (): ExternalBootState => ({
    timeline: [],
    initialRuntimeSessionRequired: (process.env.KORTIX_BOOTSTRAP_RUNTIME_SESSION ?? '').trim() === '1',
    initialRuntimeSessionId: null,
    initialRuntimeSessionError: null,
  }),
  bootDetails: (cfg) => {
    const cx = requireCodexConfig(cfg)
    return {
      harness: 'codex',
      codexHome: cx.codexHome,
      codexExecutablePath: cx.codexExecutablePath,
      options: cx.codexHarnessOptions,
    }
  },
  createService: (cfg, projectEnv, options) => createCodexHarnessService(requireCodexConfig(cfg), projectEnv, options),
  run: async (context) => (await import('./boot')).runCodex(context),
}
