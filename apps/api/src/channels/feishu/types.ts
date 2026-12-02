/**
 * Core types and regional endpoint helpers for the Feishu / Lark channel.
 *
 * Region is restricted to `'cn'` (`open.feishu.cn`) and `'intl'`
 * (`open.larksuite.com`); arbitrary origins are never accepted.
 */

export const FEISHU_ORIGINS = {
  cn: 'https://open.feishu.cn',
  intl: 'https://open.larksuite.com',
} as const;

export type FeishuRegion = keyof typeof FEISHU_ORIGINS;

export const FEISHU_MESSAGE_EVENT = 'feishu.message';
export const FEISHU_CARD_ACTION_EVENT = 'feishu.card_action';

export function isFeishuRegion(value: unknown): value is FeishuRegion {
  return value === 'cn' || value === 'intl';
}

export function normalizeFeishuRegion(value: unknown): FeishuRegion {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'intl') return 'intl';
  }
  return 'cn';
}

export function feishuOrigin(region: FeishuRegion = 'cn'): string {
  return FEISHU_ORIGINS[region];
}

export function feishuApiBase(region: FeishuRegion = 'cn'): string {
  return `${FEISHU_ORIGINS[region]}/open-apis`;
}

// ─── Event & Callback Payloads (Schema 2.0) ─────────────────────────────────

export interface FeishuEventHeader {
  event_id: string;
  event_type: string;
  create_time?: string;
  token?: string;
  app_id?: string;
  tenant_key?: string;
}

export interface FeishuUserId {
  union_id?: string;
  user_id?: string;
  open_id?: string;
}

export interface FeishuMention {
  key: string;
  id: FeishuUserId;
  name?: string;
  tenant_key?: string;
}

export interface FeishuInboundMessage {
  message_id: string;
  root_id?: string;
  parent_id?: string;
  thread_id?: string;
  create_time?: string;
  update_time?: string;
  chat_id: string;
  chat_type: 'p2p' | 'group' | string;
  message_type: string;
  content: string;
  mentions?: FeishuMention[];
}

export interface FeishuMessageEventPayload {
  schema?: string;
  header: FeishuEventHeader;
  event: {
    sender: {
      sender_id: FeishuUserId;
      sender_type?: string;
      tenant_key?: string;
    };
    message: FeishuInboundMessage;
  };
}

export interface FeishuCardActionOperator {
  tenant_key?: string;
  user_id?: string;
  open_id: string;
  union_id?: string;
}

export interface FeishuCardActionDetail {
  value?: Record<string, unknown> | string;
  tag?: string;
  option?: string;
  options?: string[];
  form_value?: Record<string, unknown>;
  name?: string;
}

export interface FeishuCardActionContext {
  url?: string;
  preview_token?: string;
  open_message_id?: string;
  open_chat_id?: string;
}

export interface FeishuCardActionPayload {
  schema?: string;
  header: FeishuEventHeader;
  event: {
    operator: FeishuCardActionOperator;
    token?: string;
    action: FeishuCardActionDetail;
    host?: string;
    delivery_type?: string;
    context?: FeishuCardActionContext;
  };
}

export interface FeishuCardCallbackResponse {
  toast?: {
    type?: 'info' | 'success' | 'warning' | 'error';
    content: string;
    i18n?: Record<string, string>;
  };
  card?: {
    type?: 'raw';
    data: Record<string, unknown>;
  };
}

// ─── WebSocket Endpoint Discovery & Client Config ───────────────────────────

export interface FeishuWsClientConfig {
  ReconnectCount?: number;
  /** Seconds between reconnect attempts. */
  ReconnectInterval?: number;
  /** Max random jitter in seconds before first reconnect. */
  ReconnectNonce?: number;
  /** Heartbeat interval in seconds. */
  PingInterval?: number;
}

export interface FeishuWsEndpointResponse {
  code: number;
  msg?: string;
  data?: {
    URL?: string;
    ClientConfig?: FeishuWsClientConfig;
  };
}

// ─── REST API Models ────────────────────────────────────────────────────────

export type FeishuReceiveIdType = 'open_id' | 'user_id' | 'union_id' | 'email' | 'chat_id';

export interface FeishuCredentials {
  region?: FeishuRegion;
  appId: string;
  appSecret: string;
}

export interface FeishuTokenAuth {
  region?: FeishuRegion;
  tenantAccessToken: string;
}

export type FeishuAuth = FeishuCredentials | FeishuTokenAuth;

export interface FeishuBotInfo {
  appName: string;
  openId: string;
  avatarUrl?: string;
  activateStatus?: number;
}

export interface FeishuSendMessageResult {
  messageId: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  chatId?: string;
  createTime?: string;
}

export interface FeishuReactionResult {
  reactionId: string;
  emojiType: string;
}

export interface FeishuUserInfo {
  openId: string;
  userId?: string;
  unionId?: string;
  name?: string;
  enName?: string;
  nickname?: string;
  email?: string;
  avatarUrl?: string;
}
