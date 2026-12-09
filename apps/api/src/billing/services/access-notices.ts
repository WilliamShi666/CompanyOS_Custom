/**
 * Notices before and after an Enterprise license ends
 * (.agents/skills/billing/references/plans-and-access.md): a license never
 * ends silently.
 *
 *   license  30, 7 and 1 days before a term that does not renew, and when it ends
 *
 * Each notice goes to the account's billing managers (owners and admins) and to
 * Kortix sales (`DEMO_LEAD_NOTIFY_EMAIL`), once: a claim row in
 * `chat_event_dedup` makes it once-only across replicas and sweeps.
 */
import { logger } from '../../lib/logger';
import { chatEventDedup } from '@kortix/db';
import { config } from '../../config';
import { actionButton, renderEmail, renderText, S } from '../../lib/email/template';
import { db } from '../../shared/db';
import { escapeHtml } from '../../shared/html';
import { resolveUserLocale, type SupportedLocale } from '../../shared/locale';
import { billingPaneUrl, emailBillingManagers, sendAlertEmail } from './owner-alerts';
import { ACCESS_GRACE_DAYS } from './resolve-billing';

const DAY_MS = 24 * 60 * 60 * 1000;
export async function claimOnce(key: string): Promise<boolean> {
  const claimed = await db
    .insert(chatEventDedup)
    .values({ eventId: key, expiresAt: new Date(Date.now() + 120 * DAY_MS) })
    .onConflictDoNothing({ target: chatEventDedup.eventId })
    .returning({ eventId: chatEventDedup.eventId });
  return claimed.length > 0;
}

function formatDate(iso: string, locale: SupportedLocale = 'en'): string {
  return new Date(iso).toLocaleDateString(locale === 'zh' ? 'zh-CN' : 'en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

type Notice = { subject: string; title: string; paragraphs: string[]; cta: string };

async function send(
  accountId: string,
  category: string,
  notice: (accountName: string, locale: SupportedLocale) => Notice,
  explicitLocale?: string | null,
): Promise<number> {
  const url = billingPaneUrl(accountId);
  const locale = resolveUserLocale({ explicitLocale });
  let accountLabel = accountId;
  const sent = await emailBillingManagers(accountId, (accountName) => {
    accountLabel = accountName;
    const n = notice(accountName, locale);
    return {
      subject: n.subject,
      category,
      html: renderEmail({
        title: n.title,
        body: `${n.paragraphs.map((p) => `<p style="${S.p}">${escapeHtml(p)}</p>`).join('')}${actionButton(url, n.cta)}`,
      }),
      text: renderText({ title: n.title, paragraphs: n.paragraphs, cta: { url, label: n.cta } }),
    };
  });
  // Kortix sales hears about every one, so an expiring contract customer gets a call, not just an email.
  const ops = (config.DEMO_LEAD_NOTIFY_EMAIL || '').split(',').map((e) => e.trim()).filter(Boolean);
  if (ops.length > 0) {
    const n = notice(accountLabel, 'en');
    await sendAlertEmail({
      to: ops,
      subject: `[Kortix billing] ${n.subject}`,
      category: `${category}-ops`,
      html: renderEmail({
        title: n.title,
        body: `<p style="${S.p}">Account <span style="${S.strong}">${escapeHtml(accountLabel)}</span> (${escapeHtml(accountId)}).</p>${n.paragraphs.map((p) => `<p style="${S.p}">${escapeHtml(p)}</p>`).join('')}`,
      }),
      text: renderText({ title: n.title, paragraphs: [`Account ${accountLabel} (${accountId}).`, ...n.paragraphs] }),
    }).catch((err) => logger.warn('[access-notices] ops email failed', { error: (err as Error).message }));
  }
  return sent;
}

export function renderContractEndingNotice(input: {
  accountName: string;
  endsAt: string;
  left: number;
  locale?: string | null;
}): Notice {
  const locale = resolveUserLocale({ explicitLocale: input.locale });
  const dateText = formatDate(input.endsAt, locale);
  if (locale === 'zh') {
    return {
      subject: `${input.accountName}：你的企业版许可证将在 ${input.left} 天后到期`,
      title: `你的企业版许可证将于 ${dateText} 到期`,
      paragraphs: [
        `${input.accountName} 的企业版许可证将于 ${dateText} 到期，且不会自动续期。`,
        `请联系我们续期。若未续期，企业版功能将关闭；SSO 和 SCIM 将继续保留 ${ACCESS_GRACE_DAYS} 天。积分与当前方案不受影响。`,
      ],
      cta: '打开账单设置',
    };
  }
  return {
    subject: `${input.accountName}: your Enterprise license ends in ${input.left} day${input.left === 1 ? '' : 's'}`,
    title: `Your Enterprise license ends ${dateText}`,
    paragraphs: [
      `The Enterprise license of ${input.accountName} ends on ${dateText} and does not renew on its own.`,
      `Contact us to renew. Without a renewal the Enterprise features turn off; SSO and SCIM stay on for ${ACCESS_GRACE_DAYS} more days. Credits and the plan are not affected.`,
    ],
    cta: 'Open billing',
  };
}

export function renderContractEndedNotice(input: {
  accountName: string;
  graceEnds: string;
  locale?: string | null;
}): Notice {
  const locale = resolveUserLocale({ explicitLocale: input.locale });
  const dateText = formatDate(input.graceEnds, locale);
  if (locale === 'zh') {
    return {
      subject: `${input.accountName}：你的企业版许可证已到期`,
      title: '你的企业版许可证已到期',
      paragraphs: [
        `${input.accountName} 的企业版许可证已到期，企业版功能现已关闭。积分与当前方案不受影响。`,
        `SSO 和 SCIM 将继续保留至 ${dateText}。请联系我们续期。`,
      ],
      cta: '打开账单设置',
    };
  }
  return {
    subject: `${input.accountName}: your Enterprise license has ended`,
    title: 'Your Enterprise license has ended',
    paragraphs: [
      `The Enterprise license of ${input.accountName} has ended, so its Enterprise features are off. Credits and the plan are not affected.`,
      `SSO and SCIM stay on until ${dateText}. Contact us to renew.`,
    ],
    cta: 'Open billing',
  };
}

export async function notifyContractEnding(accountId: string, endsAt: string, left: number, locale?: string | null) {
  return send(
    accountId,
    'billing-contract-ending',
    (accountName, resolvedLocale) => renderContractEndingNotice({ accountName, endsAt, left, locale: resolvedLocale }),
    locale,
  );
}

export async function notifyContractEnded(accountId: string, graceEnds: string, locale?: string | null) {
  return send(
    accountId,
    'billing-contract-ended',
    (accountName, resolvedLocale) => renderContractEndedNotice({ accountName, graceEnds, locale: resolvedLocale }),
    locale,
  );
}
