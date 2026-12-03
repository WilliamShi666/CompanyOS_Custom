/**
 * Pure message text extraction, card callback action parsing, and DingTalk
 * Interactive Card builders for approval cards, question cards (`kq:`), and
 * command menu cards (`kc:`).
 *
 * Pure module: no network, no database.
 */

import type { DingTalkBotMessagePayload } from './types';

export const DINGTALK_MAX_MESSAGE_CHARS = 4000;
const APPROVAL_VALUE_MAX = 300;
const APPROVAL_CONTEXT_MAX = 2000;

export type DingTalkCard = Record<string, unknown>;
type DingTalkCardElement = Record<string, unknown>;

/**
 * Clip `text` to at most `maxChars` UTF-16 code units without splitting a
 * surrogate pair (emoji / astral characters). Appends `…` when truncated.
 */
export function clipDingTalkText(text: string, maxChars: number = DINGTALK_MAX_MESSAGE_CHARS): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return '…';
  let cut = text.slice(0, maxChars - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) {
    cut = cut.slice(0, -1);
  }
  return `${cut}…`;
}

// ─── Inbound Message Text Extraction ────────────────────────────────────────

/**
 * Extract normalized plain text from a DingTalk bot message (`text` or
 * `richText`) and report whether the bot was mentioned.
 */
export function extractDingTalkMessageText(
  payload: DingTalkBotMessagePayload,
): { text: string; mentionedBot: boolean } {
  const mentionedBot = Boolean(
    payload.isInAtList ||
      (payload.chatbotUserId &&
        Array.isArray(payload.atUsers) &&
        payload.atUsers.some((u) => u?.dingtalkId === payload.chatbotUserId)),
  );

  let rawText = '';
  const msgType = (payload.msgtype ?? 'text').toLowerCase();

  if (msgType === 'text') {
    rawText = typeof payload.text?.content === 'string' ? payload.text.content : '';
  } else if (msgType === 'richtext') {
    const items = Array.isArray(payload.content?.richText) ? payload.content.richText : [];
    const parts: string[] = [];
    for (const item of items) {
      if (item && typeof item.text === 'string') {
        parts.push(item.text);
      }
    }
    rawText = parts.join('');
  } else if (typeof payload.text?.content === 'string') {
    rawText = payload.text.content;
  }

  const cleaned = rawText
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { text: cleaned, mentionedBot };
}

// ─── Structured Card Action Parsing ─────────────────────────────────────────

export type DingTalkCardActionValue =
  | { k: 'ka'; call_id: string; decision: 'allow' | 'deny' }
  | { k: 'kq'; data: string }
  | { k: 'kc'; data: string };

function parseCompactActionString(raw: string): DingTalkCardActionValue | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('ka:allow:')) {
    const callId = trimmed.slice('ka:allow:'.length).trim();
    return callId ? { k: 'ka', call_id: callId, decision: 'allow' } : null;
  }
  if (trimmed.startsWith('ka:deny:')) {
    const callId = trimmed.slice('ka:deny:'.length).trim();
    return callId ? { k: 'ka', call_id: callId, decision: 'deny' } : null;
  }
  if (trimmed.startsWith('kq:') && trimmed.length > 3) {
    return { k: 'kq', data: trimmed };
  }
  if (trimmed.startsWith('kc:') && trimmed.length > 3) {
    return { k: 'kc', data: trimmed };
  }
  return null;
}

function parseActionObject(obj: Record<string, unknown>): DingTalkCardActionValue | null {
  if (
    obj.k === 'ka' &&
    typeof obj.call_id === 'string' &&
    obj.call_id.trim() !== '' &&
    (obj.decision === 'allow' || obj.decision === 'deny')
  ) {
    return { k: 'ka', call_id: obj.call_id.trim(), decision: obj.decision };
  }
  if (obj.k === 'kq' && typeof obj.data === 'string' && obj.data.startsWith('kq:')) {
    return { k: 'kq', data: obj.data };
  }
  if (obj.k === 'kc' && typeof obj.data === 'string' && obj.data.startsWith('kc:')) {
    return { k: 'kc', data: obj.data };
  }

  // Unwrap DingTalk card callback `cardPrivateData` wrapper: `{ cardPrivateData: { actionIds, params } }`.
  if (obj.cardPrivateData && typeof obj.cardPrivateData === 'object' && !Array.isArray(obj.cardPrivateData)) {
    const priv = obj.cardPrivateData as Record<string, unknown>;
    if (priv.params !== undefined) {
      const fromParams = parseDingTalkCardActionValue(priv.params);
      if (fromParams) return fromParams;
    }
    if (Array.isArray(priv.actionIds)) {
      for (const actionId of priv.actionIds) {
        if (typeof actionId === 'string') {
          const parsed = parseCompactActionString(actionId);
          if (parsed) return parsed;
        }
      }
    }
  }

  if (obj.value !== undefined) {
    return parseDingTalkCardActionValue(obj.value);
  }
  return null;
}

/**
 * Parse a DingTalk card callback action payload from either a JSON string,
 * structured object `{ k: 'ka' | 'kq' | 'kc', ... }`, DingTalk's
 * `{ cardPrivateData: { actionIds, params } }` envelope, or compact
 * `ka:allow:<id>` / `ka:deny:<id>` / `kq:...` / `kc:...` string.
 */
export function parseDingTalkCardActionValue(raw: unknown): DingTalkCardActionValue | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parseActionObject(parsed as Record<string, unknown>);
        }
      } catch {
        return null;
      }
    }
    return parseCompactActionString(trimmed);
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return parseActionObject(raw as Record<string, unknown>);
  }
  return null;
}

// ─── Card Primitives ────────────────────────────────────────────────────────

type DingTalkHeaderTone = 'red' | 'orange' | 'green' | 'blue' | 'grey';

function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function markdownBlock(text: string): DingTalkCardElement {
  return { type: 'markdown', text };
}

function noteBlock(text: string): DingTalkCardElement {
  return { type: 'note', text };
}

function cardButton(opts: {
  label: string;
  id?: string;
  status?: 'primary' | 'normal' | 'warning';
  value?: Record<string, unknown>;
  url?: string;
}): DingTalkCardElement {
  const btn: DingTalkCardElement = {
    type: 'button',
    label: { type: 'text', text: clipDingTalkText(opts.label, 60) },
    status: opts.status ?? 'normal',
  };
  if (opts.id) {
    btn.id = opts.id;
  }
  if (opts.value) {
    btn.actionType = 'request';
    btn.params = opts.value;
  }
  if (opts.url) {
    btn.actionType = 'openLink';
    btn.url = { all: opts.url };
  }
  return btn;
}

function cardEnvelope(opts: {
  title: string;
  tone: DingTalkHeaderTone;
  contents: DingTalkCardElement[];
}): DingTalkCard {
  return {
    config: {
      autoLayout: true,
      enableForward: false,
    },
    header: {
      title: { type: 'text', text: clipDingTalkText(opts.title, 100) },
      tone: opts.tone,
    },
    contents: opts.contents,
  };
}

// ─── Approval Cards ─────────────────────────────────────────────────────────

export interface DingTalkApprovalCardInput {
  executionId: string;
  actionPath: string;
  risk?: string | null;
  argsPreview?: Record<string, unknown> | null;
  approvalContext?: string | null;
  approvalUrl?: string | null;
  approvable?: boolean;
}

function riskBadge(risk: string | null | undefined): { label: string; tone: DingTalkHeaderTone } {
  const normalized = (risk ?? '').trim().toLowerCase();
  if (normalized === 'high' || normalized === 'destructive' || normalized === 'critical') {
    return { label: `RISK: ${normalized.toUpperCase()}`, tone: 'red' };
  }
  if (normalized === 'medium' || normalized === 'write') {
    return { label: `RISK: ${normalized.toUpperCase()}`, tone: 'orange' };
  }
  if (normalized) {
    return { label: `RISK: ${normalized.toUpperCase()}`, tone: 'blue' };
  }
  return { label: 'APPROVAL REQUIRED', tone: 'orange' };
}

function formatArgsPreview(argsPreview: Record<string, unknown> | null | undefined): string {
  const entries = Object.entries(argsPreview ?? {});
  if (entries.length === 0) return '_No parameters recorded._';
  const lines = entries.slice(0, 12).map(([key, value]) => {
    const rendered =
      value === '[redacted]'
        ? '_hidden credential_'
        : clipDingTalkText(
            typeof value === 'string' ? value : JSON.stringify(value) ?? '',
            APPROVAL_VALUE_MAX,
          ).replace(/\n/g, ' ');
    return `- **${key}**: ${rendered}`;
  });
  if (entries.length > 12) {
    lines.push(`- _…and ${entries.length - 12} more parameter(s)_`);
  }
  return lines.join('\n');
}

/**
 * Build a DingTalk Interactive Card requesting approval for a gated connector
 * call. Allow/Deny buttons carry `{ k: 'ka', call_id, decision }` and compact
 * `ka:allow:<id>` / `ka:deny:<id>` IDs.
 */
export function buildDingTalkApprovalCard(input: DingTalkApprovalCardInput): DingTalkCard {
  const badge = riskBadge(input.risk);
  const approvable = input.approvable !== false;
  const contents: DingTalkCardElement[] = [
    markdownBlock(`**Action**: \`${input.actionPath}\`\n**Level**: ${badge.label}`),
  ];

  if (input.approvalContext?.trim()) {
    contents.push(
      markdownBlock(
        `**Agent description** _(unverified)_\n${clipDingTalkText(input.approvalContext.trim(), APPROVAL_CONTEXT_MAX)}`,
      ),
    );
  }

  contents.push(
    markdownBlock(`**Parameters**\n${formatArgsPreview(input.argsPreview)}`),
    { type: 'divider' },
  );

  const actions: DingTalkCardElement[] = [];
  if (approvable) {
    actions.push(
      cardButton({
        id: `ka:allow:${input.executionId}`,
        label: 'Allow',
        status: 'primary',
        value: { k: 'ka', call_id: input.executionId, decision: 'allow' },
      }),
    );
  }
  actions.push(
    cardButton({
      id: `ka:deny:${input.executionId}`,
      label: 'Deny',
      status: 'warning',
      value: { k: 'ka', call_id: input.executionId, decision: 'deny' },
    }),
  );
  if (isSafeHttpUrl(input.approvalUrl)) {
    actions.push(
      cardButton({
        label: 'Open in Kortix',
        status: 'normal',
        url: input.approvalUrl,
      }),
    );
  }

  contents.push({ type: 'action', actions });
  contents.push(
    noteBlock(
      approvable
        ? 'Your decision applies to this single call only.'
        : 'This call recorded no reviewable parameters and can only be denied here.',
    ),
  );

  return cardEnvelope({
    title: 'Approval Required',
    tone: badge.tone,
    contents,
  });
}

export type DingTalkApprovalOutcomeStatus =
  | 'approved'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'denied'
  | 'expired';

export interface DingTalkApprovalOutcomeInput {
  actionPath: string;
  status: DingTalkApprovalOutcomeStatus;
  decidedBy?: string | null;
  note?: string | null;
  detail?: string | null;
}

const OUTCOME_META: Record<
  DingTalkApprovalOutcomeStatus,
  { title: string; label: string; tone: DingTalkHeaderTone }
> = {
  approved: { title: 'Approved', label: 'Approved', tone: 'green' },
  running: { title: 'Approved · Running', label: 'Running…', tone: 'blue' },
  succeeded: { title: 'Approved · Succeeded', label: 'Completed successfully.', tone: 'green' },
  failed: { title: 'Approved · Failed', label: 'Execution failed.', tone: 'red' },
  denied: { title: 'Denied', label: 'Denied', tone: 'red' },
  expired: { title: 'Expired', label: 'Approval expired with no decision.', tone: 'grey' },
};

/**
 * Build the settled DingTalk Interactive Card after an approval decision or
 * execution completion. All interactive buttons are removed.
 */
export function buildDingTalkApprovalOutcomeCard(
  input: DingTalkApprovalOutcomeInput,
): DingTalkCard {
  const meta = OUTCOME_META[input.status];
  const lines = [`**Action**: \`${input.actionPath}\``, `**Status**: ${meta.label}`];
  if (input.decidedBy?.trim()) {
    lines.push(`**Decided by**: ${input.decidedBy.trim()}`);
  }
  if (input.detail?.trim()) {
    lines.push(`**Details**: ${clipDingTalkText(input.detail.trim(), 500)}`);
  }

  const contents: DingTalkCardElement[] = [markdownBlock(lines.join('\n'))];
  if (input.note?.trim()) {
    contents.push(markdownBlock(`**Note**: ${clipDingTalkText(input.note.trim(), 1000)}`));
  }
  contents.push(noteBlock('This approval card is closed.'));

  return cardEnvelope({
    title: meta.title,
    tone: meta.tone,
    contents,
  });
}

// ─── Question Cards (`kq:`) ─────────────────────────────────────────────────

export interface DingTalkQuestionOption {
  label: string;
  description?: string;
}

export interface DingTalkQuestionButton {
  label: string;
  data: string;
  ticked?: boolean;
}

export interface DingTalkQuestionCardInput {
  title?: string;
  question: string;
  options?: readonly DingTalkQuestionOption[];
  buttons?: readonly DingTalkQuestionButton[];
  multiple?: boolean;
  step?: { at: number; count: number };
  back?: string;
  more?: string;
  done?: string;
  footer?: string;
}

/**
 * Build a DingTalk Interactive Card for an agent question with `kq:` option
 * buttons (and optional pagination / Done controls).
 */
export function buildDingTalkQuestionCard(input: DingTalkQuestionCardInput): DingTalkCard {
  const titlePrefix = input.step ? `Question ${input.step.at} of ${input.step.count}` : 'Question';
  const title = input.title?.trim() ? `${titlePrefix} · ${input.title.trim()}` : titlePrefix;

  const bodyLines = [
    `**${clipDingTalkText(input.question, 1500)}**${input.multiple ? ' _(select one or more)_' : ''}`,
  ];
  if (input.options && input.options.length > 0) {
    bodyLines.push(
      ...input.options.map(
        (opt, idx) =>
          `${idx + 1}. **${opt.label}**${opt.description ? ` — ${opt.description}` : ''}`,
      ),
    );
  }

  const contents: DingTalkCardElement[] = [markdownBlock(clipDingTalkText(bodyLines.join('\n'), 3200))];

  const buttons = input.buttons ?? [];
  if (buttons.length > 0) {
    contents.push({
      type: 'action',
      actions: buttons.map((btn) =>
        cardButton({
          id: btn.data,
          label: `${btn.ticked ? '✓ ' : ''}${btn.label}`,
          status: btn.ticked ? 'primary' : 'normal',
          value: { k: 'kq', data: btn.data },
        }),
      ),
    });
  }

  const navActions: DingTalkCardElement[] = [];
  if (input.back) {
    navActions.push(cardButton({ id: input.back, label: '‹ Back', value: { k: 'kq', data: input.back } }));
  }
  if (input.more) {
    navActions.push(cardButton({ id: input.more, label: 'More ›', value: { k: 'kq', data: input.more } }));
  }
  if (input.done) {
    navActions.push(
      cardButton({
        id: input.done,
        label: 'Done ›',
        status: 'primary',
        value: { k: 'kq', data: input.done },
      }),
    );
  }
  if (navActions.length > 0) {
    contents.push({ type: 'action', actions: navActions });
  }

  if (input.footer?.trim()) {
    contents.push(noteBlock(clipDingTalkText(input.footer.trim(), 200)));
  }

  return cardEnvelope({
    title,
    tone: 'blue',
    contents,
  });
}

// ─── Command Menu Cards (`kc:`) ─────────────────────────────────────────────

export interface DingTalkCommandButton {
  label: string;
  data: string;
  current?: boolean;
  primary?: boolean;
}

export interface DingTalkCommandMenuCardInput {
  title: string;
  body: string;
  buttons?: readonly DingTalkCommandButton[];
  back?: string;
  more?: string;
  url?: string;
  urlLabel?: string;
  footer?: string;
}

/**
 * Build a DingTalk Interactive Card for slash command menus/panels with `kc:`
 * interactive buttons.
 */
export function buildDingTalkCommandMenuCard(input: DingTalkCommandMenuCardInput): DingTalkCard {
  const contents: DingTalkCardElement[] = [markdownBlock(clipDingTalkText(input.body, 3200))];

  const buttons = input.buttons ?? [];
  if (buttons.length > 0) {
    contents.push({
      type: 'action',
      actions: buttons.map((btn) =>
        cardButton({
          id: btn.data,
          label: `${btn.current ? '✓ ' : ''}${btn.label}`,
          status: btn.current || btn.primary ? 'primary' : 'normal',
          value: { k: 'kc', data: btn.data },
        }),
      ),
    });
  }

  const extraActions: DingTalkCardElement[] = [];
  if (input.back) {
    extraActions.push(cardButton({ id: input.back, label: '‹ Back', value: { k: 'kc', data: input.back } }));
  }
  if (input.more) {
    extraActions.push(cardButton({ id: input.more, label: 'More ›', value: { k: 'kc', data: input.more } }));
  }
  if (isSafeHttpUrl(input.url)) {
    extraActions.push(
      cardButton({
        label: input.urlLabel ?? 'Open in Kortix',
        status: 'normal',
        url: input.url,
      }),
    );
  }
  if (extraActions.length > 0) {
    contents.push({ type: 'action', actions: extraActions });
  }

  if (input.footer?.trim()) {
    contents.push(noteBlock(clipDingTalkText(input.footer.trim(), 200)));
  }

  return cardEnvelope({
    title: input.title,
    tone: 'blue',
    contents,
  });
}
