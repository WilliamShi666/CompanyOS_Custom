/**
 * WeCom (Enterprise WeChat / 企业微信) bidirectional channel adapter.
 *
 * Inbound messages and `template_card_event` callbacks arrive via encrypted
 * HTTP POST (`/v1/channels/wecom/webhook/:projectId` → `webhook.ts`) and are
 * dispatched through `handleWeComInboundMessage` / `handleWeComInboundCardAction`.
 *
 *   unknown sender    → fail-closed pairing reply naming their WeCom userid +
 *                       access request recorded for workspace admins
 *   slash command     → `/help`, `/status`, `/new`, `/stop`, `/model`, `/agent`
 *   anything else     → routed into the user's session through `routeChannelMessage`;
 *                       agent replies via `kortix_wecom.send_message`
 *   card actions      → `ka:allow:<id>` / `ka:deny:<id>` approval decisions execute
 *                       with fail-closed checks (`handleWeComApprovalAction`);
 *                       `kq:` / `kc:` enqueue after fail-closed sender gate
 */
import { chatThreads } from '@kortix/db';
import type { ChannelEnvelope } from '@kortix/shared';
import { CHANNELS } from '@kortix/shared/channel-descriptors';
import { and, eq, sql } from 'drizzle-orm';
import { config } from '../../config';
import { WECOM_CHANNEL_CONNECTOR_SLUG } from '../../connectors/channels';
import {
  type IntegrationEvent,
  emitIntegrationEvent,
  registerEventConsumer,
} from '../../integrations/event-inbox';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { projectsView } from '../../workspaces/rows';
import { gateSender } from '../core/channel-access';
import { kortixCommandsSentence, parseChannelCommand } from '../core/command-list';
import { type CommandReply, runChannelCommand, runCommandPress } from '../core/commands';
import {
  type ChannelMessage,
  type ChannelNotice,
  type ChannelPort,
  type ChannelTarget,
  routeChannelMessage,
} from '../core/conversation';
import { chatSessionPlan, chatTurnModel } from '../core/model-choice';
import { connectorReply } from '../core/prompt';
import {
  type QuestionFooter,
  type QuestionMessage,
  type QuestionPort,
  type QuestionTapReply,
  answerQuestionInChat,
  clearQuestionButtons,
  handleQuestionTap,
  questionPicksSoFar,
} from '../core/questions';
import { registerSessionPort } from '../core/session-notice';
import type { SettingsChannel } from '../core/settings';
import { threadCreateClaim } from '../core/threads';
import { classifyTurnError } from '../slack/errors';
import { sessionWebUrl } from '../slack/util';
import { WECOM_START_ERROR_COMMANDS, runErrorAdvice, startErrorMessage } from '../start-error';
import { wecomAccessPort } from './access';
import { wecomSendTemplateCard, wecomSendTextMessage, wecomUpdateTemplateCard } from './api';
import {
  type WeComApprovalActionDeps,
  type WeComApprovalActionResult,
  handleWeComApprovalAction,
} from './approval';
import {
  loadWeComCredentials,
  loadWeComInstall,
  wecomScopeId,
} from './installs';
import {
  buildWeComQuestionCard,
  clipWeComText,
  parseWeComEventKey,
} from './render';
import {
  WECOM_CARD_ACTION_EVENT,
  WECOM_MESSAGE_EVENT,
  type WeComCallbackConfig,
  type WeComCredentials,
  type WeComInboundXmlEvent,
} from './types';

/** Canonical thread key for a WeCom self-built app DM: the member's `FromUserName` (`userid`). */
export function wecomThreadId(fromUserName: string): string {
  return fromUserName.trim();
}

function userIdOfThread(threadId: string): string {
  return threadId.split(':')[0]!.trim();
}

/** Settings row key (`chat_channel_bindings`): one row per WeCom member conversation. */
const wecomSettings = (target: ChannelTarget): SettingsChannel => ({
  platform: 'wecom',
  teamId: target.workspaceId,
  channelId: userIdOfThread(target.threadId),
});

async function sendWeComText(
  creds: WeComCredentials,
  target: ChannelTarget,
  text: string,
): Promise<string | null> {
  const toUser = userIdOfThread(target.threadId);
  if (!toUser) return null;
  try {
    const sent = await wecomSendTextMessage(creds, {
      toUser,
      content: clipWeComText(text, CHANNELS.wecom.messageChars),
    });
    return sent.msgId ?? `wc:${Date.now()}`;
  } catch (error) {
    logger.warn('[wecom] reply failed', {
      projectId: target.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

// ─── Question & Command Rendering ───────────────────────────────────────────

export function wecomQuestionFooter(footer: QuestionFooter | QuestionTapReply): string {
  switch (footer.kind) {
    case 'ask':
      return footer.buttons
        ? 'Tap an option, or reply in this chat with your own answer.'
        : `Reply in this chat with your answer${footer.numbered ? ', each question by its number' : ''}.`;
    case 'step':
      return `${footer.many ? 'Tap each option you want, then Done' : 'Tap an option'}${footer.typed ? ', or type your own answer' : ''}.`;
    case 'already_answered':
      return 'This question was already answered.';
    case 'none_ticked':
      return 'Tap at least one option first.';
    case 'answered':
      return `Answered: ${footer.label}`;
    case 'answered_in_chat':
      return 'Answered in the chat.';
    case 'new_conversation':
      return 'A new conversation started.';
    case 'earlier':
      return 'This question is from an earlier conversation. Send your answer as a message.';
  }
}

function renderWeComQuestionCard(m: QuestionMessage, taskId: string): Record<string, unknown> {
  const q = m.questions[0];
  if (!q) {
    return buildWeComQuestionCard({
      taskId,
      question: wecomQuestionFooter(m.footer),
    });
  }
  const combinedQuestion =
    m.questions.length > 1
      ? m.questions
          .map(
            (item, idx) =>
              `${idx + 1}) ${item.header ? `${item.header}: ` : ''}${item.question}\n` +
              item.options
                .map((opt, optIdx) => `   ${optIdx + 1}. ${opt.label}${opt.description ? ` — ${opt.description}` : ''}`)
                .join('\n'),
          )
          .join('\n\n')
      : q.question;
  return buildWeComQuestionCard({
    taskId,
    ...(m.questions.length === 1 && q.header ? { title: q.header } : {}),
    question: combinedQuestion,
    ...(m.questions.length === 1 ? { options: q.options } : {}),
    ...(m.buttons ? { buttons: m.buttons } : {}),
    multiple: Boolean(m.questions.length === 1 && q.multiple),
    ...(m.step ? { step: m.step } : {}),
    ...(m.back ? { back: m.back } : {}),
    ...(m.more ? { more: m.more } : {}),
    ...(m.done ? { done: m.done } : {}),
  });
}

function renderWeComCommandText(reply: CommandReply): string {
  const lines: string[] = [];
  switch (reply.kind) {
    case 'notice':
      lines.push(reply.text);
      break;
    case 'panel':
      lines.push(reply.title);
      lines.push(...reply.rows.map((r) => `${r.label}: ${r.value}`));
      break;
    case 'choices':
      lines.push(reply.title);
      lines.push(reply.usage);
      for (const opt of reply.options) {
        lines.push(`${opt.current ? '• [current] ' : '• '}${opt.label}`);
      }
      break;
    case 'help':
      lines.push(reply.intro);
      lines.push('');
      lines.push(...reply.commands.map((c) => `${c.usage} — ${c.description}`));
      lines.push('');
      lines.push(reply.footer);
      break;
  }
  if ('url' in reply && reply.url) {
    lines.push(reply.url);
  }
  if (reply.note) {
    lines.push(reply.note);
  }
  return lines.join('\n');
}

// ─── ChannelPort & QuestionPort ─────────────────────────────────────────────

async function wecomThreadOfSession(
  sessionId: string,
  scopeId: string,
  userId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ threadId: chatThreads.threadId })
    .from(chatThreads)
    .where(
      and(
        eq(chatThreads.platform, 'wecom'),
        eq(chatThreads.platformTeamId, scopeId),
        eq(chatThreads.sessionId, sessionId),
        eq(sql`split_part(${chatThreads.threadId}, ':', 1)`, userId),
      ),
    )
    .limit(1);
  return row?.threadId ?? null;
}

function parseAgentIdFromScope(scopeId: string): number {
  const sep = scopeId.lastIndexOf(':');
  const parsed = sep > 0 ? Number.parseInt(scopeId.slice(sep + 1), 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

const wecomQuestions: QuestionPort = {
  maxButtons: CHANNELS.wecom.buttons.max,
  agentCall: (target, m) => ({
    slug: WECOM_CHANNEL_CONNECTOR_SLUG,
    actionPath: 'send_message',
    args: {
      agentid: parseAgentIdFromScope(target.workspaceId),
      touser: userIdOfThread(target.threadId),
      msgtype: 'template_card',
      template_card: renderWeComQuestionCard(m, `kq_${Date.now()}`),
    },
  }),
  async send(target, m) {
    const creds = await loadWeComCredentials(target.projectId);
    if (!creds) throw new Error('wecom credentials missing');
    const taskId = `kq_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const sent = await wecomSendTemplateCard(creds, {
      toUser: userIdOfThread(target.threadId),
      templateCard: renderWeComQuestionCard(m, taskId),
    });
    return sent.responseCode ?? taskId;
  },
  async edit(target, ref, m) {
    const creds = await loadWeComCredentials(target.projectId);
    if (!creds || !ref || ref.startsWith('kq_')) return;
    await wecomUpdateTemplateCard(creds, {
      responseCode: ref,
      userIds: [userIdOfThread(target.threadId)],
      button: {
        replace_name: m ? wecomQuestionFooter(m.footer).slice(0, 32) : 'Answered',
      },
    }).catch(() => undefined);
  },
  async answerTap(_tap, _reply) {
    // WeCom callback returned 200 "success"; card button updates via edit().
  },
  threadOfTap: (tap, sessionId) =>
    wecomThreadOfSession(sessionId, tap.target.workspaceId, userIdOfThread(tap.target.threadId)),
};

export function wecomNotice(target: ChannelTarget, notice: ChannelNotice): string | null {
  switch (notice.kind) {
    case 'create_pending':
      return 'Kortix is still starting a session for this chat. The agent replies here when it is ready.';
    case 'create_in_flight':
      return 'Kortix is still starting a session for this chat. Send your message again in a minute.';
    case 'create_failed':
      return startErrorMessage(notice.error.status, notice.error.body, WECOM_START_ERROR_COMMANDS);
    case 'follow_up_failed':
      return "This chat's Kortix session cannot take new messages. Send /new to start a new conversation, then send your message again.";
    case 'run_failed': {
      const { title, aborted } = classifyTurnError(notice.error);
      if (aborted) return null;
      return [
        `Kortix could not finish this run: ${title}.`,
        runErrorAdvice(title, WECOM_START_ERROR_COMMANDS),
        `Details: ${sessionWebUrl(config.FRONTEND_URL, target.projectId, notice.sessionId)}`,
      ].join('\n');
    }
    case 'start_retrying':
      return [
        `Kortix could not start this chat's session yet. ${notice.reason}`,
        'Kortix tries again automatically for a few minutes. If the agent does not reply, send /new, then send your message again.',
      ].join('\n');
    case 'start_failed':
      return [
        `Kortix could not start this chat's session, so the agent did not run.${notice.reason ? ` ${notice.reason}` : ''}`,
        'Send /new, then send your message again. If it fails again, a workspace admin can check the session in Kortix.',
        `Details: ${sessionWebUrl(config.FRONTEND_URL, target.projectId, notice.sessionId)}`,
      ].join('\n');
  }
}

export const wecomPort: ChannelPort & { questions: QuestionPort } = {
  async notify(target, notice) {
    const text = wecomNotice(target, notice);
    if (!text) return;
    const creds = await loadWeComCredentials(target.projectId);
    if (creds) await sendWeComText(creds, target, text);
  },
  questions: wecomQuestions,
  turnModel: (target, thread) => chatTurnModel(wecomSettings(target), thread),
};

// ─── Prompt Envelope ────────────────────────────────────────────────────────

export function wecomEnvelope(input: {
  userId: string;
  agentId: number;
  messageId?: string;
  text: string;
}): ChannelEnvelope {
  const replyLine = connectorReply(WECOM_CHANNEL_CONNECTOR_SLUG, 'send_message', {
    agentid: input.agentId,
    touser: input.userId,
    msgtype: 'text',
    text: { content: '<reply>' },
  });

  return {
    platform: CHANNELS.wecom.envelope,
    sender: input.userId || 'unknown',
    where: 'direct message',
    text: input.text,
    reply: replyLine,
    notes: [
      `WeCom user ${input.userId || 'unknown'}, agentid ${input.agentId}${input.messageId ? `, MsgId ${input.messageId}` : ''}.`,
      `One message holds at most ${CHANNELS.wecom.messageChars} characters; send a longer answer as several messages.`,
      'Whenever you need the user to choose or to answer, call your question tool, with every question in one call: Kortix shows them as a WeCom template card.',
      'The WeCom access_token is resolved server-side. Do not look for it in the sandbox.',
      `Kortix answers ${kortixCommandsSentence()} itself; those commands never reach you.`,
    ],
  };
}

// ─── Event Consumers ────────────────────────────────────────────────────────

function answerFollowUp(
  event: IntegrationEvent,
  scopeId: string,
  meta: { userId: string; agentId: number; messageId?: string },
): (threadId: string, answer: string) => Pick<ChannelMessage, 'keys' | 'followUp'> {
  return (threadId, answer) => ({
    keys: {
      followUp: `wecom:${scopeId}:${event.id}`,
      create: `wecom:create:${scopeId}:${event.id}`,
      createClaim: threadCreateClaim('wecom', event.projectId, scopeId, threadId),
    },
    followUp: wecomEnvelope({
      userId: meta.userId,
      agentId: meta.agentId,
      messageId: meta.messageId,
      text: answer,
    }),
  });
}

export async function handleWeComMessageEvent(
  event: IntegrationEvent,
  run: { finalAttempt: boolean } = { finalAttempt: false },
): Promise<void> {
  const payload = event.data.payload as WeComInboundXmlEvent | undefined;
  const fromUserName = payload?.fromUserName?.trim() ?? '';
  if (!payload || !fromUserName) return;

  const [project] = await db
    .select()
    .from(projectsView)
    .where(eq(projectsView.projectId, event.projectId))
    .limit(1);
  if (!project) return;

  const [install, creds] = await Promise.all([
    loadWeComInstall(event.projectId),
    loadWeComCredentials(event.projectId),
  ]);
  if (!install || !creds) return;
  const eventCorpId = typeof event.data.corpId === 'string' ? event.data.corpId : null;
  if (eventCorpId && install.corpId !== eventCorpId) return;

  const scopeId = wecomScopeId(install.corpId, install.agentId);
  const threadId = wecomThreadId(fromUserName);
  const target: ChannelTarget = {
    platform: 'wecom',
    workspaceId: scopeId,
    threadId,
    projectId: event.projectId,
    ...(payload.msgId ? { messageId: payload.msgId } : {}),
  };

  const refusal = await gateSender(wecomAccessPort, {
    projectId: event.projectId,
    scopeId,
    lists: install,
    senderId: fromUserName,
    direct: true,
    from: { fromUserName },
  });
  if (refusal) {
    await sendWeComText(creds, target, refusal);
    return;
  }

  const text = (payload.content ?? '').trim();
  const createClaim = threadCreateClaim('wecom', event.projectId, scopeId, target.threadId);
  const command = parseChannelCommand(text, null);
  if (command) {
    await runChannelCommand(
      {
        target,
        project,
        settings: wecomSettings(target),
        label: { name: fromUserName, type: 'dm' },
        createClaim,
        questions: wecomQuestions,
      },
      command,
      async (reply) => {
        await sendWeComText(creds, target, renderWeComCommandText(reply));
      },
    );
    return;
  }

  if (!text) {
    await sendWeComText(
      creds,
      target,
      'Send me what you need, or /help to list available commands.',
    );
    return;
  }

  const meta = {
    userId: fromUserName,
    agentId: install.agentId,
    messageId: payload.msgId,
  };

  if (
    await answerQuestionInChat(
      wecomPort,
      target,
      { id: `message:${event.id}`, text },
      answerFollowUp(event, scopeId, meta),
      run,
    )
  ) {
    return;
  }

  const picks = await questionPicksSoFar(target);
  const envelope = wecomEnvelope({
    userId: fromUserName,
    agentId: install.agentId,
    messageId: payload.msgId,
    text,
  });

  await routeChannelMessage(
    wecomPort,
    {
      target,
      senderTrust: 'untrusted',
      keys: {
        followUp: `wecom:${scopeId}:${event.id}`,
        create: `wecom:create:${scopeId}:${event.id}`,
        createClaim,
      },
      followUp: picks ? { ...envelope, text: `${picks}\n\n${envelope.text}` } : envelope,
      plan: () =>
        chatSessionPlan({
          settings: wecomSettings(target),
          project,
          titleSource: text,
          metadata: {
            wecom: {
              corp_id: install.corpId,
              agent_id: install.agentId,
              user_id: fromUserName,
              message_id: payload.msgId ?? null,
            },
          },
          prompt: envelope,
          onUnavailableModel: async (model) => {
            await sendWeComText(
              creds,
              target,
              `Kortix did not send your message: this chat's model ${model} is not available any more. Pick another with /model, then send your message again.`,
            );
          },
        }),
    },
    run,
  );
  await clearQuestionButtons(wecomQuestions, target, 'answered_in_chat');
}

export async function handleWeComCardActionEvent(
  event: IntegrationEvent,
  run: { finalAttempt: boolean } = { finalAttempt: false },
): Promise<void> {
  const payload = event.data.payload as WeComInboundXmlEvent | undefined;
  if (!payload) return;

  const [install, creds] = await Promise.all([
    loadWeComInstall(event.projectId),
    loadWeComCredentials(event.projectId),
  ]);
  if (!install || !creds) return;
  const eventCorpId = typeof event.data.corpId === 'string' ? event.data.corpId : null;
  if (eventCorpId && install.corpId !== eventCorpId) return;

  const operatorUserId = payload.fromUserName?.trim() ?? '';
  if (!operatorUserId || !install.allowedUserIds.includes(operatorUserId)) return;

  const parsed = parseWeComEventKey(payload.eventKey);
  if (!parsed) return;

  if (parsed.k === 'ka') {
    await handleWeComApprovalAction(event.projectId, install, payload);
    return;
  }

  const scopeId = wecomScopeId(install.corpId, install.agentId);
  const target: ChannelTarget = {
    platform: 'wecom',
    workspaceId: scopeId,
    threadId: wecomThreadId(operatorUserId),
    projectId: event.projectId,
    ...(payload.msgId ? { messageId: payload.msgId } : {}),
  };

  if (parsed.k === 'kc') {
    const [project] = await db
      .select()
      .from(projectsView)
      .where(eq(projectsView.projectId, event.projectId))
      .limit(1);
    if (!project) return;

    await runCommandPress(
      {
        target,
        project,
        settings: wecomSettings(target),
        label: { name: operatorUserId, type: 'dm' },
        createClaim: threadCreateClaim('wecom', event.projectId, scopeId, target.threadId),
        questions: wecomQuestions,
      },
      parsed.data,
      async (reply) => {
        await sendWeComText(creds, target, renderWeComCommandText(reply));
      },
      async () => undefined,
    );
    return;
  }

  if (parsed.k === 'kq') {
    await handleQuestionTap(
      wecomPort,
      {
        target,
        ref: payload.responseCode ?? payload.taskId ?? event.id,
        data: parsed.data,
        id: event.id,
      },
      answerFollowUp(event, scopeId, {
        userId: operatorUserId,
        agentId: install.agentId,
        messageId: payload.msgId,
      }),
      run,
    );
  }
}

// ─── Webhook Entrypoints (called by channels/wecom/webhook.ts) ──────────────

/**
 * Enqueue a verified & decrypted WeCom inbound message into the durable
 * integration event inbox so the HTTP callback returns `"success"` immediately.
 */
export async function handleWeComInboundMessage(
  projectId: string,
  payload: WeComInboundXmlEvent,
  callbackConfig: Pick<WeComCallbackConfig, 'corpId' | 'agentId'>,
): Promise<void> {
  if (!payload.fromUserName?.trim()) return;
  if (payload.toUserName && payload.toUserName.trim() !== callbackConfig.corpId) return;

  const install = await loadWeComInstall(projectId);
  if (!install || install.corpId !== callbackConfig.corpId) return;

  const eventId =
    payload.msgId?.trim() ||
    `${payload.fromUserName.trim()}:${payload.createTime || Date.now()}`;
  const scopeId = wecomScopeId(install.corpId, install.agentId);

  await emitIntegrationEvent({
    id: eventId,
    source: `wecom:${scopeId}`,
    type: WECOM_MESSAGE_EVENT,
    time: new Date().toISOString(),
    subject: wecomThreadId(payload.fromUserName),
    projectId,
    data: {
      payload,
      corpId: install.corpId,
      agentId: install.agentId,
    },
  });
}

/**
 * Handle a verified & decrypted WeCom `template_card_event` callback.
 *
 * - Approval buttons (`ka:allow:<id>` / `ka:deny:<id>`) run `handleWeComApprovalAction`
 *   with fail-closed authorization and card update.
 * - Question (`kq:`) and command (`kc:`) buttons enforce the fail-closed sender gate
 *   and enqueue into the durable event inbox.
 */
export async function handleWeComInboundCardAction(
  projectId: string,
  payload: WeComInboundXmlEvent,
  callbackConfig: Pick<WeComCallbackConfig, 'corpId' | 'agentId'>,
  approvalDeps?: Partial<WeComApprovalActionDeps>,
): Promise<WeComApprovalActionResult | { ok: boolean }> {
  const install = await loadWeComInstall(projectId);
  if (!install || install.corpId !== callbackConfig.corpId) {
    return { ok: false };
  }

  const parsed = parseWeComEventKey(payload.eventKey);
  if (!parsed) return { ok: false };

  if (parsed.k === 'ka') {
    return handleWeComApprovalAction(projectId, install, payload, approvalDeps);
  }

  const operatorUserId = payload.fromUserName?.trim() ?? '';
  if (!operatorUserId || !install.allowedUserIds.includes(operatorUserId)) {
    return { ok: false };
  }

  const scopeId = wecomScopeId(install.corpId, install.agentId);
  const eventId =
    payload.responseCode?.trim() ||
    `${payload.taskId?.trim() || 'card'}:${payload.createTime || Date.now()}`;

  await emitIntegrationEvent({
    id: eventId,
    source: `wecom:${scopeId}`,
    type: WECOM_CARD_ACTION_EVENT,
    time: new Date().toISOString(),
    subject: wecomThreadId(operatorUserId),
    projectId,
    data: {
      payload,
      corpId: install.corpId,
      agentId: install.agentId,
    },
  });

  return { ok: true };
}

registerEventConsumer('wecom.', (event, run) =>
  event.type === WECOM_CARD_ACTION_EVENT
    ? handleWeComCardActionEvent(event, run)
    : handleWeComMessageEvent(event, run),
);
registerSessionPort('wecom', wecomPort);
