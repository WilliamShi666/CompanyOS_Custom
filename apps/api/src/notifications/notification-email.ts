// What a notification email says (KRTX-1742): the immediate trigger alert
// and the digest of unread rows. One Kortix shell (lib/email/template.tsx);
// voice rules: .agents/skills/kortix-brand/references/verbal/voice-and-tone.md 5.5.
import type { NotificationKindName } from '@kortix/shared/notification-kinds';
import { config } from '../config';
import { actionButton, renderEmail, renderText, S } from '../lib/email/template';
import type { EmailMessage } from '../lib/email/types';
import { escapeHtml } from '../shared/html';
import { resolveUserLocale, type SupportedLocale } from '../shared/locale';

export type RenderedEmail = Pick<EmailMessage, 'subject' | 'html' | 'text'>;

export interface NotificationEmailItem {
  kind: NotificationKindName;
  title: string;
  body: string;
  /** App path of the subject (`/projects/...`); made absolute here. */
  url: string;
  locale?: string | null;
}

export const KIND_LABELS: Record<NotificationKindName, string> = {
  turn_done: 'Session finished',
  turn_error: 'Session failed',
  question: 'Question waiting',
  permission: 'Approval needed',
  shared: 'Shared with you',
  automation_failed: 'Trigger failing',
  automation_recovered: 'Trigger recovered',
  capture_device_down: 'Computer not recording',
  capture_device_recovered: 'Computer recording again',
  channel_failed: 'Channel failing',
  channel_recovered: 'Channel working again',
};

export const KIND_LABELS_ZH: Record<NotificationKindName, string> = {
  turn_done: '会话已完成',
  turn_error: '会话失败',
  question: '等待回答问题',
  permission: '需要审批',
  shared: '与你共享',
  automation_failed: '触发器失败',
  automation_recovered: '触发器已恢复',
  capture_device_down: '电脑未在录制',
  capture_device_recovered: '电脑已恢复录制',
  channel_failed: '渠道异常',
  channel_recovered: '渠道已恢复',
};

export function kindLabelsFor(locale?: string | null): Record<NotificationKindName, string> {
  return resolveUserLocale({ explicitLocale: locale }) === 'zh' ? KIND_LABELS_ZH : KIND_LABELS;
}

export function kindLabel(kind: NotificationKindName, locale?: string | null): string {
  return kindLabelsFor(locale)[kind];
}

/** The settings pane that holds the per-kind Push and Email switches. */
const SETTINGS_PATH = '/settings/sessions';
const SETTINGS_COPY: Record<SupportedLocale, { linkLabel: string; lead: string; suffix: string }> = {
  en: {
    linkLabel: 'Settings → Notifications',
    lead: 'Change which notifications get email in',
    suffix: '.',
  },
  zh: {
    linkLabel: '设置 → 通知',
    lead: '如需调整哪些通知会发送邮件，请前往',
    suffix: '。',
  },
};

/**
 * An app path as a link that works from a mail client. A notification row
 * keeps the `/projects/…` path that shipped mobile apps parse (push-payload.ts);
 * the email names the canonical web page, `/workspaces/…`.
 */
export function absoluteAppUrl(path: string): string {
  const base = (config.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const rooted = path.startsWith('/') ? path : `/${path}`;
  return `${base}${rooted.replace(/^\/projects(?=[/?#]|$)/, '/workspaces')}`;
}

function message(parts: {
  locale: SupportedLocale;
  subject: string;
  title: string;
  /** Plain sentences; the first one may name the subject in bold. */
  lead: { text: string; strong?: string };
  detail?: string;
  /** What happens next, or what to do. */
  next?: string;
  extra?: { html: string; text: string[] };
  cta: { url: string; label: string };
  /** Why the reader gets this email; always ends with the settings link. */
  note: string;
}): RenderedEmail {
  const settingsUrl = absoluteAppUrl(SETTINGS_PATH);
  const settings = SETTINGS_COPY[parts.locale];
  const { lead } = parts;
  const leadHtml = lead.strong
    ? `<span style="${S.strong}">${escapeHtml(lead.strong)}</span> ${escapeHtml(lead.text)}`
    : escapeHtml(lead.text);
  return {
    subject: parts.subject,
    html: renderEmail({
      title: parts.title,
      body: `
        <p style="${S.p}">${leadHtml}</p>
        ${parts.detail ? `<p style="${S.p}">${escapeHtml(parts.detail)}</p>` : ''}
        ${parts.next ? `<p style="${S.p}">${escapeHtml(parts.next)}</p>` : ''}
        ${parts.extra?.html ?? ''}
        ${actionButton(parts.cta.url, parts.cta.label)}
        <p style="${S.smallNote}">${escapeHtml(parts.note)} ${escapeHtml(settings.lead)} <a href="${escapeHtml(settingsUrl)}" style="${S.strong}text-decoration:underline;">${escapeHtml(settings.linkLabel)}</a>${settings.suffix}</p>
      `,
    }),
    text: renderText({
      title: parts.title,
      paragraphs: [
        lead.strong ? `${lead.strong} ${lead.text}` : lead.text,
        ...(parts.detail ? [parts.detail] : []),
        ...(parts.next ? [parts.next] : []),
        ...(parts.extra?.text ?? []),
      ],
      cta: parts.cta,
      note: `${parts.note} ${settings.lead} ${settings.linkLabel}: ${settingsUrl}`,
    }),
  };
}

/**
 * One trigger alert, sent as it happens. Null for any other kind: those
 * are emailed only in the digest.
 */
export function renderImmediateNotificationEmail(
  item: NotificationEmailItem,
  explicitLocale?: string | null,
): RenderedEmail | null {
  const locale = resolveUserLocale({ explicitLocale: explicitLocale ?? item.locale });
  if (item.kind === 'capture_device_down' || item.kind === 'capture_device_recovered') return renderCaptureEmail(item, locale);
  if (item.kind === 'channel_failed' || item.kind === 'channel_recovered') return renderChannelEmail(item, locale);
  const isZh = locale === 'zh';
  // Loops are triggers (2026-10-28): every trigger alert opens the Triggers page.
  const cta = { url: absoluteAppUrl(item.url), label: isZh ? '打开触发器' : 'Open triggers' };
  // True for the creator, the last editor, a reminder's owner and a project
  // manager who gets the alert because nobody else can read the trigger.
  const note = isZh
    ? '你收到此邮件是因为你创建或编辑了此触发器，或你是该项目的管理员。'
    : 'You get this email because you created or edited this trigger, or you manage its project.';
  if (item.kind === 'automation_failed') {
    return message({
      locale,
      subject: isZh ? `触发器失败：${item.title}` : `Trigger failing: ${item.title}`,
      title: isZh ? '触发器运行失败' : 'A trigger is failing',
      lead: { strong: item.title, text: isZh ? '运行失败。' : 'is failing.' },
      detail: item.body ? (isZh ? `错误：${item.body}` : `Error: ${item.body}`) : undefined,
      next: isZh
        ? '在一次运行成功之前，该触发器将保持失败状态。请打开查看最近一次错误并修复原因。'
        : 'It stays failing until a run succeeds. Open it to see the last error and fix the cause.',
      cta,
      note,
    });
  }
  if (item.kind === 'automation_recovered') {
    return message({
      locale,
      subject: isZh ? `触发器已恢复：${item.title}` : `Trigger working again: ${item.title}`,
      title: isZh ? '触发器已恢复正常' : 'A trigger works again',
      lead: { strong: item.title, text: isZh ? '在失败后已成功运行。' : 'ran successfully after a failure.' },
      next: isZh
        ? '它已恢复正常工作。如果再次失败，你会收到新的提醒。'
        : 'It works again. If it fails again, you get a new alert.',
      cta,
      note,
    });
  }
  return null;
}

/**
 * A channel (an email inbox, a Slack team…) stopped turning its messages into
 * sessions, or works again. Sent to the workspace's managers and the owner of
 * a private inbox (channels/core/delivery-health.ts).
 */
function renderChannelEmail(item: NotificationEmailItem, locale: SupportedLocale): RenderedEmail {
  const isZh = locale === 'zh';
  const cta = { url: absoluteAppUrl(item.url), label: isZh ? '打开连接器' : 'Open connectors' };
  const note = isZh
    ? '你收到此邮件是因为你管理此工作区，或你是该私有收件箱的所有者。'
    : 'You get this email because you manage this workspace or own this inbox.';
  if (item.kind === 'channel_failed') {
    return message({
      locale,
      subject: isZh ? `渠道异常：${item.title}` : `Channel failing: ${item.title}`,
      title: isZh ? '渠道发生异常' : 'A channel is failing',
      lead: {
        strong: item.title,
        text: isZh ? '收到消息但未能启动或继续其会话。' : 'received a message and could not start or continue its session.',
      },
      detail: item.body ? (isZh ? `错误：${item.body}` : `Error: ${item.body}`) : undefined,
      next: isZh
        ? '在问题修复前，发送给该渠道的消息将无法获得回复。请打开查看最近一次错误。'
        : 'Messages to it get no answer until the cause is fixed. Open it to see the last error.',
      cta,
      note,
    });
  }
  return message({
    locale,
    subject: isZh ? `渠道已恢复：${item.title}` : `Channel working again: ${item.title}`,
    title: isZh ? '渠道已恢复正常' : 'A channel works again',
    lead: {
      strong: item.title,
      text: isZh ? '在失败后已成功将消息投递至其会话。' : 'delivered a message to its session after a failure.',
    },
    next: isZh
      ? '它已恢复正常工作。如果再次失败，你会收到新的提醒。'
      : 'It works again. If it fails again, you get a new alert.',
    cta,
    note,
  });
}

/** A Kortix Capture computer stopped recording, or records again. Sent to the people who manage Capture. */
function renderCaptureEmail(item: NotificationEmailItem, locale: SupportedLocale): RenderedEmail {
  const isZh = locale === 'zh';
  const cta = { url: absoluteAppUrl(item.url), label: isZh ? '打开设备' : 'Open devices' };
  const note = isZh
    ? '你收到此邮件是因为你负责管理此账号的 Kortix Capture。'
    : 'You get this email because you manage Kortix Capture for this account.';
  if (item.kind === 'capture_device_down') {
    return message({
      locale,
      subject: isZh ? `电脑未在录制：${item.title}` : `Computer not recording: ${item.title}`,
      title: isZh ? '电脑未在录制' : 'A computer is not recording',
      lead: { strong: item.title, text: isZh ? '当前未在录制。' : 'is not recording.' },
      detail: item.body || undefined,
      next: isZh
        ? '电脑休眠或锁屏不会触发此提醒。请打开设备列表查看原因及修复方法。'
        : 'A sleeping or locked computer does not trigger this alert. Open the device list to see why, and what to fix.',
      cta,
      note,
    });
  }
  return message({
    locale,
    subject: isZh ? `电脑已恢复录制：${item.title}` : `Computer recording again: ${item.title}`,
    title: isZh ? '电脑已恢复录制' : 'A computer records again',
    lead: { strong: item.title, text: isZh ? '已恢复录制。' : 'is recording again.' },
    next: isZh
      ? '无需其他操作。如果再次停止，你会收到新的提醒。'
      : 'No action needed. If it stops again, you get a new alert.',
    cta,
    note,
  });
}

/** One email for a user's unread notifications: up to 10 listed, then "and N more". */
export function renderNotificationDigestEmail(input: {
  items: readonly NotificationEmailItem[];
  more: number;
  locale?: string | null;
}): RenderedEmail {
  const locale = resolveUserLocale({ explicitLocale: input.locale });
  const isZh = locale === 'zh';
  const labels = kindLabelsFor(locale);
  const total = input.items.length + input.more;
  const noun = total === 1 ? 'notification' : 'notifications';
  const rows = input.items.map((item) => ({ ...item, label: labels[item.kind], href: absoluteAppUrl(item.url) }));
  const moreLine =
    input.more > 0 ? (isZh ? `另有 ${input.more} 条未读通知。` : `And ${input.more} more.`) : '';
  const html = rows
    .map((row) => `
        <div style="${S.row}">
          <div style="${S.kicker}margin:0 0 4px;">${escapeHtml(row.label)}</div>
          <a href="${escapeHtml(row.href)}" style="${S.strong}text-decoration:none;">${escapeHtml(row.title)}</a>
          ${row.body ? `<div style="${S.kicker}margin:4px 0 0;word-break:break-word;">${escapeHtml(row.body)}</div>` : ''}
        </div>`)
    .join('');
  return message({
    locale,
    subject: isZh ? `在 Kortix 中查看 ${total} 条未读通知` : `Review ${total} unread ${noun} in Kortix`,
    title: isZh ? `${total} 条未读通知` : `${total} unread ${noun}`,
    lead: {
      text: isZh
        ? total === 1
          ? '这条通知已超过 15 分钟未读。'
          : '这些通知已超过 15 分钟未读。'
        : `${total === 1 ? 'This notification was' : 'These notifications were'} unread for 15 minutes or more.`,
    },
    extra: {
      html: `<div style="margin:0 0 24px;">${html}</div>${moreLine ? `<p style="${S.p}">${escapeHtml(moreLine)}</p>` : ''}`,
      text: [
        ...rows.map((row) => [`${row.label}: ${row.title}`, ...(row.body ? [row.body] : []), row.href].join('\n')),
        ...(moreLine ? [moreLine] : []),
      ],
    },
    cta: { url: absoluteAppUrl('/workspaces'), label: isZh ? '打开 Kortix' : 'Open Kortix' },
    note: isZh
      ? '你收到此邮件是因为你有未读的提问、失败的会话或共享通知。'
      : 'You get this email for unread questions, failed sessions and shares.',
  });
}
