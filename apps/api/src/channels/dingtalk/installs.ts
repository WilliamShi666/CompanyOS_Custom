/**
 * DingTalk Stream install: one enterprise self-built app (`app_key`) per active project.
 *
 * Credentials (`DINGTALK_APP_KEY`, `DINGTALK_APP_SECRET`, `DINGTALK_ROBOT_CODE`)
 * live encrypted in project secrets (`connector`-only); `chat_installs` records
 * `platform = 'dingtalk'` with `platformTeamId = appKey`. Allowed senders and
 * access requests live in `projects.metadata.dingtalk` (`channels/core/channel-access.ts`).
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
import { clearDingTalkTokenCache } from './api';
import type { DingTalkCredentials } from './types';

export const DINGTALK_APP_KEY = 'DINGTALK_APP_KEY';
export const DINGTALK_APP_SECRET = 'DINGTALK_APP_SECRET';
export const DINGTALK_ROBOT_CODE = 'DINGTALK_ROBOT_CODE';

export const DINGTALK_USER_ID = CHANNELS.dingtalk.access.userId;

/**
 * Validate a DingTalk sender staff ID against `CHANNELS.dingtalk.access.userId`
 * (`/^[A-Za-z0-9_.-]{2,64}$/`). Accepts either `(staffId, name?)` or a sender
 * object `{ senderStaffId | staffId | userId | senderId | id, senderNick | name | first_name | username }`.
 */
export function dingtalkRequester(
  from: unknown,
  name?: string | null,
): ChannelAccessRequester | null {
  let id = '';
  let displayName: unknown = name;
  if (typeof from === 'string') {
    id = from.trim();
  } else if (from && typeof from === 'object') {
    const obj = from as {
      senderStaffId?: unknown;
      staffId?: unknown;
      userId?: unknown;
      senderId?: unknown;
      id?: unknown;
      senderNick?: unknown;
      name?: unknown;
      first_name?: unknown;
      username?: unknown;
    };
    const rawId = obj.senderStaffId ?? obj.staffId ?? obj.userId ?? obj.senderId ?? obj.id;
    if (typeof rawId === 'string') id = rawId.trim();
    if (displayName === undefined) {
      displayName = obj.senderNick ?? obj.name ?? obj.first_name ?? obj.username;
    }
  }
  if (!DINGTALK_USER_ID.test(id)) return null;
  return {
    id,
    username: null,
    first_name: cleanName(displayName, 64),
    last_name: null,
  };
}

export interface DingTalkInstall {
  projectId: string;
  appKey: string;
  robotCode: string | null;
  allowedUserIds: string[];
  /** Requests still waiting: not allowed, under 30 days old, newest first. */
  accessRequests: ChannelAccessEntry[];
}

export interface DingTalkActiveGatewayApp {
  projectId: string;
  appKey: string;
  appSecret: string;
}

// replica-local: registered by worker/jobs/dingtalk-gateway.ts so connect/disconnect
// reconcile the in-process Stream manager immediately in `KORTIX_PROCESS_ROLE=all`
// without importing `worker/jobs/` from routes or channel modules.
let gatewayReconciler: (() => Promise<void>) | null = null;

export function registerDingTalkGatewayReconciler(fn: (() => Promise<void>) | null): void {
  gatewayReconciler = fn;
}

export function triggerDingTalkGatewayReconcile(): void {
  if (!gatewayReconciler) return;
  void gatewayReconciler().catch((error) => {
    logger.warn('[dingtalk] gateway reconcile failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

function deleteDingTalkBindings(projectId: string) {
  return db
    .delete(chatChannelBindings)
    .where(and(eq(chatChannelBindings.platform, 'dingtalk'), eq(chatChannelBindings.projectId, projectId)));
}

export class DingTalkAppInUseError extends Error {
  constructor(appKey: string) {
    super(`DingTalk app ${appKey} is already connected to another workspace`);
    this.name = 'DingTalkAppInUseError';
  }
}

export async function saveDingTalkInstall(input: {
  projectId: string;
  appKey: string;
  appSecret: string;
  robotCode?: string | null;
}): Promise<void> {
  const previousAppKey = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`dingtalk_app:${input.appKey}`}, 0))`,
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
          eq(chatInstalls.platform, 'dingtalk'),
          eq(chatInstalls.platformTeamId, input.appKey),
          ne(chatInstalls.projectId, input.projectId),
        ),
      )
      .limit(1);

    if (existingOwner) {
      throw new DingTalkAppInUseError(input.appKey);
    }

    const [previous] = await tx
      .delete(chatInstalls)
      .where(and(eq(chatInstalls.platform, 'dingtalk'), eq(chatInstalls.projectId, input.projectId)))
      .returning({ appKey: chatInstalls.platformTeamId });

    await tx
      .insert(chatInstalls)
      .values({ platform: 'dingtalk', platformTeamId: input.appKey, projectId: input.projectId })
      .onConflictDoNothing();

    if (previous?.appKey && previous.appKey !== input.appKey) {
      await tx
        .delete(chatChannelBindings)
        .where(and(eq(chatChannelBindings.platform, 'dingtalk'), eq(chatChannelBindings.projectId, input.projectId)));
      await tx
        .delete(chatThreads)
        .where(and(eq(chatThreads.platform, 'dingtalk'), eq(chatThreads.projectId, input.projectId)));
    }

    return previous?.appKey ?? null;
  });

  if (previousAppKey && previousAppKey !== input.appKey) {
    await clearChannelAccessRequests('dingtalk', input.projectId);
    clearDingTalkTokenCache(previousAppKey);
  }

  clearDingTalkTokenCache(input.appKey);

  await upsertSecret(input.projectId, DINGTALK_APP_KEY, input.appKey);
  await upsertSecret(input.projectId, DINGTALK_APP_SECRET, input.appSecret);
  await upsertSecret(input.projectId, DINGTALK_ROBOT_CODE, input.robotCode?.trim() ?? '');
}

async function hydrateDingTalkInstall(
  projectId: string,
  appKey: string,
  metadata: unknown,
): Promise<DingTalkInstall> {
  const robotCode = await readSecret(projectId, DINGTALK_ROBOT_CODE);
  return {
    projectId,
    appKey,
    robotCode: robotCode?.trim() || null,
    ...readChannelAccess(metadata, 'dingtalk'),
  };
}

/** Null when the project has no DingTalk install or is not active. */
export async function loadDingTalkInstall(projectId: string): Promise<DingTalkInstall | null> {
  const [row] = await db
    .select({ appKey: chatInstalls.platformTeamId, metadata: projectsView.metadata })
    .from(chatInstalls)
    .innerJoin(
      projectsView,
      and(eq(projectsView.projectId, chatInstalls.projectId), eq(projectsView.status, 'active')),
    )
    .where(and(eq(chatInstalls.platform, 'dingtalk'), eq(chatInstalls.projectId, projectId)))
    .limit(1);
  if (!row) return null;
  return hydrateDingTalkInstall(projectId, row.appKey, row.metadata);
}

/** Find the active project that owns `appKey` (enforces 1 active project per DingTalk app). */
export async function loadDingTalkInstallByAppKey(appKey: string): Promise<DingTalkInstall | null> {
  const [row] = await db
    .select({
      projectId: chatInstalls.projectId,
      appKey: chatInstalls.platformTeamId,
      metadata: projectsView.metadata,
    })
    .from(chatInstalls)
    .innerJoin(
      projectsView,
      and(eq(projectsView.projectId, chatInstalls.projectId), eq(projectsView.status, 'active')),
    )
    .where(and(eq(chatInstalls.platform, 'dingtalk'), eq(chatInstalls.platformTeamId, appKey)))
    .limit(1);
  if (!row) return null;
  return hydrateDingTalkInstall(row.projectId, row.appKey, row.metadata);
}

export async function loadDingTalkCredentials(projectId: string): Promise<DingTalkCredentials | null> {
  const [appKey, appSecret, robotCode] = await Promise.all([
    readSecret(projectId, DINGTALK_APP_KEY),
    readSecret(projectId, DINGTALK_APP_SECRET),
    readSecret(projectId, DINGTALK_ROBOT_CODE),
  ]);
  if (!appKey?.trim() || !appSecret?.trim()) return null;
  return {
    appKey: appKey.trim(),
    appSecret: appSecret.trim(),
    robotCode: robotCode?.trim() || appKey.trim(),
  };
}

/** Every active project's DingTalk Stream credentials, for `DingTalkGatewayManager.syncInstalls()`. */
export async function listActiveDingTalkGatewayApps(): Promise<DingTalkActiveGatewayApp[]> {
  const rows = await db
    .select({
      projectId: chatInstalls.projectId,
      appKey: chatInstalls.platformTeamId,
    })
    .from(chatInstalls)
    .innerJoin(
      projectsView,
      and(eq(projectsView.projectId, chatInstalls.projectId), eq(projectsView.status, 'active')),
    )
    .where(eq(chatInstalls.platform, 'dingtalk'));

  const apps: DingTalkActiveGatewayApp[] = [];
  for (const row of rows) {
    const creds = await loadDingTalkCredentials(row.projectId).catch(() => null);
    if (!creds) continue;
    apps.push({
      projectId: row.projectId,
      appKey: creds.appKey,
      appSecret: creds.appSecret,
    });
  }
  return apps;
}

export async function deleteDingTalkInstall(projectId: string): Promise<void> {
  const existingAppKey = await readSecret(projectId, DINGTALK_APP_KEY).catch(() => null);

  await db
    .delete(chatInstalls)
    .where(and(eq(chatInstalls.platform, 'dingtalk'), eq(chatInstalls.projectId, projectId)));
  await deleteDingTalkBindings(projectId);
  await db
    .delete(chatThreads)
    .where(and(eq(chatThreads.platform, 'dingtalk'), eq(chatThreads.projectId, projectId)));
  await deleteProjectSecrets(projectId, [
    DINGTALK_APP_KEY,
    DINGTALK_APP_SECRET,
    DINGTALK_ROBOT_CODE,
  ]);
  await clearChannelAccessRequests('dingtalk', projectId);

  if (existingAppKey?.trim()) {
    clearDingTalkTokenCache(existingAppKey.trim());
  }
}

/** Disconnect / project delete: delete install + secrets, clear token cache, trigger gateway sync. */
export async function releaseDingTalkInstall(projectId: string): Promise<void> {
  await deleteDingTalkInstall(projectId);
  triggerDingTalkGatewayReconcile();
}

/** Replace the allowed sender list; drops requests of the ids it allows. */
export function setDingTalkAllowedUserIds(projectId: string, ids: string[]): Promise<void> {
  return setChannelAllowedUsers('dingtalk', projectId, ids);
}
