// Auth email bodies — magic link, signup confirmation, password recovery,
// email change, reauthentication code.
//
// GoTrue can only render its own plain templates and can only send over SMTP.
// Routing it through the send-email hook means these use the same Kortix shell,
// the same sender identity and the same provider chain as invites, so an
// operator who configures Resend or SES (no SMTP anywhere) still gets working
// magic links.
import { actionButton, renderEmail, renderText, S } from '../../lib/email/template';
import { escapeHtml } from '../../shared/html';
import { resolveUserLocale, type SupportedLocale } from '../../shared/locale';

export type AuthEmailActionType =
  | 'signup'
  | 'invite'
  | 'magiclink'
  | 'recovery'
  | 'email_change'
  | 'email_change_current'
  | 'email_change_new'
  | 'reauthentication';

export interface AuthEmailContent {
  subject: string;
  html: string;
  text: string;
  category: string;
}

interface Copy {
  subject: string;
  title: string;
  lead: string;
  cta: string;
  note: string;
}

const COPY: Record<SupportedLocale, Record<Exclude<AuthEmailActionType, 'reauthentication'>, Copy>> = {
  en: {
    signup: {
      subject: 'Confirm your email',
      title: 'Confirm your email address',
      lead: 'Confirm this address to finish creating your Kortix account.',
      cta: 'Confirm email',
      note: 'If you did not create a Kortix account, you can ignore this email.',
    },
    invite: {
      subject: 'You have been invited to Kortix',
      title: 'You have been invited',
      lead: 'Accept the invitation to create your Kortix account.',
      cta: 'Accept invite',
      note: 'If you were not expecting this invitation, you can ignore this email.',
    },
    magiclink: {
      subject: 'Your Kortix sign-in link',
      title: 'Sign in to Kortix',
      lead: 'Use the link below to sign in. It expires shortly and can be used once.',
      cta: 'Sign in',
      note: 'If you did not request this link, you can ignore this email.',
    },
    recovery: {
      subject: 'Reset your Kortix password',
      title: 'Reset your password',
      lead: 'Use the link below to choose a new password.',
      cta: 'Reset password',
      note: 'If you did not request a password reset, you can ignore this email.',
    },
    email_change: {
      subject: 'Confirm your new email address',
      title: 'Confirm your new email address',
      lead: 'Confirm this change to move your Kortix account to the new address.',
      cta: 'Confirm change',
      note: 'If you did not request this change, reset your password immediately.',
    },
    email_change_current: {
      subject: 'Confirm your email change',
      title: 'Confirm your email change',
      lead: 'Confirm from your current address to move your Kortix account.',
      cta: 'Confirm change',
      note: 'If you did not request this change, reset your password immediately.',
    },
    email_change_new: {
      subject: 'Confirm your new email address',
      title: 'Confirm your new email address',
      lead: 'Confirm this address to finish moving your Kortix account to it.',
      cta: 'Confirm change',
      note: 'If you did not request this change, you can ignore this email.',
    },
  },
  zh: {
    signup: {
      subject: '确认你的邮箱',
      title: '确认你的邮箱地址',
      lead: '请确认此邮箱地址，以完成 Kortix 账号注册。',
      cta: '确认邮箱',
      note: '如果你没有注册 Kortix 账号，可以忽略此邮件。',
    },
    invite: {
      subject: '你已受邀加入 Kortix',
      title: '你已收到邀请',
      lead: '接受邀请以创建你的 Kortix 账号。',
      cta: '接受邀请',
      note: '如果你并不期待此邀请，可以忽略此邮件。',
    },
    magiclink: {
      subject: '你的 Kortix 登录链接',
      title: '登录 Kortix',
      lead: '请使用下方链接登录。该链接很快就会过期，且仅可使用一次。',
      cta: '登录',
      note: '如果你没有请求此链接，可以忽略此邮件。',
    },
    recovery: {
      subject: '重置你的 Kortix 密码',
      title: '重置密码',
      lead: '请使用下方链接设置新密码。',
      cta: '重置密码',
      note: '如果你没有请求重置密码，可以忽略此邮件。',
    },
    email_change: {
      subject: '确认你的新邮箱地址',
      title: '确认你的新邮箱地址',
      lead: '请确认此变更，以将你的 Kortix 账号迁移至新邮箱地址。',
      cta: '确认变更',
      note: '如果你没有请求此变更，请立即重置你的密码。',
    },
    email_change_current: {
      subject: '确认你的邮箱变更',
      title: '确认你的邮箱变更',
      lead: '请通过当前邮箱确认此操作，以迁移你的 Kortix 账号。',
      cta: '确认变更',
      note: '如果你没有请求此变更，请立即重置你的密码。',
    },
    email_change_new: {
      subject: '确认你的新邮箱地址',
      title: '确认你的新邮箱地址',
      lead: '请确认此邮箱地址，以完成 Kortix 账号迁移。',
      cta: '确认变更',
      note: '如果你没有请求此变更，可以忽略此邮件。',
    },
  },
};

/** Six-digit code flow — no link is issued for reauthentication. */
function renderCode(token: string, locale: SupportedLocale): AuthEmailContent {
  const isZh = locale === 'zh';
  const lead = isZh ? '请输入此验证码以确认是你本人操作。' : 'Enter this code to confirm it is you.';
  const title = isZh ? '确认这是你本人' : 'Confirm it is you';
  const note = isZh
    ? '该验证码很快就会过期。如果你没有请求此验证码，可以忽略此邮件。'
    : 'The code expires shortly. If you did not request it, you can ignore this email.';
  const body = `
    <p style="${S.p}">${escapeHtml(lead)}</p>
    <div style="${S.chipWrap}"><span style="${S.code}">${escapeHtml(token)}</span></div>
    <p style="${S.smallNote}">
      ${escapeHtml(note)}
    </p>
  `;
  return {
    subject: isZh ? '你的 Kortix 验证码' : 'Your Kortix confirmation code',
    html: renderEmail({ title, body }),
    text: renderText({
      title,
      paragraphs: [lead],
      code: token,
      note,
    }),
    category: 'auth-reauthentication',
  };
}

export function renderAuthEmail(input: {
  actionType: AuthEmailActionType;
  actionUrl: string;
  token: string;
  locale?: string | null;
}): AuthEmailContent {
  const locale = resolveUserLocale({ explicitLocale: input.locale });
  if (input.actionType === 'reauthentication') return renderCode(input.token, locale);

  const copy = COPY[locale][input.actionType];
  const code = input.actionType === 'signup' || input.actionType === 'magiclink' ? input.token : undefined;
  const codePrompt = locale === 'zh' ? '或在登录页面输入此验证码：' : 'Or enter this code on the sign-in screen:';
  const body = `
    <p style="${S.p}">${escapeHtml(copy.lead)}</p>
    ${actionButton(input.actionUrl, copy.cta)}
    ${code ? `<p style="${S.p}">${escapeHtml(codePrompt)}</p><div style="${S.chipWrap}"><span style="${S.code}">${escapeHtml(code)}</span></div>` : ''}
    <p style="${S.smallNote}">${escapeHtml(copy.note)}</p>
  `;
  return {
    subject: copy.subject,
    html: renderEmail({ title: copy.title, body }),
    text: renderText({
      title: copy.title,
      paragraphs: [copy.lead],
      cta: { url: input.actionUrl, label: copy.cta },
      code,
      note: copy.note,
    }),
    category: `auth-${input.actionType.replace(/_/g, '-')}`,
  };
}
