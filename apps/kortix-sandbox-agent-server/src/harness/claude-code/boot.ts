import type { HarnessBootContext } from '../harness'
import { runExternalHarnessBoot } from '../shared/external-boot'
import { requireClaudeCodeConfig } from './config'
import { createClaudeCodeHarnessService, type ClaudeCodeHarnessService } from './service'

export async function runClaudeCode(context: HarnessBootContext): Promise<void> {
  const cfg = requireClaudeCodeConfig(context.cfg)
  await runExternalHarnessBoot<ClaudeCodeHarnessService>(
    { ...context, cfg },
    {
      harnessId: 'claude-code',
      createService: ({ cfg: serviceCfg, projectEnv, mcpBridge, llmProxyPort, bootMark }) =>
        createClaudeCodeHarnessService(serviceCfg, projectEnv, {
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
