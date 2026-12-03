/**
 * Core types and constants for the DingTalk Stream channel.
 *
 * DingTalk Stream uses a zero-dependency JSON WebSocket transport obtained via
 * `POST https://api.dingtalk.com/v1.0/gateway/connections/open`.
 */

export const DINGTALK_API_ORIGIN = 'https://api.dingtalk.com';

export const DINGTALK_MESSAGE_EVENT = 'dingtalk.message';
export const DINGTALK_CARD_ACTION_EVENT = 'dingtalk.card_action';

export const DINGTALK_TOPIC_BOT_MESSAGE = '/v1.0/im/bot/messages/get';
export const DINGTALK_TOPIC_CARD_CALLBACK = '/v1.0/card/instances/callback';

// ─── Stream Protocol Frames ─────────────────────────────────────────────────

export type DingTalkStreamFrameType = 'SYSTEM' | 'CALLBACK' | 'EVENT';

export interface DingTalkStreamFrameHeaders {
  appId?: string;
  connectionId?: string;
  contentType?: string;
  messageId: string;
  time?: string;
  topic: string;
  [key: string]: string | undefined;
}

export interface DingTalkStreamFrame {
  specVersion: string;
  type: DingTalkStreamFrameType;
  headers: DingTalkStreamFrameHeaders;
  data: string;
}

export interface DingTalkStreamAck {
  code: number;
  headers: {
    contentType: string;
    messageId: string;
  };
  message: string;
  data: string;
}

export interface DingTalkStreamSubscription {
  type: 'CALLBACK' | 'EVENT';
  topic: string;
}

export interface DingTalkStreamConnectionInfo {
  endpoint: string;
  ticket: string;
}

// ─── Bot Message & Interactive Card Callback Payloads ───────────────────────

export interface DingTalkAtUser {
  dingtalkId?: string;
  staffId?: string;
}

export interface DingTalkRichTextItem {
  text?: string;
  downloadCode?: string;
  pictureDownloadCode?: string;
  type?: string;
}

export interface DingTalkBotMessagePayload {
  msgId?: string;
  msgtype?: string;
  text?: {
    content?: string;
  };
  content?: {
    richText?: DingTalkRichTextItem[];
    downloadCode?: string;
    fileName?: string;
  } & Record<string, unknown>;
  conversationId: string;
  /** `'1'` = 1:1 DM, `'2'` = group chat. */
  conversationType: '1' | '2' | string;
  conversationTitle?: string;
  senderId?: string;
  senderStaffId?: string;
  senderNick?: string;
  senderCorpId?: string;
  chatbotCorpId?: string;
  chatbotUserId?: string;
  robotCode?: string;
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  createAt?: number;
  isAdmin?: boolean;
  isInAtList?: boolean;
  atUsers?: DingTalkAtUser[];
}

export interface DingTalkCardCallbackPayload {
  outTrackId?: string;
  cardInstanceId?: string;
  corpId?: string;
  userId?: string;
  userIdType?: number;
  /** JSON-encoded card callback payload, typically `{ cardPrivateData: { actionIds, params } }`. */
  content?: string;
  value?: Record<string, unknown> | string;
  spaceType?: string;
  spaceId?: string;
  conversationId?: string;
  openConversationId?: string;
  robotCode?: string;
}

export interface DingTalkCardCallbackResponse {
  cardData?: {
    cardParamMap?: Record<string, string>;
  };
  userPrivateData?: {
    cardParamMap?: Record<string, string>;
  };
  toast?: {
    type?: 'info' | 'success' | 'warning' | 'error';
    content: string;
  };
  card?: Record<string, unknown>;
}

// ─── Credentials & REST Models ──────────────────────────────────────────────

export interface DingTalkCredentials {
  appKey: string;
  appSecret: string;
  robotCode?: string;
}

export interface DingTalkTokenAuth {
  accessToken: string;
  robotCode?: string;
}

export type DingTalkAuth = DingTalkCredentials | DingTalkTokenAuth;

export interface DingTalkSendMessageResult {
  processQueryKey?: string;
  invalidStaffIdList?: string[];
  flowControlledStaffIdList?: string[];
  raw: Record<string, unknown>;
}
