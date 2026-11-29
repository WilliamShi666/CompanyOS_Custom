/**
 * Cross-harness session search orchestrator (ADR-4 + ADR-5).
 *
 * Enforces:
 * - Guard 1: Proportional DB pool concurrency semaphore (`max(2, floor(poolMax * 0.3))`)
 *            with immediate `503 search_busy` rejection when full.
 * - Guard 2: Fresh 5-condition interactive identity verification (`resolveInteractiveCrossSessionContext`).
 * - Stage 1: `SessionRetriever.searchCandidates` (`limit * 4` raw candidates, `3000ms` timeout).
 *            Maps PG `57014` (`query_canceled`) to `503 search_timeout`.
 * - Stage 2: Authoritative batch RBAC re-verification via `loadVisibleSessionsForList`
 *            to eliminate SQL predicate drift, followed by scoring, pagination, and
 *            Tier 2 cross-session audit logging.
 */
import type { SessionSearchQueryParsed, SessionSearchResponse } from '@kortix/api-contract/session-search';
import { DEFAULT_DB_POOL_MAX } from '@kortix/db/connection-defaults';
import type { Actor } from '../../iam/actor';
import { logger } from '../../lib/logger';
import { recordAuditEvent } from '../../shared/audit';
import { errorChain } from '../../shared/error-cause';
import { resolveInteractiveCrossSessionContext } from '../lib/interactive-cross-session';
import type { ProjectRow } from '../lib/serializers';
import { loadVisibleSessionsForList, sessionIsTombstoned } from '../lib/session-visibility';
import { decodeSearchCursor, encodeSearchCursor, PostgresFtsRetriever, type SessionRetriever } from './retriever';
import { Bm25RecencyScorer, type SearchScorer } from './scorer';

export class SearchBusyError extends Error {
  readonly status = 503 as const;
  readonly code = 'search_busy' as const;

  constructor(message = 'Session search capacity is currently saturated. Retry shortly.') {
    super(message);
    this.name = 'SearchBusyError';
  }
}

export class SearchTimeoutError extends Error {
  readonly status = 503 as const;
  readonly code = 'search_timeout' as const;

  constructor(message = 'Session search timed out after 3000ms.') {
    super(message);
    this.name = 'SearchTimeoutError';
  }
}

export function configuredDbPoolMax(): number {
  const raw = Number(process.env.DB_POOL_MAX);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_DB_POOL_MAX;
}

/**
 * Reserves >= 70% of the DB pool for core OLTP traffic (turn-stream, auth,
 * notifications). At `poolMax = 10`, search is capped at 3 concurrent queries.
 */
export function computeSearchConcurrencyLimit(poolMax: number = configuredDbPoolMax()): number {
  const safePool = Number.isFinite(poolMax) && poolMax > 0 ? Math.floor(poolMax) : DEFAULT_DB_POOL_MAX;
  return Math.max(2, Math.floor(safePool * 0.3));
}

export class SearchConcurrencySemaphore {
  private inFlight = 0;
  readonly max: number;

  constructor(max: number = computeSearchConcurrencyLimit()) {
    this.max = Math.max(1, Math.floor(max));
  }

  get active(): number {
    return this.inFlight;
  }

  tryAcquire(): boolean {
    if (this.inFlight >= this.max) return false;
    this.inFlight += 1;
    return true;
  }

  release(): void {
    if (this.inFlight > 0) this.inFlight -= 1;
  }
}

const defaultSemaphore = new SearchConcurrencySemaphore();
const defaultRetriever = new PostgresFtsRetriever();
const defaultScorer = new Bm25RecencyScorer();

/** Detects PostgreSQL SQLSTATE `57014` (`query_canceled` / statement_timeout). */
export function isPgStatementTimeoutError(error: unknown): boolean {
  for (const node of errorChain(error, 6)) {
    if (node.code === '57014') return true;
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return msg.includes('statement timeout') || msg.includes('canceling statement');
}

export interface SearchProjectSessionsInput {
  loaded: {
    row: ProjectRow;
    userId: string;
    actor?: Actor | null;
  };
  callerSessionId: string | null;
  boundCredentialSessionId: string | null;
  query: SessionSearchQueryParsed;
  /** Optional DI seams for isolated tests. */
  deps?: {
    semaphore?: SearchConcurrencySemaphore;
    retriever?: SessionRetriever;
    scorer?: SearchScorer;
    resolveInteractive?: typeof resolveInteractiveCrossSessionContext;
    loadVisibleSessions?: typeof loadVisibleSessionsForList;
    emitAudit?: typeof recordAuditEvent;
  };
}

export async function searchProjectSessions(
  input: SearchProjectSessionsInput,
): Promise<SessionSearchResponse> {
  const semaphore = input.deps?.semaphore ?? defaultSemaphore;
  if (!semaphore.tryAcquire()) {
    throw new SearchBusyError();
  }

  try {
    const retriever = input.deps?.retriever ?? defaultRetriever;
    const scorer = input.deps?.scorer ?? defaultScorer;
    const resolveInteractive = input.deps?.resolveInteractive ?? resolveInteractiveCrossSessionContext;
    const loadVisibleSessions = input.deps?.loadVisibleSessions ?? loadVisibleSessionsForList;
    const emitAudit = input.deps?.emitAudit ?? recordAuditEvent;

    // Guard 2: fresh DB-backed 5-condition interactive identity verification.
    const interactive = await resolveInteractive({
      actor: input.loaded.actor,
      loadedUserId: input.loaded.userId,
      projectId: input.loaded.row.projectId,
      accountId: input.loaded.row.accountId,
      boundCredentialSessionId: input.boundCredentialSessionId,
    });
    if (interactive.humanProjectAccessRevoked) {
      return {
        hits: [],
        next_cursor: null,
        total_candidates: 0,
        retriever: retriever.id,
      };
    }

    // Stage 1: coarse FTS candidate retrieval under statement_timeout.
    let rawCandidates;
    try {
      rawCandidates = await retriever.searchCandidates(
        {
          accountId: input.loaded.row.accountId,
          projectId: input.loaded.row.projectId,
          viewerUserId: interactive.interactiveHumanUserId ?? input.loaded.userId,
        },
        input.query,
      );
    } catch (error) {
      if (isPgStatementTimeoutError(error)) {
        throw new SearchTimeoutError();
      }
      throw error;
    }

    if (rawCandidates.length === 0) {
      return {
        hits: [],
        next_cursor: null,
        total_candidates: 0,
        retriever: retriever.id,
      };
    }

    // Stage 2: authoritative batch RBAC verification via `loadVisibleSessionsForList`.
    const candidateSessionIds = [...new Set(rawCandidates.map((c) => c.sessionId))];
    const visibleSessions = await loadVisibleSessions(
      input.loaded,
      candidateSessionIds,
      input.callerSessionId,
      input.boundCredentialSessionId,
      input.boundCredentialSessionId !== null
        ? {
            interactiveSameUserRead: interactive.interactiveHumanUserId
              ? { userId: interactive.interactiveHumanUserId }
              : true,
          }
        : {},
    );

    const surviving = rawCandidates.filter((candidate) => {
      const access = visibleSessions.get(candidate.sessionId);
      return Boolean(access) && !sessionIsTombstoned(access!.row);
    });

    if (surviving.length === 0) {
      return {
        hits: [],
        next_cursor: null,
        total_candidates: 0,
        retriever: retriever.id,
      };
    }

    const scored = scorer.score(surviving, input.query);
    const offset = decodeSearchCursor(input.query.cursor);
    const pageHits = scored.slice(offset, offset + input.query.limit);
    const nextCursor = scored.length > offset + input.query.limit
      ? encodeSearchCursor(offset + input.query.limit)
      : null;

    // Audit Tier 2 cross-session reads when a session-bound token reads other sessions.
    if (input.boundCredentialSessionId !== null && pageHits.length > 0) {
      const crossSessionIds = [
        ...new Set(
          pageHits
            .map((hit) => hit.session_id)
            .filter((sid) => sid !== input.boundCredentialSessionId),
        ),
      ];
      if (crossSessionIds.length > 0) {
        const auditedTargets = crossSessionIds.slice(0, 20);
        try {
          for (const targetSessionId of auditedTargets) {
            const targetAccess = visibleSessions.get(targetSessionId);
            const via =
              targetAccess?.row.visibility === 'project'
                ? 'project_shared_read'
                : 'interactive_same_user_read';
            await emitAudit({
              accountId: input.loaded.row.accountId,
              projectId: input.loaded.row.projectId,
              sessionId: input.boundCredentialSessionId,
              actorUserId: input.loaded.userId,
              onBehalfOfUserId: interactive.interactiveHumanUserId,
              action: 'project.session_search_cross_session_read',
              resourceType: 'project_session',
              resourceId: targetSessionId,
              metadata: {
                via,
                callerSessionId: input.boundCredentialSessionId,
                targetSessionId,
                targetSessionIds: auditedTargets,
                hitCount: pageHits.filter((h) => h.session_id === targetSessionId).length,
                retriever: retriever.id,
              },
            });
          }
        } catch (auditErr) {
          logger.warn('[session-search] failed to emit cross-session search audit event', {
            projectId: input.loaded.row.projectId,
            sessionId: input.boundCredentialSessionId,
            error: auditErr instanceof Error ? auditErr.message : String(auditErr),
          });
        }
      }
    }

    return {
      hits: pageHits,
      next_cursor: nextCursor,
      total_candidates: surviving.length,
      retriever: retriever.id,
    };
  } finally {
    semaphore.release();
  }
}
