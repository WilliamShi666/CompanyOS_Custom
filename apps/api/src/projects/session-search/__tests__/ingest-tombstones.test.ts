import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { SESSION_LOG_SCHEMA, type SessionLogMessage } from '@kortix/api-contract/session-log';
import { getTableName, type Table } from 'drizzle-orm';

const SESSION_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01';
const PROJECT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';

const enqueuedItems: Array<{ sessionId: string; projectId: string; accountId: string; messageId: string; rev?: number }> = [];
let droppedProvisionalIds: Array<{ message_id: string; thread_id: string; seq: number }> = [];
let hiddenPiMessageIds: Array<{ messageId: string }> = [];

function makePutMessage(id: string, seq: number): SessionLogMessage {
  return {
    schema: SESSION_LOG_SCHEMA,
    v: 1,
    message_id: id,
    thread_id: 'thread-root',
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
    producer: { harness: 'pi', harness_version: '1.0.0', adapter_version: '1.0.0' },
    blocks: [{ type: 'text', id: `b-${id}`, text: `Reply ${id}` }],
  };
}

function makeTxChain(tableName: string): any {
  let returningResult: unknown[] = [];
  const chain: any = {
    set() {
      return chain;
    },
    where() {
      if (tableName === 'session_log_messages') {
        returningResult = hiddenPiMessageIds;
      }
      return chain;
    },
    values() {
      return chain;
    },
    onConflictDoNothing() {
      return chain;
    },
    onConflictDoUpdate() {
      return chain;
    },
    limit() {
      return chain;
    },
    returning() {
      return Promise.resolve(returningResult);
    },
    then(resolve: (rows: unknown[]) => unknown) {
      if (tableName === 'session_logs') return Promise.resolve(resolve([{ generation: 0, journalSeenAt: new Date() }]));
      if (tableName === 'session_log_messages') return Promise.resolve(resolve([]));
      return Promise.resolve(resolve([]));
    },
  };
  return chain;
}

const realDb = await import('../../../shared/db');
const realIndexer = await import('../indexer-worker');

mock.module('../../../shared/db', () => ({
  ...realDb,
  db: {
    select: () => ({
      from: (table: Table) => ({
        where: () => ({
          limit: async () => {
            const name = getTableName(table);
            if (name === 'project_sessions') return [{ sessionId: SESSION_ID }];
            return [];
          },
        }),
      }),
    }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      let executeCall = 0;
      const tx = {
        execute: async () => {
          executeCall += 1;
          // 1st execute = advisory lock; 2nd execute = dropProvisionalRows RETURNING
          if (executeCall === 1) return [{ locked: true }];
          return droppedProvisionalIds;
        },
        select: () => ({
          from: (table: Table) => makeTxChain(getTableName(table)),
        }),
        insert: (table: Table) => makeTxChain(getTableName(table)),
        update: (table: Table) => makeTxChain(getTableName(table)),
      };
      return fn(tx);
    },
  },
  hasDatabase: true,
}));

mock.module('../indexer-worker', () => ({
  ...realIndexer,
  enqueueSessionSearchIndex: async (_executor: unknown, items: typeof enqueuedItems) => {
    enqueuedItems.push(...items);
    return items.length;
  },
}));

const { ingestSessionLogJournal } = await import('../../session-log-ingest');

beforeEach(() => {
  enqueuedItems.length = 0;
  droppedProvisionalIds = [];
  hiddenPiMessageIds = [];
});

describe('P2 #8: session-log-ingest enqueues tombstones for provisional & converted pi rows', () => {
  test('appends deleted message_ids from hideConvertedPiThreads and dropProvisionalRows to searchItems', async () => {
    hiddenPiMessageIds = [{ messageId: 'capture-pi-1' }, { messageId: 'capture-pi-2' }];
    droppedProvisionalIds = [
      { message_id: 'provisional-1', thread_id: 'thread-root', seq: 1 },
      { message_id: 'capture-pi-1', thread_id: 'thread-root', seq: 2 }, // duplicate should be deduped
    ];

    const outcome = await ingestSessionLogJournal(
      { sessionId: SESSION_ID, projectId: PROJECT_ID, accountId: ACCOUNT_ID },
      {
        generation: 0,
        puts: [{ rev: 100_000, message: makePutMessage('pi:native-1', 1) }],
        tombstones: [],
        threads: [
          {
            schema: SESSION_LOG_SCHEMA,
            v: 1,
            thread_id: 'thread-root',
            parent_thread_id: null,
            spawned_by: null,
            agent: null,
            title: null,
            created_at: '2026-11-29T10:00:00.000Z',
          },
        ],
      },
    );

    expect(outcome.status).toBe(200);
    const indexedIds = enqueuedItems.map((i) => i.messageId);
    expect(indexedIds).toContain('pi:native-1');
    expect(indexedIds).toContain('capture-pi-1');
    expect(indexedIds).toContain('capture-pi-2');
    expect(indexedIds).toContain('provisional-1');
    expect(indexedIds.filter((id) => id === 'capture-pi-1')).toHaveLength(1);
  });
});
