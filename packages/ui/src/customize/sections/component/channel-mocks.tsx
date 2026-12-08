'use client';

/**
 * The previews beside the Email, Telegram, Discord, Phone and Computer heroes
 * (`channel-hero-frame.tsx`), drawn like the Slack and Teams ones: a glimpse
 * of the place the agent shows up, with one person asking and the agent
 * answering. Decorative: the hero's heading and lede say it in words.
 */

import { ChatCircleTextIcon, EnvelopeSimpleIcon, HashIcon, PaperPlaneTiltIcon, TerminalWindowIcon } from '@phosphor-icons/react';
import type { CSSProperties } from 'react';

import { useTranslations } from '../../../i18n';
import { Kortix } from '../../../internal/icons/kortix';

/** Telegram's own colours, so the mock reads as Telegram at a glance: its
 *  blue, the outgoing bubble (light and dark), and white on the blue. */
const TELEGRAM_ACCENT = '#229ed9';
const TELEGRAM_BUBBLE = 'light-dark(#effdde, #2b5278)';
const TELEGRAM_ON_ACCENT = '#ffffff';
const TELEGRAM_UI = {
  '--telegram-accent': TELEGRAM_ACCENT,
  '--telegram-bubble': TELEGRAM_BUBBLE,
  '--telegram-on-accent': TELEGRAM_ON_ACCENT,
} as CSSProperties;

/** Discord's own colours, so the mock reads as Discord at a glance: its blurple, and white on it. */
const DISCORD_UI = { '--discord-accent': '#5865f2', '--discord-on-accent': '#ffffff' } as CSSProperties;

/** Feishu's own colours, so the mock reads as Feishu / Lark at a glance: its brand blue and soft tint. */
const FEISHU_UI = {
  '--feishu-accent': '#3370ff',
  '--feishu-bubble': 'light-dark(#e8f0ff, #1f335c)',
  '--feishu-on-accent': '#ffffff',
} as CSSProperties;

/** DingTalk's own colours, so the mock reads as DingTalk at a glance: its brand blue and soft tint. */
const DINGTALK_UI = {
  '--dingtalk-accent': '#0089ff',
  '--dingtalk-bubble': 'light-dark(#e5f3ff, #183554)',
  '--dingtalk-on-accent': '#ffffff',
} as CSSProperties;

/** WeCom's own colours, so the mock reads as WeCom at a glance: its enterprise blue and soft green bubble. */
const WECOM_UI = {
  '--wecom-accent': '#2782d7',
  '--wecom-bubble': 'light-dark(#e7f7ec, #1d3d2f)',
  '--wecom-on-accent': '#ffffff',
} as CSSProperties;

/** An inbox thread: Maya writes to the project's address and the agent replies in the thread. */
export function EmailThreadMock() {
  const t = useTranslations('connectorPages');
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b px-5 py-3">
        <EnvelopeSimpleIcon className="text-muted-foreground size-4 shrink-0" />
        <p className="text-foreground truncate text-sm font-semibold">{t('mockEmailSubject')}</p>
      </div>
      <div className="flex flex-1 flex-col gap-4 px-5 py-4 text-sm">
        <div className="space-y-1">
          <p className="flex items-baseline gap-2">
            <span className="text-foreground font-semibold">Maya</span>
            <span className="text-muted-foreground truncate text-xs">{t('mockEmailTo')}</span>
          </p>
          <p className="text-foreground text-pretty">{t('mockEmailAsk')}</p>
        </div>
        <div className="bg-muted/40 space-y-1 rounded-md border px-3 py-2.5">
          <p className="flex items-center gap-2">
            <span className="bg-background flex size-5 items-center justify-center rounded-sm border">
              <Kortix className="size-3" />
            </span>
            <span className="text-foreground font-semibold">Kortix</span>
            <span className="text-muted-foreground text-xs">{t('mockEmailReplied')}</span>
          </p>
          <p className="text-foreground text-pretty">{t('mockEmailReply')}</p>
        </div>
      </div>
    </div>
  );
}

/** A Telegram chat with the project's bot. */
export function TelegramChatMock() {
  const t = useTranslations('connectorPages');
  return (
    <div className="flex min-w-0 flex-1 flex-col" style={TELEGRAM_UI}>
      <div className="flex items-center gap-2.5 border-b px-5 py-3">
        <span className="flex size-7 items-center justify-center rounded-full bg-(--telegram-accent)">
          <Kortix className="size-3.5 text-(--telegram-on-accent)" />
        </span>
        <div className="min-w-0">
          <p className="text-foreground text-sm font-semibold">Kortix</p>
          <p className="text-muted-foreground text-xs">{t('mockTelegramBot')}</p>
        </div>
      </div>
      <div className="flex flex-1 flex-col justify-end gap-2.5 px-5 py-4 text-sm">
        <p className="text-foreground ms-auto max-w-[80%] rounded-lg rounded-br-xs bg-(--telegram-bubble) px-3 py-2 text-pretty">
          {t('mockTelegramAsk')}
        </p>
        <p className="text-foreground bg-muted max-w-[80%] rounded-lg rounded-bl-xs px-3 py-2 text-pretty">
          {t('mockTelegramReply')}
        </p>
      </div>
      <div className="mx-5 mb-4 flex h-9 items-center justify-between rounded-full border px-3">
        <span className="bg-muted h-2 w-28 rounded-full" />
        <PaperPlaneTiltIcon className="size-4 shrink-0 text-(--telegram-accent)" />
      </div>
    </div>
  );
}

/** The bot as a Discord mention: the product name, never translated. */
const DISCORD_BOT_MENTION = '@Kortix';

/**
 * A Discord thread started from a mention: Maya asks in `#launch`, the agent
 * answers in the thread Kortix opened on her message.
 */
export function DiscordThreadMock() {
  const t = useTranslations('connectorPages');
  return (
    <div className="flex min-w-0 flex-1 flex-col" style={DISCORD_UI}>
      <div className="flex items-center gap-2 border-b px-5 py-3">
        <HashIcon className="text-muted-foreground size-4 shrink-0" />
        <p className="text-foreground truncate text-sm font-semibold">{t('mockDiscordThread')}</p>
      </div>
      <div className="flex flex-1 flex-col gap-4 px-5 py-4 text-sm">
        <div className="flex gap-2.5">
          <span className="bg-muted text-foreground flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold">
            M
          </span>
          <div className="min-w-0 space-y-0.5">
            <p className="text-foreground font-semibold">Maya</p>
            <p className="text-foreground text-pretty">
              <span className="rounded-sm bg-(--discord-accent)/15 px-0.5 text-(--discord-accent)">{DISCORD_BOT_MENTION}</span> {t('mockDiscordAsk')}
            </p>
            {/* Kortix's own mark on the message: ⏳ while the agent works, ✅ once it answered. */}
            <span className="mt-1 inline-flex items-center gap-1 rounded-md border border-(--discord-accent)/40 bg-(--discord-accent)/10 px-1.5 py-0.5 text-xs text-foreground">
              <span aria-hidden>✅</span>1
            </span>
          </div>
        </div>
        <div className="flex gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-(--discord-accent)">
            <Kortix className="size-3.5 text-(--discord-on-accent)" />
          </span>
          <div className="min-w-0 space-y-0.5">
            <p className="text-foreground font-semibold">Kortix</p>
            <p className="text-foreground text-pretty">{t('mockDiscordReply')}</p>
          </div>
        </div>
      </div>
    </div>
  );
}

/** A Feishu / Lark chat thread: Maya asks the bot in a group or DM and the agent replies. */
export function FeishuChatMock() {
  const t = useTranslations('connectorPages');
  return (
    <div className="flex min-w-0 flex-1 flex-col" style={FEISHU_UI}>
      <div className="flex items-center gap-2.5 border-b px-5 py-3">
        <span className="flex size-7 items-center justify-center rounded-full bg-(--feishu-accent)">
          <Kortix className="size-3.5 text-(--feishu-on-accent)" />
        </span>
        <div className="min-w-0">
          <p className="text-foreground text-sm font-semibold">Kortix</p>
          <p className="text-muted-foreground text-xs">{t('mockFeishuBot')}</p>
        </div>
      </div>
      <div className="flex flex-1 flex-col justify-end gap-2.5 px-5 py-4 text-sm">
        <p className="text-foreground ms-auto max-w-[80%] rounded-lg rounded-br-xs bg-(--feishu-bubble) px-3 py-2 text-pretty">
          {t('mockFeishuAsk')}
        </p>
        <p className="text-foreground bg-muted max-w-[80%] rounded-lg rounded-bl-xs px-3 py-2 text-pretty">
          {t('mockFeishuReply')}
        </p>
      </div>
      <div className="mx-5 mb-4 flex h-9 items-center justify-between rounded-full border px-3">
        <span className="bg-muted h-2 w-28 rounded-full" />
        <PaperPlaneTiltIcon className="size-4 shrink-0 text-(--feishu-accent)" />
      </div>
    </div>
  );
}

/** A DingTalk chat thread: a teammate mentions the bot in a group or DM and the agent replies. */
export function DingTalkChatMock() {
  const t = useTranslations('connectorPages');
  return (
    <div className="flex min-w-0 flex-1 flex-col" style={DINGTALK_UI}>
      <div className="flex items-center gap-2.5 border-b px-5 py-3">
        <span className="flex size-7 items-center justify-center rounded-full bg-(--dingtalk-accent)">
          <Kortix className="size-3.5 text-(--dingtalk-on-accent)" />
        </span>
        <div className="min-w-0">
          <p className="text-foreground text-sm font-semibold">Kortix</p>
          <p className="text-muted-foreground text-xs">{t('mockDingtalkBot')}</p>
        </div>
      </div>
      <div className="flex flex-1 flex-col justify-end gap-2.5 px-5 py-4 text-sm">
        <p className="text-foreground ms-auto max-w-[80%] rounded-lg rounded-br-xs bg-(--dingtalk-bubble) px-3 py-2 text-pretty">
          {t('mockDingtalkAsk')}
        </p>
        <p className="text-foreground bg-muted max-w-[80%] rounded-lg rounded-bl-xs px-3 py-2 text-pretty">
          {t('mockDingtalkReply')}
        </p>
      </div>
      <div className="mx-5 mb-4 flex h-9 items-center justify-between rounded-full border px-3">
        <span className="bg-muted h-2 w-28 rounded-full" />
        <PaperPlaneTiltIcon className="size-4 shrink-0 text-(--dingtalk-accent)" />
      </div>
    </div>
  );
}

/** A WeCom work chat: a colleague messages the self-built app and the agent replies with a card. */
export function WeComChatMock() {
  const t = useTranslations('connectorPages');
  return (
    <div className="flex min-w-0 flex-1 flex-col" style={WECOM_UI}>
      <div className="flex items-center gap-2.5 border-b px-5 py-3">
        <span className="flex size-7 items-center justify-center rounded-full bg-(--wecom-accent)">
          <Kortix className="size-3.5 text-(--wecom-on-accent)" />
        </span>
        <div className="min-w-0">
          <p className="text-foreground text-sm font-semibold">Kortix</p>
          <p className="text-muted-foreground text-xs">{t('mockWecomBot')}</p>
        </div>
      </div>
      <div className="flex flex-1 flex-col justify-end gap-2.5 px-5 py-4 text-sm">
        <p className="text-foreground ms-auto max-w-[80%] rounded-lg rounded-br-xs bg-(--wecom-bubble) px-3 py-2 text-pretty">
          {t('mockWecomAsk')}
        </p>
        <p className="text-foreground bg-muted max-w-[80%] rounded-lg rounded-bl-xs px-3 py-2 text-pretty">
          {t('mockWecomReply')}
        </p>
      </div>
      <div className="mx-5 mb-4 flex h-9 items-center justify-between rounded-full border px-3">
        <span className="bg-muted h-2 w-28 rounded-full" />
        <PaperPlaneTiltIcon className="size-4 shrink-0 text-(--wecom-accent)" />
      </div>
    </div>
  );
}

/** A terminal on the person's own machine: the agent reads files, runs a command and uses an app. */
export function ComputerTerminalMock() {
  const t = useTranslations('connectorPages');
  const lines: Array<{ prompt?: boolean; text: string; muted?: boolean }> = [
    { prompt: true, text: t('mockComputerFiles') },
    { text: t('mockComputerFilesResult'), muted: true },
    { prompt: true, text: 'npm test' },
    { text: t('mockComputerTestsResult'), muted: true },
    { prompt: true, text: t('mockComputerScreen') },
    { text: t('mockComputerScreenResult'), muted: true },
  ];
  return (
    // A terminal is dark in both themes, so its tokens resolve under `dark`.
    <div className="dark bg-background text-foreground flex min-w-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b px-4 py-2.5">
        <TerminalWindowIcon className="text-muted-foreground size-4 shrink-0" />
        <p className="text-muted-foreground truncate font-mono text-xs">{t('mockComputerTitle')}</p>
      </div>
      <div className="flex flex-1 flex-col gap-1.5 px-4 py-4 font-mono text-xs">
        {lines.map((line, index) => (
          <p key={index} className={line.muted ? 'text-muted-foreground' : 'text-foreground'}>
            {line.prompt ? <span className="text-kortix-green">● </span> : <span>{'  '}</span>}
            {line.text}
          </p>
        ))}
      </div>
    </div>
  );
}

/** A text conversation on the workspace's number: Maya texts, the agent texts back. Neutral: a phone number is no brand. */
export function PhoneTextMock() {
  const t = useTranslations('connectorPages');
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="flex items-center gap-2.5 border-b px-5 py-3">
        <span className="bg-muted flex size-7 items-center justify-center rounded-full">
          <ChatCircleTextIcon className="text-muted-foreground size-3.5" />
        </span>
        <div className="min-w-0">
          <p className="text-foreground text-sm font-semibold">{t('mockPhoneContact')}</p>
          <p className="text-muted-foreground text-xs tabular-nums">+1 415 555 0123</p>
        </div>
      </div>
      <div className="flex flex-1 flex-col justify-end gap-2.5 px-5 py-4 text-sm">
        <p className="text-foreground bg-muted max-w-[80%] rounded-lg rounded-bl-xs px-3 py-2 text-pretty">{t('mockPhoneAsk')}</p>
        <p className="bg-primary text-primary-foreground ms-auto max-w-[80%] rounded-lg rounded-br-xs px-3 py-2 text-pretty">
          {t('mockPhoneReply')}
        </p>
      </div>
      <div className="mx-5 mb-4 flex h-9 items-center justify-between rounded-full border px-3">
        <span className="bg-muted h-2 w-28 rounded-full" />
        <PaperPlaneTiltIcon className="text-muted-foreground size-4 shrink-0" />
      </div>
    </div>
  );
}
