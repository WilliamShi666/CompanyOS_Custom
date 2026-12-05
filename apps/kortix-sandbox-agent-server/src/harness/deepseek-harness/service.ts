import { homedir } from 'node:os'
import type { Config } from '@/lib/config/config'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import type { ProjectEnvStore } from '@/services/sandbox-env/project-env'
import type { HarnessDefinition, HarnessService, HarnessStartupOptions } from '../harness'
import type { ExternalAskBroker } from '../shared/external-asks'
import { createExternalBlobStore } from '../shared/external-blob-store'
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
import {
  DEEPSEEK_HARNESS_ADAPTER_VERSION,
  loadDeepSeekHarnessEnvironment,
  requireDeepSeekHarnessConfig,
  type DeepSeekHarnessConfig,
} from './config'
import { DeepSeekHarnessRuntime, type DeepSeekRuntimeHooks } from './runtime'

export interface DeepSeekHarnessService extends HarnessService {
  readonly id: 'deepseek-harness'
  readonly runtime: () => DeepSeekHarnessRuntime | null
  readonly asks: ExternalAskBroker
}

export function createDeepSeekHarnessService(
  cfg: Config & Partial<DeepSeekHarnessConfig>,
  _projectEnv?: ProjectEnvStore,
  options: HarnessStartupOptions & {
    sessionId?: string
    llmProxyPort?: number
    mcpBridge?: HarnessMcpBridge
    supervisor?: HarnessSupervisor
    hooks?: DeepSeekRuntimeHooks
    env?: NodeJS.ProcessEnv
  } = {},
): DeepSeekHarnessService {
  const env = options.env ?? process.env
  const sessionId = (options.sessionId ?? env.KORTIX_SESSION_ID ?? '').trim() || 'session-local'
  const blobStore = createExternalBlobStore({
    runtimeStateDir: resolveKortixRuntimeStateDirectory(env),
    uploadRemote: options.hooks?.uploadRemoteBlob,
  })
  const runtime = new DeepSeekHarnessRuntime({
    cfg,
    sessionId,
    llmProxyPort: options.llmProxyPort,
    mcpBridge: options.mcpBridge,
    supervisor: options.supervisor,
    blobStore,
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
    id: 'deepseek-harness',
    runtime: live,
    asks: runtime.asks,
    environment: { home: homedir() },
    lifecycle: {
      async start() {
        await runtime.start()
        started = true
        options.onStartupMark?.('deepseek-harness-ready')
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
    proxy: createExternalProxyService(live, 'deepseek-harness'),
    control: createExternalControlService(live),
    diagnostics: createExternalDiagnosticsService(
      live,
      () => runtime.lastStartError,
      'deepseek-harness',
      DEEPSEEK_HARNESS_ADAPTER_VERSION,
    ),
    queries: createExternalQueryService(live, 'deepseek-harness', DEEPSEEK_HARNESS_ADAPTER_VERSION),
    turns: createExternalTurnService(live, { blobStore }),
    background: { start: (currentCfg) => createExternalBackgroundMonitor(live, currentCfg) },
    assets: createExternalAssetsService('deepseek-harness', DEEPSEEK_HARNESS_ADAPTER_VERSION),
  }
}

/** Full-featured DeepSeek Harness adapter definition (`id: 'deepseek-harness'`). */
export const deepseekHarnessDefinition: HarnessDefinition = {
  id: 'deepseek-harness',
  assets: createExternalAssetsService('deepseek-harness', DEEPSEEK_HARNESS_ADAPTER_VERSION),
  environment: {
    isInternalVariable: (name) =>
      name === 'DSH_HOME' ||
      name === 'DSH_STATE_DIR' ||
      name === 'DSH_CONFIG_PATH' ||
      name.startsWith('DSH_') ||
      name === 'KORTIX_DSH_PATH',
    protectedPathSegments: ['/deepseek-harness/'],
  },
  resolveSkillDirectories: async (cfg) =>
    resolveExternalSkillDirectories(
      parseExternalCompiledConfig(process.env),
      cfg.projectTarget || cfg.workspace || '/workspace',
    ),
  loadConfig: (env) => loadDeepSeekHarnessEnvironment(env),
  createBootState: (): ExternalBootState => ({
    timeline: [],
    initialRuntimeSessionRequired: (process.env.KORTIX_BOOTSTRAP_RUNTIME_SESSION ?? '').trim() === '1',
    initialRuntimeSessionId: null,
    initialRuntimeSessionError: null,
  }),
  bootDetails: (cfg) => {
    const dsh = requireDeepSeekHarnessConfig(cfg)
    return {
      harness: 'deepseek-harness',
      dshStateDir: dsh.dshStateDir,
      dshConfigPath: dsh.dshConfigPath,
      dshExecutablePath: dsh.dshExecutablePath,
      options: dsh.dshHarnessOptions,
    }
  },
  createService: (cfg, projectEnv, options) =>
    createDeepSeekHarnessService(requireDeepSeekHarnessConfig(cfg), projectEnv, options),
  run: async (context) => (await import('./boot')).runDeepSeekHarness(context),
}
