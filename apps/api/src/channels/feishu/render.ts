/**
 * Pure message text extraction and Feishu Interactive Card builders for
 * approval cards, question cards (`kq:`), and command menu cards (`kc:`).
 *
 * Pure module: no network, no database.
 */

import type { FeishuMention } from './types';

export const FEISHU_MAX_MESSAGE_CHARS = 4000;
const APPROVAL_VALUE_MAX = 300;
const APPROVAL_CONTEXT_MAX = 2000;

export type FeishuCard = Record<string, unknown>;
type FeishuCardElement = Record<string, unknown>;
export type FeishuCardLocale = 'zh' | 'en';

function resolveLocale(locale?: string | null): FeishuCardLocale {
  if (!locale) return 'zh';
  const normalized = locale.trim().toLowerCase();
  if (normalized === 'en' || normalized.startsWith('en-') || normalized.startsWith('en_')) {
    return 'en';
  }
  return 'zh';
}

/**
 * Clip `text` to at most `maxChars` UTF-16 code units without splitting a
 * surrogate pair (emoji / astral characters). Appends `…` when truncated.
 */
export function clipFeishuText(text: string, maxChars: number = FEISHU_MAX_MESSAGE_CHARS): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return '…';
  let cut = text.slice(0, maxChars - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) {
    cut = cut.slice(0, -1);
  }
  return `${cut}…`;
}

// ─── Inbound Text Extraction (`text` & `post`) ──────────────────────────────

interface PostNode {
  tag?: string;
  text?: string;
  href?: string;
  user_id?: string;
  user_name?: string;
}

interface PostBlock {
  title?: string;
  content?: unknown;
}

function selectPostBlock(parsed: Record<string, unknown>): PostBlock | null {
  if (Array.isArray(parsed.content) || typeof parsed.title === 'string') {
    return parsed as PostBlock;
  }
  // Feishu `post` messages may wrap content in locale keys (`zh_cn`, `en_us`, `ja_jp`).
  for (const key of ['zh_cn', 'en_us', 'ja_jp']) {
    const candidate = parsed[key];
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      return candidate as PostBlock;
    }
  }
  for (const value of Object.values(parsed)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const obj = value as PostBlock;
      if (Array.isArray(obj.content) || typeof obj.title === 'string') {
        return obj;
      }
    }
  }
  return null;
}

function extractPostParagraphs(
  block: PostBlock,
  botOpenId?: string,
): { text: string; mentionedBotInPost: boolean } {
  let mentionedBotInPost = false;
  const lines: string[] = [];

  if (typeof block.title === 'string' && block.title.trim()) {
    lines.push(block.title.trim());
  }

  if (Array.isArray(block.content)) {
    for (const paragraph of block.content) {
      if (!Array.isArray(paragraph)) continue;
      const parts: string[] = [];
      for (const rawNode of paragraph) {
        if (!rawNode || typeof rawNode !== 'object') continue;
        const node = rawNode as PostNode;
        switch (node.tag) {
          case 'text':
          case 'md':
          case 'code_block':
            if (typeof node.text === 'string') parts.push(node.text);
            break;
          case 'a': {
            const label = typeof node.text === 'string' ? node.text.trim() : '';
            const href = typeof node.href === 'string' ? node.href.trim() : '';
            if (label && href && label !== href) {
              parts.push(`${label} (${href})`);
            } else if (label || href) {
              parts.push(label || href);
            }
            break;
          }
          case 'at': {
            const uid = typeof node.user_id === 'string' ? node.user_id : '';
            if (botOpenId && uid === botOpenId) {
              mentionedBotInPost = true;
            } else if (uid && uid !== 'all') {
              const name = typeof node.user_name === 'string' && node.user_name.trim() ? node.user_name.trim() : uid;
              parts.push(`@${name}`);
            } else if (uid === 'all') {
              parts.push('@all');
            }
            break;
          }
          default:
            break;
        }
      }
      const line = parts.join('').replace(/[ \t]{2,}/g, ' ').trim();
      if (line) lines.push(line);
    }
  }

  return { text: lines.join('\n'), mentionedBotInPost };
}

/**
 * Extract plain text from a Feishu `text` or `post` message payload, strip
 * `@_user_N` bot mentions, and report whether the bot was mentioned.
 */
export function extractFeishuMessageText(
  msgType: string,
  contentJson: string,
  mentions?: readonly FeishuMention[],
  botOpenId?: string,
): { text: string; mentionedBot: boolean } {
  let parsed: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(contentJson);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { text: '', mentionedBot: false };
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    return { text: '', mentionedBot: false };
  }

  let text = '';
  let mentionedBot = false;

  if (msgType === 'text') {
    text = typeof parsed.text === 'string' ? parsed.text : '';
  } else if (msgType === 'post') {
    const block = selectPostBlock(parsed);
    if (block) {
      const extracted = extractPostParagraphs(block, botOpenId);
      text = extracted.text;
      if (extracted.mentionedBotInPost) mentionedBot = true;
    }
  } else {
    return { text: '', mentionedBot: false };
  }

  if (mentions && mentions.length > 0) {
    for (const mention of mentions) {
      if (!mention?.key) continue;
      const isBot = Boolean(botOpenId && mention.id?.open_id === botOpenId);
      if (isBot) {
        mentionedBot = true;
        text = text.split(mention.key).join('');
      } else if (mention.name) {
        text = text.split(mention.key).join(`@${mention.name}`);
      }
    }
  }

  // Collapse double spaces introduced by stripping inline `@_user_N` placeholders while keeping newlines.
  const cleaned = text
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { text: cleaned, mentionedBot };
}

// ─── Structured Card Action Payloads ────────────────────────────────────────

export type FeishuCardActionValue =
  | { k: 'ka'; call_id: string; decision: 'allow' | 'deny' }
  | { k: 'kq'; data: string }
  | { k: 'kc'; data: string };

export function parseFeishuCardActionValue(raw: unknown): FeishuCardActionValue | null {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  if (!obj) return null;

  if (
    obj.k === 'ka' &&
    typeof obj.call_id === 'string' &&
    obj.call_id.trim() !== '' &&
    (obj.decision === 'allow' || obj.decision === 'deny')
  ) {
    return { k: 'ka', call_id: obj.call_id, decision: obj.decision };
  }
  if (obj.k === 'kq' && typeof obj.data === 'string' && obj.data.startsWith('kq:')) {
    return { k: 'kq', data: obj.data };
  }
  if (obj.k === 'kc' && typeof obj.data === 'string' && obj.data.startsWith('kc:')) {
    return { k: 'kc', data: obj.data };
  }
  return null;
}

// ─── Card Primitives ────────────────────────────────────────────────────────

type FeishuHeaderTemplate =
  | 'blue'
  | 'wathet'
  | 'turquoise'
  | 'green'
  | 'yellow'
  | 'orange'
  | 'red'
  | 'carmine'
  | 'violet'
  | 'purple'
  | 'indigo'
  | 'grey';

function plainText(content: string): Record<string, unknown> {
  return { tag: 'plain_text', content };
}

function larkMd(content: string): FeishuCardElement {
  return { tag: 'markdown', content };
}

function noteElement(content: string): FeishuCardElement {
  return {
    tag: 'note',
    elements: [{ tag: 'plain_text', content }],
  };
}

function actionButton(opts: {
  label: string;
  type?: 'default' | 'primary' | 'danger';
  value?: Record<string, unknown>;
  url?: string;
}): FeishuCardElement {
  const button: FeishuCardElement = {
    tag: 'button',
    text: plainText(clipFeishuText(opts.label, 60)),
    type: opts.type ?? 'default',
  };
  if (opts.value) {
    button.value = opts.value;
  }
  if (opts.url) {
    button.url = opts.url;
  }
  return button;
}

function cardEnvelope(opts: {
  title: string;
  template: FeishuHeaderTemplate;
  elements: FeishuCardElement[];
}): FeishuCard {
  return {
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      template: opts.template,
      title: plainText(clipFeishuText(opts.title, 100)),
    },
    elements: opts.elements,
  };
}

function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

// ─── Approval Cards ─────────────────────────────────────────────────────────

export interface FeishuApprovalCardInput {
  executionId: string;
  actionPath: string;
  risk?: string | null;
  argsPreview?: Record<string, unknown> | null;
  approvalContext?: string | null;
  approvalUrl?: string | null;
  approvable?: boolean;
  locale?: FeishuCardLocale;
}

const RISK_ZH: Record<string, string> = {
  high: '高',
  destructive: '破坏性',
  critical: '严重',
  medium: '中',
  write: '写入',
  low: '低',
  read: '只读',
};

function riskBadge(
  risk: string | null | undefined,
  locale: FeishuCardLocale,
): { label: string; template: FeishuHeaderTemplate } {
  const normalized = (risk ?? '').trim().toLowerCase();
  if (normalized === 'high' || normalized === 'destructive' || normalized === 'critical') {
    return {
      label:
        locale === 'en'
          ? `RISK: ${normalized.toUpperCase()}`
          : `风险等级：${RISK_ZH[normalized] ?? normalized.toUpperCase()}`,
      template: 'red',
    };
  }
  if (normalized === 'medium' || normalized === 'write') {
    return {
      label:
        locale === 'en'
          ? `RISK: ${normalized.toUpperCase()}`
          : `风险等级：${RISK_ZH[normalized] ?? normalized.toUpperCase()}`,
      template: 'orange',
    };
  }
  if (normalized) {
    return {
      label:
        locale === 'en'
          ? `RISK: ${normalized.toUpperCase()}`
          : `风险等级：${RISK_ZH[normalized] ?? normalized.toUpperCase()}`,
      template: 'blue',
    };
  }
  return {
    label: locale === 'en' ? 'APPROVAL REQUIRED' : '需要审批',
    template: 'orange',
  };
}

function formatArgsPreview(
  argsPreview: Record<string, unknown> | null | undefined,
  locale: FeishuCardLocale,
): string {
  const entries = Object.entries(argsPreview ?? {});
  if (entries.length === 0) {
    return locale === 'en' ? '_No parameters recorded._' : '_未记录参数。_';
  }
  const lines = entries.slice(0, 12).map(([key, value]) => {
    const rendered =
      value === '[redacted]'
        ? locale === 'en'
          ? '_hidden credential_'
          : '_已隐藏凭据_'
        : clipFeishuText(
            typeof value === 'string' ? value : JSON.stringify(value) ?? '',
            APPROVAL_VALUE_MAX,
          ).replace(/\n/g, ' ');
    return `- **${key}**: ${rendered}`;
  });
  if (entries.length > 12) {
    lines.push(
      locale === 'en'
        ? `- _…and ${entries.length - 12} more parameter(s)_`
        : `- _…另有 ${entries.length - 12} 个参数_`,
    );
  }
  return lines.join('\n');
}

/**
 * Build a Feishu Interactive Card requesting approval for a gated connector
 * call. Allow/Deny buttons carry `{ k: 'ka', call_id, decision }`.
 */
export function buildFeishuApprovalCard(input: FeishuApprovalCardInput): FeishuCard {
  const locale = resolveLocale(input.locale);
  const badge = riskBadge(input.risk, locale);
  const approvable = input.approvable !== false;
  const elements: FeishuCardElement[] = [
    larkMd(
      locale === 'en'
        ? `**Action**: \`${input.actionPath}\`\n**Level**: ${badge.label}`
        : `**操作**：\`${input.actionPath}\`\n**级别**：${badge.label}`,
    ),
  ];

  if (input.approvalContext?.trim()) {
    const clippedContext = clipFeishuText(input.approvalContext.trim(), APPROVAL_CONTEXT_MAX);
    elements.push(
      larkMd(
        locale === 'en'
          ? `**Agent description** _(unverified)_\n${clippedContext}`
          : `**智能体说明** _（未经验证）_\n${clippedContext}`,
      ),
    );
  }

  elements.push(
    larkMd(
      locale === 'en'
        ? `**Parameters**\n${formatArgsPreview(input.argsPreview, locale)}`
        : `**参数**\n${formatArgsPreview(input.argsPreview, locale)}`,
    ),
    { tag: 'hr' },
  );

  const actions: FeishuCardElement[] = [];
  if (approvable) {
    actions.push(
      actionButton({
        label: locale === 'en' ? 'Allow' : '允许',
        type: 'primary',
        value: { k: 'ka', call_id: input.executionId, decision: 'allow' },
      }),
    );
  }
  actions.push(
    actionButton({
      label: locale === 'en' ? 'Deny' : '拒绝',
      type: 'danger',
      value: { k: 'ka', call_id: input.executionId, decision: 'deny' },
    }),
  );
  if (isSafeHttpUrl(input.approvalUrl)) {
    actions.push(
      actionButton({
        label: locale === 'en' ? 'Open in Kortix' : '在 Kortix 中打开',
        type: 'default',
        url: input.approvalUrl,
      }),
    );
  }

  elements.push({ tag: 'action', actions });
  elements.push(
    noteElement(
      locale === 'en'
        ? approvable
          ? 'Your decision applies to this single call only.'
          : 'This call recorded no reviewable parameters and can only be denied here.'
        : approvable
          ? '您的决定仅对本次调用生效。'
          : '本次调用未记录可审核的参数，仅可在此拒绝。',
    ),
  );

  return cardEnvelope({
    title: locale === 'en' ? 'Approval Required' : '需要审批',
    template: badge.template,
    elements,
  });
}

export type FeishuApprovalOutcomeStatus =
  | 'approved'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'denied'
  | 'expired';

export interface FeishuApprovalOutcomeInput {
  actionPath: string;
  status: FeishuApprovalOutcomeStatus;
  decidedBy?: string | null;
  note?: string | null;
  detail?: string | null;
  locale?: FeishuCardLocale;
}

const OUTCOME_META: Record<
  FeishuCardLocale,
  Record<
    FeishuApprovalOutcomeStatus,
    { title: string; label: string; template: FeishuHeaderTemplate }
  >
> = {
  zh: {
    approved: { title: '已批准', label: '已批准', template: 'green' },
    running: { title: '已批准 · 运行中', label: '运行中…', template: 'blue' },
    succeeded: { title: '已批准 · 执行成功', label: '执行成功。', template: 'green' },
    failed: { title: '已批准 · 执行失败', label: '执行失败。', template: 'red' },
    denied: { title: '已拒绝', label: '已拒绝', template: 'red' },
    expired: { title: '已过期', label: '审批已过期，未作出决定。', template: 'grey' },
  },
  en: {
    approved: { title: 'Approved', label: 'Approved', template: 'green' },
    running: { title: 'Approved · Running', label: 'Running…', template: 'blue' },
    succeeded: { title: 'Approved · Succeeded', label: 'Completed successfully.', template: 'green' },
    failed: { title: 'Approved · Failed', label: 'Execution failed.', template: 'red' },
    denied: { title: 'Denied', label: 'Denied', template: 'red' },
    expired: { title: 'Expired', label: 'Approval expired with no decision.', template: 'grey' },
  },
};

/**
 * Build the updated Feishu Interactive Card after a decision or execution
 * state change. All interactive buttons are removed.
 */
export function buildFeishuApprovalOutcomeCard(input: FeishuApprovalOutcomeInput): FeishuCard {
  const locale = resolveLocale(input.locale);
  const meta = OUTCOME_META[locale][input.status];
  const lines =
    locale === 'en'
      ? [`**Action**: \`${input.actionPath}\``, `**Status**: ${meta.label}`]
      : [`**操作**：\`${input.actionPath}\``, `**状态**：${meta.label}`];
  if (input.decidedBy?.trim()) {
    lines.push(
      locale === 'en'
        ? `**Decided by**: ${input.decidedBy.trim()}`
        : `**决定人**：${input.decidedBy.trim()}`,
    );
  }
  if (input.detail?.trim()) {
    lines.push(
      locale === 'en'
        ? `**Details**: ${clipFeishuText(input.detail.trim(), 500)}`
        : `**详情**：${clipFeishuText(input.detail.trim(), 500)}`,
    );
  }

  const elements: FeishuCardElement[] = [larkMd(lines.join('\n'))];
  if (input.note?.trim()) {
    elements.push(
      larkMd(
        locale === 'en'
          ? `**Note**: ${clipFeishuText(input.note.trim(), 1000)}`
          : `**备注**：${clipFeishuText(input.note.trim(), 1000)}`,
      ),
    );
  }
  elements.push(noteElement(locale === 'en' ? 'This approval card is closed.' : '此审批卡片已关闭。'));

  return cardEnvelope({
    title: meta.title,
    template: meta.template,
    elements,
  });
}

// ─── Question Cards (`kq:`) ─────────────────────────────────────────────────

export interface FeishuQuestionOption {
  label: string;
  description?: string;
}

export interface FeishuQuestionButton {
  label: string;
  data: string;
  ticked?: boolean;
}

export interface FeishuQuestionCardInput {
  title?: string;
  question: string;
  options?: readonly FeishuQuestionOption[];
  buttons?: readonly FeishuQuestionButton[];
  multiple?: boolean;
  step?: { at: number; count: number };
  back?: string;
  more?: string;
  done?: string;
  footer?: string;
  locale?: FeishuCardLocale;
}

/**
 * Build a Feishu Interactive Card for an agent question with `kq:` option
 * buttons (and optional pagination / Done controls).
 */
export function buildFeishuQuestionCard(input: FeishuQuestionCardInput): FeishuCard {
  const locale = resolveLocale(input.locale);
  const titlePrefix = input.step
    ? locale === 'en'
      ? `Question ${input.step.at} of ${input.step.count}`
      : `第 ${input.step.at} 题（共 ${input.step.count} 题）`
    : locale === 'en'
      ? 'Question'
      : '问题';
  const title = input.title?.trim() ? `${titlePrefix} · ${input.title.trim()}` : titlePrefix;

  const multipleHint = input.multiple
    ? locale === 'en'
      ? ' _(select one or more)_'
      : ' _（可多选）_'
    : '';
  const bodyLines = [
    `**${clipFeishuText(input.question, 1500)}**${multipleHint}`,
  ];
  if (input.options && input.options.length > 0) {
    bodyLines.push(
      ...input.options.map(
        (opt, idx) =>
          `${idx + 1}. **${opt.label}**${opt.description ? ` — ${opt.description}` : ''}`,
      ),
    );
  }

  const elements: FeishuCardElement[] = [larkMd(clipFeishuText(bodyLines.join('\n'), 3200))];

  const buttons = input.buttons ?? [];
  if (buttons.length > 0) {
    elements.push({
      tag: 'action',
      actions: buttons.map((btn) =>
        actionButton({
          label: `${btn.ticked ? '✓ ' : ''}${btn.label}`,
          type: btn.ticked ? 'primary' : 'default',
          value: { k: 'kq', data: btn.data },
        }),
      ),
    });
  }

  const navActions: FeishuCardElement[] = [];
  if (input.back) {
    navActions.push(
      actionButton({
        label: locale === 'en' ? '‹ Back' : '‹ 上一页',
        value: { k: 'kq', data: input.back },
      }),
    );
  }
  if (input.more) {
    navActions.push(
      actionButton({
        label: locale === 'en' ? 'More ›' : '更多 ›',
        value: { k: 'kq', data: input.more },
      }),
    );
  }
  if (input.done) {
    navActions.push(
      actionButton({
        label: locale === 'en' ? 'Done ›' : '完成 ›',
        type: 'primary',
        value: { k: 'kq', data: input.done },
      }),
    );
  }
  if (navActions.length > 0) {
    elements.push({ tag: 'action', actions: navActions });
  }

  if (input.footer?.trim()) {
    elements.push(noteElement(clipFeishuText(input.footer.trim(), 200)));
  }

  return cardEnvelope({
    title,
    template: 'blue',
    elements,
  });
}

// ─── Command Menu Cards (`kc:`) ─────────────────────────────────────────────

export interface FeishuCommandButton {
  label: string;
  /** Encoded `kc:...` callback data from `core/command-press.ts`. */
  data: string;
  current?: boolean;
  primary?: boolean;
}

export interface FeishuCommandMenuCardInput {
  title: string;
  body: string;
  buttons?: readonly FeishuCommandButton[];
  back?: string;
  more?: string;
  url?: string;
  urlLabel?: string;
  footer?: string;
  locale?: FeishuCardLocale;
}

/**
 * Build a Feishu Interactive Card for slash command menus/panels/choices with
 * `kc:` interactive buttons.
 */
export function buildFeishuCommandMenuCard(input: FeishuCommandMenuCardInput): FeishuCard {
  const locale = resolveLocale(input.locale);
  const elements: FeishuCardElement[] = [larkMd(clipFeishuText(input.body, 3200))];

  const buttons = input.buttons ?? [];
  if (buttons.length > 0) {
    elements.push({
      tag: 'action',
      actions: buttons.map((btn) =>
        actionButton({
          label: `${btn.current ? '✓ ' : ''}${btn.label}`,
          type: btn.current || btn.primary ? 'primary' : 'default',
          value: { k: 'kc', data: btn.data },
        }),
      ),
    });
  }

  const extraActions: FeishuCardElement[] = [];
  if (input.back) {
    extraActions.push(
      actionButton({
        label: locale === 'en' ? '‹ Back' : '‹ 上一页',
        value: { k: 'kc', data: input.back },
      }),
    );
  }
  if (input.more) {
    extraActions.push(
      actionButton({
        label: locale === 'en' ? 'More ›' : '更多 ›',
        value: { k: 'kc', data: input.more },
      }),
    );
  }
  if (isSafeHttpUrl(input.url)) {
    extraActions.push(
      actionButton({
        label: input.urlLabel ?? (locale === 'en' ? 'Open in Kortix' : '在 Kortix 中打开'),
        type: 'default',
        url: input.url,
      }),
    );
  }
  if (extraActions.length > 0) {
    elements.push({ tag: 'action', actions: extraActions });
  }

  if (input.footer?.trim()) {
    elements.push(noteElement(clipFeishuText(input.footer.trim(), 200)));
  }

  return cardEnvelope({
    title: input.title,
    template: 'wathet',
    elements,
  });
}
