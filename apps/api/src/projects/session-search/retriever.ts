/**
 * Session search retriever seam + PostgreSQL FTS implementation (ADR-5).
 *
 * `PostgresFtsRetriever` executes inside a read-only transaction with
 * `SET LOCAL statement_timeout = '3000ms'`, pushes down `(account_id, project_id)`
 * and non-tombstoned predicates, and returns `limit * 4` raw candidates for
 * authoritative Stage 2 RBAC verification.
 */
import type { SessionSearchQueryParsed } from '@kortix/api-contract/session-search';
import { projectSessions } from '@kortix/db';
import { sessionLogSearchEntries } from '@kortix/db/schema';
import { and, desc, eq, gte, inArray, lte, ne, sql, type SQL } from 'drizzle-orm';
import { db } from '../../shared/db';
import { normalizeSearchFilePath } from './extract';

export interface SearchRbacScope {
  accountId: string;
  projectId: string;
  viewerUserId?: string;
}

export interface RawSearchCandidate {
  sessionId: string;
  messageId: string;
  threadId: string;
  seq: number;
  harness: string;
  role: 'user' | 'assistant' | 'system';
  sessionTitle: string | null;
  createdAt: Date;
  titleText: string;
  bodyText: string;
  filePaths: string[];
  toolNames: string[];
  ftsRank: number;
}

export interface SessionRetriever {
  readonly id: string;
  searchCandidates(scope: SearchRbacScope, query: SessionSearchQueryParsed): Promise<RawSearchCandidate[]>;
}

const STATEMENT_TIMEOUT_MS = 3_000;
export const MAX_CANDIDATE_WINDOW = 400;

export function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function buildFilePathsFilterSql(rawPaths: readonly string[]): SQL | null {
  const normalizedPaths = rawPaths
    .map((p) => (normalizeSearchFilePath(p) ?? p.trim()).replace(/^\/+/, '').toLowerCase())
    .filter(Boolean);
  if (normalizedPaths.length === 0) return null;

  const clauses = normalizedPaths.map((p) => {
    const suffixPattern = `%/${escapeSqlLikePattern(p)}`;
    return sql`(lower(fp) = ${p} OR lower(fp) LIKE ${suffixPattern} ESCAPE '\\')`;
  });

  return sql`EXISTS (SELECT 1 FROM unnest(${sessionLogSearchEntries.filePaths}) AS fp WHERE ${sql.join(clauses, sql` OR `)})`;
}

export function decodeSearchCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as { offset?: unknown };
    if (typeof parsed.offset === 'number' && Number.isInteger(parsed.offset) && parsed.offset >= 0 && parsed.offset <= MAX_CANDIDATE_WINDOW) {
      return parsed.offset;
    }
  } catch {
    // Ignore malformed cursor and treat as start of results.
  }
  return 0;
}

export function encodeSearchCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

/**
 * Normalizes a user search string to align with the generated `simple`
 * tsvector (`regexp_replace(..., '[^[:alnum:]]+', ' ', 'g')`) while
 * preserving quoted phrases and `OR` operators for `websearch_to_tsquery`.
 */
export function normalizeFtsQueryText(raw: string): string {
  return raw
    .replace(/[^\p{L}\p{N}\s"]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveSessionTitle(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const meta = metadata as Record<string, unknown>;
  if (typeof meta.custom_name === 'string' && meta.custom_name.trim()) {
    return meta.custom_name.trim();
  }
  if (typeof meta.name === 'string' && meta.name.trim() && !meta.name.startsWith('New session - ')) {
    return meta.name.trim();
  }
  return null;
}

export class PostgresFtsRetriever implements SessionRetriever {
  readonly id = 'pg-fts';

  async searchCandidates(scope: SearchRbacScope, query: SessionSearchQueryParsed): Promise<RawSearchCandidate[]> {
    const ftsInput = normalizeFtsQueryText(query.query);
    if (!ftsInput) return [];

    // Fixed candidate window across all pages so Stage 2 Bm25RecencyScorer
    // produces a deterministic total ordering without cross-page rank shifts.
    const candidateLimit = MAX_CANDIDATE_WINDOW;

    return db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`));

      const tsQuery = sql`CASE
        WHEN numnode(websearch_to_tsquery('simple'::regconfig, ${ftsInput})) > 0
          THEN websearch_to_tsquery('simple'::regconfig, ${ftsInput})
        ELSE plainto_tsquery('simple'::regconfig, ${ftsInput})
      END`;

      const filters: SQL[] = [
        eq(sessionLogSearchEntries.accountId, scope.accountId),
        eq(sessionLogSearchEntries.projectId, scope.projectId),
        eq(projectSessions.accountId, scope.accountId),
        eq(projectSessions.projectId, scope.projectId),
        sql`(${projectSessions.metadata} ? 'deletedAt') IS NOT TRUE`,
        sql`${sessionLogSearchEntries.search} @@ (${tsQuery})`,
      ];

      if (query.harnesses && query.harnesses.length > 0) {
        filters.push(inArray(sessionLogSearchEntries.harness, query.harnesses));
      }
      if (query.session_ids && query.session_ids.length > 0) {
        filters.push(inArray(sessionLogSearchEntries.sessionId, query.session_ids));
      }
      if (query.exclude_session_id) {
        filters.push(ne(sessionLogSearchEntries.sessionId, query.exclude_session_id));
      }
      if (query.file_paths && query.file_paths.length > 0) {
        const filePathsSql = buildFilePathsFilterSql(query.file_paths);
        if (filePathsSql) {
          filters.push(filePathsSql);
        }
      }
      if (query.roles && query.roles.length > 0) {
        filters.push(inArray(sessionLogSearchEntries.role, query.roles));
      }
      if (query.from) {
        const fromDate = new Date(query.from);
        if (!Number.isNaN(fromDate.getTime())) {
          filters.push(gte(sessionLogSearchEntries.createdAt, fromDate));
        }
      }
      if (query.to) {
        const toDate = new Date(query.to);
        if (!Number.isNaN(toDate.getTime())) {
          filters.push(lte(sessionLogSearchEntries.createdAt, toDate));
        }
      }

      const rankExpr = sql<number>`ts_rank_cd(${sessionLogSearchEntries.search}, (${tsQuery}))::float8`;

      const rows = await tx
        .select({
          sessionId: sessionLogSearchEntries.sessionId,
          messageId: sessionLogSearchEntries.messageId,
          threadId: sessionLogSearchEntries.threadId,
          seq: sessionLogSearchEntries.seq,
          harness: sessionLogSearchEntries.harness,
          role: sessionLogSearchEntries.role,
          createdAt: sessionLogSearchEntries.createdAt,
          titleText: sessionLogSearchEntries.titleText,
          bodyText: sessionLogSearchEntries.bodyText,
          filePaths: sessionLogSearchEntries.filePaths,
          toolNames: sessionLogSearchEntries.toolNames,
          metadata: projectSessions.metadata,
          ftsRank: rankExpr,
        })
        .from(sessionLogSearchEntries)
        .innerJoin(
          projectSessions,
          eq(projectSessions.sessionId, sessionLogSearchEntries.sessionId),
        )
        .where(and(...filters))
        .orderBy(
          desc(rankExpr),
          desc(sessionLogSearchEntries.createdAt),
          desc(sessionLogSearchEntries.seq),
        )
        .limit(candidateLimit);

      return rows.map((row) => ({
        sessionId: row.sessionId,
        messageId: row.messageId,
        threadId: row.threadId,
        seq: row.seq,
        harness: row.harness,
        role: row.role as RawSearchCandidate['role'],
        sessionTitle: resolveSessionTitle(row.metadata),
        createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
        titleText: row.titleText,
        bodyText: row.bodyText,
        filePaths: row.filePaths ?? [],
        toolNames: row.toolNames ?? [],
        ftsRank: Number.isFinite(row.ftsRank) ? Number(row.ftsRank) : 0,
      }));
    }, { accessMode: 'read only' });
  }
}
