/**
 * Feishu's channel access port (`channels/core/channel-access.ts`):
 * install connection, REST installation payload, sender parsing, and optional
 * contact profile / avatar lookup with graceful degradation when contact scope
 * is not granted to the Feishu app.
 */
import { createHash } from 'node:crypto';
import { CHANNELS } from '@kortix/shared/channel-descriptors';
import { type ChannelAccessPort, cleanName } from '../core/channel-access';
import { readCapped } from '../core/download';
import { FeishuApiError, feishuGetUser } from './api';
import {
  FEISHU_USER_ID,
  feishuRequester,
  loadFeishuCredentials,
  loadFeishuInstall,
} from './installs';

const PROFILE_TIMEOUT_MS = 3_000;

const TRUSTED_AVATAR_HOST_SUFFIXES = [
  '.feishucdn.com',
  '.larksuitecdn.com',
  '.feishu.cn',
  '.larksuite.com',
  '.byteimg.com',
  '.bytedance.com',
];

function isTrustedFeishuAvatarUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return TRUSTED_AVATAR_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
  } catch {
    return false;
  }
}

function feishuUnreachable(error: unknown): boolean {
  if (error instanceof FeishuApiError) {
    return error.status === 0 || error.status === 429 || error.status >= 500;
  }
  return false;
}

export const feishuAccessPort: ChannelAccessPort = {
  platform: 'feishu',
  label: CHANNELS.feishu.label,
  userId: FEISHU_USER_ID,
  idDescription: 'Feishu open_id (ou_...)',
  photoTypes: ['image/jpeg', 'image/png', 'image/webp'],

  async connection(projectId) {
    const [install, creds] = await Promise.all([
      loadFeishuInstall(projectId),
      loadFeishuCredentials(projectId),
    ]);
    return install && { scopeId: install.appId, credential: creds ? projectId : null, lists: install };
  },

  async installation(projectId) {
    const install = await loadFeishuInstall(projectId);
    return (
      install && {
        installed: true,
        app_id: install.appId,
        bot_open_id: install.botOpenId,
        bot_name: install.botName,
        region: install.region,
        allowed_user_ids: install.allowedUserIds,
        access_requests: install.accessRequests,
      }
    );
  },

  requester: feishuRequester,

  async fetchProfile(projectId, userId) {
    const creds = await loadFeishuCredentials(projectId);
    if (!creds) return null;
    try {
      const user = await feishuGetUser(creds, { openId: userId }, { timeoutMs: PROFILE_TIMEOUT_MS });
      if (!user) return null;
      const avatarUrl = user.avatarUrl && isTrustedFeishuAvatarUrl(user.avatarUrl) ? user.avatarUrl : null;
      return {
        username: cleanName(user.enName ?? user.nickname, 64),
        first_name: cleanName(user.name ?? user.enName ?? user.nickname, 64),
        last_name: null,
        photo: avatarUrl
          ? {
              ref: avatarUrl,
              version: createHash('sha256').update(avatarUrl).digest('hex').slice(0, 16),
            }
          : null,
      };
    } catch (error) {
      if (feishuUnreachable(error)) throw error;
      // Missing contact:user.base:readonly scope or hidden user: degrade gracefully to stored/id-only.
      return null;
    }
  },

  async fetchPhoto(_projectId, ref, maxBytes) {
    if (!isTrustedFeishuAvatarUrl(ref)) return null;
    const res = await fetch(ref, { signal: AbortSignal.timeout(5_000) });
    if (res.status === 429 || res.status >= 500) {
      throw new Error(`feishu avatar unavailable (${res.status})`);
    }
    if (!res.ok) return null;
    return readCapped(res, maxBytes);
  },
};
