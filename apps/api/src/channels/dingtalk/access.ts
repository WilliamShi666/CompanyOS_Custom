/**
 * DingTalk's channel access port (`channels/core/channel-access.ts`):
 * install connection, zero-PII REST installation payload, and sender parsing.
 */
import { CHANNELS } from '@kortix/shared/channel-descriptors';
import type { ChannelAccessPort } from '../core/channel-access';
import {
  DINGTALK_USER_ID,
  type DingTalkInstall,
  dingtalkRequester,
  loadDingTalkCredentials,
  loadDingTalkInstall,
} from './installs';

export function serializeDingTalkInstallation(install: DingTalkInstall) {
  return {
    installed: true,
    app_key: install.appKey,
    robot_code: install.robotCode,
    allowed_user_ids: install.allowedUserIds,
    access_request_count: install.accessRequests.length,
  };
}

export const dingtalkAccessPort: ChannelAccessPort = {
  platform: 'dingtalk',
  label: CHANNELS.dingtalk.label,
  userId: DINGTALK_USER_ID,
  idDescription: 'DingTalk staff ID',
  photoTypes: ['image/jpeg', 'image/png', 'image/webp'],

  async connection(projectId) {
    const [install, creds] = await Promise.all([
      loadDingTalkInstall(projectId),
      loadDingTalkCredentials(projectId),
    ]);
    return install && { scopeId: install.appKey, credential: creds ? projectId : null, lists: install };
  },

  async installation(projectId) {
    const install = await loadDingTalkInstall(projectId);
    return install && serializeDingTalkInstallation(install);
  },

  requester: dingtalkRequester,

  async fetchProfile() {
    // Contact lookup requires separate org contact scopes; stored sender names
    // captured on inbound access requests are served by the access core.
    return null;
  },

  async fetchPhoto() {
    return null;
  },
};
