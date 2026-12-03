/**
 * WeCom (Enterprise WeChat / 企业微信) install: one `(corp_id, agent_id)` app per active project.
 *
 * Credentials (`WECOM_CORP_ID`, `WECOM_CORP_SECRET`, `WECOM_AGENT_ID`,
 * `WECOM_CALLBACK_TOKEN`, `WECOM_ENCODING_AES_KEY`) live encrypted in project
 * secrets (`connector`-only); `chat_installs` records `platform = 'wecom'` with
 * `platformTeamId = `${corpId}:${agentId}``. Allowed senders and access requests
 * live in `projects.metadata.wecom` (`channels/core/channel-access.ts`).
 */
import { chatChannelBindings, chatInstalls, chatThreads } from '@kortix/db';
import { CHANNELS } from '@kortix/shared/channel-descriptors';
import { and, eq, ne, sql } from 'drizzle-orm';
import { config } from '../../config';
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
import { clearWeComTokenCache } from './api';
import type { WeComCallbackConfig, WeComCredentials } from './types';

export const WECOM_CORP_ID = 'WECOM_CORP_ID';
export const WECOM_CORP_SECRET = 'WECOM_CORP_SECRET';
export const WECOM_AGENT_ID = 'WECOM_AGENT_ID';
export const WECOM_CALLBACK_TOKEN = 'WECOM_CALLBACK_TOKEN';
export const WECOM_ENCODING_AES_KEY = 'WECOM_ENCODING_AES_KEY';

export const WECOM_USER_ID = CHANNELS.wecom.access.userId;

/** Canonical `chat_installs.platformTeamId` scope for a WeCom self-built app. */
export function wecomScopeId(corpId: string, agentId: number | string): string {
  return `${corpId.trim()}:${String(agentId).trim()}`;
}

/** Public callback URL to paste into WeCom Admin Console Receive Message settings. */
export function wecomWebhookUrl(projectId: string): string {
  const rawBase =
    ((config as Record<string, unknown>).KORTIX_PUBLIC_BACKEND_URL as string | undefined) ||
    config.KORTIX_URL ||
    '';
  const base = rawBase.replace(/\/+$/, '');
  return `${base}/v1/channels/wecom/webhook/${encodeURIComponent(projectId)}`;
}

/**
 * Validate a WeCom member `userid` against `CHANNELS.wecom.access.userId`
 * (`/^[A-Za-z0-9_.@-]{1,64}$/`). Accepts either `(userId, name?)` or a sender
 * object `{ fromUserName | userid | userId | id, name | first_name | username }`.
 */
export function wecomRequester(
  from: unknown,
  name?: string | null,
): ChannelAccessRequester | null {
  let id = '';
  let displayName: unknown = name;
  if (typeof from === 'string') {
    id = from.trim();
  } else if (from && typeof from === 'object') {
    const obj = from as {
      fromUserName?: unknown;
      userid?: unknown;
      userId?: unknown;
      id?: unknown;
      name?: unknown;
      first_name?: unknown;
      username?: unknown;
    };
    const rawId = obj.fromUserName ?? obj.userid ?? obj.userId ?? obj.id;
    if (typeof rawId === 'string') id = rawId.trim();
    if (displayName === undefined) {
      displayName = obj.name ?? obj.first_name ?? obj.username;
    }
  }
  if (!WECOM_USER_ID.test(id)) return null;
  return {
    id,
    username: null,
    first_name: cleanName(displayName, 64),
    last_name: null,
  };
}

export interface WeComInstall {
  projectId: string;
  corpId: string;
  agentId: number;
  hasCallbackConfig: boolean;
  allowedUserIds: string[];
  /** Requests still waiting: not allowed, under 30 days old, newest first. */
  accessRequests: ChannelAccessEntry[];
}

function deleteWeComBindings(projectId: string) {
  return db
    .delete(chatChannelBindings)
    .where(and(eq(chatChannelBindings.platform, 'wecom'), eq(chatChannelBindings.projectId, projectId)));
}

export class WeComAppInUseError extends Error {
  constructor(scopeId: string) {
    super(`WeCom app ${scopeId} is already connected to another workspace`);
    this.name = 'WeComAppInUseError';
  }
}

export async function saveWeComInstall(input: {
  projectId: string;
  corpId: string;
  corpSecret: string;
  agentId: number;
  callbackToken?: string;
  encodingAesKey?: string;
}): Promise<void> {
  const scopeId = wecomScopeId(input.corpId, input.agentId);

  const previousScopeId = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`wecom_app:${scopeId}`}, 0))`,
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
          eq(chatInstalls.platform, 'wecom'),
          eq(chatInstalls.platformTeamId, scopeId),
          ne(chatInstalls.projectId, input.projectId),
        ),
      )
      .limit(1);

    if (existingOwner) {
      throw new WeComAppInUseError(scopeId);
    }

    const [previous] = await tx
      .delete(chatInstalls)
      .where(and(eq(chatInstalls.platform, 'wecom'), eq(chatInstalls.projectId, input.projectId)))
      .returning({ scopeId: chatInstalls.platformTeamId });

    await tx
      .insert(chatInstalls)
      .values({ platform: 'wecom', platformTeamId: scopeId, projectId: input.projectId })
      .onConflictDoNothing();

    if (previous?.scopeId && previous.scopeId !== scopeId) {
      await tx
        .delete(chatChannelBindings)
        .where(and(eq(chatChannelBindings.platform, 'wecom'), eq(chatChannelBindings.projectId, input.projectId)));
      await tx
        .delete(chatThreads)
        .where(and(eq(chatThreads.platform, 'wecom'), eq(chatThreads.projectId, input.projectId)));
    }

    return previous?.scopeId ?? null;
  });

  const switchedApp = Boolean(previousScopeId && previousScopeId !== scopeId);
  if (switchedApp && previousScopeId) {
    await clearChannelAccessRequests('wecom', input.projectId);
    const [prevCorp, prevAgent] = previousScopeId.split(':');
    if (prevCorp) clearWeComTokenCache(prevCorp, prevAgent);
  }

  clearWeComTokenCache(input.corpId, input.agentId);

  await upsertSecret(input.projectId, WECOM_CORP_ID, input.corpId);
  await upsertSecret(input.projectId, WECOM_CORP_SECRET, input.corpSecret);
  await upsertSecret(input.projectId, WECOM_AGENT_ID, String(input.agentId));

  if (input.callbackToken !== undefined) {
    await upsertSecret(input.projectId, WECOM_CALLBACK_TOKEN, input.callbackToken.trim());
  } else if (switchedApp) {
    await deleteProjectSecrets(input.projectId, [WECOM_CALLBACK_TOKEN]);
  }

  if (input.encodingAesKey !== undefined) {
    await upsertSecret(input.projectId, WECOM_ENCODING_AES_KEY, input.encodingAesKey.trim());
  } else if (switchedApp) {
    await deleteProjectSecrets(input.projectId, [WECOM_ENCODING_AES_KEY]);
  }
}

async function hydrateWeComInstall(
  projectId: string,
  scopeId: string,
  metadata: unknown,
): Promise<WeComInstall | null> {
  const sep = scopeId.lastIndexOf(':');
  const corpIdFromScope = sep > 0 ? scopeId.slice(0, sep) : scopeId;
  const agentIdFromScope = sep > 0 ? Number.parseInt(scopeId.slice(sep + 1), 10) : Number.NaN;

  const [storedCorpId, storedAgentId, callbackToken, encodingAesKey] = await Promise.all([
    readSecret(projectId, WECOM_CORP_ID),
    readSecret(projectId, WECOM_AGENT_ID),
    readSecret(projectId, WECOM_CALLBACK_TOKEN),
    readSecret(projectId, WECOM_ENCODING_AES_KEY),
  ]);

  const corpId = storedCorpId?.trim() || corpIdFromScope;
  const agentId = storedAgentId?.trim()
    ? Number.parseInt(storedAgentId.trim(), 10)
    : agentIdFromScope;
  if (!corpId || !Number.isInteger(agentId) || agentId <= 0) return null;

  return {
    projectId,
    corpId,
    agentId,
    hasCallbackConfig: Boolean(callbackToken?.trim() && encodingAesKey?.trim()),
    ...readChannelAccess(metadata, 'wecom'),
  };
}

/** Null when the project has no WeCom install or is not active. */
export async function loadWeComInstall(projectId: string): Promise<WeComInstall | null> {
  const [row] = await db
    .select({ scopeId: chatInstalls.platformTeamId, metadata: projectsView.metadata })
    .from(chatInstalls)
    .innerJoin(
      projectsView,
      and(eq(projectsView.projectId, chatInstalls.projectId), eq(projectsView.status, 'active')),
    )
    .where(and(eq(chatInstalls.platform, 'wecom'), eq(chatInstalls.projectId, projectId)))
    .limit(1);
  if (!row) return null;
  return hydrateWeComInstall(projectId, row.scopeId, row.metadata);
}

/** Find the active project that owns `(corpId, agentId)` (enforces 1 active project per app). */
export async function loadWeComInstallByScopeId(
  corpId: string,
  agentId: number | string,
): Promise<WeComInstall | null> {
  const scopeId = wecomScopeId(corpId, agentId);
  const [row] = await db
    .select({
      projectId: chatInstalls.projectId,
      scopeId: chatInstalls.platformTeamId,
      metadata: projectsView.metadata,
    })
    .from(chatInstalls)
    .innerJoin(
      projectsView,
      and(eq(projectsView.projectId, chatInstalls.projectId), eq(projectsView.status, 'active')),
    )
    .where(and(eq(chatInstalls.platform, 'wecom'), eq(chatInstalls.platformTeamId, scopeId)))
    .limit(1);
  if (!row) return null;
  return hydrateWeComInstall(row.projectId, row.scopeId, row.metadata);
}

export async function loadWeComCredentials(projectId: string): Promise<WeComCredentials | null> {
  const [corpId, corpSecret, agentIdRaw] = await Promise.all([
    readSecret(projectId, WECOM_CORP_ID),
    readSecret(projectId, WECOM_CORP_SECRET),
    readSecret(projectId, WECOM_AGENT_ID),
  ]);
  const agentId = agentIdRaw ? Number.parseInt(agentIdRaw.trim(), 10) : Number.NaN;
  if (!corpId?.trim() || !corpSecret?.trim() || !Number.isInteger(agentId) || agentId <= 0) {
    return null;
  }
  return {
    corpId: corpId.trim(),
    corpSecret: corpSecret.trim(),
    agentId,
  };
}

export async function loadWeComCallbackConfig(projectId: string): Promise<WeComCallbackConfig | null> {
  const install = await loadWeComInstall(projectId);
  if (!install || !install.hasCallbackConfig) return null;
  const [token, encodingAesKey] = await Promise.all([
    readSecret(projectId, WECOM_CALLBACK_TOKEN),
    readSecret(projectId, WECOM_ENCODING_AES_KEY),
  ]);
  if (!token?.trim() || !encodingAesKey?.trim()) return null;
  return {
    corpId: install.corpId,
    agentId: install.agentId,
    token: token.trim(),
    encodingAesKey: encodingAesKey.trim(),
  };
}

export async function deleteWeComInstall(projectId: string): Promise<void> {
  const [existingCorpId, existingAgentId] = await Promise.all([
    readSecret(projectId, WECOM_CORP_ID).catch(() => null),
    readSecret(projectId, WECOM_AGENT_ID).catch(() => null),
  ]);

  await db
    .delete(chatInstalls)
    .where(and(eq(chatInstalls.platform, 'wecom'), eq(chatInstalls.projectId, projectId)));
  await deleteWeComBindings(projectId);
  await db
    .delete(chatThreads)
    .where(and(eq(chatThreads.platform, 'wecom'), eq(chatThreads.projectId, projectId)));
  await deleteProjectSecrets(projectId, [
    WECOM_CORP_ID,
    WECOM_CORP_SECRET,
    WECOM_AGENT_ID,
    WECOM_CALLBACK_TOKEN,
    WECOM_ENCODING_AES_KEY,
  ]);
  await clearChannelAccessRequests('wecom', projectId);

  if (existingCorpId?.trim()) {
    clearWeComTokenCache(existingCorpId.trim(), existingAgentId?.trim() || undefined);
  }
}

/** Disconnect / project delete: delete install + secrets and clear token cache. */
export async function releaseWeComInstall(projectId: string): Promise<void> {
  await deleteWeComInstall(projectId);
}

/** Replace the allowed sender list; drops requests of the ids it allows. */
export function setWeComAllowedUserIds(projectId: string, ids: string[]): Promise<void> {
  return setChannelAllowedUsers('wecom', projectId, ids);
}
