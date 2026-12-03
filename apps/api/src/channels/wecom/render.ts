/**
 * Pure WeCom text clipping, `EventKey` callback parser, and `template_card`
 * (`button_interaction`) builders for approval cards, settled card updates,
 * and question cards.
 *
 * Pure module: no network, no database.
 */

export const WECOM_MAX_MESSAGE_CHARS = 2048;
const WECOM_MAX_BUTTONS = 6;
const APPROVAL_VALUE_MAX = 120;
const APPROVAL_CONTEXT_MAX = 400;

export type WeComTemplateCard = Record<string, unknown>;

/**
 * Clip `text` to at most `maxChars` UTF-16 code units without splitting a
 * surrogate pair (emoji / astral characters). Appends `…` when truncated.
 */
export function clipWeComText(text: string, maxChars: number = WECOM_MAX_MESSAGE_CHARS): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return '…';
  let cut = text.slice(0, maxChars - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) {
    cut = cut.slice(0, -1);
  }
  return `${cut}…`;
}

// ─── Structured `EventKey` Parsing ──────────────────────────────────────────

export type WeComCardActionValue =
  | { k: 'ka'; call_id: string; decision: 'allow' | 'deny' }
  | { k: 'kq'; data: string }
  | { k: 'kc'; data: string };

/**
 * Parse a WeCom `template_card_event` `<EventKey>` string:
 *   - `ka:allow:<call_id>` -> `{ k: 'ka', call_id, decision: 'allow' }`
 *   - `ka:deny:<call_id>` -> `{ k: 'ka', call_id, decision: 'deny' }`
 *   - `kq:...` -> `{ k: 'kq', data }`
 *   - `kc:...` -> `{ k: 'kc', data }`
 */
export function parseWeComEventKey(eventKey: string | null | undefined): WeComCardActionValue | null {
  if (typeof eventKey !== 'string') return null;
  const trimmed = eventKey.trim();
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

function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function formatRiskLabel(risk: string | null | undefined): { label: string; descColor: 0 | 1 | 2 | 3 } {
  const normalized = (risk ?? '').trim().toLowerCase();
  if (normalized === 'high' || normalized === 'destructive' || normalized === 'critical') {
    return { label: `RISK: ${normalized.toUpperCase()}`, descColor: 3 };
  }
  if (normalized === 'medium' || normalized === 'write') {
    return { label: `RISK: ${normalized.toUpperCase()}`, descColor: 2 };
  }
  if (normalized) {
    return { label: `RISK: ${normalized.toUpperCase()}`, descColor: 0 };
  }
  return { label: 'APPROVAL REQUIRED', descColor: 2 };
}

// ─── Approval Cards ─────────────────────────────────────────────────────────

export interface WeComApprovalCardInput {
  executionId: string;
  actionPath: string;
  taskId?: string;
  risk?: string | null;
  argsPreview?: Record<string, unknown> | null;
  approvalContext?: string | null;
  approvalUrl?: string | null;
  approvable?: boolean;
}

/**
 * Build a WeCom `button_interaction` `template_card` requesting approval for a
 * gated connector call. Buttons carry `ka:allow:<call_id>` and `ka:deny:<call_id>`,
 * plus an optional `approvalUrl` link in `horizontal_content_list` / `card_action`.
 */
export function buildWeComApprovalCard(input: WeComApprovalCardInput): WeComTemplateCard {
  const approvable = input.approvable !== false;
  const risk = formatRiskLabel(input.risk);
  const taskId = clipWeComText((input.taskId ?? `ka_${input.executionId}`).trim(), 128);

  const subParts = [`Action: ${input.actionPath}`];
  if (input.approvalContext?.trim()) {
    subParts.push(
      `Description (unverified): ${clipWeComText(input.approvalContext.trim(), APPROVAL_CONTEXT_MAX)}`,
    );
  }
  if (!approvable) {
    subParts.push('No reviewable parameters recorded; this call can only be denied here.');
  }

  const horizontalList: Array<Record<string, unknown>> = [];
  const entries = Object.entries(input.argsPreview ?? {});
  const maxArgItems = isSafeHttpUrl(input.approvalUrl) ? 5 : 6;
  for (const [key, value] of entries.slice(0, maxArgItems)) {
    const rendered =
      value === '[redacted]'
        ? 'hidden credential'
        : clipWeComText(
            typeof value === 'string' ? value : JSON.stringify(value) ?? '',
            APPROVAL_VALUE_MAX,
          ).replace(/\n/g, ' ');
    horizontalList.push({
      keyname: clipWeComText(key, 20),
      value: rendered || '—',
    });
  }

  const safeUrl = isSafeHttpUrl(input.approvalUrl) ? input.approvalUrl : null;
  if (safeUrl) {
    horizontalList.push({
      keyname: 'Web Review',
      value: 'Open in Kortix',
      type: 1,
      url: safeUrl,
    });
  }

  const buttonList: Array<Record<string, unknown>> = [];
  if (approvable) {
    buttonList.push({
      text: 'Allow',
      style: 1,
      key: `ka:allow:${input.executionId}`,
    });
  }
  buttonList.push({
    text: 'Deny',
    style: 3,
    key: `ka:deny:${input.executionId}`,
  });

  const card: WeComTemplateCard = {
    card_type: 'button_interaction',
    source: {
      desc: risk.label,
      desc_color: risk.descColor,
    },
    main_title: {
      title: 'Approval Required',
      desc: clipWeComText(input.actionPath, 60),
    },
    sub_title_text: clipWeComText(subParts.join('\n'), 512),
    task_id: taskId,
    button_list: buttonList,
  };

  if (horizontalList.length > 0) {
    card.horizontal_content_list = horizontalList;
  }

  if (safeUrl) {
    card.card_action = {
      type: 1,
      url: safeUrl,
    };
  }

  return card;
}

// ─── Settled Approval Update ────────────────────────────────────────────────

export type WeComApprovalOutcomeStatus =
  | 'approved'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'denied'
  | 'expired';

export interface WeComApprovalOutcomeInput {
  actionPath?: string;
  status: WeComApprovalOutcomeStatus;
  decidedBy?: string | null;
  note?: string | null;
}

export interface WeComApprovalOutcomeUpdate {
  button: {
    replace_name: string;
  };
  status: WeComApprovalOutcomeStatus;
  summary: string;
}

const OUTCOME_LABELS: Record<WeComApprovalOutcomeStatus, string> = {
  approved: 'Approved',
  running: 'Approved · Running',
  succeeded: 'Approved · Succeeded',
  failed: 'Approved · Failed',
  denied: 'Denied',
  expired: 'Expired',
};

/**
 * Build the `button` replacement payload for `wecomUpdateTemplateCard` so
 * WeCom replaces the interactive button area with settled status text.
 */
export function buildWeComApprovalOutcomeUpdate(
  input: WeComApprovalOutcomeInput,
): WeComApprovalOutcomeUpdate {
  const baseLabel = OUTCOME_LABELS[input.status];
  const decidedBy = input.decidedBy?.trim();
  const replaceRaw = decidedBy ? `${baseLabel} · ${decidedBy}` : baseLabel;
  const replaceName = clipWeComText(replaceRaw, 32);

  const summaryParts = [baseLabel];
  if (input.actionPath?.trim()) summaryParts.push(input.actionPath.trim());
  if (decidedBy) summaryParts.push(`by ${decidedBy}`);
  if (input.note?.trim()) summaryParts.push(clipWeComText(input.note.trim(), 200));

  return {
    button: {
      replace_name: replaceName,
    },
    status: input.status,
    summary: summaryParts.join(' — '),
  };
}

// ─── Question Cards (`kq:`) ─────────────────────────────────────────────────

export interface WeComQuestionOption {
  label: string;
  description?: string;
}

export interface WeComQuestionButton {
  label: string;
  data: string;
  ticked?: boolean;
}

export interface WeComQuestionCardInput {
  taskId: string;
  title?: string;
  question: string;
  options?: readonly WeComQuestionOption[];
  buttons?: readonly WeComQuestionButton[];
  multiple?: boolean;
  step?: { at: number; count: number };
  back?: string;
  more?: string;
  done?: string;
}

/**
 * Build a WeCom `button_interaction` `template_card` for an agent question
 * carrying `kq:` button keys (capped at WeCom's 6-button limit).
 */
export function buildWeComQuestionCard(input: WeComQuestionCardInput): WeComTemplateCard {
  const titlePrefix = input.step ? `Question ${input.step.at} of ${input.step.count}` : 'Question';
  const mainTitle = input.title?.trim() ? `${titlePrefix} · ${input.title.trim()}` : titlePrefix;

  const bodyLines = [
    `${clipWeComText(input.question, 350)}${input.multiple ? ' (select one or more)' : ''}`,
  ];
  if (input.options && input.options.length > 0) {
    bodyLines.push(
      ...input.options.map(
        (opt, idx) => `${idx + 1}. ${opt.label}${opt.description ? ` — ${opt.description}` : ''}`,
      ),
    );
  }

  const navButtons: Array<Record<string, unknown>> = [];
  if (input.back) navButtons.push({ text: 'Back', style: 2, key: input.back });
  if (input.more) navButtons.push({ text: 'More', style: 2, key: input.more });
  if (input.done) navButtons.push({ text: 'Done', style: 1, key: input.done });

  const optionSlotCount = Math.max(0, WECOM_MAX_BUTTONS - navButtons.length);
  const optionButtons = (input.buttons ?? []).slice(0, optionSlotCount).map((btn) => ({
    text: clipWeComText(`${btn.ticked ? '✓ ' : ''}${btn.label}`, 16),
    style: btn.ticked ? 1 : 2,
    key: btn.data,
  }));

  const buttonList = [...optionButtons, ...navButtons].slice(0, WECOM_MAX_BUTTONS);

  return {
    card_type: 'button_interaction',
    source: {
      desc: 'Kortix',
      desc_color: 0,
    },
    main_title: {
      title: clipWeComText(mainTitle, 60),
    },
    sub_title_text: clipWeComText(bodyLines.join('\n'), 512),
    task_id: clipWeComText(input.taskId.trim(), 128),
    button_list: buttonList,
  };
}
