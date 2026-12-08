import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accountMembers, accountTokens, accounts, iamRoles, projectSecrets, projectSessions, projects, roleAssignments, serviceAccounts } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { type Actor } from '../iam/actor';
import { clearAuthorizeCaches } from '../iam/authorize';
import { createServiceAccountSecret } from '../projects/secrets/service-account';
import { decryptProjectSecret } from '../projects/secrets/envelope';
import { listResolvedProjectSecrets, materializeSecretDelivery } from '../projects/secrets';
import { resolveGrantedSecretSelection } from '../projects/secrets/grant-policy';
import { disableServiceAccount, validateServiceAccountToken } from '../repositories/service-accounts';
import { deleteFromView, insertIntoView } from './helpers/compat-views';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const PERSON = crypto.randomUUID();
const AGENT = crypto.randomUUID();
const SESSION = crypto.randomUUID();
const TOKEN = crypto.randomUUID();
const actor: Actor = {
  userId: PERSON, accountId: ACCOUNT, ctx: {},
  credential: { kind: 'agent_session', tokenId: TOKEN, projectId: PROJECT, sessionId: SESSION,
    serviceAccountId: AGENT, activated: false, agentGrant: null, onBehalfOfUserId: PERSON },
};
const create = (secret_name: string, caller = actor) => createServiceAccountSecret(caller, PROJECT, {
  secret_name, name: `synthetic-${secret_name}`, role: 'member',
});
const secrets = () => db.select().from(projectSecrets).where(eq(projectSecrets.projectId, PROJECT));
const identities = () => db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, ACCOUNT));
const assignments = () => db.select({ id: roleAssignments.assignmentId }).from(roleAssignments).where(eq(roleAssignments.accountId, ACCOUNT));

beforeAll(async () => {
  // Fail closed outside the runner's isolated migrated database.
  expect(Boolean(process.env.TEST_DATABASE_URL)).toBe(true);
  expect(config.DATABASE_URL === process.env.TEST_DATABASE_URL).toBe(true);
  await db.execute(sql`insert into auth.users (id, email) values (${PERSON}::uuid, 'sa-secret@example.test')`);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'synthetic-sa-secret' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'synthetic-sa-secret', repoUrl: 'https://example.test/fixture.git' });
  await insertIntoView(db, accountMembers, { userId: PERSON, accountId: ACCOUNT, accountRole: 'admin' });
  await db.insert(serviceAccounts).values({ serviceAccountId: AGENT, accountId: ACCOUNT, name: 'synthetic-agent', secretHash: crypto.randomUUID(), publicPrefix: 'synthetic' });
  await db.insert(projectSessions).values({ sessionId: SESSION, accountId: ACCOUNT, projectId: PROJECT, branchName: SESSION,
    createdBy: PERSON, status: 'running', origin: 'user', initiatorType: 'member', initiatorId: PERSON });
  await db.insert(accountTokens).values({ tokenId: TOKEN, accountId: ACCOUNT, userId: PERSON, projectId: PROJECT,
    sessionId: SESSION, serviceAccountId: AGENT, onBehalfOfUserId: PERSON,
    name: 'synthetic-session', publicKey: crypto.randomUUID(), secretKeyHash: crypto.randomUUID() });
  clearAuthorizeCaches();
});

afterAll(async () => {
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`delete from auth.users where id = ${PERSON}::uuid`);
  clearAuthorizeCaches();
});

test('receipt contains no bearer; encrypted App-only credential validates with only workspace member role', async () => {
  const receipt = await create('APP_TOKEN');
  expect(Object.keys(receipt).sort()).toEqual(['secret_name', 'service_account_id']);
  expect(receipt.secret_name).toBe('APP_TOKEN');
  expect(JSON.stringify(receipt).includes('kortix_sa_')).toBe(false);
  const [row] = await secrets();
  if (!row) throw new Error('missing persisted secret');
  expect(row).toMatchObject({ identifier: 'APP_TOKEN', scope: 'runtime', strategy: 'runtime', consumer: 'connector', strategyLocked: true, ownerUserId: null });
  // Assert booleans and non-secret metadata only: failures must never print plaintext.
  const plaintext = decryptProjectSecret(PROJECT, row.valueEnc);
  expect(plaintext.startsWith('kortix_sa_')).toBe(true);
  expect(row.valueEnc.includes(plaintext)).toBe(false);
  const validity = await validateServiceAccountToken(plaintext);
  expect(validity).toMatchObject({ isValid: true, serviceAccountId: receipt.service_account_id, accountId: ACCOUNT });
  const roles = await db.select({ key: iamRoles.key, scope: roleAssignments.scopeType, id: roleAssignments.scopeId })
    .from(roleAssignments).innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(eq(roleAssignments.principalId, receipt.service_account_id));
  expect(roles).toEqual([{ key: 'member', scope: 'project', id: PROJECT }]);
  const resolved = await listResolvedProjectSecrets(PROJECT, PERSON, { personId: PERSON, agentId: AGENT });
  const env = resolveGrantedSecretSelection(resolved, 'all').env;
  await materializeSecretDelivery(resolved, env, { sessionId: SESSION, grantEnv: 'all',
    mintHandleFor: async () => { throw new Error('App-only secret must not mint a sandbox handle'); } });
  expect(Object.hasOwn(env, 'APP_TOKEN')).toBe(false);
  expect(Object.values(env).includes(plaintext)).toBe(false);
});

test('secret collision does not overwrite or orphan service accounts or role assignments', async () => {
  const before = (await secrets()).map(row => ({ id: row.secretId, value: row.valueEnc }));
  const sas = await identities();
  const roles = await assignments();
  await expect(create('APP_TOKEN')).rejects.toThrow();
  expect(JSON.stringify((await secrets()).map(row => ({ id: row.secretId, value: row.valueEnc }))) === JSON.stringify(before)).toBe(true);
  expect(await identities()).toEqual(sas);
  expect(await assignments()).toEqual(roles);
});

test('concurrent retries create exactly one secret, identity and workspace role', async () => {
  const sas = (await identities()).length;
  const roles = (await assignments()).length;
  const results = await Promise.allSettled([create('RACE_TOKEN'), create('RACE_TOKEN')]);
  expect(results.filter(r => r.status === 'fulfilled').length).toBe(1);
  expect(results.filter(r => r.status === 'rejected').length).toBe(1);
  expect((await secrets()).filter(r => r.identifier === 'RACE_TOKEN').length).toBe(1);
  expect((await identities()).length).toBe(sas + 1);
  expect((await assignments()).length).toBe(roles + 1);
});

async function denied(caller = actor) {
  const before = [(await secrets()).length, (await identities()).length, (await assignments()).length];
  try {
    await create('DENIED_TOKEN', caller);
    throw new Error('unexpected credential creation');
  } catch (error) {
    expect(error instanceof Error && 'status' in error ? error.status : null).toBe(403);
  }
  expect([(await secrets()).length, (await identities()).length, (await assignments()).length]).toEqual(before);
}

test('human credential cannot use the session-only operation', async () => {
  await denied({ ...actor, credential: { kind: 'jwt' } });
});

test('trigger, headless, spoofed initiator and non-running sessions cannot mint', async () => {
  const variants: Array<Partial<typeof projectSessions.$inferInsert>> = [
    { origin: 'trigger', initiatorType: 'trigger' },
    { origin: 'user', initiatorType: 'member', metadata: { spawned_by_session: crypto.randomUUID() } },
    { origin: 'backend', initiatorType: 'api' },
    { initiatorId: crypto.randomUUID() },
    { status: 'stopped' },
    { metadata: { deletedAt: new Date().toISOString() } },
  ];
  for (const variant of variants) {
    await db.update(projectSessions).set(variant).where(eq(projectSessions.sessionId, SESSION));
    try { await denied(); } finally {
      await db.update(projectSessions).set({ origin: 'user', initiatorType: 'member', initiatorId: PERSON, status: 'running', metadata: {} }).where(eq(projectSessions.sessionId, SESSION));
    }
  }
});

test('fresh token row overrides stale authenticated actor after token changes', async () => {
  const variants: Array<Partial<typeof accountTokens.$inferInsert>> = [
    { onBehalfOfUserId: null }, { status: 'revoked' },
    { expiresAt: new Date(0) }, { sessionId: crypto.randomUUID() },
  ];
  for (const variant of variants) {
    await db.update(accountTokens).set(variant).where(eq(accountTokens.tokenId, TOKEN));
    try { await denied(); } finally {
      await db.update(accountTokens).set({ onBehalfOfUserId: PERSON, status: 'active', expiresAt: null, sessionId: SESSION }).where(eq(accountTokens.tokenId, TOKEN));
    }
  }
});

test('human without token-create permission and removed membership deny even with a stale actor', async () => {
  for (const role of ['member', null] as const) {
    await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, ACCOUNT), eq(accountMembers.userId, PERSON)));
    if (role) await insertIntoView(db, accountMembers, { userId: PERSON, accountId: ACCOUNT, accountRole: role });
    try { await denied(); } finally {
      await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, ACCOUNT), eq(accountMembers.userId, PERSON)));
      await insertIntoView(db, accountMembers, { userId: PERSON, accountId: ACCOUNT, accountRole: 'admin' });
      clearAuthorizeCaches();
    }
  }
});

test('failed secret insert rolls back the newly minted identity and role', async () => {
  const before = [(await secrets()).length, (await identities()).length, (await assignments()).length];
  // The service is internal and its route validates this name. An oversized
  // stored name forces a real PostgreSQL failure AFTER identity/role writes.
  await expect(create('X'.repeat(300))).rejects.toThrow();
  expect([(await secrets()).length, (await identities()).length, (await assignments()).length]).toEqual(before);
});

test('rotation requires disabling the previous service account, not only deleting its secret', async () => {
  const receipt = await create('ROTATION_TOKEN');
  const [row] = await db.select().from(projectSecrets).where(and(
    eq(projectSecrets.projectId, PROJECT), eq(projectSecrets.identifier, receipt.secret_name),
  ));
  if (!row) throw new Error('missing rotation secret');
  const bearer = decryptProjectSecret(PROJECT, row.valueEnc);
  await db.delete(projectSecrets).where(eq(projectSecrets.secretId, row.secretId));
  expect((await validateServiceAccountToken(bearer)).isValid).toBe(true);
  expect(await disableServiceAccount({ accountId: ACCOUNT, serviceAccountId: receipt.service_account_id, disabledBy: PERSON })).toBe(true);
  expect((await validateServiceAccountToken(bearer)).isValid).toBe(false);
  const replacement = await createServiceAccountSecret(actor, PROJECT, { secret_name: 'ROTATION_TOKEN', name: 'synthetic-rotation-replacement', role: 'member' });
  expect(replacement.service_account_id === receipt.service_account_id).toBe(false);
  expect((await validateServiceAccountToken(bearer)).isValid).toBe(false);
});
