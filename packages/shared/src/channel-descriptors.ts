/**
 * One descriptor per chat channel: the facts the API, the manifest schema and
 * the web read instead of repeating them. To add a channel, add its id and its
 * descriptor here; `tsc` then names every record that needs a value for it.
 *
 * No imports, so the dependency-free manifest constants can read it. Not in the
 * package root: `channel-message.ts` already exports `CHANNEL_PLATFORMS` there.
 */

/** The `platform` of a `channel` connector. The order is the manifest schema's enum order. */
export const CHANNEL_PLATFORM_IDS = ['slack', 'teams', 'email', 'telegram', 'discord', 'phone', 'feishu', 'dingtalk', 'wecom'] as const;
export type ChannelPlatformId = (typeof CHANNEL_PLATFORM_IDS)[number];

interface ChannelDescriptor {
  /** The display name. */
  label: string;
  /** The platform word of a prompt header, `[<envelope> · …]`. Transcripts store it: never rename one. */
  envelope: string;
  /** The `native:<id>` catalog card. Its icon is `/connector-icons/<id>.svg`. */
  catalog: { domain: string; description: string };
  /** The most characters one message holds. */
  messageChars?: number;
  /**
   * Up to `max` option buttons on one question: Teams posts more options as a
   * form, Telegram turns pages of `max`. `dataBytes`: the platform's cap on a
   * button's data.
   */
  buttons?: { max: number; dataBytes?: number };
  /** The token a person pastes to connect. */
  connect?: { tokenPattern: RegExp; tokenPlaceholder: string };
  /** Senders pass an allow-list of these user ids. */
  access?: { userId: RegExp; idPlaceholder: string; idsPlaceholder: string; idInputMode: 'numeric' | 'text' };
}

export const CHANNELS = {
  slack: {
    label: 'Slack',
    envelope: 'Slack',
    catalog: {
      domain: 'slack.com',
      description: 'Message the agent in Slack: mentions, DMs and channels, through the Kortix Slack app.',
    },
  },
  teams: {
    label: 'Microsoft Teams',
    envelope: 'Teams',
    catalog: {
      domain: 'teams.microsoft.com',
      description: 'Message the agent in Microsoft Teams chats and channels, through the Kortix Teams app.',
    },
    buttons: { max: 6 },
  },
  email: {
    label: 'Email',
    envelope: 'Email',
    catalog: { domain: 'email.kortix', description: 'Give the workspace an inbox: people email the agent and it replies.' },
  },
  telegram: {
    label: 'Telegram',
    envelope: 'Telegram',
    catalog: { domain: 'telegram.org', description: 'Message the agent from Telegram through a bot you own.' },
    messageChars: 4096,
    buttons: { max: 6, dataBytes: 64 },
    // A bot token is `<bot id>:<secret>`.
    connect: { tokenPattern: /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/, tokenPlaceholder: '123456789:…' },
    access: {
      userId: /^\d{1,20}$/,
      idPlaceholder: '123456789',
      idsPlaceholder: '123456789, 987654321',
      idInputMode: 'numeric',
    },
  },
  discord: {
    label: 'Discord',
    envelope: 'Discord',
    catalog: {
      domain: 'discord.com',
      description: 'Message the agent in Discord: mentions, DMs and threads, through the Kortix Discord app.',
    },
    messageChars: 2000,
    // A message holds 5 rows of components: one option a row, then one row for ‹ Back, More › and Done.
    buttons: { max: 4, dataBytes: 100 },
    // A user id is a snowflake: 17 to 20 digits.
    access: {
      userId: /^\d{17,20}$/,
      idPlaceholder: '123456789012345678',
      idsPlaceholder: '123456789012345678, 876543210987654321',
      idInputMode: 'numeric',
    },
  },
  phone: {
    label: 'Phone',
    envelope: 'Phone',
    catalog: {
      domain: 'phone.kortix',
      description: 'Give the agent a phone number: people text and call it, and it texts and calls back.',
    },
    // One text message holds 1,600 characters before carriers split it into parts.
    messageChars: 1600,
  },
  feishu: {
    label: 'Feishu',
    envelope: 'Feishu',
    catalog: {
      domain: 'feishu.cn',
      description: 'Message the agent in Feishu / Lark: mentions, DMs, threads and approval cards.',
    },
    messageChars: 4000,
    buttons: { max: 6, dataBytes: 256 },
    access: {
      userId: /^ou_[A-Za-z0-9]{8,64}$/,
      idPlaceholder: 'ou_xxxxxxxxxxxxxxxx',
      idsPlaceholder: 'ou_xxxxxxxxxxxxxxxx, ou_yyyyyyyyyyyyyyyy',
      idInputMode: 'text',
    },
  },
  dingtalk: {
    label: 'DingTalk',
    envelope: 'DingTalk',
    catalog: {
      domain: 'dingtalk.com',
      description: 'Message the agent in DingTalk: Stream long connection, mentions, DMs and interactive approval cards.',
    },
    messageChars: 4000,
    buttons: { max: 6, dataBytes: 256 },
    access: {
      userId: /^[A-Za-z0-9_.-]{2,64}$/,
      idPlaceholder: 'staff_id_12345',
      idsPlaceholder: 'staff_id_1, staff_id_2',
      idInputMode: 'text',
    },
  },
  wecom: {
    label: 'WeCom',
    envelope: 'WeCom',
    catalog: {
      domain: 'work.weixin.qq.com',
      description: 'Message the agent in WeCom (Enterprise WeChat): encrypted callback, DMs and template approval cards.',
    },
    messageChars: 2048,
    buttons: { max: 6, dataBytes: 128 },
    access: {
      userId: /^[A-Za-z0-9_.@-]{1,64}$/,
      idPlaceholder: 'ZhangSan',
      idsPlaceholder: 'ZhangSan, LiSi',
      idInputMode: 'text',
    },
  },
} as const satisfies Record<ChannelPlatformId, ChannelDescriptor>;

/** The reserved slug a channel's built-in connector uses, so a user connector cannot take it. */
export const channelConnectorSlug = <P extends ChannelPlatformId>(platform: P) => `kortix_${platform}` as const;

export const isChannelPlatform = (platform: string): platform is ChannelPlatformId =>
  (CHANNEL_PLATFORM_IDS as readonly string[]).includes(platform);
