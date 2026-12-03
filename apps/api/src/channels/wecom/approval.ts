/**
 * WeCom approval `template_card` posting, in-place outcome updating, and
 * fail-closed `template_card_event` handling (`ka:allow:<id>` / `ka:deny:<id>`).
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
import { wecomAccessPort } from './access';
import { wecomSendTemplateCard, wecomUpdateTemplateCard } from './api';
import {
  type WeComInstall,
  loadWeComCredentials,
  loadWeComInstall,
  wecomScopeId,
} from './installs';
import {
  type WeComApprovalCardInput,
  type WeComApprovalOutcomeInput,
  type WeComApprovalOutcomeStatus,
  type WeComApprovalOutcomeUpdate,
  buildWeComApprovalCard,
  buildWeComApprovalOutcomeUpdate,
  parseWeComEventKey,
} from './render';
import type { WeComCredentials, WeComInboundXmlEvent } from './types';

export interface WeComApprovalCardRef {
  platform: 'wecom';
  to_user: string;
  task_id: string;
  response_code?: string | null;
}

interface WeComSessionTarget {
  projectId: string;
  userId: string;
}

async function wecomTargetForSession(sessionId: string): Promise<WeComSessionTarget | null> {
  const [thread] = await db
    .select({
      projectId: chatThreads.projectId,
      threadId: chatThreads.threadId,
    })
    .from(chatThreads)
    .where(and(eq(chatThreads.platform, 'wecom'), eq(chatThreads.sessionId, sessionId)))
    .orderBy(desc(chatThreads.lastMessageAt))
    .limit(1);

  if (thread) {
    const userId = thread.threadId.split(':')[0]?.trim();
    if (userId) {
      return { projectId: thread.projectId, userId };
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

  const meta = (session?.metadata as { wecom?: { user_id?: unknown } } | null)?.wecom;
  if (!session || typeof meta?.user_id !== 'string' || !meta.user_id.trim()) return null;
  const install = await loadWeComInstall(session.projectId);
  if (!install) return null;
  return {
    projectId: session.projectId,
    userId: meta.user_id.trim(),
  };
}

/**
 * Post an interactive `button_interaction` approval template card to the session's
 * WeCom user. Returns `{ platform: 'wecom', to_user, task_id, response_code? }` or `null`.
 */
export async function postWeComApprovalCard(
  sessionId: string,
  card: WeComApprovalCardInput,
): Promise<WeComApprovalCardRef | null> {
  const target = await wecomTargetForSession(sessionId);
  if (!target) return null;
  const creds = await loadWeComCredentials(target.projectId);
  if (!creds) return null;

  const taskId = `ka_${card.executionId}`;
  const templateCard = buildWeComApprovalCard({ ...card, taskId });

  try {
    const sent = await wecomSendTemplateCard(creds, {
      toUser: target.userId,
      templateCard,
    });
    return {
      platform: 'wecom',
      to_user: target.userId,
      task_id: taskId,
      ...(sent.responseCode ? { response_code: sent.responseCode } : {}),
    };
  } catch (error) {
    logger.warn('[wecom] failed to post approval template_card', {
      projectId: target.projectId,
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Update an existing WeCom approval template card in place with the final outcome (best effort). */
export async function updateWeComApprovalCard(
  projectId: string,
  ref: Pick<WeComApprovalCardRef, 'to_user' | 'response_code'>,
  outcome: WeComApprovalOutcomeInput,
): Promise<void> {
  if (!ref.response_code) return;
  const creds = await loadWeComCredentials(projectId);
  if (!creds) return;
  const built = buildWeComApprovalOutcomeUpdate(outcome);
  await wecomUpdateTemplateCard(creds, {
    responseCode: ref.response_code,
    userIds: [ref.to_user],
    button: built.button,
  }).catch((error) => {
    logger.warn('[wecom] failed to update approval template_card', {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

async function sessionBelongsToWeComUser(
  projectId: string,
  scopeId: string,
  userId: string,
  sessionId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ sessionId: chatThreads.sessionId })
    .from(chatThreads)
    .where(
      and(
        eq(chatThreads.platform, 'wecom'),
        eq(chatThreads.platformTeamId, scopeId),
        eq(chatThreads.projectId, projectId),
        eq(chatThreads.sessionId, sessionId),
        eq(sql`split_part(${chatThreads.threadId}, ':', 1)`, userId),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export interface WeComApprovalActionDeps {
  loadApprovalRow: typeof loadApprovalRow;
  isApprovalExpired: typeof isApprovalExpired;
  isPendingApproval: typeof isPendingApproval;
  sessionBelongsToUser: (
    projectId: string,
    scopeId: string,
    userId: string,
    sessionId: string,
  ) => Promise<boolean>;
  accountKeyOfWorkspace: (projectId: string) => Promise<string | null>;
  resolveProjectAutomationActor: (accountId: string) => Promise<string | null>;
  decideConnectorApproval: typeof decideConnectorApproval;
  loadCredentials: (projectId: string) => Promise<WeComCredentials | null>;
  updateTemplateCard: (
    creds: WeComCredentials,
    params: {
      responseCode: string;
      userIds?: readonly string[];
      button?: { replace_name: string };
    },
  ) => Promise<unknown>;
}

const defaultApprovalDeps: WeComApprovalActionDeps = {
  loadApprovalRow,
  isApprovalExpired,
  isPendingApproval,
  sessionBelongsToUser: sessionBelongsToWeComUser,
  accountKeyOfWorkspace,
  resolveProjectAutomationActor,
  decideConnectorApproval,
  loadCredentials: loadWeComCredentials,
  updateTemplateCard: (creds, params) => wecomUpdateTemplateCard(creds, params),
};

export interface WeComApprovalActionResult {
  ok: boolean;
  reason?: string;
  message?: string;
  decision?: ApprovalDecision;
  status?: WeComApprovalOutcomeStatus;
  update?: WeComApprovalOutcomeUpdate;
}

function chatCardOf(summary: unknown): WeComApprovalCardRef | null {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
  const card = (summary as Record<string, unknown>).chat_card;
  if (!card || typeof card !== 'object' || Array.isArray(card)) return null;
  const c = card as Record<string, unknown>;
  if (
    c.platform === 'wecom' &&
    typeof c.to_user === 'string' &&
    c.to_user &&
    typeof c.task_id === 'string' &&
    c.task_id
  ) {
    return {
      platform: 'wecom',
      to_user: c.to_user,
      task_id: c.task_id,
      ...(typeof c.response_code === 'string' ? { response_code: c.response_code } : {}),
    };
  }
  return null;
}

/**
 * Handle a WeCom `template_card_event` approval button press (`ka:allow:<id>` / `ka:deny:<id>`).
 *
 * Security invariants:
 *   1. Fail-closed: `event.toUserName` MUST match `install.corpId` and `event.fromUserName`
 *      MUST be in `install.allowedUserIds`.
 *   2. Scope binding: `connector_calls` row must exist for `(projectId, call_id)` and
 *      belong to the session bound to `fromUserName` (and match recorded `to_user` + `task_id`).
 *   3. Updates the card in place via `wecomUpdateTemplateCard` using `responseCode`.
 */
export async function handleWeComApprovalAction(
  projectId: string,
  install: Pick<WeComInstall, 'corpId' | 'agentId' | 'allowedUserIds'>,
  event: WeComInboundXmlEvent,
  deps: Partial<WeComApprovalActionDeps> = {},
): Promise<WeComApprovalActionResult> {
  const d: WeComApprovalActionDeps = { ...defaultApprovalDeps, ...deps };

  const corpId = typeof event.toUserName === 'string' ? event.toUserName.trim() : '';
  if (!corpId || corpId !== install.corpId) {
    return { ok: false, reason: 'corp_mismatch', message: 'CorpId mismatch.' };
  }

  const operatorUserId = typeof event.fromUserName === 'string' ? event.fromUserName.trim() : '';
  if (!operatorUserId || !install.allowedUserIds.includes(operatorUserId)) {
    return {
      ok: false,
      reason: 'unauthorized',
      message: refusedPressText(wecomAccessPort, operatorUserId || '(unknown)'),
    };
  }

  const parsed = parseWeComEventKey(event.eventKey);
  if (!parsed || parsed.k !== 'ka') {
    return { ok: false, reason: 'invalid_action', message: 'Invalid approval action.' };
  }

  const decision: ApprovalDecision = parsed.decision === 'allow' ? 'approve' : 'deny';
  const row: PendingApprovalRow | null = await d.loadApprovalRow(projectId, parsed.call_id);
  if (!row || !row.sessionId) {
    return { ok: false, reason: 'not_found', message: 'That approval is no longer available.' };
  }

  const recordedCard = chatCardOf(row.resultSummary);
  const eventTaskId = typeof event.taskId === 'string' && event.taskId.trim() ? event.taskId.trim() : null;

  if (recordedCard) {
    if (recordedCard.to_user !== operatorUserId) {
      return { ok: false, reason: 'user_mismatch', message: 'That approval does not belong to this chat.' };
    }
    if (!eventTaskId || recordedCard.task_id !== eventTaskId) {
      return { ok: false, reason: 'card_mismatch', message: 'That approval card does not match this call.' };
    }
  }

  const scopeId = wecomScopeId(install.corpId, install.agentId);
  const belongs = await d.sessionBelongsToUser(projectId, scopeId, operatorUserId, row.sessionId);
  if (!belongs) {
    return { ok: false, reason: 'session_mismatch', message: 'That approval is not bound to this chat.' };
  }

  const responseCode =
    (typeof event.responseCode === 'string' && event.responseCode.trim()) ||
    recordedCard?.response_code ||
    null;

  if (d.isApprovalExpired(row)) {
    const expiredUpdate = buildWeComApprovalOutcomeUpdate({
      actionPath: row.actionPath,
      status: 'expired',
    });
    if (responseCode) {
      void d
        .loadCredentials(projectId)
        .then((creds) =>
          creds
            ? d.updateTemplateCard(creds, {
                responseCode,
                userIds: [operatorUserId],
                button: expiredUpdate.button,
              })
            : undefined,
        )
        .catch(() => undefined);
    }
    return { ok: false, reason: 'expired', message: 'This approval expired.', update: expiredUpdate };
  }

  if (!d.isPendingApproval(row)) {
    return { ok: false, reason: 'already_resolved', message: 'That call was already decided.' };
  }

  const projectAccountId = await d.accountKeyOfWorkspace(projectId);
  if (!projectAccountId) {
    return { ok: false, reason: 'workspace_unavailable', message: 'Workspace is no longer available.' };
  }

  const actorUserId = await d.resolveProjectAutomationActor(projectAccountId);
  if (!actorUserId) {
    return { ok: false, reason: 'actor_unavailable', message: 'Workspace approval actor is unavailable.' };
  }

  const outcome = await d.decideConnectorApproval({
    projectId,
    accountId: projectAccountId,
    row,
    decision,
    note: '',
    actorUserId,
    auditSource: 'wecom',
    resume: 'queue',
    chatDecider: { label: operatorUserId },
  });

  if (outcome === 'preview_unavailable') {
    return {
      ok: false,
      reason: 'preview_unavailable',
      message: 'This call recorded no parameters to review, so it can only be denied.',
    };
  }
  if (outcome === 'expired') {
    const expiredUpdate = buildWeComApprovalOutcomeUpdate({
      actionPath: row.actionPath,
      status: 'expired',
    });
    return { ok: false, reason: 'expired', message: 'This approval expired.', update: expiredUpdate };
  }
  if (outcome === 'already_resolved') {
    return { ok: false, reason: 'already_resolved', message: 'That call was already decided.' };
  }

  let status: WeComApprovalOutcomeStatus = decision === 'deny' ? 'denied' : 'approved';
  if (decision === 'approve') {
    const updated = await d.loadApprovalRow(projectId, parsed.call_id).catch(() => null);
    if (updated?.status === 'approved') {
      status = 'running';
    }
  }

  const update = buildWeComApprovalOutcomeUpdate({
    actionPath: row.actionPath,
    status,
    decidedBy: operatorUserId,
  });

  if (responseCode) {
    void d
      .loadCredentials(projectId)
      .then((creds) =>
        creds
          ? d.updateTemplateCard(creds, {
              responseCode,
              userIds: [operatorUserId],
              button: update.button,
            })
          : undefined,
      )
      .catch((error) => {
        logger.warn('[wecom] best-effort approval card update failed', {
          projectId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  return {
    ok: true,
    decision,
    status,
    update,
  };
}
