/**
 * Core types and constants for the WeCom (Enterprise WeChat / 企业微信)
 * HTTP AES-256-CBC callback channel.
 */

export const WECOM_API_ORIGIN = 'https://qyapi.weixin.qq.com';

export const WECOM_MESSAGE_EVENT = 'wecom.message';
export const WECOM_CARD_ACTION_EVENT = 'wecom.card_action';

// ─── Credentials & Callback Configuration ───────────────────────────────────

export interface WeComCredentials {
  corpId: string;
  corpSecret: string;
  agentId: number | string;
}

export interface WeComTokenAuth {
  accessToken: string;
  agentId: number | string;
  corpId?: string;
}

export type WeComAuth = WeComCredentials | WeComTokenAuth;

export interface WeComCallbackConfig {
  corpId: string;
  token: string;
  encodingAesKey: string;
  agentId?: number | string;
}

// ─── Inbound XML Event Models ───────────────────────────────────────────────

export interface WeComSelectedItem {
  questionKey: string;
  optionIds: string[];
}

export interface WeComInboundXmlEvent {
  toUserName: string;
  fromUserName: string;
  createTime: number;
  msgType: string;
  content?: string;
  msgId?: string;
  agentId?: string;
  event?: string;
  eventKey?: string;
  taskId?: string;
  cardType?: string;
  responseCode?: string;
  encrypt?: string;
  selectedItems?: WeComSelectedItem[];
}

export interface WeComTemplateCardEvent extends WeComInboundXmlEvent {
  msgType: 'event';
  event: 'template_card_event';
  eventKey: string;
  taskId: string;
  cardType?: string;
  responseCode?: string;
}

// ─── REST API Models ────────────────────────────────────────────────────────

export interface WeComSendMessageResult {
  msgId?: string;
  responseCode?: string;
  invalidUser?: string;
  invalidParty?: string;
  invalidTag?: string;
  raw: Record<string, unknown>;
}

export interface WeComUserInfo {
  userId: string;
  name?: string;
  alias?: string;
  email?: string;
  bizMail?: string;
  avatar?: string;
  department?: number[];
  position?: string;
  status?: number;
}
