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
import { HERMES_ADAPTER_VERSION, loadHermesEnvironment, requireHermesConfig, type HermesConfig } from './config'
import { HermesRuntime, type HermesRuntimeHooks } from './runtime'

export interface HermesHarnessService extends HarnessService {
  readonly id: 'hermes'
  readonly runtime: () => HermesRuntime | null
  readonly asks: ExternalAskBroker
}

export function createHermesHarnessService(
  cfg: Config & Partial<HermesConfig>,
  _projectEnv?: ProjectEnvStore,
  options: HarnessStartupOptions & {
    sessionId?: string
    llmProxyPort?: number
    mcpBridge?: HarnessMcpBridge
    supervisor?: HarnessSupervisor
    hooks?: HermesRuntimeHooks
    env?: NodeJS.ProcessEnv
  } = {},
): HermesHarnessService {
  const env = options.env ?? process.env
  const sessionId = (options.sessionId ?? env.KORTIX_SESSION_ID ?? '').trim() || 'session-local'
  const runtime = new HermesRuntime({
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
    id: 'hermes',
    runtime: live,
    asks: runtime.asks,
    environment: { home: homedir() },
    lifecycle: {
      async start() {
        await runtime.start()
        started = true
        options.onStartupMark?.('hermes-ready')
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
    proxy: createExternalProxyService(live, 'hermes'),
    control: createExternalControlService(live),
    diagnostics: createExternalDiagnosticsService(live, () => runtime.lastStartError, 'hermes', HERMES_ADAPTER_VERSION),
    queries: createExternalQueryService(live, 'hermes', HERMES_ADAPTER_VERSION),
    turns: createExternalTurnService(live),
    background: { start: (currentCfg) => createExternalBackgroundMonitor(live, currentCfg) },
    assets: createExternalAssetsService('hermes', HERMES_ADAPTER_VERSION),
  }
}

/** Full-featured Hermes (`hermes acp`) adapter definition (`id: 'hermes'`). */
export const hermesDefinition: HarnessDefinition = {
  id: 'hermes',
  assets: createExternalAssetsService('hermes', HERMES_ADAPTER_VERSION),
  environment: {
    isInternalVariable: (name) =>
      name === 'HERMES_HOME' ||
      name === 'HERMES_PROFILE' ||
      name.startsWith('HERMES_') ||
      name === 'KORTIX_HERMES_PATH',
    protectedPathSegments: ['/hermes/'],
  },
  resolveSkillDirectories: async (cfg) =>
    resolveExternalSkillDirectories(
      parseExternalCompiledConfig(process.env),
      cfg.projectTarget || cfg.workspace || '/workspace',
    ),
  loadConfig: (env) => loadHermesEnvironment(env),
  createBootState: (): ExternalBootState => ({
    timeline: [],
    initialRuntimeSessionRequired: (process.env.KORTIX_BOOTSTRAP_RUNTIME_SESSION ?? '').trim() === '1',
    initialRuntimeSessionId: null,
    initialRuntimeSessionError: null,
  }),
  bootDetails: (cfg) => {
    const h = requireHermesConfig(cfg)
    return {
      harness: 'hermes',
      hermesHome: h.hermesHome,
      hermesExecutablePath: h.hermesExecutablePath,
      options: h.hermesHarnessOptions,
    }
  },
  createService: (cfg, projectEnv, options) => createHermesHarnessService(requireHermesConfig(cfg), projectEnv, options),
  run: async (context) => (await import('./boot')).runHermes(context),
}
