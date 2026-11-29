/**
 * Asynchronous search projection indexer (ADR-5).
 *
 * Enqueues `session_search_index` jobs onto `kortix.job_queue` and wakes
 * replica workers via `pg-broadcast` (`SESSION_SEARCH_INDEX_CHANNEL`), keeping
 * GIN index updates completely off the `session-log-ingest` hot path.
 */
import { createHash } from 'node:crypto';
import type { SessionLogMessage } from '@kortix/api-contract/session-log';
import { projectSessions, sessionLogMessages } from '@kortix/db';
import { sessionLogSearchEntries } from '@kortix/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { enqueueJobs, registerJobHandler, type Job } from '../../shared/job-queue';
import { publishSessionSearchIndex } from '../../shared/pg-broadcast';
import { sessionIsTombstoned } from '../lib/session-visibility';
import { extractSearchEntry, isIndexableSearchMessage, type SearchEntryUpsert } from './extract';

export const SESSION_SEARCH_INDEX_QUEUE = 'session_search_index';

export interface SessionSearchIndexItem {
  sessionId: string;
  projectId: string;
  accountId: string;
  messageId: string;
  rev?: number;
}

export interface SessionSearchIndexJobPayload {
  sessionId: string;
  projectId: string;
  accountId: string;
  messageIds?: string[];
  messageId?: string;
}

function resolveSessionTitleFromMetadata(metadata: unknown): string {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return '';
  const meta = metadata as Record<string, unknown>;
  if (typeof meta.custom_name === 'string' && meta.custom_name.trim()) {
    return meta.custom_name.trim();
  }
  if (typeof meta.name === 'string' && meta.name.trim() && !meta.name.startsWith('New session - ')) {
    return meta.name.trim();
  }
  return '';
}

function batchJobKey(sessionId: string, items: readonly SessionSearchIndexItem[]): string {
  const fingerprint = items
    .map((item) => `${item.messageId}:${item.rev ?? 0}`)
    .sort()
    .join('\n');
  const digest = createHash('sha256').update(fingerprint).digest('hex').slice(0, 24);
  return `${sessionId}:${digest}`;
}

/**
 * Enqueues `session_search_index` jobs into `kortix.job_queue` and broadcasts a
 * Postgres LISTEN/NOTIFY wake-up so background indexers process settled
 * messages promptly without blocking log ingest.
 */
export async function enqueueSessionSearchIndex(
  executor: Pick<typeof db, 'insert'> | null | undefined,
  items: readonly SessionSearchIndexItem[],
): Promise<number> {
  if (items.length === 0) return 0;

  const grouped = new Map<string, SessionSearchIndexItem[]>();
  for (const item of items) {
    if (!item.sessionId || !item.projectId || !item.accountId || !item.messageId) continue;
    const key = `${item.accountId}|${item.projectId}|${item.sessionId}`;
    const list = grouped.get(key) ?? [];
    list.push(item);
    grouped.set(key, list);
  }
  if (grouped.size === 0) return 0;

  const jobs = [...grouped.values()].map((group) => {
    const first = group[0]!;
    const messageIds = [...new Set(group.map((g) => g.messageId))];
    return {
      key: batchJobKey(first.sessionId, group),
      payload: {
        sessionId: first.sessionId,
        projectId: first.projectId,
        accountId: first.accountId,
        messageIds,
      } satisfies SessionSearchIndexJobPayload as Record<string, unknown>,
    };
  });

  const inserted = await enqueueJobs(SESSION_SEARCH_INDEX_QUEUE, jobs, {
    executor: executor ?? db,
  });

  const notified = new Set<string>();
  for (const group of grouped.values()) {
    const sid = group[0]!.sessionId;
    if (!notified.has(sid)) {
      notified.add(sid);
      publishSessionSearchIndex(sid);
    }
  }
  return inserted;
}

function extractPayload(jobOrPayload: Job | SessionSearchIndexJobPayload): SessionSearchIndexJobPayload | null {
  const raw = 'payload' in jobOrPayload && jobOrPayload.payload && typeof jobOrPayload.payload === 'object'
    ? (jobOrPayload.payload as Record<string, unknown>)
    : (jobOrPayload as unknown as Record<string, unknown>);
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
  const projectId = typeof raw.projectId === 'string' ? raw.projectId : '';
  const accountId = typeof raw.accountId === 'string' ? raw.accountId : '';
  if (!sessionId || !projectId || !accountId) return null;
  const ids = Array.isArray(raw.messageIds)
    ? raw.messageIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  if (typeof raw.messageId === 'string' && raw.messageId.length > 0) {
    ids.push(raw.messageId);
  }
  return {
    sessionId,
    projectId,
    accountId,
    messageIds: [...new Set(ids)],
  };
}

/**
 * Job handler for `session_search_index`. Loads settled messages from
 * `kortix.session_log_messages`, runs `extractSearchEntry()`, and upserts
 * into `kortix.session_log_search_entries` (removing entries for deleted/tombstoned
 * messages or sessions).
 */
export async function processSessionSearchIndexJob(
  jobOrPayload: Job | SessionSearchIndexJobPayload,
): Promise<{ upserted: number; deleted: number }> {
  const payload = extractPayload(jobOrPayload);
  if (!payload || !payload.messageIds || payload.messageIds.length === 0) {
    return { upserted: 0, deleted: 0 };
  }
  const { sessionId, projectId, accountId, messageIds } = payload;

  const [session] = await db
    .select({
      sessionId: projectSessions.sessionId,
      accountId: projectSessions.accountId,
      projectId: projectSessions.projectId,
      harness: projectSessions.harness,
      metadata: projectSessions.metadata,
    })
    .from(projectSessions)
    .where(
      and(
        eq(projectSessions.sessionId, sessionId),
        eq(projectSessions.projectId, projectId),
        eq(projectSessions.accountId, accountId),
      ),
    )
    .limit(1);

  if (!session || sessionIsTombstoned(session)) {
    await db
      .delete(sessionLogSearchEntries)
      .where(eq(sessionLogSearchEntries.sessionId, sessionId));
    return { upserted: 0, deleted: messageIds.length };
  }

  const sessionTitle = resolveSessionTitleFromMetadata(session.metadata);
  const rows = await db
    .select({
      messageId: sessionLogMessages.messageId,
      deletedAt: sessionLogMessages.deletedAt,
      record: sessionLogMessages.record,
    })
    .from(sessionLogMessages)
    .where(
      and(
        eq(sessionLogMessages.sessionId, sessionId),
        inArray(sessionLogMessages.messageId, messageIds),
      ),
    );

  const byId = new Map(rows.map((r) => [r.messageId, r]));
  const upserts: SearchEntryUpsert[] = [];
  const deleteIds: string[] = [];

  for (const id of messageIds) {
    const row = byId.get(id);
    if (!row || row.deletedAt !== null) {
      deleteIds.push(id);
      continue;
    }
    const msg = row.record as unknown as SessionLogMessage;
    if (!isIndexableSearchMessage(msg)) {
      deleteIds.push(id);
      continue;
    }
    upserts.push(
      extractSearchEntry(sessionId, projectId, accountId, sessionTitle, msg, session.harness),
    );
  }

  if (deleteIds.length > 0) {
    await db
      .delete(sessionLogSearchEntries)
      .where(
        and(
          eq(sessionLogSearchEntries.sessionId, sessionId),
          inArray(sessionLogSearchEntries.messageId, deleteIds),
        ),
      );
  }

  if (upserts.length > 0) {
    await db
      .insert(sessionLogSearchEntries)
      .values(upserts)
      .onConflictDoUpdate({
        target: [sessionLogSearchEntries.sessionId, sessionLogSearchEntries.messageId],
        set: {
          threadId: sql`excluded.thread_id`,
          seq: sql`excluded.seq`,
          harness: sql`excluded.harness`,
          role: sql`excluded.role`,
          createdAt: sql`excluded.created_at`,
          titleText: sql`excluded.title_text`,
          bodyText: sql`excluded.body_text`,
          filePaths: sql`excluded.file_paths`,
          toolNames: sql`excluded.tool_names`,
          indexedAt: sql`now()`,
        },
      });
  }

  return { upserted: upserts.length, deleted: deleteIds.length };
}

registerJobHandler(
  SESSION_SEARCH_INDEX_QUEUE,
  async (job) => {
    await processSessionSearchIndexJob(job);
  },
  60_000,
);
