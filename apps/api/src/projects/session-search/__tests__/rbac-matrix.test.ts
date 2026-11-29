/**
 * 9-case 3-tier RBAC negative security matrix (R1–R9, acceptance/phase-2.md).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { SessionSearchQueryParsed } from '@kortix/api-contract/session-search';
import { getTableName, type Table } from 'drizzle-orm';
import type { Actor } from '../../../iam/actor';
import type { RawSearchCandidate, SessionRetriever } from '../retriever';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const PROJECT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const USER_A = '00000000-0000-4000-8000-00000000000a';
const USER_B = '00000000-0000-4000-8000-00000000000b';
const ADMIN_USER = '00000000-0000-4000-8000-0000000000ad';
const SA_CODEX = '00000000-0000-4000-8000-0000000000c0';

const SPACE_SECRET = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SPACE_DM_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const SESS_CODEX_A = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01';
const SESS_CODEX_ADMIN = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02';
const SESS_CODEX_UNATTENDED = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee03';

const TOKEN_A = 'ffffffff-ffff-4fff-8fff-ffffffffff01';
const TOKEN_ADMIN = 'ffffffff-ffff-4fff-8fff-ffffffffff02';
const TOKEN_UNATTENDED = 'ffffffff-ffff-4fff-8fff-ffffffffff03';

// In-memory store backing the mocked DB & visibility lookups.
let storeSessions: Array<Record<string, any>> = [];
let storeTokens = new Map<string, { sessionId: string | null; onBehalfOfUserId: string | null; status: string; revokedAt: Date | null }>();
let activeTokenId = TOKEN_A;
let activeCallerOrigin = 'user';
let storeHiddenSpaces = new Set<string>();
let storeForeignDms = new Set<string>();
let storeGrants = new Map<string, Array<{ principalType: 'member' | 'group'; principalId: string }>>();
let adminStandingEnabled = false;
let oversightEnabled = false;
let humanProjectAccessRevoked = false;
const projectSessionReadActors: Actor[] = [];
const auditEventsEmitted: Array<Record<string, unknown>> = [];

function queryRows(tableName: string, fields?: Record<string, unknown>): any[] {
  if (tableName === 'project_sessions') {
    if (fields && Object.keys(fields).length === 1 && 'origin' in fields) {
      return [{ origin: activeCallerOrigin }];
    }
    return storeSessions;
  }
  if (tableName === 'account_tokens') {
    const row = storeTokens.get(activeTokenId);
    return row ? [{ ...row, projectId: PROJECT_A, agentGrant: null, serviceAccountId: null, scopes: null }] : [];
  }
  if (tableName === 'projects') {
    return [{ projectId: PROJECT_A, accountId: TENANT_A, status: 'active', name: 'Project A', metadata: {} }];
  }
  if (tableName === 'account_members') {
    return [{ accountId: TENANT_A, accountRole: adminStandingEnabled ? 'admin' : 'member' }];
  }
  if (tableName === 'role_assignments') {
    return adminStandingEnabled
      ? [{ roleKey: 'admin', scopeType: 'account', scopeId: null }]
      : humanProjectAccessRevoked
        ? []
        : [{ roleKey: 'member', scopeType: 'project', scopeId: PROJECT_A }];
  }
  if (tableName === 'account_group_members') return [];
  if (tableName === 'project_session_grants') return [];
  if (tableName === 'service_accounts') return [];
  return [];
}

function makeSelectChain(fields?: Record<string, unknown>): any {
  let tableName = '';
  const chain: any = {
    from(table: Table) {
      tableName = getTableName(table);
      return chain;
    },
    innerJoin() {
      return chain;
    },
    leftJoin() {
      return chain;
    },
    where() {
      return chain;
    },
    limit() {
      return chain;
    },
    orderBy() {
      return chain;
    },
    then(resolve: (rows: any[]) => unknown) {
      return Promise.resolve(resolve(queryRows(tableName, fields)));
    },
  };
  return chain;
}

const realAuthorize = await import('../../../iam/authorize');
const realAudit = await import('../../../shared/audit');
const realConnectorsShare = await import('../../../connectors/share');
const realSpaceAccess = await import('../../../shared/space-access');
const realMyKortix = await import('../../lib/my-kortix-person');
const realSessionLogRead = await import('../../session-log-read');

mock.module('../../../shared/db', () => ({
  db: {
    select: (fields?: Record<string, unknown>) => makeSelectChain(fields),
    insert: () => makeSelectChain(),
    update: () => makeSelectChain(),
    delete: () => makeSelectChain(),
    execute: async () => [],
  },
  hasDatabase: true,
}));

mock.module('../../../iam/authorize', () => ({
  ...realAuthorize,
  authorize: async (actor: Actor, action: string) => {
    if (action === 'project.session.read') {
      projectSessionReadActors.push(actor);
      return { allowed: !humanProjectAccessRevoked };
    }
    if (action === 'project.read') return { allowed: true };
    return { allowed: adminStandingEnabled };
  },
  assertAuthorized: async () => {},
}));

mock.module('../../session-log-read', () => ({
  ...realSessionLogRead,
  readSessionLogPage: async (input: { sessionId: string }) => ({
    session: { v: 1, schema: 'kortix.session_log', session_id: input.sessionId },
    generation: 0,
    threads: [{ v: 1, thread_id: 'thread-root', parent_thread_id: null }],
    thread_id: 'thread-root',
    messages: [],
    has_more: false,
  }),
}));

mock.module('../../../iam/session-oversight', () => ({
  hasAccountSessionOversight: async () => oversightEnabled,
}));

mock.module('../../../shared/space-access', () => ({
  ...realSpaceAccess,
  hiddenSpaceIds: async () => new Set(storeHiddenSpaces),
}));

mock.module('../../lib/my-kortix-person', () => ({
  ...realMyKortix,
  foreignDmSpaceIds: async () => new Set(storeForeignDms),
}));

mock.module('../../../connectors/share', () => ({
  ...realConnectorsShare,
  resolveShareSubject: async (userId: string) => ({ userId, groupIds: [] }),
  loadSessionGrants: async (sessionIds: string[]) => {
    const out = new Map<string, Array<{ principalType: 'member' | 'group'; principalId: string }>>();
    for (const sid of sessionIds) {
      const g = storeGrants.get(sid);
      if (g) out.set(sid, g);
    }
    return out;
  },
}));

mock.module('../../../shared/audit', () => ({
  ...realAudit,
  recordAuditEvent: async (event: Record<string, unknown>) => {
    auditEventsEmitted.push(event);
  },
}));

const { resolveInteractiveHumanUserId, resolveInteractiveCrossSessionContext } = await import('../../lib/interactive-cross-session');
const { loadVisibleSession } = await import('../../lib/session-visibility');
const { projectsApp } = await import('../../lib/app');
const { registerSessionLogRoutes } = await import('../../routes/session-log');

projectsApp.use('*', async (c, next) => {
  const testUser = c.req.header('x-test-user');
  if (testUser) c.set('userId', testUser);
  const testToken = c.req.header('x-test-token');
  if (testToken) {
    c.set('authType', 'pat');
    c.set('iamTokenId', testToken);
    activeTokenId = testToken;
  }
  const testSession = c.req.header('x-test-session');
  if (testSession) c.set('sessionId', testSession);
  const testAccount = c.req.header('x-test-account');
  if (testAccount) c.set('accountId', testAccount);
  await next();
});
registerSessionLogRoutes();

const { searchProjectSessions, SearchConcurrencySemaphore } = await import('../service');
const { Bm25RecencyScorer } = await import('../scorer');

function makeActor(userId: string, tokenId: string, sessionId: string, onBehalfOf: string | null): Actor {
  return {
    userId,
    accountId: TENANT_A,
    credential: {
      kind: 'agent_session',
      tokenId,
      projectId: PROJECT_A,
      sessionId,
      agentGrant: { agent: 'codex', permissions: 'all', connectors: 'all', env: 'all' },
      serviceAccountId: SA_CODEX,
      activated: true,
      agentPrincipal: true,
      onBehalfOfUserId: onBehalfOf,
    },
    ctx: {},
  };
}

function makeQuery(overrides: Partial<SessionSearchQueryParsed> = {}): SessionSearchQueryParsed {
  return {
    query: 'auth token',
    limit: 10,
    ...overrides,
  };
}

function makeCandidate(sessionId: string, harness = 'claude-code'): RawSearchCandidate {
  return {
    sessionId,
    messageId: `msg-${sessionId}`,
    threadId: `thread-${sessionId}`,
    seq: 1,
    harness,
    role: 'assistant',
    sessionTitle: `Session ${sessionId}`,
    createdAt: new Date('2026-11-29T10:00:00.000Z'),
    titleText: 'auth token fix',
    bodyText: 'Updated auth token validation in apps/api/src/middleware/auth.ts',
    filePaths: ['apps/api/src/middleware/auth.ts'],
    toolNames: ['edit_file'],
    ftsRank: 0.9,
  };
}

function makeSessionRow(sessionId: string, overrides: Record<string, unknown> = {}) {
  return {
    sessionId,
    accountId: TENANT_A,
    projectId: PROJECT_A,
    visibility: 'private',
    createdBy: USER_A,
    origin: 'user',
    initiatorType: 'member',
    spaceId: null,
    harness: 'claude-code',
    metadata: {},
    ...overrides,
  };
}

beforeEach(() => {
  storeSessions = [];
  storeTokens = new Map([
    [TOKEN_A, { sessionId: SESS_CODEX_A, onBehalfOfUserId: USER_A, status: 'active', revokedAt: null }],
    [TOKEN_ADMIN, { sessionId: SESS_CODEX_ADMIN, onBehalfOfUserId: ADMIN_USER, status: 'active', revokedAt: null }],
    [TOKEN_UNATTENDED, { sessionId: SESS_CODEX_UNATTENDED, onBehalfOfUserId: null, status: 'active', revokedAt: null }],
  ]);
  activeTokenId = TOKEN_A;
  activeCallerOrigin = 'user';
  storeHiddenSpaces = new Set();
  storeForeignDms = new Set();
  storeGrants = new Map();
  adminStandingEnabled = false;
  oversightEnabled = false;
  humanProjectAccessRevoked = false;
  projectSessionReadActors.length = 0;
  auditEventsEmitted.length = 0;
});

describe('5-condition interactive identity guard (ADR-4)', () => {
  test('enforces all 5 conditions strictly and fails closed on any violation', async () => {
    const base = {
      boundCredentialSessionId: SESS_CODEX_A,
      credentialKind: 'agent_session',
      loadedUserId: USER_A,
      tokenRow: { sessionId: SESS_CODEX_A, onBehalfOfUserId: USER_A, status: 'active', revokedAt: null },
      callerSession: { origin: 'user' },
    };
    expect(await resolveInteractiveHumanUserId(base)).toBe(USER_A);
    expect(await resolveInteractiveHumanUserId({ ...base, credentialKind: 'pat' })).toBe(USER_A);
    // 1. boundCredentialSessionId null
    expect(await resolveInteractiveHumanUserId({ ...base, boundCredentialSessionId: null })).toBeNull();
    // 2. invalid credentialKind
    expect(await resolveInteractiveHumanUserId({ ...base, credentialKind: 'jwt' })).toBeNull();
    expect(await resolveInteractiveHumanUserId({ ...base, credentialKind: 'service_account' })).toBeNull();
    // 3. tokenRow.sessionId mismatch
    expect(await resolveInteractiveHumanUserId({ ...base, tokenRow: { ...base.tokenRow, sessionId: 'other' } })).toBeNull();
    // 4. onBehalfOfUserId null or mismatch
    expect(await resolveInteractiveHumanUserId({ ...base, tokenRow: { ...base.tokenRow, onBehalfOfUserId: null } })).toBeNull();
    expect(await resolveInteractiveHumanUserId({ ...base, tokenRow: { ...base.tokenRow, onBehalfOfUserId: USER_B } })).toBeNull();
    // 5. callerSession.origin !== 'user'
    expect(await resolveInteractiveHumanUserId({ ...base, callerSession: { origin: 'backend' } })).toBeNull();
    expect(await resolveInteractiveHumanUserId({ ...base, callerSession: { origin: 'trigger' } })).toBeNull();
    expect(await resolveInteractiveHumanUserId({ ...base, callerSession: null })).toBeNull();
  });
});

describe('3-tier RBAC negative security matrix (R1–R9)', () => {
  function runSearch(input: {
    userId: string;
    tokenId: string;
    callerSessionId: string | null;
    callerOrigin?: string;
    onBehalfOf: string | null;
    accountId?: string;
    projectId?: string;
    candidates: RawSearchCandidate[];
    useRealInteractive?: boolean;
    resolveInteractiveOverride?: (arg: {
      loadedUserId: string;
      boundCredentialSessionId: string | null;
    }) => Promise<{ interactiveHumanUserId: string | null; humanProjectAccessRevoked?: boolean; canManageProject: false; accountSessionOversight: false }>;
  }) {
    activeTokenId = input.tokenId;
    activeCallerOrigin = input.callerOrigin ?? 'user';
    const accountId = input.accountId ?? TENANT_A;
    const projectId = input.projectId ?? PROJECT_A;
    const retriever: SessionRetriever = {
      id: 'pg-fts',
      searchCandidates: async () =>
        input.candidates.filter((c) => {
          const row = storeSessions.find((s) => s.sessionId === c.sessionId);
          return row && row.accountId === accountId && row.projectId === projectId;
        }),
    };

    const resolveInteractive = input.useRealInteractive
      ? resolveInteractiveCrossSessionContext
      : async (arg: {
          loadedUserId: string;
          boundCredentialSessionId: string | null;
        }) => {
          if (input.resolveInteractiveOverride) {
            return input.resolveInteractiveOverride(arg);
          }
          const tokenRow = storeTokens.get(input.tokenId) ?? null;
          const verified = await resolveInteractiveHumanUserId({
            boundCredentialSessionId: arg.boundCredentialSessionId,
            credentialKind: 'agent_session',
            loadedUserId: arg.loadedUserId,
            tokenRow,
            callerSession: { origin: input.callerOrigin ?? 'user' },
          });
          return {
            interactiveHumanUserId: verified,
            humanProjectAccessRevoked: false,
            canManageProject: false as const,
            accountSessionOversight: false as const,
          };
        };

    const actor: Actor =
      input.callerSessionId !== null
        ? makeActor(input.userId, input.tokenId, input.callerSessionId, input.onBehalfOf)
        : { userId: input.userId, accountId, credential: { kind: 'jwt' }, ctx: {} };

    return searchProjectSessions({
      loaded: {
        row: { accountId, projectId, metadata: {} } as any,
        userId: input.userId,
        actor,
      },
      callerSessionId: input.callerSessionId,
      boundCredentialSessionId: input.callerSessionId,
      query: makeQuery(),
      deps: {
        semaphore: new SearchConcurrencySemaphore(10),
        retriever,
        scorer: new Bm25RecencyScorer(),
        resolveInteractive: resolveInteractive as any,
      },
    });
  }

  test('R1: cross-tenant member A -> tenant B session returns 0 hits', async () => {
    const targetB = 'sess-r1-tenant-b';
    storeSessions = [
      makeSessionRow(targetB, { accountId: TENANT_B, projectId: PROJECT_B, visibility: 'project', createdBy: USER_A }),
    ];

    const res = await runSearch({
      userId: USER_A,
      tokenId: TOKEN_A,
      callerSessionId: SESS_CODEX_A,
      onBehalfOf: USER_A,
      accountId: TENANT_A,
      projectId: PROJECT_A,
      candidates: [makeCandidate(targetB)],
    });
    expect(res.hits).toHaveLength(0);
  });

  test('R2: unjoined private channel #secret -> 0 hits even for own session', async () => {
    const targetSecret = 'sess-r2-secret';
    storeHiddenSpaces.add(SPACE_SECRET);
    storeSessions = [
      makeSessionRow(targetSecret, { visibility: 'private', createdBy: USER_A, spaceId: SPACE_SECRET }),
    ];

    const res = await runSearch({
      userId: USER_A,
      tokenId: TOKEN_A,
      callerSessionId: SESS_CODEX_A,
      onBehalfOf: USER_A,
      candidates: [makeCandidate(targetSecret)],
    });
    expect(res.hits).toHaveLength(0);
  });

  test('R3: foreign 1:1 DM session (member B DM) -> 0 hits for member A', async () => {
    const targetDm = 'sess-r3-dm-b';
    storeForeignDms.add(SPACE_DM_B);
    storeSessions = [
      makeSessionRow(targetDm, { visibility: 'project', createdBy: USER_B, spaceId: SPACE_DM_B }),
    ];

    const res = await runSearch({
      userId: USER_A,
      tokenId: TOKEN_A,
      callerSessionId: SESS_CODEX_A,
      onBehalfOf: USER_A,
      candidates: [makeCandidate(targetDm)],
    });
    expect(res.hits).toHaveLength(0);
  });

  test('R4: non-admin member A Codex -> member B private session returns 0 hits', async () => {
    const targetBPrivate = 'sess-r4-b-private';
    storeSessions = [
      makeSessionRow(targetBPrivate, { visibility: 'private', createdBy: USER_B }),
    ];

    const res = await runSearch({
      userId: USER_A,
      tokenId: TOKEN_A,
      callerSessionId: SESS_CODEX_A,
      onBehalfOf: USER_A,
      candidates: [makeCandidate(targetBPrivate)],
    });
    expect(res.hits).toHaveLength(0);
  });

  test('R5: member A Codex -> member B visibility=project session hits across harnesses', async () => {
    const targetBShared = 'sess-r5-b-project';
    storeSessions = [
      makeSessionRow(targetBShared, { visibility: 'project', createdBy: USER_B, harness: 'claude-code' }),
    ];

    const res = await runSearch({
      userId: USER_A,
      tokenId: TOKEN_A,
      callerSessionId: SESS_CODEX_A,
      onBehalfOf: USER_A,
      candidates: [makeCandidate(targetBShared, 'claude-code')],
    });
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0]!.session_id).toBe(targetBShared);
    expect(res.hits[0]!.harness).toBe('claude-code');
    expect(auditEventsEmitted).toHaveLength(1);
    expect(auditEventsEmitted[0]?.metadata).toMatchObject({ via: 'project_shared_read' });
  });

  test('R6: member A interactive Codex (on_behalf_of=A, origin=user) -> member A private Claude Code session hits & emits audit', async () => {
    const targetAPrivate = 'sess-r6-a-private';
    storeSessions = [
      makeSessionRow(targetAPrivate, { visibility: 'private', createdBy: USER_A, harness: 'claude-code' }),
    ];

    const res = await runSearch({
      userId: USER_A,
      tokenId: TOKEN_A,
      callerSessionId: SESS_CODEX_A,
      onBehalfOf: USER_A,
      candidates: [makeCandidate(targetAPrivate, 'claude-code')],
    });
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0]!.session_id).toBe(targetAPrivate);
    expect(auditEventsEmitted).toHaveLength(1);
    expect(auditEventsEmitted[0]).toMatchObject({
      accountId: TENANT_A,
      projectId: PROJECT_A,
      sessionId: SESS_CODEX_A,
      actorUserId: USER_A,
      onBehalfOfUserId: USER_A,
      action: 'project.session_search_cross_session_read',
      resourceId: targetAPrivate,
      metadata: expect.objectContaining({ via: 'interactive_same_user_read' }),
    });
  });

  test('R7: Admin interactive Codex (on_behalf_of=Admin, oversight/manage stripped) -> member B private session returns 0 hits', async () => {
    adminStandingEnabled = true;
    oversightEnabled = true;
    const targetBPrivate = 'sess-r7-b-private';
    storeSessions = [
      makeSessionRow(targetBPrivate, { visibility: 'private', createdBy: USER_B }),
    ];

    const res = await runSearch({
      userId: ADMIN_USER,
      tokenId: TOKEN_ADMIN,
      callerSessionId: SESS_CODEX_ADMIN,
      onBehalfOf: ADMIN_USER,
      candidates: [makeCandidate(targetBPrivate)],
    });
    expect(res.hits).toHaveLength(0);
    expect(auditEventsEmitted).toHaveLength(0);
  });

  test('R8: unattended/trigger/multi-human session (on_behalf_of=NULL) -> member A private session returns 0 hits (Tier 3 fallback)', async () => {
    const targetAPrivate = 'sess-r8-a-private';
    const targetProjectShared = 'sess-r8-project-shared';
    const targetSpawnedChild = 'sess-r8-child';
    storeSessions = [
      makeSessionRow(targetAPrivate, { visibility: 'private', createdBy: USER_A }),
      makeSessionRow(targetProjectShared, { visibility: 'project', createdBy: USER_B }),
      makeSessionRow(targetSpawnedChild, {
        visibility: 'private',
        createdBy: USER_A,
        metadata: { spawned_by_session: SESS_CODEX_UNATTENDED },
      }),
    ];

    const res = await runSearch({
      userId: USER_A,
      tokenId: TOKEN_UNATTENDED,
      callerSessionId: SESS_CODEX_UNATTENDED,
      onBehalfOf: null,
      candidates: [
        makeCandidate(targetAPrivate),
        makeCandidate(targetProjectShared),
        makeCandidate(targetSpawnedChild),
      ],
    });
    const hitIds = res.hits.map((h) => h.session_id);
    expect(hitIds).not.toContain(targetAPrivate);
    expect(hitIds).toContain(targetProjectShared);
    expect(hitIds).toContain(targetSpawnedChild);
  });

  test('R9: tombstoned session or revoked private channel membership immediately returns 0 hits', async () => {
    const targetTombstoned = 'sess-r9-tombstoned';
    const targetRevoked = 'sess-r9-revoked';
    storeSessions = [
      makeSessionRow(targetTombstoned, {
        visibility: 'private',
        createdBy: USER_A,
        metadata: { deletedAt: '2026-11-29T12:00:00.000Z' },
      }),
      makeSessionRow(targetRevoked, {
        visibility: 'private',
        createdBy: USER_A,
        spaceId: SPACE_SECRET,
      }),
    ];

    // Before revocation (not in hiddenSpaces): only tombstoned is dropped.
    const before = await runSearch({
      userId: USER_A,
      tokenId: TOKEN_A,
      callerSessionId: SESS_CODEX_A,
      onBehalfOf: USER_A,
      candidates: [makeCandidate(targetTombstoned), makeCandidate(targetRevoked)],
    });
    expect(before.hits.map((h) => h.session_id)).toEqual([targetRevoked]);

    // After membership revocation (IAM_CACHE_BUST / space bust adds SPACE_SECRET to hiddenSpaces): 0 hits.
    storeHiddenSpaces.add(SPACE_SECRET);
    const after = await runSearch({
      userId: USER_A,
      tokenId: TOKEN_A,
      callerSessionId: SESS_CODEX_A,
      onBehalfOf: USER_A,
      candidates: [makeCandidate(targetTombstoned), makeCandidate(targetRevoked)],
    });
    expect(after.hits).toHaveLength(0);
  });

  test('R8 (GET .../log): session-bound PAT with on_behalf_of=NULL denies private & foreign DM, allows non-DM project-shared with audit', async () => {
    const SESS_BOUND_PAT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee09';
    const TOKEN_BOUND_PAT = 'ffffffff-ffff-4fff-8fff-ffffffffff09';
    const TARGET_PRIVATE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee10';
    const TARGET_FOREIGN_DM = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee11';
    const TARGET_PROJECT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee12';

    storeTokens.set(TOKEN_BOUND_PAT, {
      sessionId: SESS_BOUND_PAT,
      onBehalfOfUserId: null,
      status: 'active',
      revokedAt: null,
    });
    storeForeignDms.add(SPACE_DM_B);

    const reqLog = (targetId: string, tokenId = TOKEN_BOUND_PAT, sessionId = SESS_BOUND_PAT) =>
      projectsApp.request(`/${PROJECT_A}/sessions/${targetId}/log`, {
        headers: {
          'x-test-user': USER_A,
          'x-test-account': TENANT_A,
          'x-test-token': tokenId,
          'x-test-session': sessionId,
        },
      });

    // Private session owned by USER_A MUST be denied (404) when on_behalf_of=NULL
    storeSessions = [makeSessionRow(TARGET_PRIVATE, { visibility: 'private', createdBy: USER_A })];
    expect((await reqLog(TARGET_PRIVATE)).status).toBe(404);

    // Project-shared session inside foreign DM MUST be denied (404)
    storeSessions = [makeSessionRow(TARGET_FOREIGN_DM, { visibility: 'project', createdBy: USER_B, spaceId: SPACE_DM_B })];
    expect((await reqLog(TARGET_FOREIGN_DM)).status).toBe(404);

    // Non-DM project-shared session IS readable and emits project_shared_read audit
    storeSessions = [makeSessionRow(TARGET_PROJECT, { visibility: 'project', createdBy: USER_B })];
    const okProject = await reqLog(TARGET_PROJECT);
    expect(okProject.status).toBe(200);
    expect(auditEventsEmitted).toHaveLength(1);
    expect(auditEventsEmitted[0]).toMatchObject({
      action: 'project.session_log_cross_session_read',
      resourceId: TARGET_PROJECT,
      metadata: expect.objectContaining({ via: 'project_shared_read', callerSessionId: SESS_BOUND_PAT }),
    });
  });

  test('R9 (project member removal): removed member active agent_session token gets 0 hits on both project and private sessions', async () => {
    const targetProject = 'sess-r9-member-removed-project';
    const targetPrivate = 'sess-r9-member-removed-private';
    storeSessions = [
      makeSessionRow(targetProject, { visibility: 'project', createdBy: USER_B }),
      makeSessionRow(targetPrivate, { visibility: 'private', createdBy: USER_A }),
    ];

    // Before removal: member A sees both project-shared and own private session.
    const before = await runSearch({
      userId: USER_A,
      tokenId: TOKEN_A,
      callerSessionId: SESS_CODEX_A,
      onBehalfOf: USER_A,
      useRealInteractive: true,
      candidates: [makeCandidate(targetProject), makeCandidate(targetPrivate)],
    });
    expect(before.hits.map((h) => h.session_id).sort()).toEqual([targetPrivate, targetProject].sort());

    // Member A is removed from project P (org membership remains, IAM cache busted -> project.session.read denied).
    humanProjectAccessRevoked = true;
    const after = await runSearch({
      userId: USER_A,
      tokenId: TOKEN_A,
      callerSessionId: SESS_CODEX_A,
      onBehalfOf: USER_A,
      useRealInteractive: true,
      candidates: [makeCandidate(targetProject), makeCandidate(targetPrivate)],
    });
    expect(after.hits).toHaveLength(0);

    // Direct GET .../log also fails closed with 403 for removed member's active session token.
    const logRes = await projectsApp.request(`/${PROJECT_A}/sessions/${SESS_CODEX_A}/log`, {
      headers: {
        'x-test-user': USER_A,
        'x-test-account': TENANT_A,
        'x-test-token': TOKEN_A,
        'x-test-session': SESS_CODEX_A,
      },
    });
    expect(logRes.status).toBe(403);
    expect(projectSessionReadActors.length).toBeGreaterThanOrEqual(2);
    expect(
      projectSessionReadActors.every(
        (a) =>
          a.userId === USER_A &&
          a.accountId === TENANT_A &&
          a.credential.kind === 'jwt' &&
          a.ctx?.mfaAal === 'aal2',
      ),
    ).toBe(true);
  });

  test('P1 #3: unbound human oversight admin retains oversight/manage during search & message reads, unlike sandbox-bound admin (R7)', async () => {
    adminStandingEnabled = true;
    oversightEnabled = true;
    const targetBPrivate = 'sess-p1-3-b-private';
    storeSessions = [makeSessionRow(targetBPrivate, { visibility: 'private', createdBy: USER_B })];

    // Unbound human admin (boundCredentialSessionId === null) retains oversight.
    const unboundSearch = await runSearch({
      userId: ADMIN_USER,
      tokenId: TOKEN_ADMIN,
      callerSessionId: null,
      onBehalfOf: null,
      candidates: [makeCandidate(targetBPrivate)],
    });
    expect(unboundSearch.hits.map((h) => h.session_id)).toEqual([targetBPrivate]);

    // Even if interactiveSameUserRead: true is passed with boundCredentialSessionId === null,
    // resolveInteractiveOption hardens to active=false so oversight & manage standing remain intact.
    const visibleUnbound = await loadVisibleSession(
      {
        row: { accountId: TENANT_A, projectId: PROJECT_A, metadata: {} } as any,
        userId: ADMIN_USER,
        actor: { userId: ADMIN_USER, accountId: TENANT_A, credential: { kind: 'jwt' }, ctx: {} },
      },
      targetBPrivate,
      'supabase-login-session-id',
      null,
      { interactiveSameUserRead: true },
    );
    expect(visibleUnbound).not.toBeNull();
    expect(visibleUnbound!.canManageProject).toBe(true);

    // Sandbox-bound admin (boundCredentialSessionId !== null) still has oversight & manage stripped (R7).
    const boundSearch = await runSearch({
      userId: ADMIN_USER,
      tokenId: TOKEN_ADMIN,
      callerSessionId: SESS_CODEX_ADMIN,
      onBehalfOf: ADMIN_USER,
      candidates: [makeCandidate(targetBPrivate)],
    });
    expect(boundSearch.hits).toHaveLength(0);
  });
});
