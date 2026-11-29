import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { ErrorEnvelopeSchema } from '@kortix/api-contract';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  SESSION_LOG_SCHEMA,
  type SessionLogMessage,
} from '@kortix/api-contract/session-log';
import {
  SessionMessageWindowResponseSchema,
  SessionSearchResponseSchema,
} from '@kortix/api-contract/session-search';
import {
  buildFilePathsFilterSql,
  MAX_CANDIDATE_WINDOW,
  type RawSearchCandidate,
  type SessionRetriever,
} from '../retriever';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_ID = '00000000-0000-4000-8000-00000000000a';
const CALLER_SESSION_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01';
const TARGET_SESSION_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02';
const DRIFT_SESSION_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee99';

function makeLogMessage(seq: number, messageId: string): SessionLogMessage {
  return {
    schema: SESSION_LOG_SCHEMA,
    v: 1,
    message_id: messageId,
    thread_id: 'thread-root',
    seq,
    role: seq % 2 === 1 ? 'user' : 'assistant',
    kind: 'turn',
    status: 'complete',
    in_context: true,
    model: { provider: 'anthropic', model: 'claude-sonnet-4' },
    usage: null,
    finish: 'stop',
    error: null,
    created_at: `2026-11-29T10:00:0${seq}.000Z`,
    completed_at: `2026-11-29T10:00:0${seq}.000Z`,
    producer: { harness: 'claude-code', harness_version: '1.0.0', adapter_version: '1.0.0' },
    blocks: [{ type: 'text', id: `b-${seq}`, text: `Message ${seq}` }],
  };
}

let routeSearchBehavior: 'ok' | 'busy' | 'timeout' = 'ok';
let windowVisible: boolean = true;
let windowTombstoned: boolean = false;
let interactiveResolvedUser: string | null = USER_ID;
let lastWindowArgs: { sessionId: string; messageId: string; before: number; after: number } | null = null;
let lastLoadVisibleOpts: Record<string, unknown> | undefined;

const realAccess = await import('../../lib/access');
const realInteractive = await import('../../lib/interactive-cross-session');
const realSessionLogRead = await import('../../session-log-read');
const realAudit = await import('../../../shared/audit');

mock.module('../../routes/lib/route-bindings', () => ({
  resolveSessionBinding: async (_c: unknown, projectId: string) => ({
    kind: 'ok',
    loaded: {
      userId: USER_ID,
      row: { projectId, accountId: ACCOUNT_ID, metadata: {} },
      actor: { userId: USER_ID, accountId: ACCOUNT_ID, credential: { kind: 'pat', tokenId: 't1', projectId }, ctx: {} },
    },
  }),
}));

mock.module('../../lib/access', () => ({
  ...realAccess,
  loadProjectForUser: async (_c: unknown, projectId: string) => ({
    userId: USER_ID,
    row: { projectId, accountId: ACCOUNT_ID, metadata: {} },
    actor: { userId: USER_ID, accountId: ACCOUNT_ID, credential: { kind: 'pat', tokenId: 't1', projectId }, ctx: {} },
  }),
  assertProjectCapability: async () => {},
  loadVisibleSession: async (_loaded: unknown, sessionId: string, _csid: unknown, _bound: unknown, opts: Record<string, unknown>) => {
    lastLoadVisibleOpts = opts;
    if (!windowVisible) return null;
    return {
      row: { sessionId, metadata: windowTombstoned ? { deletedAt: '2026-11-29T00:00:00Z' } : {} },
      isOwner: false,
      canManageProject: false,
      canManageLifecycle: false,
      canManageSharing: false,
      ownerIsMachine: false,
    };
  },
  sessionIsTombstoned: (row: { metadata?: { deletedAt?: string } }) => typeof row.metadata?.deletedAt === 'string',
}));

mock.module('../../lib/interactive-cross-session', () => ({
  ...realInteractive,
  resolveInteractiveCrossSessionContext: async () => ({
    interactiveHumanUserId: interactiveResolvedUser,
    canManageProject: false,
    accountSessionOversight: false,
  }),
}));

mock.module('../../session-log-read', () => ({
  ...realSessionLogRead,
  readSessionMessageWindow: async (input: { sessionId: string; messageId: string; before: number; after: number }) => {
    lastWindowArgs = input;
    return {
      session_id: input.sessionId,
      anchor_message_id: input.messageId,
      messages: [makeLogMessage(1, 'msg-1'), makeLogMessage(2, input.messageId), makeLogMessage(3, 'msg-3')],
      has_before: false,
      has_after: true,
    };
  },
}));

mock.module('../../../shared/audit', () => ({
  ...realAudit,
  recordAuditEvent: async () => {},
}));

const {
  computeSearchConcurrencyLimit,
  SearchBusyError,
  SearchConcurrencySemaphore,
  SearchTimeoutError,
  searchProjectSessions,
} = await import('../service');
const { Bm25RecencyScorer } = await import('../scorer');

// Route test mocks `searchProjectSessions` behavior dynamically by wrapping a thin test app.
const { projectsApp } = await import('../../lib/app');
projectsApp.use('*', async (c, next) => {
  c.set('userId', USER_ID);
  c.set('accountId', ACCOUNT_ID);
  const testBound = c.req.header('x-test-session');
  if (testBound) {
    c.set('authType', 'pat');
    c.set('sessionId', testBound);
  }
  await next();
});

const realService = await import('../service');
mock.module('../service', () => ({
  ...realService,
  searchProjectSessions: async (input: Parameters<typeof realService.searchProjectSessions>[0]) => {
    if (routeSearchBehavior === 'busy') throw new realService.SearchBusyError();
    if (routeSearchBehavior === 'timeout') throw new realService.SearchTimeoutError();
    return {
      hits: [
        {
          session_id: TARGET_SESSION_ID,
          message_id: 'msg-42',
          thread_id: 'thread-root',
          seq: 42,
          harness: 'claude-code',
          role: 'assistant',
          session_title: 'Auth refactor',
          created_at: '2026-11-29T10:00:00.000Z',
          snippet: 'Fixed auth token verification',
          file_paths: ['apps/api/src/middleware/auth.ts'],
          tool_names: ['edit_file'],
          score: 1.25,
        },
      ],
      next_cursor: null,
      total_candidates: 1,
      retriever: 'pg-fts',
    };
  },
}));

const { registerSessionSearchRoutes } = await import('../../routes/session-search');
registerSessionSearchRoutes();

beforeEach(() => {
  routeSearchBehavior = 'ok';
  windowVisible = true;
  windowTombstoned = false;
  interactiveResolvedUser = USER_ID;
  lastWindowArgs = null;
  lastLoadVisibleOpts = undefined;
});

describe('backpressure semaphore, timeout mapping, and Stage 2 anti-drift', () => {
  test('computeSearchConcurrencyLimit reserves >= 70% of pool for OLTP (pool=10 -> 3)', () => {
    expect(computeSearchConcurrencyLimit(10)).toBe(3);
    expect(computeSearchConcurrencyLimit(20)).toBe(6);
    expect(computeSearchConcurrencyLimit(4)).toBe(2);
    expect(computeSearchConcurrencyLimit(1)).toBe(2);
  });

  test('proportional semaphore limits concurrent queries to 3, rejects 4th with 503 search_busy, and releases on finish or error', async () => {
    const semaphore = new SearchConcurrencySemaphore(computeSearchConcurrencyLimit(10));
    expect(semaphore.max).toBe(3);

    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let releaseThird!: () => void;
    const gates = [
      new Promise<void>((r) => { releaseFirst = r; }),
      new Promise<void>((r) => { releaseSecond = r; }),
      new Promise<void>((r) => { releaseThird = r; }),
    ];

    let idx = 0;
    const blockingRetriever: SessionRetriever = {
      id: 'pg-fts',
      searchCandidates: async () => {
        const g = gates[idx++]!;
        await g;
        return [];
      },
    };

    const call = (r: SessionRetriever = blockingRetriever) =>
      searchProjectSessions({
        loaded: { row: { accountId: ACCOUNT_ID, projectId: PROJECT_ID, metadata: {} } as any, userId: USER_ID },
        callerSessionId: null,
        boundCredentialSessionId: null,
        query: { query: 'auth', limit: 10 },
        deps: {
          semaphore,
          retriever: r,
          scorer: new Bm25RecencyScorer(),
          resolveInteractive: async () => ({ interactiveHumanUserId: null, canManageProject: false, accountSessionOversight: false }),
          loadVisibleSessions: async () => new Map(),
        },
      });

    const p1 = call();
    const p2 = call();
    const p3 = call();
    expect(semaphore.active).toBe(3);

    // 4th concurrent query must fail immediately with SearchBusyError (503 search_busy).
    await expect(call()).rejects.toBeInstanceOf(SearchBusyError);
    try {
      await call();
    } catch (err) {
      expect(err).toBeInstanceOf(SearchBusyError);
      expect((err as InstanceType<typeof SearchBusyError>).status).toBe(503);
      expect((err as InstanceType<typeof SearchBusyError>).code).toBe('search_busy');
    }

    releaseFirst();
    await p1;
    expect(semaphore.active).toBe(2);

    // Slot freed: a failing query also releases its slot in `finally`.
    const failingRetriever: SessionRetriever = {
      id: 'pg-fts',
      searchCandidates: async () => {
        throw new Error('boom');
      },
    };
    await expect(call(failingRetriever)).rejects.toThrow('boom');
    expect(semaphore.active).toBe(2);

    releaseSecond();
    releaseThird();
    await Promise.all([p2, p3]);
    expect(semaphore.active).toBe(0);
  });

  test('PG 57014 statement_timeout maps cleanly to 503 SearchTimeoutError', async () => {
    const semaphore = new SearchConcurrencySemaphore(3);
    const timeoutRetriever: SessionRetriever = {
      id: 'pg-fts',
      searchCandidates: async () => {
        const pgErr = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
        throw new Error('drizzle wrapper', { cause: pgErr });
      },
    };

    let caught: unknown;
    try {
      await searchProjectSessions({
        loaded: { row: { accountId: ACCOUNT_ID, projectId: PROJECT_ID, metadata: {} } as any, userId: USER_ID },
        callerSessionId: null,
        boundCredentialSessionId: null,
        query: { query: 'slow wildcard', limit: 10 },
        deps: {
          semaphore,
          retriever: timeoutRetriever,
          resolveInteractive: async () => ({ interactiveHumanUserId: null, canManageProject: false, accountSessionOversight: false }),
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SearchTimeoutError);
    expect((caught as InstanceType<typeof SearchTimeoutError>).status).toBe(503);
    expect((caught as InstanceType<typeof SearchTimeoutError>).code).toBe('search_timeout');
    expect(semaphore.active).toBe(0);
  });

  test('Stage 2 anti-drift strips sessions rejected by loadVisibleSessionsForList even when Stage 1 returns them', async () => {
    const candidates: RawSearchCandidate[] = [
      {
        sessionId: TARGET_SESSION_ID,
        messageId: 'm1',
        threadId: 't1',
        seq: 1,
        harness: 'claude-code',
        role: 'assistant',
        sessionTitle: 'Visible session',
        createdAt: new Date('2026-11-29T10:00:00.000Z'),
        titleText: 'auth',
        bodyText: 'Visible auth change',
        filePaths: ['src/auth.ts'],
        toolNames: ['edit_file'],
        ftsRank: 0.7,
      },
      {
        sessionId: DRIFT_SESSION_ID,
        messageId: 'm2',
        threadId: 't2',
        seq: 1,
        harness: 'codex',
        role: 'assistant',
        sessionTitle: 'Unauthorized leaked candidate',
        createdAt: new Date('2026-11-29T11:00:00.000Z'),
        titleText: 'auth',
        bodyText: 'Secret auth change',
        filePaths: ['src/auth.ts'],
        toolNames: ['edit_file'],
        ftsRank: 0.99,
      },
    ];

    const res = await searchProjectSessions({
      loaded: { row: { accountId: ACCOUNT_ID, projectId: PROJECT_ID, metadata: {} } as any, userId: USER_ID },
      callerSessionId: CALLER_SESSION_ID,
      boundCredentialSessionId: CALLER_SESSION_ID,
      query: { query: 'auth', limit: 10 },
      deps: {
        semaphore: new SearchConcurrencySemaphore(3),
        retriever: { id: 'pg-fts', searchCandidates: async () => candidates },
        scorer: new Bm25RecencyScorer(),
        resolveInteractive: async () => ({ interactiveHumanUserId: USER_ID, canManageProject: false, accountSessionOversight: false }),
        loadVisibleSessions: async () =>
          new Map([
            [
              TARGET_SESSION_ID,
              {
                row: { sessionId: TARGET_SESSION_ID, metadata: {} } as any,
                subject: { userId: USER_ID, groupIds: [] },
                grants: [],
                isOwner: false,
                canManageProject: false,
                canManageLifecycle: false,
                canManageSharing: false,
                ownerIsMachine: false,
              },
            ],
          ]),
        emitAudit: async () => {},
      },
    });

    expect(res.total_candidates).toBe(1);
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0]!.session_id).toBe(TARGET_SESSION_ID);
  });

  test('P1 #6: multi-page pagination produces zero overlap and zero skipped hits with fixed candidate window', async () => {
    const fixedNow = Date.parse('2026-11-29T12:00:00.000Z');
    const candidates: RawSearchCandidate[] = [
      // Ranked #1 by Stage 1 ftsRank, but oldest and missing exact query phrase -> drops below newer matches in Stage 2
      {
        sessionId: TARGET_SESSION_ID,
        messageId: 'm-1',
        threadId: 't1',
        seq: 1,
        harness: 'claude-code',
        role: 'assistant',
        sessionTitle: 'Old match',
        createdAt: new Date('2026-10-01T00:00:00.000Z'),
        titleText: 'old',
        bodyText: 'token verification auth helper',
        filePaths: ['apps/api/src/old.ts'],
        toolNames: [],
        ftsRank: 0.95,
      },
      {
        sessionId: TARGET_SESSION_ID,
        messageId: 'm-2',
        threadId: 't1',
        seq: 2,
        harness: 'claude-code',
        role: 'assistant',
        sessionTitle: 'Recent match A',
        createdAt: new Date('2026-11-29T11:50:00.000Z'),
        titleText: 'auth token',
        bodyText: 'Recent auth token fix A',
        filePaths: ['apps/api/src/a.ts'],
        toolNames: [],
        ftsRank: 0.85,
      },
      {
        sessionId: TARGET_SESSION_ID,
        messageId: 'm-3',
        threadId: 't1',
        seq: 3,
        harness: 'codex',
        role: 'assistant',
        sessionTitle: 'Recent match B',
        createdAt: new Date('2026-11-29T11:55:00.000Z'),
        titleText: 'auth token',
        bodyText: 'Recent auth token fix B',
        filePaths: ['apps/api/src/b.ts'],
        toolNames: [],
        ftsRank: 0.80,
      },
      {
        sessionId: TARGET_SESSION_ID,
        messageId: 'm-4',
        threadId: 't1',
        seq: 4,
        harness: 'pi',
        role: 'assistant',
        sessionTitle: 'Recent match C',
        createdAt: new Date('2026-11-29T11:59:00.000Z'),
        titleText: 'auth token',
        bodyText: 'Recent auth token fix C',
        filePaths: ['apps/api/src/c.ts'],
        toolNames: [],
        ftsRank: 0.90,
      },
    ];

    // Retriever always returns up to MAX_CANDIDATE_WINDOW sorted by ftsRank (mirroring PostgresFtsRetriever).
    const sortedStage1 = [...candidates].sort((a, b) => b.ftsRank - a.ftsRank);
    const retriever: SessionRetriever = {
      id: 'pg-fts',
      searchCandidates: async () => sortedStage1.slice(0, MAX_CANDIDATE_WINDOW),
    };
    const visibleMap = new Map([
      [
        TARGET_SESSION_ID,
        {
          row: { sessionId: TARGET_SESSION_ID, visibility: 'project', metadata: {} } as any,
          subject: { userId: USER_ID, groupIds: [] },
          grants: [],
          isOwner: true,
          canManageProject: false,
          canManageLifecycle: true,
          canManageSharing: true,
          ownerIsMachine: false,
        },
      ],
    ]);

    const runPage = (limit: number, cursor?: string) =>
      searchProjectSessions({
        loaded: { row: { accountId: ACCOUNT_ID, projectId: PROJECT_ID, metadata: {} } as any, userId: USER_ID },
        callerSessionId: null,
        boundCredentialSessionId: null,
        query: { query: 'auth token', limit, ...(cursor ? { cursor } : {}) },
        deps: {
          semaphore: new SearchConcurrencySemaphore(5),
          retriever,
          scorer: new Bm25RecencyScorer(() => fixedNow),
          resolveInteractive: async () => ({ interactiveHumanUserId: null, canManageProject: false, accountSessionOversight: false }),
          loadVisibleSessions: async () => visibleMap,
        },
      });

    const full = await runPage(10);
    const page1 = await runPage(2);
    expect(page1.next_cursor).toBeString();
    const page2 = await runPage(2, page1.next_cursor!);
    expect(page2.next_cursor).toBeNull();

    const p1Ids = page1.hits.map((h) => h.message_id);
    const p2Ids = page2.hits.map((h) => h.message_id);
    expect(p1Ids).toHaveLength(2);
    expect(p2Ids).toHaveLength(2);
    // Zero overlap between page 1 and page 2
    expect(p1Ids.filter((id) => p2Ids.includes(id))).toEqual([]);
    // Zero skipped items: combined pages match full ranking identically
    expect([...p1Ids, ...p2Ids]).toEqual(full.hits.map((h) => h.message_id));
  });

  test('P1 #6: buildFilePathsFilterSql generates case-insensitive exact + suffix LIKE with escaped metacharacters', () => {
    const dialect = new PgDialect();
    const sqlExpr = buildFilePathsFilterSql(['auth.ts', './src/my_file%1.ts']);
    expect(sqlExpr).not.toBeNull();
    const compiled = dialect.sqlToQuery(sqlExpr!);
    expect(compiled.sql).toContain('EXISTS (SELECT 1 FROM unnest(');
    expect(compiled.sql).toContain('lower(fp) = $1 OR lower(fp) LIKE $2 ESCAPE');
    expect(compiled.params).toEqual([
      'auth.ts',
      '%/auth.ts',
      'src/my_file%1.ts',
      '%/src/my\\_file\\%1.ts',
    ]);
  });
});

describe('HTTP routes: POST .../sessions/search & GET .../messages/:messageId', () => {
  test('POST /{workspaceId}/sessions/search returns 200 and validates SessionSearchResponseSchema', async () => {
    const res = await projectsApp.request(`/${PROJECT_ID}/sessions/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-session': CALLER_SESSION_ID },
      body: JSON.stringify({ query: 'auth token', harnesses: ['claude-code'], limit: 10 }),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    const parsed = SessionSearchResponseSchema.safeParse(json);
    expect(parsed.success).toBe(true);
  });

  test('POST /{workspaceId}/sessions/search maps SearchBusyError and SearchTimeoutError to 503', async () => {
    routeSearchBehavior = 'busy';
    const busyRes = await projectsApp.request(`/${PROJECT_ID}/sessions/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'auth' }),
    });
    expect(busyRes.status).toBe(503);
    expect(busyRes.headers.get('retry-after')).toBe('2');
    const busyJson = (await busyRes.json()) as Record<string, unknown>;
    expect(typeof busyJson.error).toBe('string');
    expect(typeof busyJson.message).toBe('string');
    expect(busyJson.code).toBe('search_busy');
    expect(ErrorEnvelopeSchema.parse(busyJson)).toBeTruthy();

    routeSearchBehavior = 'timeout';
    const timeoutRes = await projectsApp.request(`/${PROJECT_ID}/sessions/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'auth' }),
    });
    expect(timeoutRes.status).toBe(503);
    const timeoutJson = (await timeoutRes.json()) as Record<string, unknown>;
    expect(typeof timeoutJson.error).toBe('string');
    expect(typeof timeoutJson.message).toBe('string');
    expect(timeoutJson.code).toBe('search_timeout');
    expect(ErrorEnvelopeSchema.parse(timeoutJson)).toBeTruthy();
  });

  test('POST /{workspaceId}/sessions/search rejects invalid query body with 400', async () => {
    const res = await projectsApp.request(`/${PROJECT_ID}/sessions/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '   ' }),
    });
    expect(res.status).toBe(400);
  });

  test('GET /{workspaceId}/sessions/{sessionId}/messages/{messageId} enforces defaults, clamping (0..25), visibility, and interactiveSameUserRead', async () => {
    const resDefault = await projectsApp.request(
      `/${PROJECT_ID}/sessions/${TARGET_SESSION_ID}/messages/msg-2`,
      { headers: { 'x-test-session': CALLER_SESSION_ID } },
    );
    expect(resDefault.status).toBe(200);
    expect(lastWindowArgs).toEqual({ sessionId: TARGET_SESSION_ID, messageId: 'msg-2', before: 5, after: 5 });
    expect(lastLoadVisibleOpts?.interactiveSameUserRead).toEqual({ userId: USER_ID });
    expect(SessionMessageWindowResponseSchema.safeParse(await resDefault.json()).success).toBe(true);

    const resClamped = await projectsApp.request(
      `/${PROJECT_ID}/sessions/${TARGET_SESSION_ID}/messages/msg-2?before=100&after=-3`,
    );
    expect(resClamped.status).toBe(200);
    expect(lastWindowArgs).toEqual({ sessionId: TARGET_SESSION_ID, messageId: 'msg-2', before: 25, after: 0 });
    expect(lastLoadVisibleOpts?.interactiveSameUserRead).toBeUndefined();

    const resBad = await projectsApp.request(
      `/${PROJECT_ID}/sessions/${TARGET_SESSION_ID}/messages/msg-2?before=abc`,
    );
    expect(resBad.status).toBe(400);

    windowVisible = false;
    const resHidden = await projectsApp.request(
      `/${PROJECT_ID}/sessions/${TARGET_SESSION_ID}/messages/msg-2`,
    );
    expect(resHidden.status).toBe(404);

    windowVisible = true;
    windowTombstoned = true;
    const resTombstoned = await projectsApp.request(
      `/${PROJECT_ID}/sessions/${TARGET_SESSION_ID}/messages/msg-2`,
    );
    expect(resTombstoned.status).toBe(404);
  });
});
