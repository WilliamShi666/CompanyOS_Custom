import { expect, test } from 'bun:test';
import { interactiveServiceAccountPerson } from './service-account';
const credential = { kind: 'agent_session' as const, tokenId: 'token', projectId: 'workspace', sessionId: 'session', serviceAccountId: 'agent', activated: false, agentGrant: null, onBehalfOfUserId: 'person' };
const actor = { userId: 'person', accountId: 'account', credential, ctx: {} };
const session = { status: 'running', origin: 'user', initiatorType: 'member', initiatorId: 'person', metadata: {} };
test('only a live interactive session can mint for its person', () => {
  expect(interactiveServiceAccountPerson(actor, 'workspace', session)).toBe('person');
  for (const change of [{ status: 'stopped' }, { origin: 'backend' }, { initiatorType: 'trigger' }, { initiatorType: 'api' }, { metadata: { deletedAt: 'now' } }, { metadata: { spawned_by_session: 'parent-session' } }]) {
    expect(interactiveServiceAccountPerson(actor, 'workspace', { ...session, ...change })).toBeNull();
  }
  for (const change of [{ serviceAccountKey: true }, { sessionId: null }, { onBehalfOfUserId: null }, { projectId: 'other' }]) {
    expect(interactiveServiceAccountPerson({ ...actor, credential: { ...credential, ...change } }, 'workspace', session)).toBeNull();
  }
  expect(interactiveServiceAccountPerson({ ...actor, credential: { kind: 'service_account', serviceAccountId: 'bot' } }, 'workspace', session)).toBeNull();
});

import { materializeSecretDelivery } from '../secrets';
import { resolveAppRuntimeEnvironment } from '../../apps/environment';
test('App-only credential reaches an App but never sandbox plaintext or broker handle', async () => {
  const row = { secretId: 'secret', identifier: 'APP_TOKEN', key: 'APP_TOKEN', value: 'synthetic-bearer', strategy: 'runtime' as const, consumer: 'connector' as const };
  expect(resolveAppRuntimeEnvironment({ secrets: { TOKEN: 'APP_TOKEN' }, availableSecrets: [row] }).env).toEqual({ TOKEN: 'synthetic-bearer' });
  for (const grantEnv of ['all' as const, ['APP_TOKEN']]) {
    const env: Record<string, string> = { APP_TOKEN: row.value };
    const delivered = await materializeSecretDelivery([row], env, { sessionId: 'session', grantEnv, unscopedGrantDeliversHandles: true, mintHandleFor: async () => { throw new Error('must not mint a handle'); } });
    expect(env).toEqual({});
    expect(delivered).toEqual([]);
  }
});
