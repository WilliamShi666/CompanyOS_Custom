/**
 * `revokeSessionConnectorTokens` is one UPDATE, so the whole of its correctness
 * is in the SET and the WHERE. This renders both and asserts on them, which is
 * what the real-DB integration test in `__tests__/integration-token-revocation`
 * cannot do in CI (integration tests need a live Postgres and are excluded from
 * `scripts/test.sh`).
 *
 * The scoping is not incidental: dropping the account predicate would let one
 * tenant's session id revoke another's tokens, and dropping `status='active'`
 * would rewrite already-revoked rows' `revoked_at`, destroying the audit trail
 * of when a credential actually died.
 */
import { describe, expect, mock, test } from 'bun:test';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const sets: Array<Record<string, unknown>> = [];
const wheres: unknown[] = [];

mock.module('../shared/db', () => ({
  db: {
    update: () => ({
      set: (values: Record<string, unknown>) => {
        sets.push(values);
        return {
          where: (predicate: unknown) => {
            wheres.push(predicate);
            return { returning: async () => [{ tokenId: 't1' }, { tokenId: 't2' }] };
          },
        };
      },
    }),
  },
}));

const { revokeSessionConnectorTokens, revokeProjectSessionTokensForUser } = await import('./account-tokens');

describe('revokeSessionConnectorTokens', () => {
  test('revokes by session AND account AND active-only, and reports the count', async () => {
    sets.length = 0;
    wheres.length = 0;
    const revoked = await revokeSessionConnectorTokens('sess-1', 'acct-1');
    expect(revoked).toBe(2);

    const { sql, params } = new PgDialect().sqlToQuery(wheres[0] as SQL);
    expect(sql).toContain('session_id');
    expect(sql).toContain('account_id');
    expect(sql).toContain('status');
    // A session id alone must never be enough — it would reach across tenants.
    expect(params).toContain('sess-1');
    expect(params).toContain('acct-1');
    expect(params).toContain('active');
  });

  test('marks the row revoked AND stamps when — status alone loses the audit trail', async () => {
    sets.length = 0;
    wheres.length = 0;
    await revokeSessionConnectorTokens('sess-1', 'acct-1');
    expect(sets[0]?.status).toBe('revoked');
    expect(sets[0]?.revokedAt).toBeInstanceOf(Date);
  });
});

describe('revokeProjectSessionTokensForUser', () => {
  test('revokes active session-bound tokens scoped to (user, account, project) and clears onBehalfOfUserId', async () => {
    sets.length = 0;
    wheres.length = 0;
    const revoked = await revokeProjectSessionTokensForUser('user-1', 'acct-1', 'proj-1');
    expect(revoked).toBe(2);

    expect(sets).toHaveLength(2);
    expect(sets[0]?.status).toBe('revoked');
    expect(sets[0]?.revokedAt).toBeInstanceOf(Date);
    expect(sets[1]).toEqual({ onBehalfOfUserId: null });

    const revokeQuery = new PgDialect().sqlToQuery(wheres[0] as SQL);
    expect(revokeQuery.sql).toContain('user_id');
    expect(revokeQuery.sql).toContain('account_id');
    expect(revokeQuery.sql).toContain('project_id');
    expect(revokeQuery.sql).toContain('session_id');
    expect(revokeQuery.params).toEqual(['user-1', 'acct-1', 'proj-1', 'active']);

    const clearOboQuery = new PgDialect().sqlToQuery(wheres[1] as SQL);
    expect(clearOboQuery.sql).toContain('on_behalf_of_user_id');
    expect(clearOboQuery.params).toEqual(['acct-1', 'proj-1', 'user-1', 'active']);
  });
});
