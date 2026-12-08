import { accountTokens, projectSecrets, projectSessions } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { ACCOUNT_ACTIONS, PROJECT_ACTIONS, assertAuthorized, workspaceRoleFor } from '../../iam';
import { actorForUser, type Actor } from '../../iam/actor';
import { assignRole } from '../../iam/assignments';
import { createServiceAccount } from '../../repositories/service-accounts';
import { principalScopedMemos } from '../../shared/principal-scoped-memos';
import { runAuditedTransaction } from '../../shared/audit';
import { db, withDbTransaction } from '../../shared/db';
import { isUnattendedSession } from '../session-lifecycle/unattended-runtime-recovery';
import { encryptProjectSecret } from './envelope';

export function interactiveServiceAccountPerson(actor: Actor, projectId: string, session: {
  status: string; origin: string; initiatorType: string | null; initiatorId: string | null;
  metadata: Record<string, unknown> | null;
} | undefined): string | null {
  const c = actor.credential;
  if (c.kind !== 'agent_session' || c.serviceAccountKey || !c.sessionId || c.projectId !== projectId || !c.onBehalfOfUserId) return null;
  if (!session || session.status !== 'running' || session.origin !== 'user' || isUnattendedSession(session) || session.initiatorType !== 'member' || session.initiatorId !== c.onBehalfOfUserId || session.metadata?.deletedAt) return null;
  return c.onBehalfOfUserId;
}

export async function createServiceAccountSecret(actor: Actor, projectId: string, input: {
  secret_name: string; name: string; role: 'member'; description?: string;
}): Promise<{ service_account_id: string; secret_name: string }> {
  return withDbTransaction(async () => {
    const c = actor.credential;
    const [session] = c.kind === 'agent_session' && c.sessionId
      ? await db.select().from(projectSessions).where(and(eq(projectSessions.sessionId, c.sessionId), eq(projectSessions.projectId, projectId), eq(projectSessions.accountId, actor.accountId))).limit(1).for('update') : [];
    const [token] = c.kind === 'agent_session'
      ? await db.select().from(accountTokens).where(eq(accountTokens.tokenId, c.tokenId)).limit(1).for('update') : [];
    const liveActor: Actor = c.kind === 'agent_session' ? { ...actor, credential: { ...c, onBehalfOfUserId: token?.status === 'active' && token.sessionId === c.sessionId && token.projectId === projectId && token.accountId === actor.accountId && token.serviceAccountId === c.serviceAccountId && (!token.expiresAt || token.expiresAt > new Date()) ? token.onBehalfOfUserId : null } } : actor;
    const personId = interactiveServiceAccountPerson(liveActor, projectId, session);
    if (!personId) throw new HTTPException(403, { message: 'Use a live interactive session acting for a person. Scheduled, triggered, headless and service-account callers cannot create credentials.' });
    await assertAuthorized(actor, PROJECT_ACTIONS.PROJECT_SECRET_WRITE, { type: 'project', id: projectId });
    // Credential creation must recheck the person's live authority, not a
    // principal memo populated before their membership/role was revoked.
    for (const memo of principalScopedMemos) memo.invalidateByPrefix(`${personId}|`);
    const person = actorForUser(personId, actor.accountId, actor.ctx);
    await assertAuthorized(person, ACCOUNT_ACTIONS.TOKEN_CREATE);
    if (!await workspaceRoleFor(person, projectId)) throw new HTTPException(403, { message: 'The person must hold at least workspace member role.' });
    return runAuditedTransaction(async () => {
      const created = await createServiceAccount({ accountId: actor.accountId, name: input.name, description: input.description, createdBy: personId });
      await assignRole(person, actor.accountId, { principal: { type: 'service_account', id: created.serviceAccountId }, roleKey: 'member', scope: { type: 'project', id: projectId } });
      // App runtime resolution accepts runtime strategy. Sandbox delivery requires
      // consumer=sandbox; connector reads require broker. Neither can spend this row.
      await db.insert(projectSecrets).values({ projectId, identifier: input.secret_name, name: input.secret_name,
        valueEnc: encryptProjectSecret(projectId, created.secret), scope: 'runtime', strategy: 'runtime',
        consumer: 'connector', strategyLocked: true, createdBy: personId, rotatedAt: new Date(),
      });
      return { service_account_id: created.serviceAccountId, secret_name: input.secret_name };
    }, receipt => ({ accountId: actor.accountId, projectId, sessionId: c.kind === 'agent_session' ? c.sessionId : null,
      actorType: 'agent', actorUserId: personId, onBehalfOfUserId: personId,
      credentialKind: c.kind, credentialId: c.kind === 'agent_session' ? c.tokenId : null,
      action: 'iam.service_account.create_secret', resourceType: 'service_account', resourceId: receipt.service_account_id,
      after: { secret_name: receipt.secret_name, role: 'member' },
    }));
  });
}
