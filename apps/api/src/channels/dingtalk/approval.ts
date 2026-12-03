/**
 * DingTalk approval card posting, in-place outcome updating, and fail-closed
 * interactive card callback handling (`ka:allow:<id>` / `ka:deny:<id>`).
 */
import { chatThreads, projectSessions } from '@kortix/db';
import { and, desc, eq, sql } from 'drizzle-orm';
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
import { dingtalkAccessPort } from './access';
import {
  dingtalkSendBatchOtoMessage,
  dingtalkSendGroupMessage,
  dingtalkUpdateCard,
} from './api';
import { type DingTalkInstall, loadDingTalkCredentials, loadDingTalkInstall } from './installs';
import {
  type DingTalkApprovalCardInput,
  type DingTalkApprovalOutcomeInput,
  type DingTalkApprovalOutcomeStatus,
  buildDingTalkApprovalCard,
  buildDingTalkApprovalOutcomeCard,
  parseDingTalkCardActionValue,
} from './render';
import type {
  DingTalkCardCallbackPayload,
  DingTalkCardCallbackResponse,
  DingTalkCredentials,
} from './types';

export interface DingTalkApprovalCardRef {
  platform: 'dingtalk';
  conversation_id: string;
  conversation_type: '1' | '2';
  sender_staff_id?: string | null;
  out_track_id: string;
}

interface DingTalkSessionTarget {
  projectId: string;
  conversationId: string;
  conversationType: '1' | '2';
  senderStaffId?: string;
}

function parseThreadTarget(threadId: string): {
  conversationId: string;
  conversationType: '1' | '2';
  senderStaffId?: string;
} | null {
  const idx = threadId.indexOf(':');
  if (idx < 0) {
    const cid = threadId.trim();
    return cid ? { conversationId: cid, conversationType: '2' } : null;
  }
  const conversationId = threadId.slice(0, idx).trim();
  const senderStaffId = threadId.slice(idx + 1).trim();
  if (!conversationId) return null;
  return {
    conversationId,
    conversationType: senderStaffId ? '1' : '2',
    ...(senderStaffId ? { senderStaffId } : {}),
  };
}

async function dingtalkTargetForSession(sessionId: string): Promise<DingTalkSessionTarget | null> {
  const [thread] = await db
    .select({
      projectId: chatThreads.projectId,
      threadId: chatThreads.threadId,
    })
    .from(chatThreads)
    .where(and(eq(chatThreads.platform, 'dingtalk'), eq(chatThreads.sessionId, sessionId)))
    .orderBy(desc(chatThreads.lastMessageAt))
    .limit(1);

  if (thread) {
    const parsed = parseThreadTarget(thread.threadId);
    if (parsed) {
      return { projectId: thread.projectId, ...parsed };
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

  const meta = (
    session?.metadata as {
      dingtalk?: { conversation_id?: unknown; conversation_type?: unknown; sender_staff_id?: unknown };
    } | null
  )?.dingtalk;
  if (!session || typeof meta?.conversation_id !== 'string' || !meta.conversation_id.trim()) return null;
  const install = await loadDingTalkInstall(session.projectId);
  if (!install) return null;
  const senderStaffId =
    typeof meta.sender_staff_id === 'string' && meta.sender_staff_id.trim()
      ? meta.sender_staff_id.trim()
      : undefined;
  const conversationType: '1' | '2' = meta.conversation_type === '1' && senderStaffId ? '1' : '2';
  return {
    projectId: session.projectId,
    conversationId: meta.conversation_id.trim(),
    conversationType,
    ...(senderStaffId ? { senderStaffId } : {}),
  };
}

/**
 * Post an interactive approval card into the session's DingTalk DM or group chat.
 * Returns `{ platform: 'dingtalk', conversation_id, conversation_type, out_track_id }`
 * or `null` when the session has no DingTalk conversation or the post failed.
 */
export async function postDingTalkApprovalCard(
  sessionId: string,
  card: DingTalkApprovalCardInput,
): Promise<DingTalkApprovalCardRef | null> {
  const target = await dingtalkTargetForSession(sessionId);
  if (!target) return null;
  const creds = await loadDingTalkCredentials(target.projectId);
  if (!creds) return null;

  const built = buildDingTalkApprovalCard(card);
  const outTrackId = `ka_${card.executionId}`;
  const robotCode = creds.robotCode || creds.appKey;
  const msgParam = { ...built, outTrackId };

  try {
    if (target.conversationType === '1' && target.senderStaffId) {
      await dingtalkSendBatchOtoMessage(creds, {
        robotCode,
        userIds: [target.senderStaffId],
        msgKey: 'sampleActionCard',
        msgParam,
      });
    } else {
      await dingtalkSendGroupMessage(creds, {
        robotCode,
        openConversationId: target.conversationId,
        msgKey: 'sampleActionCard',
        msgParam,
      });
    }
    return {
      platform: 'dingtalk',
      conversation_id: target.conversationId,
      conversation_type: target.conversationType,
      ...(target.senderStaffId ? { sender_staff_id: target.senderStaffId } : {}),
      out_track_id: outTrackId,
    };
  } catch (error) {
    logger.warn('[dingtalk] failed to post approval card', {
      projectId: target.projectId,
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Update an existing DingTalk approval card in place with the final outcome (best effort). */
export async function updateDingTalkApprovalCard(
  projectId: string,
  ref: Pick<DingTalkApprovalCardRef, 'out_track_id'>,
  outcome: DingTalkApprovalOutcomeInput,
): Promise<void> {
  const creds = await loadDingTalkCredentials(projectId);
  if (!creds) return;
  const card = buildDingTalkApprovalOutcomeCard(outcome);
  await dingtalkUpdateCard(creds, {
    outTrackId: ref.out_track_id,
    cardData: { cardParamMap: { content: JSON.stringify(card) } },
  }).catch((error) => {
    logger.warn('[dingtalk] failed to update approval card', {
      projectId,
      outTrackId: ref.out_track_id,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

async function sessionBelongsToDingTalkChat(
  projectId: string,
  appKey: string,
  conversationId: string,
  sessionId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ sessionId: chatThreads.sessionId })
    .from(chatThreads)
    .where(
      and(
        eq(chatThreads.platform, 'dingtalk'),
        eq(chatThreads.platformTeamId, appKey),
        eq(chatThreads.projectId, projectId),
        eq(chatThreads.sessionId, sessionId),
        eq(sql`split_part(${chatThreads.threadId}, ':', 1)`, conversationId),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export interface DingTalkApprovalActionDeps {
  loadApprovalRow: typeof loadApprovalRow;
  isApprovalExpired: typeof isApprovalExpired;
  isPendingApproval: typeof isPendingApproval;
  sessionBelongsToChat: (
    projectId: string,
    appKey: string,
    conversationId: string,
    sessionId: string,
  ) => Promise<boolean>;
  accountKeyOfWorkspace: (projectId: string) => Promise<string | null>;
  resolveProjectAutomationActor: (accountId: string) => Promise<string | null>;
  decideConnectorApproval: typeof decideConnectorApproval;
  loadCredentials: (projectId: string) => Promise<DingTalkCredentials | null>;
  updateCard: (
    creds: DingTalkCredentials,
    params: { outTrackId: string; cardData: Record<string, unknown> },
  ) => Promise<unknown>;
}

const defaultApprovalDeps: DingTalkApprovalActionDeps = {
  loadApprovalRow,
  isApprovalExpired,
  isPendingApproval,
  sessionBelongsToChat: sessionBelongsToDingTalkChat,
  accountKeyOfWorkspace,
  resolveProjectAutomationActor,
  decideConnectorApproval,
  loadCredentials: loadDingTalkCredentials,
  updateCard: (creds, params) => dingtalkUpdateCard(creds, params),
};

function chatCardOf(summary: unknown): DingTalkApprovalCardRef | null {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
  const card = (summary as Record<string, unknown>).chat_card;
  if (!card || typeof card !== 'object' || Array.isArray(card)) return null;
  const c = card as Record<string, unknown>;
  if (
    c.platform === 'dingtalk' &&
    typeof c.conversation_id === 'string' &&
    c.conversation_id &&
    typeof c.out_track_id === 'string' &&
    c.out_track_id
  ) {
    return {
      platform: 'dingtalk',
      conversation_id: c.conversation_id,
      conversation_type: c.conversation_type === '1' ? '1' : '2',
      ...(typeof c.sender_staff_id === 'string' ? { sender_staff_id: c.sender_staff_id } : {}),
      out_track_id: c.out_track_id,
    };
  }
  return null;
}

/**
 * Handle a DingTalk interactive approval card button press (`{ k: 'ka', call_id, decision }`).
 *
 * Security invariants:
 *   1. Fail-closed: `payload.userId` MUST be in `install.allowedUserIds`; otherwise
 *      returns an error toast with no card mutation and no decision write.
 *   2. Scope binding: `connector_calls` row must exist for `(projectId, call_id)` and
 *      belong to the session bound to the card's conversation (and match `chat_card` when recorded).
 *   3. Returns `{ toast, card }` immediately for the synchronous Stream ACK, and fires a
 *      best-effort `dingtalkUpdateCard` so the card closes even if the ACK raced.
 */
export async function handleDingTalkApprovalAction(
  projectId: string,
  install: Pick<DingTalkInstall, 'appKey' | 'allowedUserIds'>,
  payload: DingTalkCardCallbackPayload,
  deps: Partial<DingTalkApprovalActionDeps> = {},
): Promise<DingTalkCardCallbackResponse> {
  const d: DingTalkApprovalActionDeps = { ...defaultApprovalDeps, ...deps };

  const operatorUserId = typeof payload.userId === 'string' ? payload.userId.trim() : '';
  if (!operatorUserId || !install.allowedUserIds.includes(operatorUserId)) {
    return {
      toast: {
        type: 'error',
        content: refusedPressText(dingtalkAccessPort, operatorUserId || '(unknown)'),
      },
    };
  }

  const parsed = parseDingTalkCardActionValue(payload.content ?? payload.value);
  if (!parsed || parsed.k !== 'ka') {
    return { toast: { type: 'error', content: 'Invalid approval action.' } };
  }

  const decision: ApprovalDecision = parsed.decision === 'allow' ? 'approve' : 'deny';
  const row: PendingApprovalRow | null = await d.loadApprovalRow(projectId, parsed.call_id);
  if (!row || !row.sessionId) {
    return { toast: { type: 'warning', content: 'That approval is no longer available.' } };
  }

  const recordedCard = chatCardOf(row.resultSummary);
  const rawConvId = payload.openConversationId ?? payload.conversationId ?? payload.spaceId ?? '';
  const contextConversationId = typeof rawConvId === 'string' && rawConvId.trim() ? rawConvId.trim() : null;
  const rawTrackId = payload.outTrackId ?? payload.cardInstanceId ?? '';
  const contextTrackId = typeof rawTrackId === 'string' && rawTrackId.trim() ? rawTrackId.trim() : null;

  if (!contextConversationId) {
    return { toast: { type: 'error', content: 'That approval is not bound to this chat.' } };
  }

  if (recordedCard) {
    if (recordedCard.conversation_id !== contextConversationId) {
      return { toast: { type: 'error', content: 'That approval does not belong to this chat.' } };
    }
    if (!contextTrackId || recordedCard.out_track_id !== contextTrackId) {
      return { toast: { type: 'error', content: 'That approval card does not match this call.' } };
    }
  }

  const belongs = await d.sessionBelongsToChat(projectId, install.appKey, contextConversationId, row.sessionId);
  if (!belongs) {
    return { toast: { type: 'error', content: 'That approval is not bound to this chat.' } };
  }

  if (d.isApprovalExpired(row)) {
    const expiredCard = buildDingTalkApprovalOutcomeCard({
      actionPath: row.actionPath,
      status: 'expired',
    });
    return {
      toast: { type: 'warning', content: 'This approval expired.' },
      card: expiredCard,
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
    auditSource: 'dingtalk',
    resume: 'queue',
    chatDecider: { label: operatorUserId },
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
    const expiredCard = buildDingTalkApprovalOutcomeCard({
      actionPath: row.actionPath,
      status: 'expired',
    });
    return {
      toast: { type: 'warning', content: 'This approval expired.' },
      card: expiredCard,
    };
  }
  if (outcome === 'already_resolved') {
    return { toast: { type: 'info', content: 'That call was already decided.' } };
  }

  let status: DingTalkApprovalOutcomeStatus = decision === 'deny' ? 'denied' : 'approved';
  if (decision === 'approve') {
    const updated = await d.loadApprovalRow(projectId, parsed.call_id).catch(() => null);
    if (updated?.status === 'approved') {
      status = 'running';
    }
  }

  const outcomeCard = buildDingTalkApprovalOutcomeCard({
    actionPath: row.actionPath,
    status,
    decidedBy: operatorUserId,
  });

  const patchTrackId = contextTrackId ?? recordedCard?.out_track_id ?? null;
  if (patchTrackId) {
    void d
      .loadCredentials(projectId)
      .then((creds) =>
        creds
          ? d.updateCard(creds, {
              outTrackId: patchTrackId,
              cardData: { cardParamMap: { content: JSON.stringify(outcomeCard) } },
            })
          : undefined,
      )
      .catch((error) => {
        logger.warn('[dingtalk] best-effort approval card update failed', {
          projectId,
          outTrackId: patchTrackId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  return {
    toast: {
      type: 'success',
      content: decision === 'approve' ? 'Approved.' : 'Denied.',
    },
    card: outcomeCard,
  };
}
