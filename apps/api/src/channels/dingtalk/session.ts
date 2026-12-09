/**
 * DingTalk Stream bidirectional channel adapter.
 *
 * Inbound messages arrive over the Stream WebSocket Long Connection
 * (`worker/jobs/dingtalk-gateway.ts` → `handleDingTalkInboundMessage`) and are
 * stored in the durable integration event inbox (`DINGTALK_MESSAGE_EVENT`).
 *
 *   bot's own message → ignored
 *   group message     → requires `@Bot` mention (`isInAtList` or `atUsers`)
 *   unknown sender    → fail-closed pairing reply naming their staff ID; in 1:1 DM
 *                       also records an access request for workspace admins
 *   slash command     → `/help`, `/status`, `/new`, `/stop`, `/model`, `/agent`
 *                       rendered as a DingTalk Interactive Card (`kc:` buttons)
 *   anything else     → routed into the chat session through `routeChannelMessage`;
 *                       agent replies via `kortix_dingtalk`
 *   card actions      → `{ k: 'ka' }` approval decisions execute synchronously in
 *                       the Stream ACK (`handleDingTalkApprovalAction`); `{ k: 'kq' }`
 *                       and `{ k: 'kc' }` enqueue after fail-closed sender gate
 */
import { chatThreads } from '@kortix/db';
import type { ChannelEnvelope } from '@kortix/shared';
import { CHANNELS } from '@kortix/shared/channel-descriptors';
import { and, eq, sql } from 'drizzle-orm';
import { config } from '../../config';
import { DINGTALK_CHANNEL_CONNECTOR_SLUG } from '../../connectors/channels';
import {
  type IntegrationEvent,
  emitIntegrationEvent,
  registerEventConsumer,
} from '../../integrations/event-inbox';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { projectsView } from '../../workspaces/rows';
import { gateSender, refusedPressText } from '../core/channel-access';
import { kortixCommandsSentence, parseChannelCommand } from '../core/command-list';
import { pressData } from '../core/command-press';
import {
  type CommandReply,
  rememberCommandMenu,
  runChannelCommand,
  runCommandPress,
} from '../core/commands';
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
import { DINGTALK_START_ERROR_COMMANDS, runErrorAdvice, startErrorMessage } from '../start-error';
import { dingtalkAccessPort } from './access';
import {
  dingtalkReplyViaSessionWebhook,
  dingtalkSendBatchOtoMessage,
  dingtalkSendGroupMessage,
  dingtalkUpdateCard,
  isTrustedDingTalkWebhookUrl,
} from './api';
import { handleDingTalkApprovalAction } from './approval';
import type { DingTalkFrameMeta } from './gateway';
import { loadDingTalkCredentials, loadDingTalkInstall } from './installs';
import {
  type DingTalkCard,
  type DingTalkCardLocale,
  type DingTalkCommandButton,
  buildDingTalkCommandMenuCard,
  buildDingTalkQuestionCard,
  clipDingTalkText,
  extractDingTalkMessageText,
  parseDingTalkCardActionValue,
} from './render';
import {
  DINGTALK_CARD_ACTION_EVENT,
  DINGTALK_MESSAGE_EVENT,
  type DingTalkBotMessagePayload,
  type DingTalkCardCallbackPayload,
  type DingTalkCardCallbackResponse,
  type DingTalkCredentials,
} from './types';

function senderIdOf(payload: Pick<DingTalkBotMessagePayload, 'senderStaffId' | 'senderId'>): string {
  return (payload.senderStaffId ?? payload.senderId ?? '').trim();
}

/**
 * Compute the canonical thread key for a DingTalk message:
 *   - 1:1 DM (`conversationType === '1'`): `${conversationId}:${senderStaffId}`
 *   - group chat (`conversationType === '2'`): `${conversationId}`
 *
 * `split_part(threadId, ':', 1)` is always the DingTalk `conversationId`.
 */
export function dingtalkThreadId(
  payload: Pick<DingTalkBotMessagePayload, 'conversationId' | 'conversationType' | 'senderStaffId' | 'senderId'>,
): string {
  const convId = payload.conversationId.trim();
  if (payload.conversationType === '1') {
    const staffId = senderIdOf(payload);
    return staffId ? `${convId}:${staffId}` : convId;
  }
  return convId;
}

/** Pure mention/bot gating predicate (unit-tested). */
export function shouldProcessDingTalkMessage(input: {
  conversationType: string;
  mentionedBot: boolean;
  senderStaffId?: string;
  senderId?: string;
  chatbotUserId?: string;
}): boolean {
  if (input.chatbotUserId) {
    if (input.senderId && input.senderId === input.chatbotUserId) return false;
    if (input.senderStaffId && input.senderStaffId === input.chatbotUserId) return false;
  }
  if (input.conversationType === '1') return true;
  return input.mentionedBot;
}

function parseThreadParts(threadId: string): {
  conversationId: string;
  staffId?: string;
  conversationType: '1' | '2';
} {
  const idx = threadId.indexOf(':');
  if (idx < 0) return { conversationId: threadId, conversationType: '2' };
  const conversationId = threadId.slice(0, idx);
  const staffId = threadId.slice(idx + 1) || undefined;
  return {
    conversationId,
    ...(staffId ? { staffId } : {}),
    conversationType: staffId ? '1' : '2',
  };
}

/** Settings row key (`chat_channel_bindings`): one row per DingTalk conversation. */
const dingtalkSettings = (target: ChannelTarget): SettingsChannel => ({
  platform: 'dingtalk',
  teamId: target.workspaceId,
  channelId: parseThreadParts(target.threadId).conversationId,
});

async function sendDingTalkText(
  creds: DingTalkCredentials,
  target: ChannelTarget,
  text: string,
  sessionWebhook?: string,
): Promise<string | null> {
  const clipped = clipDingTalkText(text, CHANNELS.dingtalk.messageChars);
  if (sessionWebhook && isTrustedDingTalkWebhookUrl(sessionWebhook)) {
    try {
      await dingtalkReplyViaSessionWebhook({
        sessionWebhook,
        payload: { msgtype: 'text', text: { content: clipped } },
      });
      return `webhook:${Date.now()}`;
    } catch (error) {
      logger.warn('[dingtalk] sessionWebhook text reply failed; falling back to REST API', {
        projectId: target.projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const { conversationId, staffId, conversationType } = parseThreadParts(target.threadId);
  const robotCode = creds.robotCode || creds.appKey;
  try {
    const sent =
      conversationType === '1' && staffId
        ? await dingtalkSendBatchOtoMessage(creds, {
            robotCode,
            userIds: [staffId],
            msgKey: 'sampleText',
            msgParam: { content: clipped },
          })
        : await dingtalkSendGroupMessage(creds, {
            robotCode,
            openConversationId: conversationId,
            msgKey: 'sampleText',
            msgParam: { content: clipped },
          });
    return sent.processQueryKey ?? `dt:${Date.now()}`;
  } catch (error) {
    logger.warn('[dingtalk] reply failed', {
      projectId: target.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function sendDingTalkCard(
  creds: DingTalkCredentials,
  target: ChannelTarget,
  card: DingTalkCard,
): Promise<string | null> {
  const { conversationId, staffId, conversationType } = parseThreadParts(target.threadId);
  const robotCode = creds.robotCode || creds.appKey;
  try {
    const sent =
      conversationType === '1' && staffId
        ? await dingtalkSendBatchOtoMessage(creds, {
            robotCode,
            userIds: [staffId],
            msgKey: 'sampleActionCard',
            msgParam: card,
          })
        : await dingtalkSendGroupMessage(creds, {
            robotCode,
            openConversationId: conversationId,
            msgKey: 'sampleActionCard',
            msgParam: card,
          });
    return sent.processQueryKey ?? `dt-card:${Date.now()}`;
  } catch (error) {
    logger.warn('[dingtalk] card send failed', {
      projectId: target.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

// ─── Question & Command Card Rendering ──────────────────────────────────────

export function dingtalkQuestionFooter(
  footer: QuestionFooter | QuestionTapReply,
  locale: DingTalkCardLocale = 'zh',
): string {
  if (locale === 'en') {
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

  switch (footer.kind) {
    case 'ask':
      return footer.buttons
        ? '请选择一个选项，或直接在此对话中回复您的答案。'
        : footer.numbered
          ? '请直接在此对话中按题号回复您的答案。'
          : '请直接在此对话中回复您的答案。';
    case 'step':
      if (footer.many) {
        return footer.typed
          ? '请点击您要选择的选项后点击「完成」，或直接输入您的答案。'
          : '请点击您要选择的选项后点击「完成」。';
      }
      return footer.typed
        ? '请选择一个选项，或直接输入您的答案。'
        : '请选择一个选项。';
    case 'already_answered':
      return '此问题已回答。';
    case 'none_ticked':
      return '请先至少选择一个选项。';
    case 'answered':
      return `已回答：${footer.label}`;
    case 'answered_in_chat':
      return '已在对话中回答。';
    case 'new_conversation':
      return '已开始新对话。';
    case 'earlier':
      return '此问题来自更早的对话，请直接发送消息回复您的答案。';
  }
}

function renderDingTalkQuestionCard(
  m: QuestionMessage,
  locale: DingTalkCardLocale = 'zh',
): DingTalkCard {
  const q = m.questions[0];
  if (!q) {
    return buildDingTalkQuestionCard({
      question: dingtalkQuestionFooter(m.footer, locale),
      locale,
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
  return buildDingTalkQuestionCard({
    ...(m.questions.length === 1 && q.header ? { title: q.header } : {}),
    question: combinedQuestion,
    ...(m.questions.length === 1 ? { options: q.options } : {}),
    ...(m.buttons ? { buttons: m.buttons } : {}),
    multiple: Boolean(m.questions.length === 1 && q.multiple),
    ...(m.step ? { step: m.step } : {}),
    ...(m.back ? { back: m.back } : {}),
    ...(m.more ? { more: m.more } : {}),
    ...(m.done ? { done: m.done } : {}),
    footer: dingtalkQuestionFooter(m.footer, locale),
    locale,
  });
}

function renderDingTalkCommandCard(
  reply: CommandReply,
  locale: DingTalkCardLocale = 'zh',
): { card: DingTalkCard; hasButtons: boolean } {
  const buttons: DingTalkCommandButton[] = [];
  let title = 'Kortix';
  let body = '';
  let back: string | undefined;
  let more: string | undefined;

  switch (reply.kind) {
    case 'notice':
      title = 'Kortix';
      body = reply.text;
      break;
    case 'panel':
      title = reply.title;
      body = reply.rows.map((r) => `**${r.label}**: ${r.value}`).join('\n');
      break;
    case 'choices':
      title = `${reply.title}${
        reply.pages > 1
          ? locale === 'en'
            ? ` (page ${reply.page + 1} of ${reply.pages})`
            : `（第 ${reply.page + 1} / ${reply.pages} 页）`
          : ''
      }`;
      body = reply.usage;
      for (const opt of reply.options) {
        buttons.push({ label: opt.label, data: pressData(opt.press), current: opt.current });
      }
      if (reply.back) back = pressData(reply.back);
      if (reply.more) more = pressData(reply.more);
      break;
    case 'help':
      title = locale === 'en' ? 'Kortix Commands' : 'Kortix 指令';
      body = [
        reply.intro,
        '',
        ...reply.commands.map((c) => `- \`${c.usage}\` — ${c.description}`),
        '',
        reply.footer,
      ].join('\n');
      break;
  }

  for (const action of reply.actions ?? []) {
    buttons.push({ label: action.label, data: pressData(action.press) });
  }

  const url = 'url' in reply ? reply.url : undefined;
  const card = buildDingTalkCommandMenuCard({
    title,
    body,
    buttons,
    back,
    more,
    url,
    footer: reply.note,
    locale,
  });

  return { card, hasButtons: buttons.length > 0 || Boolean(back || more) };
}

// ─── ChannelPort & QuestionPort ─────────────────────────────────────────────

async function dingtalkThreadOfSession(
  sessionId: string,
  appKey: string,
  conversationId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ threadId: chatThreads.threadId })
    .from(chatThreads)
    .where(
      and(
        eq(chatThreads.platform, 'dingtalk'),
        eq(chatThreads.platformTeamId, appKey),
        eq(chatThreads.sessionId, sessionId),
        eq(sql`split_part(${chatThreads.threadId}, ':', 1)`, conversationId),
      ),
    )
    .limit(1);
  return row?.threadId ?? null;
}

const dingtalkQuestions: QuestionPort = {
  maxButtons: CHANNELS.dingtalk.buttons.max,
  agentCall: (target, m) => {
    const { conversationId, staffId, conversationType } = parseThreadParts(target.threadId);
    const card = renderDingTalkQuestionCard(m);
    if (conversationType === '1' && staffId) {
      return {
        slug: DINGTALK_CHANNEL_CONNECTOR_SLUG,
        actionPath: 'send_oto_message',
        args: {
          robotCode: target.workspaceId,
          userIds: [staffId],
          msgKey: 'sampleActionCard',
          msgParam: JSON.stringify(card),
        },
      };
    }
    return {
      slug: DINGTALK_CHANNEL_CONNECTOR_SLUG,
      actionPath: 'send_group_message',
      args: {
        robotCode: target.workspaceId,
        openConversationId: conversationId,
        msgKey: 'sampleActionCard',
        msgParam: JSON.stringify(card),
      },
    };
  },
  async send(target, m) {
    const creds = await loadDingTalkCredentials(target.projectId);
    if (!creds) throw new Error('dingtalk credentials missing');
    const card = renderDingTalkQuestionCard(m);
    const sentId = await sendDingTalkCard(creds, target, card);
    if (!sentId) throw new Error('dingtalk question card send failed');
    return sentId;
  },
  async edit(target, ref, m) {
    const creds = await loadDingTalkCredentials(target.projectId);
    if (!creds) return;
    const card = m
      ? renderDingTalkQuestionCard(m)
      : buildDingTalkQuestionCard({ question: '此问题已关闭。' });
    await dingtalkUpdateCard(creds, {
      outTrackId: ref,
      cardData: { cardParamMap: { content: JSON.stringify(card) } },
    }).catch(() => undefined);
  },
  async answerTap(_tap, _reply) {
    // Stream ACK already delivered immediate toast feedback.
  },
  threadOfTap: (tap, sessionId) =>
    dingtalkThreadOfSession(sessionId, tap.target.workspaceId, parseThreadParts(tap.target.threadId).conversationId),
};

export function dingtalkNotice(
  target: ChannelTarget,
  notice: ChannelNotice,
  locale: DingTalkCardLocale = 'zh',
): string | null {
  if (locale === 'en') {
    switch (notice.kind) {
      case 'create_pending':
        return 'Kortix is still starting a session for this chat. The agent replies here when it is ready.';
      case 'create_in_flight':
        return 'Kortix is still starting a session for this chat. Send your message again in a minute.';
      case 'create_failed':
        return startErrorMessage(notice.error.status, notice.error.body, DINGTALK_START_ERROR_COMMANDS);
      case 'follow_up_failed':
        return "This chat's Kortix session cannot take new messages. Send /new to start a new conversation, then send your message again.";
      case 'run_failed': {
        const { title, aborted } = classifyTurnError(notice.error);
        if (aborted) return null;
        return [
          `Kortix could not finish this run: ${title}.`,
          runErrorAdvice(title, DINGTALK_START_ERROR_COMMANDS),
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

  switch (notice.kind) {
    case 'create_pending':
      return 'Kortix 正在为此对话启动会话，智能体就绪后会在此回复。';
    case 'create_in_flight':
      return 'Kortix 正在为此对话启动会话，请稍后再发送消息。';
    case 'create_failed':
      return startErrorMessage(notice.error.status, notice.error.body, DINGTALK_START_ERROR_COMMANDS);
    case 'follow_up_failed':
      return '此对话的 Kortix 会话暂时无法接收新消息。请发送 /new 开启新对话后重试。';
    case 'run_failed': {
      const { title, aborted } = classifyTurnError(notice.error);
      if (aborted) return null;
      return [
        `Kortix 未能完成此次运行：${title}。`,
        runErrorAdvice(title, DINGTALK_START_ERROR_COMMANDS),
        `详情：${sessionWebUrl(config.FRONTEND_URL, target.projectId, notice.sessionId)}`,
      ].join('\n');
    }
    case 'start_retrying':
      return [
        `Kortix 暂未能启动此对话的会话。${notice.reason}`,
        'Kortix 会在几分钟内自动重试。如果智能体仍未回复，请发送 /new 后重新发送消息。',
      ].join('\n');
    case 'start_failed':
      return [
        `Kortix 无法启动此对话的会话，智能体未能运行。${notice.reason ? ` ${notice.reason}` : ''}`,
        '请发送 /new 后重新发送消息。如果再次失败，工作区管理员可在 Kortix 中查看会话详情。',
        `详情：${sessionWebUrl(config.FRONTEND_URL, target.projectId, notice.sessionId)}`,
      ].join('\n');
  }
}

export const dingtalkPort: ChannelPort & { questions: QuestionPort } = {
  async notify(target, notice) {
    const text = dingtalkNotice(target, notice);
    if (!text) return;
    const creds = await loadDingTalkCredentials(target.projectId);
    if (creds) await sendDingTalkText(creds, target, text);
  },
  questions: dingtalkQuestions,
  turnModel: (target, thread) => chatTurnModel(dingtalkSettings(target), thread),
};

// ─── Prompt Envelope ────────────────────────────────────────────────────────

export function dingtalkEnvelope(input: {
  conversationId: string;
  conversationType: string;
  senderStaffId: string;
  robotCode: string;
  messageId?: string;
  text: string;
}): ChannelEnvelope {
  const isDirect = input.conversationType === '1';
  const replyLine = isDirect
    ? connectorReply(DINGTALK_CHANNEL_CONNECTOR_SLUG, 'send_oto_message', {
        robotCode: input.robotCode,
        userIds: [input.senderStaffId],
        msgKey: 'sampleText',
        msgParam: JSON.stringify({ content: '<reply>' }),
      })
    : connectorReply(DINGTALK_CHANNEL_CONNECTOR_SLUG, 'send_group_message', {
        robotCode: input.robotCode,
        openConversationId: input.conversationId,
        msgKey: 'sampleText',
        msgParam: JSON.stringify({ content: '<reply>' }),
      });

  return {
    platform: CHANNELS.dingtalk.envelope,
    sender: input.senderStaffId || 'unknown',
    where: isDirect ? 'direct message' : `group chat ${input.conversationId}`,
    text: input.text,
    reply: replyLine,
    notes: [
      `Conversation ${input.conversationId} (${isDirect ? 'direct message' : 'group chat'}), sender staffId ${input.senderStaffId || 'unknown'}${input.messageId ? `, msgId ${input.messageId}` : ''}.`,
      `One message holds at most ${CHANNELS.dingtalk.messageChars} characters; send a longer answer as several messages.`,
      'Whenever you need the user to choose or to answer, call your question tool, with every question in one call: Kortix shows them as a DingTalk Interactive Card.',
      'The DingTalk access token is resolved server-side. Do not look for it in the sandbox.',
      `Kortix answers ${kortixCommandsSentence()} itself; those commands never reach you.`,
    ],
  };
}

// ─── Event Consumers ────────────────────────────────────────────────────────

function answerFollowUp(
  event: IntegrationEvent,
  appKey: string,
  meta: {
    conversationId: string;
    conversationType?: string;
    senderStaffId: string;
    robotCode: string;
    messageId?: string;
  },
): (threadId: string, answer: string) => Pick<ChannelMessage, 'keys' | 'followUp'> {
  return (threadId, answer) => {
    const parts = parseThreadParts(threadId);
    const conversationType = meta.conversationType ?? parts.conversationType;
    return {
      keys: {
        followUp: `dingtalk:${appKey}:${event.id}`,
        create: `dingtalk:create:${appKey}:${event.id}`,
        createClaim: threadCreateClaim('dingtalk', event.projectId, appKey, threadId),
      },
      followUp: dingtalkEnvelope({
        conversationId: meta.conversationId,
        conversationType,
        senderStaffId: meta.senderStaffId,
        robotCode: meta.robotCode,
        messageId: meta.messageId,
        text: answer,
      }),
    };
  };
}

export async function handleDingTalkMessageEvent(
  event: IntegrationEvent,
  run: { finalAttempt: boolean } = { finalAttempt: false },
): Promise<void> {
  const payload = event.data.payload as DingTalkBotMessagePayload | undefined;
  if (!payload?.conversationId) return;

  const [project] = await db
    .select()
    .from(projectsView)
    .where(eq(projectsView.projectId, event.projectId))
    .limit(1);
  if (!project) return;

  const [install, creds] = await Promise.all([
    loadDingTalkInstall(event.projectId),
    loadDingTalkCredentials(event.projectId),
  ]);
  if (!install || !creds) return;
  const eventAppKey = typeof event.data.appKey === 'string' ? event.data.appKey : null;
  if (eventAppKey && install.appKey !== eventAppKey) return;

  const senderStaffId = senderIdOf(payload);
  const { text, mentionedBot } = extractDingTalkMessageText(payload);

  if (
    !shouldProcessDingTalkMessage({
      conversationType: payload.conversationType,
      mentionedBot,
      senderStaffId,
      senderId: payload.senderId,
      chatbotUserId: payload.chatbotUserId,
    })
  ) {
    return;
  }

  const threadId = dingtalkThreadId(payload);
  const target: ChannelTarget = {
    platform: 'dingtalk',
    workspaceId: install.appKey,
    threadId,
    projectId: event.projectId,
    ...(payload.msgId ? { messageId: payload.msgId } : {}),
  };

  const sessionWebhook =
    typeof payload.sessionWebhook === 'string' && isTrustedDingTalkWebhookUrl(payload.sessionWebhook)
      ? payload.sessionWebhook
      : undefined;

  const refusal = await gateSender(dingtalkAccessPort, {
    projectId: event.projectId,
    scopeId: install.appKey,
    lists: install,
    senderId: senderStaffId,
    direct: payload.conversationType === '1',
    from: { senderStaffId, senderNick: payload.senderNick },
  });
  if (refusal) {
    await sendDingTalkText(creds, target, refusal, sessionWebhook);
    return;
  }

  const createClaim = threadCreateClaim('dingtalk', event.projectId, install.appKey, target.threadId);
  const command = parseChannelCommand(text, null);
  if (command) {
    await runChannelCommand(
      {
        target,
        project,
        settings: dingtalkSettings(target),
        label: { name: payload.conversationTitle ?? null, type: payload.conversationType === '1' ? 'dm' : 'group' },
        createClaim,
        questions: dingtalkQuestions,
      },
      command,
      async (reply) => {
        const { card, hasButtons } = renderDingTalkCommandCard(reply);
        const sentId = await sendDingTalkCard(creds, target, card);
        if (sentId && hasButtons) await rememberCommandMenu(target, sentId);
      },
    );
    return;
  }

  if (!text) {
    await sendDingTalkText(
      creds,
      target,
      '请发送您的需求，或发送 /help 查看可用指令。',
      sessionWebhook,
    );
    return;
  }

  const robotCode = payload.robotCode?.trim() || creds.robotCode || install.appKey;
  const meta = {
    conversationId: payload.conversationId,
    conversationType: payload.conversationType,
    senderStaffId,
    robotCode,
    messageId: payload.msgId,
  };

  if (
    await answerQuestionInChat(
      dingtalkPort,
      target,
      { id: `message:${event.id}`, text },
      answerFollowUp(event, install.appKey, meta),
      run,
    )
  ) {
    return;
  }

  const picks = await questionPicksSoFar(target);
  const envelope = dingtalkEnvelope({
    conversationId: payload.conversationId,
    conversationType: payload.conversationType,
    senderStaffId,
    robotCode,
    messageId: payload.msgId,
    text,
  });

  await routeChannelMessage(
    dingtalkPort,
    {
      target,
      senderTrust: 'untrusted',
      keys: {
        followUp: `dingtalk:${install.appKey}:${event.id}`,
        create: `dingtalk:create:${install.appKey}:${event.id}`,
        createClaim,
      },
      followUp: picks ? { ...envelope, text: `${picks}\n\n${envelope.text}` } : envelope,
      plan: () =>
        chatSessionPlan({
          settings: dingtalkSettings(target),
          project,
          titleSource: text,
          metadata: {
            dingtalk: {
              app_key: install.appKey,
              conversation_id: payload.conversationId,
              conversation_type: payload.conversationType,
              sender_staff_id: senderStaffId,
              message_id: payload.msgId ?? null,
            },
          },
          prompt: envelope,
          onUnavailableModel: async (model) => {
            await sendDingTalkText(
              creds,
              target,
              `Kortix 未发送您的消息：当前对话的模型 ${model} 已不可用。请使用 /model 选择其他模型后重试。`,
              sessionWebhook,
            );
          },
        }),
    },
    run,
  );
  await clearQuestionButtons(dingtalkQuestions, target, 'answered_in_chat');
}

export async function handleDingTalkCardActionEvent(
  event: IntegrationEvent,
  run: { finalAttempt: boolean } = { finalAttempt: false },
): Promise<void> {
  const payload = event.data.payload as DingTalkCardCallbackPayload | undefined;
  if (!payload) return;

  const [install, creds] = await Promise.all([
    loadDingTalkInstall(event.projectId),
    loadDingTalkCredentials(event.projectId),
  ]);
  if (!install || !creds) return;
  const eventAppKey = typeof event.data.appKey === 'string' ? event.data.appKey : null;
  if (eventAppKey && install.appKey !== eventAppKey) return;

  const operatorUserId = payload.userId?.trim() ?? '';
  if (!operatorUserId || !install.allowedUserIds.includes(operatorUserId)) return;

  const parsed = parseDingTalkCardActionValue(payload.content ?? payload.value);
  if (!parsed) return;

  const conversationId = (payload.openConversationId ?? payload.conversationId ?? payload.spaceId ?? '').trim();
  const outTrackId = (payload.outTrackId ?? payload.cardInstanceId ?? '').trim();
  if (!conversationId || !outTrackId) return;

  const target: ChannelTarget = {
    platform: 'dingtalk',
    workspaceId: install.appKey,
    threadId: conversationId,
    projectId: event.projectId,
    messageId: outTrackId,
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
        settings: dingtalkSettings(target),
        label: { name: null, type: null },
        createClaim: threadCreateClaim('dingtalk', event.projectId, install.appKey, target.threadId),
        questions: dingtalkQuestions,
      },
      parsed.data,
      async (reply) => {
        const { card } = renderDingTalkCommandCard(reply);
        await dingtalkUpdateCard(creds, {
          outTrackId,
          cardData: { cardParamMap: { content: JSON.stringify(card) } },
        }).catch((error) => {
          logger.warn('[dingtalk] command card update failed', {
            projectId: event.projectId,
            outTrackId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      },
      async () => undefined,
    );
    return;
  }

  if (parsed.k === 'kq') {
    const robotCode = payload.robotCode?.trim() || creds.robotCode || install.appKey;
    await handleQuestionTap(
      dingtalkPort,
      {
        target,
        ref: outTrackId,
        data: parsed.data,
        id: event.id,
      },
      answerFollowUp(event, install.appKey, {
        conversationId,
        senderStaffId: operatorUserId,
        robotCode,
        messageId: outTrackId,
      }),
      run,
    );
  }
}

// ─── Stream Gateway Entrypoints (called by worker/jobs/dingtalk-gateway.ts) ─

/**
 * Receive a raw DingTalk Stream bot message frame and enqueue it into the
 * durable integration event inbox so the Stream ACK returns immediately.
 */
export async function handleDingTalkInboundMessage(
  projectId: string,
  payload: DingTalkBotMessagePayload,
  meta: DingTalkFrameMeta,
): Promise<void> {
  if (!payload?.conversationId) return;

  const install = await loadDingTalkInstall(projectId);
  if (!install || install.appKey !== meta.appKey) return;

  const eventId = meta.messageId || payload.msgId || `${payload.conversationId}:${Date.now()}`;
  await emitIntegrationEvent({
    id: eventId,
    source: `dingtalk:${meta.appKey}`,
    type: DINGTALK_MESSAGE_EVENT,
    time: new Date().toISOString(),
    subject: dingtalkThreadId(payload),
    projectId,
    data: {
      payload,
      appKey: meta.appKey,
    },
  });
}

/**
 * Receive a DingTalk Stream interactive card callback.
 *
 * - Approval buttons (`k: 'ka'`) execute synchronously and return `{ toast, card }`
 *   for the immediate Stream ACK (plus best-effort `dingtalkUpdateCard`).
 * - Question (`k: 'kq'`) and command menu (`k: 'kc'`) buttons enforce the
 *   fail-closed sender gate immediately and enqueue for durable processing.
 */
export async function handleDingTalkInboundCardAction(
  projectId: string,
  payload: DingTalkCardCallbackPayload,
  meta: DingTalkFrameMeta,
): Promise<DingTalkCardCallbackResponse | void> {
  const install = await loadDingTalkInstall(projectId);
  if (!install || install.appKey !== meta.appKey) {
    return { toast: { type: 'error', content: '此工作区尚未连接钉钉。' } };
  }

  const parsed = parseDingTalkCardActionValue(payload.content ?? payload.value);
  if (!parsed) return undefined;

  if (parsed.k === 'ka') {
    return handleDingTalkApprovalAction(projectId, install, payload);
  }

  const operatorUserId = payload.userId?.trim() ?? '';
  if (!operatorUserId || !install.allowedUserIds.includes(operatorUserId)) {
    return {
      toast: {
        type: 'error',
        content: refusedPressText(dingtalkAccessPort, operatorUserId || '(unknown)'),
      },
    };
  }

  const eventId =
    meta.messageId || `${payload.outTrackId ?? payload.cardInstanceId ?? 'card'}:${Date.now()}`;

  await emitIntegrationEvent({
    id: eventId,
    source: `dingtalk:${meta.appKey}`,
    type: DINGTALK_CARD_ACTION_EVENT,
    time: new Date().toISOString(),
    subject: payload.openConversationId ?? payload.conversationId ?? payload.spaceId ?? null,
    projectId,
    data: {
      payload,
      appKey: meta.appKey,
    },
  });

  return { toast: { type: 'info', content: '已更新。' } };
}

registerEventConsumer('dingtalk.', (event, run) =>
  event.type === DINGTALK_CARD_ACTION_EVENT
    ? handleDingTalkCardActionEvent(event, run)
    : handleDingTalkMessageEvent(event, run),
);
registerSessionPort('dingtalk', dingtalkPort);
