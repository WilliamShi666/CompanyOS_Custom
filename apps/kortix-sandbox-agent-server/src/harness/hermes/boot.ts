import type { HarnessBootContext } from '../harness'
import { runExternalHarnessBoot } from '../shared/external-boot'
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
      admitInitialTurn: async (service, claim) => {
        const promptText = claim.context ? `${claim.prompt}\n\n${claim.context}` : claim.prompt
        await service.runtime()!.admit({
          messageId: claim.messageId,
          parts: [{ type: 'text', text: promptText }],
        })
      },
      isBusy: (service) => service.runtime()?.busy() ?? false,
      asks: (service) => service.asks,
      selectedModel: (service) => service.runtime()?.selectedModel() ?? undefined,
      activeAgentName: (service) => service.runtime()?.activeAgentName() ?? undefined,
    },
  )
}
