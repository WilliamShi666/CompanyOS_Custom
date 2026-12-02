/**
 * Leader-only worker job (`worker/jobs/index.ts`): maintains one Feishu / Lark
 * WebSocket Long Connection per active Feishu app install via
 * `FeishuGatewayManager`, reconciling periodically and immediately whenever an
 * app is connected or disconnected in `KORTIX_PROCESS_ROLE=all`.
 */
import { FeishuGatewayManager } from '../../channels/feishu/gateway';
import {
  listActiveFeishuGatewayApps,
  loadFeishuInstallByAppId,
  registerFeishuGatewayReconciler,
} from '../../channels/feishu/installs';
import {
  handleFeishuInboundCardAction,
  handleFeishuInboundWsEvent,
} from '../../channels/feishu/session';
import { logger } from '../../lib/logger';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

// replica-local: maps active Feishu `app_id` → owning `projectId` for fast frame dispatch.
const appToProject = new Map<string, string>();

async function resolveProjectIdForApp(appId: string): Promise<string | null> {
  const cached = appToProject.get(appId);
  if (cached) return cached;
  const install = await loadFeishuInstallByAppId(appId).catch(() => null);
  if (!install) return null;
  appToProject.set(appId, install.projectId);
  return install.projectId;
}

const gatewayManager = new FeishuGatewayManager({
  onEvent: async (payload, meta) => {
    const projectId = await resolveProjectIdForApp(meta.appId);
    if (!projectId) return;
    await handleFeishuInboundWsEvent(projectId, payload, meta);
  },
  onCardAction: async (payload, meta) => {
    const projectId = await resolveProjectIdForApp(meta.appId);
    if (!projectId) return undefined;
    return handleFeishuInboundCardAction(projectId, payload, meta);
  },
  onError: (appId, error) => {
    logger.warn('[feishu-gateway] ws client error', { appId, error: error.message });
  },
  onStateChange: (appId, state) => {
    logger.info('[feishu-gateway] ws state changed', { appId, state });
  },
});

let reconcileInFlight: Promise<void> | null = null;

/** Reconcile active Feishu WebSocket clients against the database immediately. */
export async function reconcileFeishuGatewayNow(): Promise<void> {
  if (reconcileInFlight) return reconcileInFlight;
  reconcileInFlight = (async () => {
    const apps = await listActiveFeishuGatewayApps();
    appToProject.clear();
    for (const app of apps) {
      appToProject.set(app.appId, app.projectId);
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
    await runWorkerTick('feishu-gateway', reconcileFeishuGatewayNow);
    return 60_000;
  },
  { firstDelayMs: 60_000, name: 'feishu-gateway' },
);

export function startFeishuGateway(): void {
  registerFeishuGatewayReconciler(reconcileFeishuGatewayNow);
  void runWorkerTick('feishu-gateway', reconcileFeishuGatewayNow).catch((error) => {
    logger.warn('[feishu-gateway] initial reconcile failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  gatewayTimer.start();
}

export async function stopFeishuGateway(): Promise<void> {
  registerFeishuGatewayReconciler(null);
  await gatewayTimer.stop();
  await gatewayManager.stopAll();
  appToProject.clear();
}
