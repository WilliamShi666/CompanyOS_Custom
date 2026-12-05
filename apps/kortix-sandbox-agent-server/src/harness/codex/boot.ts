import type { HarnessBootContext } from '../harness'
import { admitExternalInitialTurn, runExternalHarnessBoot } from '../shared/external-boot'
import { requireCodexConfig } from './config'
import { createCodexHarnessService, type CodexHarnessService } from './service'

export async function runCodex(context: HarnessBootContext): Promise<void> {
  const cfg = requireCodexConfig(context.cfg)
  await runExternalHarnessBoot<CodexHarnessService>(
    { ...context, cfg },
    {
      harnessId: 'codex',
      createService: ({ cfg: serviceCfg, projectEnv, mcpBridge, llmProxyPort, bootMark }) =>
        createCodexHarnessService(serviceCfg, projectEnv, {
          mcpBridge,
          llmProxyPort,
          onStartupMark: bootMark,
        }),
      sessionLogPort: (service) => service.runtime()!.sessionLog,
      rootSessionId: (service) => service.runtime()!.rootId,
      admitInitialTurn: (service, claim) => admitExternalInitialTurn(service, claim),
      isBusy: (service) => service.runtime()?.busy() ?? false,
      asks: (service) => service.asks,
      selectedModel: (service) => service.runtime()?.selectedModel() ?? undefined,
      activeAgentName: (service) => service.runtime()?.activeAgentName() ?? undefined,
    },
  )
}
