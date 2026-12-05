import type { HarnessBootContext } from '../harness'
import { runExternalHarnessBoot } from '../shared/external-boot'
import { requireDeepSeekHarnessConfig } from './config'
import { createDeepSeekHarnessService, type DeepSeekHarnessService } from './service'

export async function runDeepSeekHarness(context: HarnessBootContext): Promise<void> {
  const cfg = requireDeepSeekHarnessConfig(context.cfg)
  await runExternalHarnessBoot<DeepSeekHarnessService>(
    { ...context, cfg },
    {
      harnessId: 'deepseek-harness',
      createService: ({ cfg: serviceCfg, projectEnv, mcpBridge, llmProxyPort, bootMark }) =>
        createDeepSeekHarnessService(serviceCfg, projectEnv, {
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
