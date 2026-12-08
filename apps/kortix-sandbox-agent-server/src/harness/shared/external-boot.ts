import { homedir } from 'node:os'
import { join } from 'node:path'
import { HARNESS_REGISTRY, SubagentIsolationSchema, type HarnessId, type SubagentIsolation } from '@kortix/api-contract/harness-registry'
import type { CompiledAgentSet } from '@kortix/api-contract/runtime-relay'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { configureGitCredentialHelper, configureGlobalGitIdentity } from '@/lib/git/git'
import { logger } from '@/lib/log/logger'
import { startEgressShim } from '@/services/egress-shim'
import { startLlmProxy, setLlmProxyHeaderProvider } from '@/services/llm-proxy/llm-proxy'
import { configureRuntimeConvergence, scheduleRuntimeAssetsReconcile } from '@/services/runtime-assets/runtime-assets'
import { configureRuntimeTruth, startRuntimeTruthTicker } from '@/services/runtime-assets/runtime-truth'
import { createProjectEnvStore } from '@/services/sandbox-env/project-env'
import type { Config } from '@/lib/config/config'
import type { SandboxBootState } from '../contract/boot-state'
import type { RuntimePromptInput } from '../contract/turns'
import type { SessionLogPort } from '../contract/session-log'
import type { HarnessBootContext, HarnessService } from '../harness'
import { afterFirstTurn } from './after-first-turn'
import { agentEnvDirIsTmpfs, writeAgentEnvFile } from './agent-env-file'
import { createRuntimeAuditRelay, type AuditRelay } from './audit-relay'
import { relayBootTimelineToApi } from './boot-timeline-relay'
import { pinEgressFamilies } from './egress-pin-relay'
import type { ExternalAskBroker } from './external-asks'
import { parseExternalCompiledConfig, resolveExternalAgentName } from './external-prompt'
import {
  HarnessMcpBridge,
  WORKSPACE_CORE_TOOLS,
  isExternalToolAllowed,
  resolveExternalAllowedTools,
  resolveExternalToolFilter,
} from './mcp-bridge'
import { runSandboxOnBoot } from './on-boot'
import { scheduleRuntimeProjectionPush } from './projection-relay'
import { parseRuntimePromptBody } from './prompt-body'
import { KORTIX_TURN_ID_HEADER, resolveTurnTraceHeaders } from './request-trace'
import { reconcileSessionLog, type SessionLogBoot } from './session-log-boot'
import { JOURNAL_MID_TURN_MS, startSessionLogJournal } from './session-log-journal'
import { reapStaleSupervisorGroups } from './supervisor'
import { claimInitialTurn, relayQuestion, relayRuntimeSession, relayTurnAccepted } from './turn-relay'
import { createExternalWorkflowController } from './workflow'
import { parseWorkspaceSetup, runWorkspaceSetup } from './workspace-setup'

export interface ExternalBootState extends SandboxBootState {
  initialRuntimeSessionRequired?: boolean
  initialRuntimeSessionId?: string | null
  initialRuntimeSessionError?: string | null
  runtimeStartError?: string | null
  auditRelayError?: string | null
}

export interface ExternalBootAdapterHooks<S extends HarnessService> {
  harnessId: string
  createService: (deps: {
    cfg: Config
    projectEnv: ReturnType<typeof createProjectEnvStore>
    mcpBridge: HarnessMcpBridge
    llmProxyPort: number
    bootMark: (label: string) => void
    onFirstTurnEnded: () => void
  }) => S
  sessionLogPort: (service: S) => SessionLogPort
  rootSessionId: (service: S) => string
  admitInitialTurn: (
    service: S,
    claim: { messageId: string; prompt: string; context?: string; body?: unknown },
  ) => Promise<void> | void
  isBusy: (service: S) => boolean
  auditRelay?: (relay: AuditRelay | null) => void
  asks?: (service: S) => ExternalAskBroker | null
  selectedModel?: (service: S) => string | undefined
  activeAgentName?: (service: S) => string | undefined
}

export interface ExternalBridgeBootConfig {
  subagentIsolation?: SubagentIsolation
  parentModel?: string
  compiledConfig: Partial<CompiledAgentSet> | null
}

/** Parse harness options, parent model, and compiled agent config from env for `HarnessMcpBridge`. */
export function resolveExternalBridgeBootConfig(
  harnessId: string,
  env: NodeJS.ProcessEnv = process.env,
): ExternalBridgeBootConfig {
  let subagentIsolation: SubagentIsolation | undefined
  const rawOptions = env.KORTIX_HARNESS_OPTIONS?.trim()
  if (rawOptions) {
    try {
      const parsed = JSON.parse(rawOptions) as Record<string, unknown> | null
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const schema = HARNESS_REGISTRY[harnessId as HarnessId]?.optionsSchema
        const checked = schema?.safeParse(parsed)
        const candidate = checked?.success ? checked.data.subagent_isolation : parsed.subagent_isolation
        const isolation = SubagentIsolationSchema.safeParse(candidate)
        if (isolation.success) subagentIsolation = isolation.data
      }
    } catch {}
  }

  const parentModel = env.KORTIX_MODEL?.trim() || undefined
  const compiledConfig = parseExternalCompiledConfig(env)

  return {
    ...(subagentIsolation ? { subagentIsolation } : {}),
    ...(parentModel ? { parentModel } : {}),
    compiledConfig,
  }
}

/**
 * Route an external harness's claimed initial boot turn through `service.turns.prompt`
 * so `admitWithGuards`, `workflows.turnStarted`, and post-turn guard loops all run.
 * Throws when `service.turns.prompt` returns an error status (`>= 400`).
 */
export async function admitExternalInitialTurn(
  service: Pick<HarnessService, 'turns'> & { runtime: () => { rootId: string } | null },
  claim: { messageId: string; prompt: string; context?: string; body?: unknown },
): Promise<void> {
  const rt = service.runtime()
  if (!rt) throw new Error('runtime is not started')
  let input: RuntimePromptInput
  if (claim.body !== undefined) {
    const parsed = parseRuntimePromptBody(claim.body)
    if (typeof parsed === 'string') throw new Error(`initial turn body refused: ${parsed}`)
    input = { ...parsed, messageId: claim.messageId }
  } else {
    input = {
      parts: [{ type: 'text', text: claim.prompt }],
      messageId: claim.messageId,
      ...(claim.context ? { system: claim.context } : {}),
    }
  }
  const res = await service.turns.prompt(rt.rootId, input)
  if (res.status >= 400) {
    const msg =
      res.body &&
      typeof res.body === 'object' &&
      'error' in res.body &&
      typeof (res.body as { error?: unknown }).error === 'string'
        ? (res.body as { error: string }).error
        : `initial turn admission failed (${res.status})`
    throw new Error(msg)
  }
}

const BOOT_RETRY_DELAYS_MS = [2_000, 10_000] as const
const FIRST_ASSETS_PASS_MAX_DELAY_MS = 15_000

async function startWithRetries(service: HarnessService, bootState: ExternalBootState, harnessId: string): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await service.lifecycle.start()
      bootState.runtimeStartError = null
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const delay = BOOT_RETRY_DELAYS_MS[attempt]
      if (delay === undefined) {
        bootState.runtimeStartError = message
        logger.error(`[boot:${harnessId}] runtime failed to start`, { err: message, attempts: attempt + 1 })
        return false
      }
      logger.warn(`[boot:${harnessId}] runtime start failed; retrying`, { err: message, attempt: attempt + 1, retryInMs: delay })
      await Bun.sleep(delay)
    }
  }
}

/**
 * Shared boot lifecycle for all external harness adapters (`claude-code`, `codex`, ...):
 * reaps stale process groups, starts egress shim & llm-proxy, binds `HarnessMcpBridge`,
 * reconciles `kortix.session/2`, starts the runtime, admits the initial turn, and
 * emits boot telemetry + runtime projection.
 */
export async function runExternalHarnessBoot<S extends HarnessService>(
  context: HarnessBootContext,
  hooks: ExternalBootAdapterHooks<S>,
): Promise<void> {
  const { cfg, bootMark, serve } = context
  const bootState = context.bootState as ExternalBootState
  const harnessId = hooks.harnessId
  const sessionId = (process.env.KORTIX_SESSION_ID ?? '').trim() || 'session-local'
  const hasControlPlaneSession = Boolean((process.env.KORTIX_SESSION_ID ?? '').trim())
  const bootstrapSession = (process.env.KORTIX_BOOTSTRAP_RUNTIME_SESSION ?? '').trim() === '1'
  const home = homedir()

  await reapStaleSupervisorGroups().catch((err) => {
    logger.warn(`[boot:${harnessId}] failed reaping stale supervisor groups`, { err: (err as Error).message })
  })

  const gitReady = (async () => {
    await configureGlobalGitIdentity(cfg, home).catch((err) => {
      logger.warn(`[boot:${harnessId}] git identity setup failed`, { err: (err as Error).message })
    })
    await configureGitCredentialHelper(cfg, home).catch((err) => {
      logger.warn(`[boot:${harnessId}] git credential helper failed`, { err: (err as Error).message })
    })
    bootMark('git-identity')
  })()

  const assetsGate = afterFirstTurn(() => scheduleRuntimeAssetsReconcile(), FIRST_ASSETS_PASS_MAX_DELAY_MS)
  const projectEnv = createProjectEnvStore()
  if (!agentEnvDirIsTmpfs()) {
    logger.error('[boot] /dev/shm is not tmpfs — agent secret file would persist to disk')
  }
  await startEgressShim()
  if (!writeAgentEnvFile(projectEnv, { includeKortixToken: false })) {
    logger.error('[boot] failed writing agent env file')
  }

  let auditRelay: AuditRelay | null = null
  try {
    auditRelay = createRuntimeAuditRelay(
      harnessId,
      process.env.KORTIX_AUDIT_SPOOL_PATH?.trim() || join(resolveKortixRuntimeStateDirectory(), 'runtime-audit-spool.json'),
    )
  } catch (err) {
    bootState.auditRelayError = err instanceof Error ? err.message : String(err)
    logger.error(`[boot:${harnessId}] audit relay failed to start`, { err: bootState.auditRelayError })
  }
  hooks.auditRelay?.(auditRelay)

  const flushAudit = () => {
    void auditRelay?.stop().catch((err) => logger.warn(`[boot:${harnessId}] audit shutdown flush failed`, { err: (err as Error).message }))
  }
  process.once('SIGTERM', flushAudit)
  process.once('SIGINT', flushAudit)

  let llmPort = Number(process.env.KORTIX_LLM_PROXY_PORT) || 4319
  const hasGateway = Boolean(process.env.KORTIX_LLM_BASE_URL && process.env.KORTIX_TOKEN)
  if (hasGateway && !process.env.KORTIX_LLM_PROXY_URL && process.env.KORTIX_LLM_PROXY_DISABLE !== '1') {
    setLlmProxyHeaderProvider((req) => resolveTurnTraceHeaders(req?.headers.get(KORTIX_TURN_ID_HEADER)))
    const llmUrl = startLlmProxy(llmPort, process.env.KORTIX_LLM_BASE_URL, process.env.KORTIX_TOKEN)
    if (llmUrl) {
      process.env.KORTIX_LLM_PROXY_URL = llmUrl
      const parsedPort = Number(new URL(llmUrl).port)
      if (Number.isInteger(parsedPort) && parsedPort > 0) llmPort = parsedPort
      bootMark('llm-proxy-started')
    }
  } else if (process.env.KORTIX_LLM_PROXY_URL) {
    try {
      const parsedPort = Number(new URL(process.env.KORTIX_LLM_PROXY_URL).port)
      if (Number.isInteger(parsedPort) && parsedPort > 0) llmPort = parsedPort
    } catch {}
  }

  const stateDir = join(resolveKortixRuntimeStateDirectory(), harnessId)
  const directory = cfg.projectTarget || cfg.workspace || '/workspace'
  const bridgeConfig = resolveExternalBridgeBootConfig(harnessId, process.env)
  let service: S | null = null
  const isCoordinator = process.env.KORTIX_META_AGENT === '1'
  const initialAgentName = resolveExternalAgentName(bridgeConfig.compiledConfig, process.env)
  const liveRuntimeOf = (svc: S | null) =>
    (svc as { runtime?: () => { asks?: ExternalAskBroker; selectedModel?: () => string | null } | null } | null)?.runtime?.() ?? null
  const getAgentName = (): string => {
    const active = service ? hooks.activeAgentName?.(service)?.trim() : undefined
    return active || mcpBridge.agentName
  }
  const getParentModel = () => {
    if (service) {
      const fromHook = hooks.selectedModel?.(service)?.trim()
      if (fromHook) return fromHook
      const fromRt = liveRuntimeOf(service)?.selectedModel?.()?.trim()
      if (fromRt) return fromRt
    }
    return process.env.KORTIX_MODEL?.trim() || bridgeConfig.parentModel
  }
  const currentCompiledConfig = () =>
    parseExternalCompiledConfig(process.env) ?? mcpBridge.currentCompiledConfig ?? bridgeConfig.compiledConfig
  const getAllowedTools = () => {
    const resolved = resolveExternalAllowedTools(currentCompiledConfig(), getAgentName(), process.env)
    return resolved ? [...resolved] : undefined
  }
  const getToolNames = (): string[] => {
    const filter = resolveExternalToolFilter(currentCompiledConfig(), getAgentName(), process.env)
    const workspaceTools = WORKSPACE_CORE_TOOLS.filter((name) => isExternalToolAllowed(name, filter))
    return [...new Set([...workspaceTools, ...mcpBridge.listTools().map((t) => t.name)])]
  }
  const workflows = hasControlPlaneSession
    ? createExternalWorkflowController({
        sessionId,
        directory,
        stateDir: join(stateDir, 'workflows'),
        env: process.env,
        getCompiledConfig: () => parseExternalCompiledConfig(process.env),
        getAgentName,
        getAllowedTools,
        getToolNames,
        cloudTeam: {
          currentHarness: harnessId as HarnessId,
          coordinator: isCoordinator,
          anyProjectAgent: isCoordinator,
          getAgentName,
          getParentModel,
          getAllowedTools,
          ...(bridgeConfig.subagentIsolation ? { subagentIsolation: bridgeConfig.subagentIsolation } : {}),
          ...(bridgeConfig.parentModel ? { parentModel: bridgeConfig.parentModel } : {}),
        },
        onUpdate: () => scheduleRuntimeProjectionPush('workflow-update'),
      })
    : null
  const mcpBridge = new HarnessMcpBridge({
    sessionId,
    agentName: initialAgentName,
    directory,
    stateDir,
    port: Number(process.env.KORTIX_MCP_BRIDGE_PORT) || 0,
    compiledConfig: bridgeConfig.compiledConfig,
    ...(workflows ? { workflows } : {}),
    cloudTeam: hasControlPlaneSession
      ? {
          currentHarness: harnessId as HarnessId,
          coordinator: isCoordinator,
          anyProjectAgent: isCoordinator,
          getAgentName,
          getParentModel,
          getAllowedTools,
          ...(bridgeConfig.subagentIsolation ? { subagentIsolation: bridgeConfig.subagentIsolation } : {}),
          ...(bridgeConfig.parentModel ? { parentModel: bridgeConfig.parentModel } : {}),
        }
      : false,
  })
  await mcpBridge.start()
  bootMark('mcp-bridge-started')

  const createdService = hooks.createService({
    cfg,
    projectEnv,
    mcpBridge,
    llmProxyPort: llmPort,
    bootMark,
    onFirstTurnEnded: () => assetsGate.turnEnded(),
  })
  service = createdService

  const attachAsks = async () => {
    if (mcpBridge.hasAsks) return
    const resolvedAsks =
      hooks.asks?.(createdService) ??
      (createdService as { asks?: ExternalAskBroker | null }).asks ??
      liveRuntimeOf(createdService)?.asks ??
      null
    if (!resolvedAsks) return
    await mcpBridge.reconfigure({
      asks: resolvedAsks,
      relayQuestion,
      onAskStateChanged: () => scheduleRuntimeProjectionPush('ask-question'),
    })
  }
  await attachAsks()

  const { shutdown } = serve(createdService, projectEnv)
  configureRuntimeConvergence({
    assets: createdService.assets,
    turnInFlight: async () => hooks.isBusy(createdService),
    exit: (code) => shutdown({ reason: 'agent-swap', exitCode: code }),
  })
  bootMark('proxy-up')

  const claimPromise =
    bootstrapSession && hasControlPlaneSession
      ? claimInitialTurn()
          .then((claim) => {
            if (!bootState.timeline.some((m) => m.label === 'initial-turn-claimed')) bootMark('initial-turn-claimed')
            return claim
          })
          .catch((err) => {
            logger.warn(`[boot:${harnessId}] initial-turn claim failed`, { err: (err as Error).message })
            return null
          })
      : Promise.resolve(null)

  await gitReady
  if (!(await startWithRetries(createdService, bootState, harnessId))) {
    await mcpBridge.stop().catch(() => {})
    return
  }
  await attachAsks()

  // Run after `startWithRetries`: external services gate `service.runtime()` on `started = true`.
  const logBoot: SessionLogBoot | null | Error = hasControlPlaneSession
    ? await reconcileSessionLog(hooks.sessionLogPort(createdService)).catch((err: unknown) =>
        err instanceof Error ? err : new Error(String(err)),
      )
    : null
  if (logBoot instanceof Error) {
    bootState.initialRuntimeSessionError = `session log restore failed: ${logBoot.message}`
    logger.error(`[boot:${harnessId}] session log restore failed`, { err: bootState.initialRuntimeSessionError })
    await createdService.lifecycle.stop().catch(() => {})
    await mcpBridge.stop().catch(() => {})
    return
  }

  configureRuntimeTruth({
    reconcileAssets: assetsGate.request,
    readConfigRelease: () => ({
      release_id: null,
      desired_release_id: null,
      source: 'image-default',
      mode: null,
      proven: true,
      fallback_reason: null,
      failed_release_id: null,
    }),
    reconcileConfigRelease: async () => {},
  })
  startRuntimeTruthTicker()
  assetsGate.start()

  runSandboxOnBoot(cfg, undefined, cfg.projectTarget)
  const workspaceSetup = parseWorkspaceSetup(process.env.KORTIX_WORKSPACE_SETUP)
  if (workspaceSetup) {
    void runWorkspaceSetup(workspaceSetup, {
      workspace: cfg.projectTarget || cfg.workspace,
      repoUrl: cfg.repoUrl,
      branch: cfg.branchName,
      baseRef: cfg.defaultBranch,
    })
  }

  const rootId = hooks.rootSessionId(createdService)
  if (!hasControlPlaneSession) {
    logger.info(`[boot:${harnessId}] idle without control plane`, { timeline: bootState.timeline })
    return
  }

  if (logBoot && startSessionLogJournal(hooks.sessionLogPort(createdService), { ...logBoot, midTurnMs: JOURNAL_MID_TURN_MS })) {
    logger.info('[session-log] journal started', { harness: harnessId, generation: logBoot.generation })
  }

  void relayRuntimeSession(rootId)
  const claim = await claimPromise
  if (claim && (claim.prompt || claim.body !== undefined)) {
    try {
      await hooks.admitInitialTurn(createdService, {
        messageId: claim.messageId,
        prompt: claim.prompt,
        ...(claim.context ? { context: claim.context } : {}),
        ...(claim.body !== undefined ? { body: claim.body } : {}),
      })
      bootMark('initial-prompt-delivered')
      bootState.initialRuntimeSessionId = rootId
      void relayTurnAccepted(rootId, claim.messageId, claim.turnToken)
        .then(() => bootMark('initial-turn-accepted'))
        .catch((err) => logger.warn(`[boot:${harnessId}] initial turn acceptance relay failed`, { err: (err as Error).message }))
    } catch (err) {
      bootState.initialRuntimeSessionError = err instanceof Error ? err.message : String(err)
      logger.error(`[boot:${harnessId}] initial prompt admission failed`, { err: bootState.initialRuntimeSessionError })
      return
    }
  } else {
    bootState.initialRuntimeSessionId = rootId
  }

  bootMark('runtime-ready')
  logger.info(`[boot:${harnessId}] ready`, { rootId, timeline: bootState.timeline })
  pinEgressFamilies()
  relayBootTimelineToApi(bootState.timeline)
  scheduleRuntimeProjectionPush('boot')
  assetsGate.request()
}
