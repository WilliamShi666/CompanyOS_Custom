import type { HarnessBootContext } from '../harness'
import { admitExternalInitialTurn, runExternalHarnessBoot } from '../shared/external-boot'
import { requireHermesConfig } from './config'
import { createHermesHarnessService, type HermesHarnessService } from './service'

export async function runHermes(context: HarnessBootContext): Promise<void> {
  const cfg = requireHermesConfig(context.cfg)
  await runExternalHarnessBoot<HermesHarnessService>(
    { ...context, cfg },
    {
      harnessId: 'hermes',
      createService: ({ cfg: serviceCfg, projectEnv, mcpBridge, llmProxyPort, bootMark }) =>
        createHermesHarnessService(serviceCfg, projectEnv, {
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
