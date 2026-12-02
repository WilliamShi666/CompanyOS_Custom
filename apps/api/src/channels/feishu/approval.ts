/**
 * Feishu approval card posting, in-place outcome patching, and fail-closed
 * interactive card callback handling (`card.action.trigger` with `{ k: 'ka' }`).
 */
import { chatThreads, projectSessions } from '@kortix/db';
import { and, desc, eq, like, or } from 'drizzle-orm';
import { isApprovalExpired } from '../../connectors/approval-expiry';
import { logger } from '../../lib/logger';
import {
  type ApprovalDecision,
  type PendingApprovalRow,
  decideConnectorApproval,
  isPendingApproval,
  loadApprovalRow,
} from '../../projects/lib/connector-approval-decision';
import { resolveProjectAutomationActor } from '../../projects/surface';
import { db } from '../../shared/db';
import { accountKeyOfWorkspace } from '../../workspaces/rows';
import { refusedPressText } from '../core/channel-access';
import { feishuAccessPort } from './access';
import { feishuPatchMessage, feishuReplyMessage, feishuSendMessage } from './api';
import { type FeishuInstall, loadFeishuCredentials, loadFeishuInstall } from './installs';
import {
  type FeishuApprovalCardInput,
  type FeishuApprovalOutcomeInput,
  type FeishuApprovalOutcomeStatus,
  buildFeishuApprovalCard,
  buildFeishuApprovalOutcomeCard,
  parseFeishuCardActionValue,
} from './render';
import type { FeishuCardActionPayload, FeishuCardCallbackResponse, FeishuCredentials } from './types';

export interface FeishuApprovalCardRef {
  platform: 'feishu';
  chat_id: string;
  message_id: string;
}

interface FeishuSessionTarget {
  projectId: string;
  chatId: string;
  rootMessageId?: string;
}

async function feishuTargetForSession(sessionId: string): Promise<FeishuSessionTarget | null> {
  const [thread] = await db
    .select({
      projectId: chatThreads.projectId,
      threadId: chatThreads.threadId,
    })
    .from(chatThreads)
    .where(and(eq(chatThreads.platform, 'feishu'), eq(chatThreads.sessionId, sessionId)))
    .orderBy(desc(chatThreads.lastMessageAt))
    .limit(1);

  if (thread) {
    const [chatId, rootMessageId] = thread.threadId.split(':');
    if (chatId) {
      return {
        projectId: thread.projectId,
        chatId,
        ...(rootMessageId ? { rootMessageId } : {}),
      };
    }
  }

  const [session] = await db
    .select({
      projectId: projectSessions.projectId,
      metadata: projectSessions.metadata,
    })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);

  const meta = (session?.metadata as { feishu?: { chat_id?: unknown; root_id?: unknown; message_id?: unknown } } | null)?.feishu;
  if (!session || typeof meta?.chat_id !== 'string' || !meta.chat_id) return null;
  const install = await loadFeishuInstall(session.projectId);
  if (!install) return null;
  const rootMessageId = typeof meta.root_id === 'string' && meta.root_id ? meta.root_id : undefined;
  return {
    projectId: session.projectId,
    chatId: meta.chat_id,
    ...(rootMessageId ? { rootMessageId } : {}),
  };
}

/**
 * Post an interactive approval card into the session's Feishu chat or thread.
 * Returns `{ platform: 'feishu', chat_id, message_id }` or `null` when the
 * session has no Feishu conversation or the post failed.
 */
export async function postFeishuApprovalCard(
  sessionId: string,
  card: FeishuApprovalCardInput,
): Promise<FeishuApprovalCardRef | null> {
  const target = await feishuTargetForSession(sessionId);
  if (!target) return null;
  const creds = await loadFeishuCredentials(target.projectId);
  if (!creds) return null;

  const built = buildFeishuApprovalCard(card);
  try {
    const sent = target.rootMessageId
      ? await feishuReplyMessage(creds, {
          messageId: target.rootMessageId,
          msgType: 'interactive',
          content: built,
          replyInThread: true,
        })
      : await feishuSendMessage(creds, {
          receiveIdType: 'chat_id',
          receiveId: target.chatId,
          msgType: 'interactive',
          content: built,
        });
    return {
      platform: 'feishu',
      chat_id: target.chatId,
      message_id: sent.messageId,
    };
  } catch (error) {
    logger.warn('[feishu] failed to post approval card', {
      projectId: target.projectId,
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Patch an existing Feishu approval card in place with the final outcome (best effort). */
export async function updateFeishuApprovalCard(
  projectId: string,
  ref: Pick<FeishuApprovalCardRef, 'chat_id' | 'message_id'>,
  outcome: FeishuApprovalOutcomeInput,
): Promise<void> {
  const creds = await loadFeishuCredentials(projectId);
  if (!creds) return;
  const card = buildFeishuApprovalOutcomeCard(outcome);
  await feishuPatchMessage(creds, { messageId: ref.message_id, content: card }).catch((error) => {
    logger.warn('[feishu] failed to patch approval card', {
      projectId,
      messageId: ref.message_id,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

async function sessionBelongsToFeishuChat(
  projectId: string,
  appId: string,
  chatId: string,
  sessionId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ sessionId: chatThreads.sessionId })
    .from(chatThreads)
    .where(
      and(
        eq(chatThreads.platform, 'feishu'),
        eq(chatThreads.platformTeamId, appId),
        eq(chatThreads.projectId, projectId),
        eq(chatThreads.sessionId, sessionId),
        or(eq(chatThreads.threadId, chatId), like(chatThreads.threadId, `${chatId}:%`)),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export interface FeishuApprovalActionDeps {
  loadApprovalRow: typeof loadApprovalRow;
  isApprovalExpired: typeof isApprovalExpired;
  isPendingApproval: typeof isPendingApproval;
  sessionBelongsToChat: (
    projectId: string,
    appId: string,
    chatId: string,
    sessionId: string,
  ) => Promise<boolean>;
  accountKeyOfWorkspace: (projectId: string) => Promise<string | null>;
  resolveProjectAutomationActor: (accountId: string) => Promise<string | null>;
  decideConnectorApproval: typeof decideConnectorApproval;
  loadCredentials: (projectId: string) => Promise<FeishuCredentials | null>;
  patchMessage: (
    creds: FeishuCredentials,
    params: { messageId: string; content: Record<string, unknown> },
  ) => Promise<void>;
}

const defaultApprovalDeps: FeishuApprovalActionDeps = {
  loadApprovalRow,
  isApprovalExpired,
  isPendingApproval,
  sessionBelongsToChat: sessionBelongsToFeishuChat,
  accountKeyOfWorkspace,
  resolveProjectAutomationActor,
  decideConnectorApproval,
  loadCredentials: loadFeishuCredentials,
  patchMessage: (creds, params) => feishuPatchMessage(creds, params),
};

function chatCardOf(summary: unknown): FeishuApprovalCardRef | null {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
  const card = (summary as Record<string, unknown>).chat_card;
  if (!card || typeof card !== 'object' || Array.isArray(card)) return null;
  const c = card as Record<string, unknown>;
  if (
    c.platform === 'feishu' &&
    typeof c.chat_id === 'string' &&
    c.chat_id &&
    typeof c.message_id === 'string' &&
    c.message_id
  ) {
    return { platform: 'feishu', chat_id: c.chat_id, message_id: c.message_id };
  }
  return null;
}

/**
 * Handle a Feishu interactive approval card button press (`{ k: 'ka', call_id, decision }`).
 *
 * Security invariants:
 *   1. Fail-closed: `operator.open_id` MUST be in `install.allowedUserIds`; otherwise
 *      returns an error toast with no card mutation and no decision write.
 *   2. Scope binding: `connector_calls` row must exist for `(projectId, call_id)` and
 *      belong to the session bound to the card's chat (and match `chat_card` when recorded).
 *   3. Returns `{ toast, card }` immediately for the synchronous WS ACK, and fires a
 *      best-effort `feishuPatchMessage` so the card closes even if the ACK raced.
 */
export async function handleFeishuApprovalAction(
  projectId: string,
  install: Pick<FeishuInstall, 'appId' | 'allowedUserIds'>,
  payload: FeishuCardActionPayload,
  deps: Partial<FeishuApprovalActionDeps> = {},
): Promise<FeishuCardCallbackResponse> {
  const d: FeishuApprovalActionDeps = { ...defaultApprovalDeps, ...deps };

  const operatorOpenId =
    typeof payload.event?.operator?.open_id === 'string'
      ? payload.event.operator.open_id.trim()
      : '';

  if (!operatorOpenId || !install.allowedUserIds.includes(operatorOpenId)) {
    return {
      toast: {
        type: 'error',
        content: refusedPressText(feishuAccessPort, operatorOpenId || '(unknown)'),
      },
    };
  }

  const parsed = parseFeishuCardActionValue(payload.event?.action?.value);
  if (!parsed || parsed.k !== 'ka') {
    return { toast: { type: 'error', content: 'Invalid approval action.' } };
  }

  const decision: ApprovalDecision = parsed.decision === 'allow' ? 'approve' : 'deny';
  const row: PendingApprovalRow | null = await d.loadApprovalRow(projectId, parsed.call_id);
  if (!row || !row.sessionId) {
    return { toast: { type: 'warning', content: 'That approval is no longer available.' } };
  }

  const recordedCard = chatCardOf(row.resultSummary);
  const contextChatId =
    typeof payload.event?.context?.open_chat_id === 'string' && payload.event.context.open_chat_id.trim()
      ? payload.event.context.open_chat_id.trim()
      : null;
  const contextMessageId =
    typeof payload.event?.context?.open_message_id === 'string' && payload.event.context.open_message_id.trim()
      ? payload.event.context.open_message_id.trim()
      : null;

  if (recordedCard) {
    if (contextChatId && recordedCard.chat_id !== contextChatId) {
      return { toast: { type: 'error', content: 'That approval does not belong to this chat.' } };
    }
    if (contextMessageId && recordedCard.message_id !== contextMessageId) {
      return { toast: { type: 'error', content: 'That approval card does not match this call.' } };
    }
  }

  const targetChatId = contextChatId ?? recordedCard?.chat_id ?? null;
  if (!targetChatId) {
    return { toast: { type: 'error', content: 'That approval is not bound to this chat.' } };
  }

  const belongs = await d.sessionBelongsToChat(projectId, install.appId, targetChatId, row.sessionId);
  if (!belongs) {
    return { toast: { type: 'error', content: 'That approval is not bound to this chat.' } };
  }

  if (d.isApprovalExpired(row)) {
    const expiredCard = buildFeishuApprovalOutcomeCard({
      actionPath: row.actionPath,
      status: 'expired',
    });
    return {
      toast: { type: 'warning', content: 'This approval expired.' },
      card: { type: 'raw', data: expiredCard },
    };
  }

  if (!d.isPendingApproval(row)) {
    return { toast: { type: 'info', content: 'That call was already decided.' } };
  }

  const projectAccountId = await d.accountKeyOfWorkspace(projectId);
  if (!projectAccountId) {
    return { toast: { type: 'error', content: 'Workspace is no longer available.' } };
  }

  const actorUserId = await d.resolveProjectAutomationActor(projectAccountId);
  if (!actorUserId) {
    return { toast: { type: 'error', content: 'Workspace approval actor is unavailable.' } };
  }

  const outcome = await d.decideConnectorApproval({
    projectId,
    accountId: projectAccountId,
    row,
    decision,
    note: '',
    actorUserId,
    auditSource: 'feishu',
    resume: 'queue',
    chatDecider: { label: operatorOpenId },
  });

  if (outcome === 'preview_unavailable') {
    return {
      toast: {
        type: 'error',
        content: 'This call recorded no parameters to review, so it can only be denied.',
      },
    };
  }
  if (outcome === 'expired') {
    const expiredCard = buildFeishuApprovalOutcomeCard({
      actionPath: row.actionPath,
      status: 'expired',
    });
    return {
      toast: { type: 'warning', content: 'This approval expired.' },
      card: { type: 'raw', data: expiredCard },
    };
  }
  if (outcome === 'already_resolved') {
    return { toast: { type: 'info', content: 'That call was already decided.' } };
  }

  let status: FeishuApprovalOutcomeStatus = decision === 'deny' ? 'denied' : 'approved';
  if (decision === 'approve') {
    const updated = await d.loadApprovalRow(projectId, parsed.call_id).catch(() => null);
    if (updated?.status === 'approved') {
      status = 'running';
    }
  }

  const outcomeCard = buildFeishuApprovalOutcomeCard({
    actionPath: row.actionPath,
    status,
    decidedBy: operatorOpenId,
  });

  const patchMessageId = contextMessageId ?? recordedCard?.message_id ?? null;
  if (patchMessageId) {
    void d
      .loadCredentials(projectId)
      .then((creds) => (creds ? d.patchMessage(creds, { messageId: patchMessageId, content: outcomeCard }) : undefined))
      .catch((error) => {
        logger.warn('[feishu] best-effort approval card patch failed', {
          projectId,
          messageId: patchMessageId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  return {
    toast: {
      type: 'success',
      content: decision === 'approve' ? 'Approved.' : 'Denied.',
    },
    card: {
      type: 'raw',
      data: outcomeCard,
    },
  };
}
