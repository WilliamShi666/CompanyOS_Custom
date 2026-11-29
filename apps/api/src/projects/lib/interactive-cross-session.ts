/**
 * 5-condition interactive identity guard for cross-session read-only search and
 * log reads (ADR-4).
 *
 * A sandbox credential (`agent_session` or session-bound `pat`) may read the
 * launching human's own `private` and authorized `restricted` sessions ONLY
 * when all five conditions hold against fresh DB reads (never cached tokens).
 * Read-only self-search always forces `canManageProject: false` and
 * `accountSessionOversight: false`.
 */
import { accountTokens, projectSessions } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { actorForUser, type Actor } from '../../iam/actor';
import { authorize } from '../../iam/authorize';
import { db } from '../../shared/db';

export interface InteractiveCrossSessionInput {
  boundCredentialSessionId: string | null;
  credentialKind: string | null | undefined;
  loadedUserId: string;
  tokenRow: {
    sessionId: string | null;
    onBehalfOfUserId: string | null;
    status?: string | null;
    revokedAt?: Date | null;
  } | null;
  callerSession: { origin: string } | null;
}

export interface ResolvedInteractiveCrossSessionContext {
  interactiveHumanUserId: string | null;
  humanProjectAccessRevoked?: boolean;
  canManageProject: false;
  accountSessionOversight: false;
}

/**
 * Pure 5-condition guard:
 * 1. `boundCredentialSessionId` is non-null;
 * 2. `credentialKind === 'agent_session' || credentialKind === 'pat'`;
 * 3. Fresh DB `account_tokens` row confirms `tokenRow.sessionId === boundCredentialSessionId`;
 * 4. Fresh DB `account_tokens` row confirms `tokenRow.onBehalfOfUserId` is non-null AND equals `loadedUserId`;
 * 5. `callerSession?.origin === 'user'`.
 */
export async function resolveInteractiveHumanUserId(
  input: InteractiveCrossSessionInput,
): Promise<string | null> {
  if (!input.boundCredentialSessionId) return null;
  if (input.credentialKind !== 'agent_session' && input.credentialKind !== 'pat') return null;
  if (!input.tokenRow) return null;
  if (input.tokenRow.revokedAt != null) return null;
  if (input.tokenRow.status != null && input.tokenRow.status !== 'active') return null;
  if (input.tokenRow.sessionId !== input.boundCredentialSessionId) return null;
  if (!input.tokenRow.onBehalfOfUserId || input.tokenRow.onBehalfOfUserId !== input.loadedUserId) {
    return null;
  }
  if (input.callerSession?.origin !== 'user') return null;
  return input.loadedUserId;
}

/**
 * DB-backed resolver that reads the fresh `account_tokens` row and caller
 * `project_sessions` row directly from Postgres (never trusting cached token
 * bindings). Always returns `canManageProject: false` and
 * `accountSessionOversight: false` for read-only cross-session access.
 */
export async function resolveInteractiveCrossSessionContext(input: {
  actor?: Actor | null;
  loadedUserId: string;
  projectId: string;
  accountId: string;
  boundCredentialSessionId: string | null;
}): Promise<ResolvedInteractiveCrossSessionContext> {
  const denied: ResolvedInteractiveCrossSessionContext = {
    interactiveHumanUserId: null,
    humanProjectAccessRevoked: false,
    canManageProject: false,
    accountSessionOversight: false,
  };

  if (!input.boundCredentialSessionId || !input.actor) return denied;
  const credential = input.actor.credential;
  if (credential.kind !== 'agent_session' && credential.kind !== 'pat') return denied;
  if (credential.kind === 'agent_session' && credential.serviceAccountKey) return denied;
  const tokenId = credential.tokenId;
  if (!tokenId) return denied;

  const isHumanLauncher = !(
    credential.kind === 'agent_session' && credential.serviceAccountId === input.loadedUserId
  );

  const [[tokenRow], [callerSession], humanVerdict] = await Promise.all([
    db
      .select({
        sessionId: accountTokens.sessionId,
        onBehalfOfUserId: accountTokens.onBehalfOfUserId,
        status: accountTokens.status,
        revokedAt: accountTokens.revokedAt,
      })
      .from(accountTokens)
      .where(eq(accountTokens.tokenId, tokenId))
      .limit(1),
    db
      .select({ origin: projectSessions.origin })
      .from(projectSessions)
      .where(
        and(
          eq(projectSessions.sessionId, input.boundCredentialSessionId),
          eq(projectSessions.projectId, input.projectId),
          eq(projectSessions.accountId, input.accountId),
        ),
      )
      .limit(1),
    isHumanLauncher
      // Role-only check (cf. launcher-repository-access.ts) so MFA-enforced accounts do not falsely reject interactive members with account_mfa_required.
      ? authorize(actorForUser(input.loadedUserId, input.accountId, { mfaAal: 'aal2' }), 'project.session.read', {
          type: 'project',
          id: input.projectId,
        })
      : Promise.resolve({ allowed: true as const }),
  ]);

  if (!humanVerdict.allowed) {
    return {
      interactiveHumanUserId: null,
      humanProjectAccessRevoked: true,
      canManageProject: false,
      accountSessionOversight: false,
    };
  }

  const interactiveHumanUserId = await resolveInteractiveHumanUserId({
    boundCredentialSessionId: input.boundCredentialSessionId,
    credentialKind: credential.kind,
    loadedUserId: input.loadedUserId,
    tokenRow: tokenRow ?? null,
    callerSession: callerSession ?? null,
  });

  return {
    interactiveHumanUserId,
    humanProjectAccessRevoked: false,
    canManageProject: false,
    accountSessionOversight: false,
  };
}
