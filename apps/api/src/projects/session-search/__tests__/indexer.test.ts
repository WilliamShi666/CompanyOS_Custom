import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { SESSION_LOG_SCHEMA, type SessionLogMessage } from '@kortix/api-contract/session-log';
import { getTableName, type Table } from 'drizzle-orm';

const SESSION_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01';
const PROJECT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';

let sessionRow: Record<string, unknown> | null = {
  sessionId: SESSION_ID,
  accountId: ACCOUNT_ID,
  projectId: PROJECT_ID,
  harness: 'claude-code',
  metadata: { custom_name: 'Cross-harness auth fix' },
};
let messageRows: Array<{ messageId: string; deletedAt: Date | null; record: SessionLogMessage }> = [];
const insertedJobs: Array<Record<string, unknown>> = [];
const upsertedEntries: Array<Record<string, unknown>> = [];
const deletedTables: string[] = [];
const publishedSessions: string[] = [];

function makeMessage(id: string, seq: number, overrides: Partial<SessionLogMessage> = {}): SessionLogMessage {
  return {
    schema: SESSION_LOG_SCHEMA,
    v: 1,
    message_id: id,
    thread_id: 'thread-1',
    seq,
    role: 'assistant',
    kind: 'turn',
    status: 'complete',
    in_context: true,
    model: { provider: 'anthropic', model: 'claude-sonnet-4' },
    usage: null,
    finish: 'stop',
    error: null,
    created_at: '2026-11-29T10:00:00.000Z',
    completed_at: '2026-11-29T10:00:01.000Z',
    producer: { harness: 'claude-code', harness_version: '1.0.0', adapter_version: '1.0.0' },
    blocks: [{ type: 'text', id: `b-${id}`, text: `Message ${id} with sk-secret1234567890` }],
    ...overrides,
  };
}

function makeSelectChain(): any {
  let tableName = '';
  const chain: any = {
    from(table: Table) {
      tableName = getTableName(table);
      return chain;
    },
    where() {
      return chain;
    },
    limit() {
      return chain;
    },
    then(resolve: (rows: unknown[]) => unknown) {
      if (tableName === 'project_sessions') return Promise.resolve(resolve(sessionRow ? [sessionRow] : []));
      if (tableName === 'session_log_messages') return Promise.resolve(resolve(messageRows));
      return Promise.resolve(resolve([]));
    },
  };
  return chain;
}

function makeInsertChain(): any {
  let tableName = '';
  let vals: Array<Record<string, unknown>> = [];
  const chain: any = {
    values(v: Record<string, unknown> | Array<Record<string, unknown>>) {
      vals = Array.isArray(v) ? v : [v];
      return chain;
    },
    onConflictDoNothing() {
      return chain;
    },
    onConflictDoUpdate() {
      return chain;
    },
    returning() {
      if (tableName === 'job_queue') {
        insertedJobs.push(...vals);
        return Promise.resolve(vals.map((_, idx) => ({ jobId: `job-${idx}` })));
      }
      return Promise.resolve(vals);
    },
    then(resolve: (rows: unknown[]) => unknown) {
      if (tableName === 'session_log_search_entries') {
        upsertedEntries.push(...vals);
      }
      return Promise.resolve(resolve(vals));
    },
  };
  return {
    into(table: Table) {
      tableName = getTableName(table);
      return chain;
    },
    setTable(name: string) {
      tableName = name;
      return chain;
    },
  };
}

const realDb = await import('../../../shared/db');
const realPgBroadcast = await import('../../../shared/pg-broadcast');

mock.module('../../../shared/db', () => ({
  ...realDb,
  db: {
    select: () => makeSelectChain(),
    insert: (table: Table) => makeInsertChain().into(table),
    delete: (table: Table) => ({
      where: async () => {
        deletedTables.push(getTableName(table));
      },
    }),
  },
  hasDatabase: true,
}));

mock.module('../../../shared/pg-broadcast', () => ({
  ...realPgBroadcast,
  publishSessionSearchIndex: (sessionId: string) => {
    publishedSessions.push(sessionId);
  },
}));

const {
  enqueueSessionSearchIndex,
  processSessionSearchIndexJob,
  SESSION_SEARCH_INDEX_QUEUE,
} = await import('../indexer-worker');
const { db } = await import('../../../shared/db');

beforeEach(() => {
  sessionRow = {
    sessionId: SESSION_ID,
    accountId: ACCOUNT_ID,
    projectId: PROJECT_ID,
    harness: 'claude-code',
    metadata: { custom_name: 'Cross-harness auth fix' },
  };
  messageRows = [];
  insertedJobs.length = 0;
  upsertedEntries.length = 0;
  deletedTables.length = 0;
  publishedSessions.length = 0;
});

describe('session-search async indexer worker', () => {
  test('enqueueSessionSearchIndex pushes session_search_index jobs and broadcasts pg-broadcast wake-up', async () => {
    const count = await enqueueSessionSearchIndex(db, [
      { sessionId: SESSION_ID, projectId: PROJECT_ID, accountId: ACCOUNT_ID, messageId: 'm1', rev: 10 },
      { sessionId: SESSION_ID, projectId: PROJECT_ID, accountId: ACCOUNT_ID, messageId: 'm2', rev: 11 },
    ]);
    expect(count).toBe(1);
    expect(insertedJobs).toHaveLength(1);
    expect(insertedJobs[0]!.queue).toBe(SESSION_SEARCH_INDEX_QUEUE);
    expect(insertedJobs[0]!.payload).toEqual({
      sessionId: SESSION_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
      messageIds: ['m1', 'm2'],
    });
    expect(publishedSessions).toEqual([SESSION_ID]);
  });

  test('processSessionSearchIndexJob upserts settled non-context messages and deletes tombstoned/streaming ones', async () => {
    messageRows = [
      { messageId: 'm1', deletedAt: null, record: makeMessage('m1', 1) },
      { messageId: 'm2', deletedAt: null, record: makeMessage('m2', 2, { status: 'streaming' }) },
      { messageId: 'm3', deletedAt: null, record: makeMessage('m3', 3, { kind: 'context' }) },
      { messageId: 'm4', deletedAt: new Date(), record: makeMessage('m4', 4) },
    ];

    const res = await processSessionSearchIndexJob({
      sessionId: SESSION_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
      messageIds: ['m1', 'm2', 'm3', 'm4', 'm5-missing'],
    });

    expect(res).toEqual({ upserted: 1, deleted: 4 });
    expect(upsertedEntries).toHaveLength(1);
    expect(upsertedEntries[0]!.messageId).toBe('m1');
    expect(upsertedEntries[0]!.bodyText).not.toContain('sk-secret1234567890');
    expect(upsertedEntries[0]!.bodyText).toContain('[REDACTED]');
    expect(deletedTables).toContain('session_log_search_entries');
  });

  test('processSessionSearchIndexJob purges entries when session is tombstoned', async () => {
    sessionRow = {
      sessionId: SESSION_ID,
      accountId: ACCOUNT_ID,
      projectId: PROJECT_ID,
      harness: 'claude-code',
      metadata: { deletedAt: '2026-11-29T12:00:00.000Z' },
    };

    const res = await processSessionSearchIndexJob({
      sessionId: SESSION_ID,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
      messageIds: ['m1'],
    });
    expect(res).toEqual({ upserted: 0, deleted: 1 });
    expect(upsertedEntries).toHaveLength(0);
    expect(deletedTables).toContain('session_log_search_entries');
  });
});
