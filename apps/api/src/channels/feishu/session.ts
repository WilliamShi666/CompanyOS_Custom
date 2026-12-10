/**
 * Feishu / Lark bidirectional channel adapter.
 *
 * Inbound messages arrive over the WebSocket Long Connection
 * (`worker/jobs/feishu-gateway.ts` → `handleFeishuInboundWsEvent`) and are
 * stored in the durable integration event inbox (`FEISHU_MESSAGE_EVENT`).
 *
 *   bot's own message → ignored
 *   group message     → requires `@Bot` mention OR an existing `root_id` thread
 *   unknown sender    → fail-closed pairing reply naming their `open_id`; in p2p
 *                       also records an access request for workspace admins
 *   slash command     → `/help`, `/status`, `/new`, `/stop`, `/model`, `/agent`
 *                       rendered as a Feishu Interactive Card (`kc:` buttons)
 *   anything else     → routed into the chat/thread session through
 *                       `routeChannelMessage`; agent replies via `kortix_feishu`
 *   card actions      → `{ k: 'ka' }` approval decisions execute synchronously in
 *                       the WS ACK (`handleFeishuApprovalAction`); `{ k: 'kq' }`
 *                       and `{ k: 'kc' }` enqueue after fail-closed sender gate
 */
import { chatThreads } from '@kortix/db';
import type { ChannelEnvelope } from '@kortix/shared';
import { CHANNELS } from '@kortix/shared/channel-descriptors';
import { and, eq, sql } from 'drizzle-orm';
import { config } from '../../config';
import { FEISHU_CHANNEL_CONNECTOR_SLUG } from '../../connectors/channels';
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
  type TurnSettlement,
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
import { findChatThread, threadCreateClaim } from '../core/threads';
import { classifyTurnError } from '../slack/errors';
import { sessionWebUrl } from '../slack/util';
import { FEISHU_START_ERROR_COMMANDS, runErrorAdvice, startErrorMessage } from '../start-error';
import { feishuAccessPort } from './access';
import {
  feishuAddReaction,
  feishuDeleteReaction,
  feishuPatchMessage,
  feishuReplyMessage,
  feishuSendMessage,
} from './api';
import { handleFeishuApprovalAction } from './approval';
import type { FeishuFrameMeta } from './gateway';
import { loadFeishuCredentials, loadFeishuInstall } from './installs';
import {
  type FeishuCard,
  type FeishuCardLocale,
  type FeishuCommandButton,
  buildFeishuCommandMenuCard,
  buildFeishuQuestionCard,
  clipFeishuText,
  extractFeishuMessageText,
  parseFeishuCardActionValue,
} from './render';
import {
  FEISHU_CARD_ACTION_EVENT,
  FEISHU_MESSAGE_EVENT,
  type FeishuCardActionPayload,
  type FeishuCardCallbackResponse,
  type FeishuCredentials,
  type FeishuInboundMessage,
  type FeishuMessageEventPayload,
} from './types';

/** Compute the canonical thread key for a Feishu message: `chat_id` in p2p, `chat_id:root_or_msg` in group. */
export function feishuThreadId(
  msg: Pick<FeishuInboundMessage, 'chat_id' | 'chat_type' | 'root_id' | 'message_id'>,
): string {
  if (msg.chat_type === 'p2p') return msg.chat_id;
  return `${msg.chat_id}:${msg.root_id || msg.message_id}`;
}

/** Pure mention/bot/thread gating predicate (unit-tested). */
export function shouldProcessFeishuMessage(input: {
  senderType?: string;
  senderOpenId?: string;
  botOpenId?: string | null;
  chatType: string;
  mentionedBot: boolean;
  rootId?: string;
  hasExistingThread: boolean;
}): boolean {
  if (input.senderType === 'app') return false;
  if (input.botOpenId && input.senderOpenId && input.senderOpenId === input.botOpenId) return false;
  if (input.chatType === 'p2p') return true;
  if (input.mentionedBot) return true;
  return Boolean(input.rootId) && input.hasExistingThread;
}

function parseThreadParts(threadId: string): { chatId: string; rootId?: string } {
  const idx = threadId.indexOf(':');
  if (idx < 0) return { chatId: threadId };
  return { chatId: threadId.slice(0, idx), rootId: threadId.slice(idx + 1) || undefined };
}

/** Infer Feishu chat type (`group` vs `p2p`) from the canonical thread key (`chat_id` vs `chat_id:root_id`). */
export function feishuChatTypeOfThread(threadId: string): 'group' | 'p2p' {
  return parseThreadParts(threadId).rootId ? 'group' : 'p2p';
}

/** Settings row key (`chat_channel_bindings`): one row per Feishu chat so threads share `/model` & `/agent`. */
const feishuSettings = (target: ChannelTarget): SettingsChannel => ({
  platform: 'feishu',
  teamId: target.workspaceId,
  channelId: parseThreadParts(target.threadId).chatId,
});

// replica-local: tracks recent "OnIt" reactions so turnSettled can swap them to "DONE".
const MAX_WORKING_REACTIONS = 500;
const workingReactions = new Map<string, { messageId: string; reactionId: string }>();

function rememberWorkingReaction(threadKey: string, messageId: string, reactionId: string): void {
  workingReactions.delete(threadKey);
  workingReactions.set(threadKey, { messageId, reactionId });
  if (workingReactions.size > MAX_WORKING_REACTIONS) {
    const oldest = workingReactions.keys().next().value;
    if (oldest !== undefined) workingReactions.delete(oldest);
  }
}

function reactionKey(target: Pick<ChannelTarget, 'projectId' | 'workspaceId' | 'threadId'>): string {
  return `${target.projectId}:${target.workspaceId}:${target.threadId}`;
}

async function sendFeishuText(
  creds: FeishuCredentials,
  target: ChannelTarget,
  text: string,
): Promise<string | null> {
  const { chatId, rootId } = parseThreadParts(target.threadId);
  const content = { text: clipFeishuText(text, CHANNELS.feishu.messageChars) };
  try {
    const replyTarget = target.messageId || rootId;
    if (replyTarget) {
      const sent = await feishuReplyMessage(creds, {
        messageId: replyTarget,
        msgType: 'text',
        content,
        replyInThread: Boolean(rootId),
      });
      return sent.messageId;
    }
    const sent = await feishuSendMessage(creds, {
      receiveIdType: 'chat_id',
      receiveId: chatId,
      msgType: 'text',
      content,
    });
    return sent.messageId;
  } catch (error) {
    logger.warn('[feishu] reply failed', {
      projectId: target.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function sendFeishuCard(
  creds: FeishuCredentials,
  target: ChannelTarget,
  card: FeishuCard,
): Promise<string | null> {
  const { chatId, rootId } = parseThreadParts(target.threadId);
  try {
    const replyTarget = target.messageId || rootId;
    if (replyTarget) {
      const sent = await feishuReplyMessage(creds, {
        messageId: replyTarget,
        msgType: 'interactive',
        content: card,
        replyInThread: Boolean(rootId),
      });
      return sent.messageId;
    }
    const sent = await feishuSendMessage(creds, {
      receiveIdType: 'chat_id',
      receiveId: chatId,
      msgType: 'interactive',
      content: card,
    });
    return sent.messageId;
  } catch (error) {
    logger.warn('[feishu] card send failed', {
      projectId: target.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

// ─── Question & Command Card Rendering ──────────────────────────────────────

export function feishuQuestionFooter(
  footer: QuestionFooter | QuestionTapReply,
  locale: FeishuCardLocale = 'zh',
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

function renderFeishuQuestionCard(
  m: QuestionMessage,
  locale: FeishuCardLocale = 'zh',
): FeishuCard {
  const q = m.questions[0];
  if (!q) {
    return buildFeishuQuestionCard({
      question: feishuQuestionFooter(m.footer, locale),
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
  return buildFeishuQuestionCard({
    ...(m.questions.length === 1 && q.header ? { title: q.header } : {}),
    question: combinedQuestion,
    ...(m.questions.length === 1 ? { options: q.options } : {}),
    ...(m.buttons ? { buttons: m.buttons } : {}),
    multiple: Boolean(m.questions.length === 1 && q.multiple),
    ...(m.step ? { step: m.step } : {}),
    ...(m.back ? { back: m.back } : {}),
    ...(m.more ? { more: m.more } : {}),
    ...(m.done ? { done: m.done } : {}),
    footer: feishuQuestionFooter(m.footer, locale),
    locale,
  });
}

function renderFeishuCommandCard(
  reply: CommandReply,
  locale: FeishuCardLocale = 'zh',
): { card: FeishuCard; hasButtons: boolean } {
  const buttons: FeishuCommandButton[] = [];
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
  const card = buildFeishuCommandMenuCard({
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

async function feishuThreadOfSession(
  sessionId: string,
  appId: string,
  chatId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ threadId: chatThreads.threadId })
    .from(chatThreads)
    .where(
      and(
        eq(chatThreads.platform, 'feishu'),
        eq(chatThreads.platformTeamId, appId),
        eq(chatThreads.sessionId, sessionId),
        eq(sql`split_part(${chatThreads.threadId}, ':', 1)`, chatId),
      ),
    )
    .limit(1);
  return row?.threadId ?? null;
}

const feishuQuestions: QuestionPort = {
  maxButtons: CHANNELS.feishu.buttons.max,
  agentCall: (target, m) => ({
    slug: FEISHU_CHANNEL_CONNECTOR_SLUG,
    actionPath: 'send_message',
    args: {
      receive_id_type: 'chat_id',
      receive_id: parseThreadParts(target.threadId).chatId,
      msg_type: 'interactive',
      content: JSON.stringify(renderFeishuQuestionCard(m)),
    },
  }),
  async send(target, m) {
    const creds = await loadFeishuCredentials(target.projectId);
    if (!creds) throw new Error('feishu credentials missing');
    const card = renderFeishuQuestionCard(m);
    const { chatId, rootId } = parseThreadParts(target.threadId);
    const sent = rootId
      ? await feishuReplyMessage(creds, {
          messageId: rootId,
          msgType: 'interactive',
          content: card,
          replyInThread: true,
        })
      : await feishuSendMessage(creds, {
          receiveIdType: 'chat_id',
          receiveId: chatId,
          msgType: 'interactive',
          content: card,
        });
    return sent.messageId;
  },
  async edit(target, ref, m) {
    const creds = await loadFeishuCredentials(target.projectId);
    if (!creds) return;
    const card = m
      ? renderFeishuQuestionCard(m)
      : buildFeishuQuestionCard({ question: '此问题已关闭。' });
    await feishuPatchMessage(creds, { messageId: ref, content: card });
  },
  async answerTap(_tap, _reply) {
    // Card action WS ACK already delivered immediate toast feedback.
  },
  threadOfTap: (tap, sessionId) =>
    feishuThreadOfSession(sessionId, tap.target.workspaceId, parseThreadParts(tap.target.threadId).chatId),
};

export function feishuNotice(
  target: ChannelTarget,
  notice: ChannelNotice,
  locale: FeishuCardLocale = 'zh',
): string | null {
  if (locale === 'en') {
    switch (notice.kind) {
      case 'create_pending':
        return 'Kortix is still starting a session for this chat. The agent replies here when it is ready.';
      case 'create_in_flight':
        return 'Kortix is still starting a session for this chat. Send your message again in a minute.';
      case 'create_failed':
        return startErrorMessage(notice.error.status, notice.error.body, FEISHU_START_ERROR_COMMANDS);
      case 'follow_up_failed':
        return "This chat's Kortix session cannot take new messages. Send /new to start a new conversation, then send your message again.";
      case 'run_failed': {
        const { title, aborted } = classifyTurnError(notice.error);
        if (aborted) return null;
        return [
          `Kortix could not finish this run: ${title}.`,
          runErrorAdvice(title, FEISHU_START_ERROR_COMMANDS),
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
      return startErrorMessage(notice.error.status, notice.error.body, FEISHU_START_ERROR_COMMANDS);
    case 'follow_up_failed':
      return '此对话的 Kortix 会话暂时无法接收新消息。请发送 /new 开启新对话后重试。';
    case 'run_failed': {
      const { title, aborted } = classifyTurnError(notice.error);
      if (aborted) return null;
      return [
        `Kortix 未能完成此次运行：${title}。`,
        runErrorAdvice(title, FEISHU_START_ERROR_COMMANDS),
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

async function settleFeishuReaction(target: ChannelTarget, outcome: TurnSettlement): Promise<void> {
  const key = reactionKey(target);
  const tracked = workingReactions.get(key);
  if (!tracked) return;
  workingReactions.delete(key);
  const creds = await loadFeishuCredentials(target.projectId).catch(() => null);
  if (!creds) return;
  await feishuDeleteReaction(creds, {
    messageId: tracked.messageId,
    reactionId: tracked.reactionId,
  }).catch(() => undefined);
  if (outcome === 'done') {
    await feishuAddReaction(creds, {
      messageId: tracked.messageId,
      emojiType: 'DONE',
    }).catch(() => undefined);
  }
}

export const feishuPort: ChannelPort & { questions: QuestionPort } = {
  async notify(target, notice) {
    const text = feishuNotice(target, notice);
    if (!text) return;
    const creds = await loadFeishuCredentials(target.projectId);
    if (creds) await sendFeishuText(creds, target, text);
  },
  async turnSettled(target, outcome, _sessionId) {
    await settleFeishuReaction(target, outcome);
  },
  questions: feishuQuestions,
  turnModel: (target, thread) => chatTurnModel(feishuSettings(target), thread),
};

// ─── Prompt Envelope ────────────────────────────────────────────────────────

export function feishuEnvelope(input: {
  chatId: string;
  chatType: string;
  rootId?: string;
  messageId: string;
  senderOpenId: string;
  text: string;
}): ChannelEnvelope {
  const isDirect = input.chatType === 'p2p';
  const replyLine = isDirect
    ? connectorReply(FEISHU_CHANNEL_CONNECTOR_SLUG, 'send_message', {
        receive_id_type: 'chat_id',
        receive_id: input.chatId,
        msg_type: 'text',
        content: JSON.stringify({ text: '<reply>' }),
      })
    : connectorReply(FEISHU_CHANNEL_CONNECTOR_SLUG, 'reply_message', {
        message_id: input.rootId || input.messageId,
        msg_type: 'text',
        content: JSON.stringify({ text: '<reply>' }),
        reply_in_thread: true,
      });

  return {
    platform: CHANNELS.feishu.envelope,
    sender: input.senderOpenId || 'unknown',
    where: isDirect ? 'direct message' : `group chat ${input.chatId}`,
    text: input.text,
    reply: replyLine,
    notes: [
      `Chat ${input.chatId}${isDirect ? ' (direct message)' : input.rootId ? ` (thread ${input.rootId})` : ' (group chat)'}, sender open_id ${input.senderOpenId || 'unknown'}, message_id ${input.messageId}.`,
      `One message holds at most ${CHANNELS.feishu.messageChars} characters; send a longer answer as several messages.`,
      'Whenever you need the user to choose or to answer, call your question tool, with every question in one call: Kortix shows them as a Feishu Interactive Card.',
      'The Feishu tenant access token is resolved server-side. Do not look for it in the sandbox.',
      `Kortix answers ${kortixCommandsSentence()} itself; those commands never reach you.`,
    ],
  };
}

// ─── Event Consumers ────────────────────────────────────────────────────────

function answerFollowUp(
  event: IntegrationEvent,
  appId: string,
  meta: { chatId: string; chatType?: string; rootId?: string; messageId: string; senderOpenId: string },
): (threadId: string, answer: string) => Pick<ChannelMessage, 'keys' | 'followUp'> {
  return (threadId, answer) => {
    const rootId = parseThreadParts(threadId).rootId ?? meta.rootId;
    const chatType = meta.chatType ?? feishuChatTypeOfThread(threadId);
    return {
      keys: {
        followUp: `feishu:${appId}:${event.id}`,
        create: `feishu:create:${appId}:${event.id}`,
        createClaim: threadCreateClaim('feishu', event.projectId, appId, threadId),
      },
      followUp: feishuEnvelope({
        chatId: meta.chatId,
        chatType,
        rootId,
        messageId: meta.messageId,
        senderOpenId: meta.senderOpenId,
        text: answer,
      }),
    };
  };
}

export async function handleFeishuMessageEvent(
  event: IntegrationEvent,
  run: { finalAttempt: boolean } = { finalAttempt: false },
): Promise<void> {
  const payload = event.data.payload as FeishuMessageEventPayload | undefined;
  const message = payload?.event?.message;
  const sender = payload?.event?.sender;
  if (!message?.chat_id || !message?.message_id) return;

  const [project] = await db
    .select()
    .from(projectsView)
    .where(eq(projectsView.projectId, event.projectId))
    .limit(1);
  if (!project) return;

  const [install, creds] = await Promise.all([
    loadFeishuInstall(event.projectId),
    loadFeishuCredentials(event.projectId),
  ]);
  if (!install || !creds) return;
  const eventAppId = typeof event.data.appId === 'string' ? event.data.appId : null;
  if (eventAppId && install.appId !== eventAppId) return;

  const senderOpenId = sender?.sender_id?.open_id?.trim() ?? '';
  const { text, mentionedBot } = extractFeishuMessageText(
    message.message_type,
    message.content,
    message.mentions,
    install.botOpenId ?? undefined,
  );

  const threadId = feishuThreadId(message);
  const target: ChannelTarget = {
    platform: 'feishu',
    workspaceId: install.appId,
    threadId,
    projectId: event.projectId,
    messageId: message.message_id,
  };

  let hasExistingThread = false;
  if (message.chat_type !== 'p2p' && !mentionedBot && message.root_id) {
    hasExistingThread = (await findChatThread(target, event.projectId)) !== null;
  }

  if (
    !shouldProcessFeishuMessage({
      senderType: sender?.sender_type,
      senderOpenId,
      botOpenId: install.botOpenId,
      chatType: message.chat_type,
      mentionedBot,
      rootId: message.root_id,
      hasExistingThread,
    })
  ) {
    return;
  }

  const refusal = await gateSender(feishuAccessPort, {
    projectId: event.projectId,
    scopeId: install.appId,
    lists: install,
    senderId: senderOpenId,
    direct: message.chat_type === 'p2p',
    from: { open_id: senderOpenId },
  });
  if (refusal) {
    await sendFeishuText(creds, target, refusal);
    return;
  }

  const createClaim = threadCreateClaim('feishu', event.projectId, install.appId, target.threadId);
  const command = parseChannelCommand(text, install.botName);
  if (command) {
    await runChannelCommand(
      {
        target,
        project,
        settings: feishuSettings(target),
        label: { name: null, type: message.chat_type },
        createClaim,
        questions: feishuQuestions,
      },
      command,
      async (reply) => {
        const { card, hasButtons } = renderFeishuCommandCard(reply);
        const sentId = await sendFeishuCard(creds, target, card);
        if (sentId && hasButtons) await rememberCommandMenu(target, sentId);
      },
    );
    return;
  }

  if (!text) {
    await sendFeishuText(
      creds,
      target,
      '请发送您的需求，或发送 /help 查看可用指令。',
    );
    return;
  }

  // Best-effort working indicator on the user's message.
  const reaction = await feishuAddReaction(creds, {
    messageId: message.message_id,
    emojiType: 'OnIt',
  }).catch(() => null);
  if (reaction?.reactionId) {
    rememberWorkingReaction(reactionKey(target), message.message_id, reaction.reactionId);
  }

  const meta = {
    chatId: message.chat_id,
    chatType: message.chat_type,
    rootId: message.root_id,
    messageId: message.message_id,
    senderOpenId,
  };

  if (
    await answerQuestionInChat(
      feishuPort,
      target,
      { id: `message:${event.id}`, text },
      answerFollowUp(event, install.appId, meta),
      run,
    )
  ) {
    return;
  }

  const picks = await questionPicksSoFar(target);
  const envelope = feishuEnvelope({
    chatId: message.chat_id,
    chatType: message.chat_type,
    rootId: message.root_id,
    messageId: message.message_id,
    senderOpenId,
    text,
  });

  await routeChannelMessage(
    feishuPort,
    {
      target,
      senderTrust: 'untrusted',
      keys: {
        followUp: `feishu:${install.appId}:${event.id}`,
        create: `feishu:create:${install.appId}:${event.id}`,
        createClaim,
      },
      followUp: picks ? { ...envelope, text: `${picks}\n\n${envelope.text}` } : envelope,
      plan: () =>
        chatSessionPlan({
          settings: feishuSettings(target),
          project,
          titleSource: text,
          metadata: {
            feishu: {
              app_id: install.appId,
              region: install.region,
              chat_id: message.chat_id,
              chat_type: message.chat_type,
              root_id: message.root_id || null,
              sender_open_id: senderOpenId,
              message_id: message.message_id,
            },
          },
          prompt: envelope,
          onUnavailableModel: async (model) => {
            await sendFeishuText(
              creds,
              target,
              `Kortix 未发送您的消息：当前对话的模型 ${model} 已不可用。请使用 /model 选择其他模型后重试。`,
            );
          },
        }),
    },
    run,
  );
  await clearQuestionButtons(feishuQuestions, target, 'answered_in_chat');
}

export async function handleFeishuCardActionEvent(
  event: IntegrationEvent,
  run: { finalAttempt: boolean } = { finalAttempt: false },
): Promise<void> {
  const payload = event.data.payload as FeishuCardActionPayload | undefined;
  if (!payload?.event) return;

  const [install, creds] = await Promise.all([
    loadFeishuInstall(event.projectId),
    loadFeishuCredentials(event.projectId),
  ]);
  if (!install || !creds) return;
  const eventAppId = typeof event.data.appId === 'string' ? event.data.appId : null;
  if (eventAppId && install.appId !== eventAppId) return;

  const operatorOpenId = payload.event.operator?.open_id?.trim() ?? '';
  if (!operatorOpenId || !install.allowedUserIds.includes(operatorOpenId)) return;

  const parsed = parseFeishuCardActionValue(payload.event.action?.value);
  if (!parsed) return;

  const chatId = payload.event.context?.open_chat_id?.trim() ?? '';
  const messageId = payload.event.context?.open_message_id?.trim() ?? '';
  if (!chatId || !messageId) return;

  const target: ChannelTarget = {
    platform: 'feishu',
    workspaceId: install.appId,
    threadId: chatId,
    projectId: event.projectId,
    messageId,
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
        settings: feishuSettings(target),
        label: { name: null, type: null },
        createClaim: threadCreateClaim('feishu', event.projectId, install.appId, target.threadId),
        questions: feishuQuestions,
      },
      parsed.data,
      async (reply) => {
        const { card } = renderFeishuCommandCard(reply);
        await feishuPatchMessage(creds, { messageId, content: card }).catch((error) => {
          logger.warn('[feishu] command card patch failed', {
            projectId: event.projectId,
            messageId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      },
      async () => undefined,
    );
    return;
  }

  if (parsed.k === 'kq') {
    await handleQuestionTap(
      feishuPort,
      {
        target,
        ref: messageId,
        data: parsed.data,
        id: event.id,
      },
      answerFollowUp(event, install.appId, {
        chatId,
        messageId,
        senderOpenId: operatorOpenId,
      }),
      run,
    );
  }
}

// ─── WebSocket Gateway Entrypoints (called by worker/jobs/feishu-gateway.ts) ─

/**
 * Receive a raw Feishu WS event frame (`im.message.receive_v1`) and enqueue it
 * into the durable integration event inbox so the WS ACK returns immediately.
 */
export async function handleFeishuInboundWsEvent(
  projectId: string,
  payload: FeishuMessageEventPayload | Record<string, unknown>,
  meta: FeishuFrameMeta,
): Promise<void> {
  const typed = payload as Partial<FeishuMessageEventPayload>;
  const eventType = typed.header?.event_type ?? '';
  if (eventType !== 'im.message.receive_v1') return;

  const message = typed.event?.message;
  if (!message?.chat_id || !message?.message_id) return;

  const install = await loadFeishuInstall(projectId);
  if (!install || install.appId !== meta.appId) return;

  const eventId = meta.eventId ?? typed.header?.event_id ?? message.message_id;
  await emitIntegrationEvent({
    id: eventId,
    source: `feishu:${meta.appId}`,
    type: FEISHU_MESSAGE_EVENT,
    time: new Date().toISOString(),
    subject: feishuThreadId(message),
    projectId,
    data: {
      payload,
      appId: meta.appId,
      region: meta.region,
    },
  });
}

/**
 * Receive a Feishu WS interactive card callback (`card.action.trigger`).
 *
 * - Approval buttons (`k: 'ka'`) execute synchronously and return `{ toast, card }`
 *   for the immediate WS ACK (plus best-effort `feishuPatchMessage`).
 * - Question (`k: 'kq'`) and command menu (`k: 'kc'`) buttons enforce the
 *   fail-closed sender gate immediately and enqueue for durable processing.
 */
export async function handleFeishuInboundCardAction(
  projectId: string,
  payload: FeishuCardActionPayload | Record<string, unknown>,
  meta: FeishuFrameMeta,
): Promise<FeishuCardCallbackResponse | void> {
  const cardPayload = payload as FeishuCardActionPayload;
  const install = await loadFeishuInstall(projectId);
  if (!install || install.appId !== meta.appId) {
    return { toast: { type: 'error', content: '此工作区尚未连接飞书。' } };
  }

  const parsed = parseFeishuCardActionValue(cardPayload.event?.action?.value);
  if (!parsed) return undefined;

  if (parsed.k === 'ka') {
    return handleFeishuApprovalAction(projectId, install, cardPayload);
  }

  const operatorOpenId = cardPayload.event?.operator?.open_id?.trim() ?? '';
  if (!operatorOpenId || !install.allowedUserIds.includes(operatorOpenId)) {
    return {
      toast: {
        type: 'error',
        content: refusedPressText(feishuAccessPort, operatorOpenId || '(unknown)'),
      },
    };
  }

  const eventId =
    meta.eventId ??
    cardPayload.header?.event_id ??
    `${cardPayload.event?.context?.open_message_id ?? 'card'}:${Date.now()}`;

  await emitIntegrationEvent({
    id: eventId,
    source: `feishu:${meta.appId}`,
    type: FEISHU_CARD_ACTION_EVENT,
    time: new Date().toISOString(),
    subject: cardPayload.event?.context?.open_chat_id ?? null,
    projectId,
    data: {
      payload: cardPayload,
      appId: meta.appId,
      region: meta.region,
    },
  });

  return { toast: { type: 'info', content: '已更新。' } };
}

registerEventConsumer('feishu.', (event, run) =>
  event.type === FEISHU_CARD_ACTION_EVENT
    ? handleFeishuCardActionEvent(event, run)
    : handleFeishuMessageEvent(event, run),
);
registerSessionPort('feishu', feishuPort);
