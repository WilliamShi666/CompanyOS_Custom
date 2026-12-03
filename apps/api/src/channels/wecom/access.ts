/**
 * WeCom's channel access port (`channels/core/channel-access.ts`):
 * install connection, zero-PII REST installation payload, sender parsing, and
 * member profile lookup via `/cgi-bin/user/get` (no unguarded avatar fetch).
 */
import { CHANNELS } from '@kortix/shared/channel-descriptors';
import { type ChannelAccessPort, cleanName } from '../core/channel-access';
import { WeComApiError, wecomGetUser } from './api';
import {
  WECOM_USER_ID,
  type WeComInstall,
  loadWeComCredentials,
  loadWeComInstall,
  wecomRequester,
  wecomScopeId,
  wecomWebhookUrl,
} from './installs';

const PROFILE_TIMEOUT_MS = 3_000;

export function serializeWeComInstallation(install: WeComInstall) {
  return {
    installed: true,
    corp_id: install.corpId,
    agent_id: install.agentId,
    webhook_url: wecomWebhookUrl(install.projectId),
    has_callback_config: install.hasCallbackConfig,
    allowed_user_ids: install.allowedUserIds,
    access_request_count: install.accessRequests.length,
  };
}

function wecomUnreachable(error: unknown): boolean {
  if (error instanceof WeComApiError) {
    return error.status === 0 || error.status === 429 || error.status >= 500;
  }
  return false;
}

export const wecomAccessPort: ChannelAccessPort = {
  platform: 'wecom',
  label: CHANNELS.wecom.label,
  userId: WECOM_USER_ID,
  idDescription: 'WeCom member userid',
  photoTypes: ['image/jpeg', 'image/png', 'image/webp'],

  async connection(projectId) {
    const [install, creds] = await Promise.all([
      loadWeComInstall(projectId),
      loadWeComCredentials(projectId),
    ]);
    return (
      install && {
        scopeId: wecomScopeId(install.corpId, install.agentId),
        credential: creds ? projectId : null,
        lists: install,
      }
    );
  },

  async installation(projectId) {
    const install = await loadWeComInstall(projectId);
    return install && serializeWeComInstallation(install);
  },

  requester: wecomRequester,

  async fetchProfile(projectId, userId) {
    const creds = await loadWeComCredentials(projectId);
    if (!creds) return null;
    try {
      const user = await wecomGetUser(creds, { userId }, { timeoutMs: PROFILE_TIMEOUT_MS });
      if (!user) return null;
      return {
        username: cleanName(user.alias, 64),
        first_name: cleanName(user.name ?? user.alias, 64),
        last_name: null,
        photo: null,
      };
    } catch (error) {
      if (wecomUnreachable(error)) throw error;
      return null;
    }
  },

  async fetchPhoto() {
    return null;
  },
};
