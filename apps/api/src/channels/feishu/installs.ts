/**
 * Feishu / Lark install: one custom app (`app_id`) per active project.
 *
 * Credentials (`FEISHU_APP_ID`, `FEISHU_APP_SECRET`, `FEISHU_REGION`,
 * `FEISHU_BOT_OPEN_ID`, `FEISHU_BOT_NAME`) live encrypted in project secrets
 * (`connector`-only); `chat_installs` records `platform = 'feishu'` with
 * `platformTeamId = appId`. Allowed senders and access requests live in
 * `projects.metadata.feishu` (`channels/core/channel-access.ts`).
 */
import { chatChannelBindings, chatInstalls, chatThreads } from '@kortix/db';
import { CHANNELS } from '@kortix/shared/channel-descriptors';
import { and, eq, ne, sql } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { projectsView } from '../../workspaces/rows';
import {
  type ChannelAccessEntry,
  type ChannelAccessRequester,
  cleanName,
  clearChannelAccessRequests,
  readChannelAccess,
  setChannelAllowedUsers,
} from '../core/channel-access';
import { deleteProjectSecrets, readSecret, upsertSecret } from '../core/install-secrets';
import { clearFeishuTokenCache } from './api';
import { type FeishuCredentials, type FeishuRegion, normalizeFeishuRegion } from './types';

export const FEISHU_APP_ID = 'FEISHU_APP_ID';
export const FEISHU_APP_SECRET = 'FEISHU_APP_SECRET';
export const FEISHU_REGION = 'FEISHU_REGION';
export const FEISHU_BOT_OPEN_ID = 'FEISHU_BOT_OPEN_ID';
export const FEISHU_BOT_NAME = 'FEISHU_BOT_NAME';

export const FEISHU_USER_ID = CHANNELS.feishu.access.userId;

/**
 * Validate a Feishu sender `open_id` against `CHANNELS.feishu.access.userId`
 * (`^ou_[A-Za-z0-9]{8,64}$`). Accepts either `(openId, name?)` or a sender
 * object `{ open_id | id, name | first_name | username }` for `ChannelAccessPort`.
 */
export function feishuRequester(
  from: unknown,
  name?: string | null,
): ChannelAccessRequester | null {
  let id = '';
  let displayName: unknown = name;
  if (typeof from === 'string') {
    id = from.trim();
  } else if (from && typeof from === 'object') {
    const obj = from as { open_id?: unknown; id?: unknown; name?: unknown; first_name?: unknown; username?: unknown };
    if (typeof obj.open_id === 'string') id = obj.open_id.trim();
    else if (typeof obj.id === 'string') id = obj.id.trim();
    if (displayName === undefined) {
      displayName = obj.name ?? obj.first_name ?? obj.username;
    }
  }
  if (!FEISHU_USER_ID.test(id)) return null;
  return {
    id,
    username: null,
    first_name: cleanName(displayName, 64),
    last_name: null,
  };
}

export interface FeishuInstall {
  projectId: string;
  appId: string;
  region: FeishuRegion;
  botOpenId: string | null;
  botName: string | null;
  allowedUserIds: string[];
  /** Requests still waiting: not allowed, under 30 days old, newest first. */
  accessRequests: ChannelAccessEntry[];
}

export interface FeishuActiveGatewayApp {
  projectId: string;
  appId: string;
  appSecret: string;
  region: FeishuRegion;
}

// replica-local: registered by worker/jobs/feishu-gateway.ts so connect/disconnect
// reconcile the in-process WS manager immediately in `KORTIX_PROCESS_ROLE=all`
// without importing `worker/jobs/` from routes or channel modules.
let gatewayReconciler: (() => Promise<void>) | null = null;

export function registerFeishuGatewayReconciler(fn: (() => Promise<void>) | null): void {
  gatewayReconciler = fn;
}

export function triggerFeishuGatewayReconcile(): void {
  if (!gatewayReconciler) return;
  void gatewayReconciler().catch((error) => {
    logger.warn('[feishu] gateway reconcile failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

function deleteFeishuBindings(projectId: string) {
  return db
    .delete(chatChannelBindings)
    .where(and(eq(chatChannelBindings.platform, 'feishu'), eq(chatChannelBindings.projectId, projectId)));
}

export class FeishuAppInUseError extends Error {
  constructor(appId: string) {
    super(`Feishu app ${appId} is already connected to another workspace`);
    this.name = 'FeishuAppInUseError';
  }
}

export async function saveFeishuInstall(input: {
  projectId: string;
  appId: string;
  appSecret: string;
  region: FeishuRegion;
  botOpenId: string | null;
  botName: string | null;
}): Promise<void> {
  const previousAppId = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`feishu_app:${input.appId}`}, 0))`,
    );

    const [existingOwner] = await tx
      .select({ projectId: chatInstalls.projectId })
      .from(chatInstalls)
      .innerJoin(
        projectsView,
        and(eq(projectsView.projectId, chatInstalls.projectId), eq(projectsView.status, 'active')),
      )
      .where(
        and(
          eq(chatInstalls.platform, 'feishu'),
          eq(chatInstalls.platformTeamId, input.appId),
          ne(chatInstalls.projectId, input.projectId),
        ),
      )
      .limit(1);

    if (existingOwner) {
      throw new FeishuAppInUseError(input.appId);
    }

    const [previous] = await tx
      .delete(chatInstalls)
      .where(and(eq(chatInstalls.platform, 'feishu'), eq(chatInstalls.projectId, input.projectId)))
      .returning({ appId: chatInstalls.platformTeamId });

    await tx
      .insert(chatInstalls)
      .values({ platform: 'feishu', platformTeamId: input.appId, projectId: input.projectId })
      .onConflictDoNothing();

    if (previous?.appId && previous.appId !== input.appId) {
      await tx
        .delete(chatChannelBindings)
        .where(and(eq(chatChannelBindings.platform, 'feishu'), eq(chatChannelBindings.projectId, input.projectId)));
      await tx
        .delete(chatThreads)
        .where(and(eq(chatThreads.platform, 'feishu'), eq(chatThreads.projectId, input.projectId)));
    }

    return previous?.appId ?? null;
  });

  if (previousAppId && previousAppId !== input.appId) {
    await clearChannelAccessRequests('feishu', input.projectId);
    clearFeishuTokenCache('cn', previousAppId);
    clearFeishuTokenCache('intl', previousAppId);
  }

  clearFeishuTokenCache('cn', input.appId);
  clearFeishuTokenCache('intl', input.appId);

  await upsertSecret(input.projectId, FEISHU_APP_ID, input.appId);
  await upsertSecret(input.projectId, FEISHU_APP_SECRET, input.appSecret);
  await upsertSecret(input.projectId, FEISHU_REGION, input.region);
  await upsertSecret(input.projectId, FEISHU_BOT_OPEN_ID, input.botOpenId ?? '');
  await upsertSecret(input.projectId, FEISHU_BOT_NAME, input.botName ?? '');
}

async function hydrateFeishuInstall(
  projectId: string,
  appId: string,
  metadata: unknown,
): Promise<FeishuInstall> {
  const [regionRaw, botOpenId, botName] = await Promise.all([
    readSecret(projectId, FEISHU_REGION),
    readSecret(projectId, FEISHU_BOT_OPEN_ID),
    readSecret(projectId, FEISHU_BOT_NAME),
  ]);
  return {
    projectId,
    appId,
    region: normalizeFeishuRegion(regionRaw),
    botOpenId: botOpenId?.trim() || null,
    botName: botName?.trim() || null,
    ...readChannelAccess(metadata, 'feishu'),
  };
}

/** Null when the project has no Feishu install or is not active. */
export async function loadFeishuInstall(projectId: string): Promise<FeishuInstall | null> {
  const [row] = await db
    .select({ appId: chatInstalls.platformTeamId, metadata: projectsView.metadata })
    .from(chatInstalls)
    .innerJoin(
      projectsView,
      and(eq(projectsView.projectId, chatInstalls.projectId), eq(projectsView.status, 'active')),
    )
    .where(and(eq(chatInstalls.platform, 'feishu'), eq(chatInstalls.projectId, projectId)))
    .limit(1);
  if (!row) return null;
  return hydrateFeishuInstall(projectId, row.appId, row.metadata);
}

/** Find the active project that owns `appId` (enforces 1 active project per Feishu app). */
export async function loadFeishuInstallByAppId(appId: string): Promise<FeishuInstall | null> {
  const [row] = await db
    .select({
      projectId: chatInstalls.projectId,
      appId: chatInstalls.platformTeamId,
      metadata: projectsView.metadata,
    })
    .from(chatInstalls)
    .innerJoin(
      projectsView,
      and(eq(projectsView.projectId, chatInstalls.projectId), eq(projectsView.status, 'active')),
    )
    .where(and(eq(chatInstalls.platform, 'feishu'), eq(chatInstalls.platformTeamId, appId)))
    .limit(1);
  if (!row) return null;
  return hydrateFeishuInstall(row.projectId, row.appId, row.metadata);
}

export async function loadFeishuCredentials(projectId: string): Promise<FeishuCredentials | null> {
  const [appId, appSecret, regionRaw] = await Promise.all([
    readSecret(projectId, FEISHU_APP_ID),
    readSecret(projectId, FEISHU_APP_SECRET),
    readSecret(projectId, FEISHU_REGION),
  ]);
  if (!appId?.trim() || !appSecret?.trim()) return null;
  return {
    appId: appId.trim(),
    appSecret: appSecret.trim(),
    region: normalizeFeishuRegion(regionRaw),
  };
}

/** Every active project's Feishu WS credentials, for `FeishuGatewayManager.syncInstalls()`. */
export async function listActiveFeishuGatewayApps(): Promise<FeishuActiveGatewayApp[]> {
  const rows = await db
    .select({
      projectId: chatInstalls.projectId,
      appId: chatInstalls.platformTeamId,
    })
    .from(chatInstalls)
    .innerJoin(
      projectsView,
      and(eq(projectsView.projectId, chatInstalls.projectId), eq(projectsView.status, 'active')),
    )
    .where(eq(chatInstalls.platform, 'feishu'));

  const apps: FeishuActiveGatewayApp[] = [];
  for (const row of rows) {
    const creds = await loadFeishuCredentials(row.projectId).catch(() => null);
    if (!creds) continue;
    apps.push({
      projectId: row.projectId,
      appId: creds.appId,
      appSecret: creds.appSecret,
      region: creds.region ?? 'cn',
    });
  }
  return apps;
}

export async function deleteFeishuInstall(projectId: string): Promise<void> {
  const [existingAppId, existingRegion] = await Promise.all([
    readSecret(projectId, FEISHU_APP_ID).catch(() => null),
    readSecret(projectId, FEISHU_REGION).catch(() => null),
  ]);

  await db
    .delete(chatInstalls)
    .where(and(eq(chatInstalls.platform, 'feishu'), eq(chatInstalls.projectId, projectId)));
  await deleteFeishuBindings(projectId);
  await db
    .delete(chatThreads)
    .where(and(eq(chatThreads.platform, 'feishu'), eq(chatThreads.projectId, projectId)));
  await deleteProjectSecrets(projectId, [
    FEISHU_APP_ID,
    FEISHU_APP_SECRET,
    FEISHU_REGION,
    FEISHU_BOT_OPEN_ID,
    FEISHU_BOT_NAME,
  ]);
  await clearChannelAccessRequests('feishu', projectId);

  if (existingAppId?.trim()) {
    clearFeishuTokenCache(normalizeFeishuRegion(existingRegion), existingAppId.trim());
    clearFeishuTokenCache('cn', existingAppId.trim());
    clearFeishuTokenCache('intl', existingAppId.trim());
  }
}

/** Disconnect / project delete: delete install + secrets, clear token cache, trigger gateway sync. */
export async function releaseFeishuInstall(projectId: string): Promise<void> {
  await deleteFeishuInstall(projectId);
  triggerFeishuGatewayReconcile();
}

/** Replace the allowed sender list; drops requests of the ids it allows. */
export function setFeishuAllowedUserIds(projectId: string, ids: string[]): Promise<void> {
  return setChannelAllowedUsers('feishu', projectId, ids);
}
