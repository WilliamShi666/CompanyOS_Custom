/**
 * Leader-only worker job (`worker/jobs/index.ts`): maintains one DingTalk
 * Stream WebSocket Long Connection per active DingTalk app install via
 * `DingTalkGatewayManager`, reconciling periodically and immediately whenever
 * an app is connected or disconnected in `KORTIX_PROCESS_ROLE=all`.
 */
import { DingTalkGatewayManager } from '../../channels/dingtalk/gateway';
import {
  listActiveDingTalkGatewayApps,
  loadDingTalkInstallByAppKey,
  registerDingTalkGatewayReconciler,
} from '../../channels/dingtalk/installs';
import {
  handleDingTalkInboundCardAction,
  handleDingTalkInboundMessage,
} from '../../channels/dingtalk/session';
import { logger } from '../../lib/logger';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

// replica-local: maps active DingTalk `appKey` → owning `projectId` for fast frame dispatch.
const appToProject = new Map<string, string>();

async function resolveProjectIdForApp(appKey: string): Promise<string | null> {
  const cached = appToProject.get(appKey);
  if (cached) return cached;
  const install = await loadDingTalkInstallByAppKey(appKey).catch(() => null);
  if (!install) return null;
  appToProject.set(appKey, install.projectId);
  return install.projectId;
}

const gatewayManager = new DingTalkGatewayManager({
  onMessage: async (payload, meta) => {
    const projectId = await resolveProjectIdForApp(meta.appKey);
    if (!projectId) return;
    await handleDingTalkInboundMessage(projectId, payload, meta);
  },
  onCardAction: async (payload, meta) => {
    const projectId = await resolveProjectIdForApp(meta.appKey);
    if (!projectId) return undefined;
    return handleDingTalkInboundCardAction(projectId, payload, meta);
  },
  onError: (appKey, error) => {
    logger.warn('[dingtalk-gateway] stream client error', { appKey, error: error.message });
  },
  onStateChange: (appKey, state) => {
    logger.info('[dingtalk-gateway] stream state changed', { appKey, state });
  },
});

let reconcileInFlight: Promise<void> | null = null;

/** Reconcile active DingTalk Stream clients against the database immediately. */
export async function reconcileDingTalkGatewayNow(): Promise<void> {
  if (reconcileInFlight) return reconcileInFlight;
  reconcileInFlight = (async () => {
    const apps = await listActiveDingTalkGatewayApps();
    appToProject.clear();
    for (const app of apps) {
      appToProject.set(app.appKey, app.projectId);
    }
    await gatewayManager.syncInstalls(apps);
  })();
  try {
    await reconcileInFlight;
  } finally {
    reconcileInFlight = null;
  }
}

const gatewayTimer = leaderTimer(
  async () => {
    await runWorkerTick('dingtalk-gateway', reconcileDingTalkGatewayNow);
    return 60_000;
  },
  { firstDelayMs: 60_000, name: 'dingtalk-gateway' },
);

export function startDingTalkGateway(): void {
  registerDingTalkGatewayReconciler(reconcileDingTalkGatewayNow);
  void runWorkerTick('dingtalk-gateway', reconcileDingTalkGatewayNow).catch((error) => {
    logger.warn('[dingtalk-gateway] initial reconcile failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  gatewayTimer.start();
}

export async function stopDingTalkGateway(): Promise<void> {
  registerDingTalkGatewayReconciler(null);
  await gatewayTimer.stop();
  await gatewayManager.stopAll();
  appToProject.clear();
}
