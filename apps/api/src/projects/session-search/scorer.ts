/**
 * Search scorer seam + BM25/FTS-rank + recency + file-overlap scorer (ADR-5).
 */
import { HarnessIdSchema, type HarnessId } from '@kortix/api-contract/harness-registry';
import type { SessionSearchHit, SessionSearchQueryParsed } from '@kortix/api-contract/session-search';
import { normalizeSearchFilePath } from './extract';
import type { RawSearchCandidate } from './retriever';

export type ScoredSearchHit = SessionSearchHit;

export interface SearchScorer {
  score(candidates: readonly RawSearchCandidate[], query: SessionSearchQueryParsed): ScoredSearchHit[];
}

const SNIPPET_MAX_CHARS = 240;
const SNIPPET_CONTEXT_BEFORE = 80;
const DAY_MS = 86_400_000;

function normalizeHarness(harness: string): HarnessId {
  const parsed = HarnessIdSchema.safeParse(harness);
  return parsed.success ? parsed.data : 'pi';
}

function tokenizeQueryTerms(query: string): string[] {
  return [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^\p{L}\p{N}_./-]+/u)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2),
    ),
  ];
}

export function extractSnippet(bodyText: string, titleText: string, queryText: string): string {
  const source = bodyText.trim() || titleText.trim();
  if (!source) return '';
  if (source.length <= SNIPPET_MAX_CHARS) {
    return source.replace(/\s+/g, ' ').trim();
  }

  const lower = source.toLowerCase();
  const terms = tokenizeQueryTerms(queryText);
  let matchIndex = -1;

  const exactIdx = lower.indexOf(queryText.trim().toLowerCase());
  if (exactIdx >= 0) {
    matchIndex = exactIdx;
  } else {
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx >= 0 && (matchIndex === -1 || idx < matchIndex)) {
        matchIndex = idx;
      }
    }
  }

  const start = matchIndex > SNIPPET_CONTEXT_BEFORE ? matchIndex - SNIPPET_CONTEXT_BEFORE : 0;
  const end = Math.min(source.length, start + SNIPPET_MAX_CHARS);
  const slice = source.slice(start, end).replace(/\s+/g, ' ').trim();
  const prefix = start > 0 ? '...' : '';
  const suffix = end < source.length ? '...' : '';
  return `${prefix}${slice}${suffix}`;
}

function fileOverlapScore(candidatePaths: readonly string[], queryPaths: readonly string[] | undefined): number {
  if (!queryPaths || queryPaths.length === 0 || candidatePaths.length === 0) return 0;
  const normalizedQuery = queryPaths
    .map((p) => (normalizeSearchFilePath(p) ?? p.trim()).toLowerCase())
    .filter(Boolean);
  if (normalizedQuery.length === 0) return 0;

  let matches = 0;
  const candidateLower = candidatePaths.map((p) => p.toLowerCase());
  for (const qp of normalizedQuery) {
    if (candidateLower.some((cp) => cp === qp || cp.endsWith(`/${qp}`) || cp.includes(qp))) {
      matches += 1;
    }
  }
  return matches * 0.35;
}

export class Bm25RecencyScorer implements SearchScorer {
  private readonly nowMs: () => number;

  constructor(nowMs: () => number = () => Date.now()) {
    this.nowMs = nowMs;
  }

  score(candidates: readonly RawSearchCandidate[], query: SessionSearchQueryParsed): ScoredSearchHit[] {
    const now = this.nowMs();
    const terms = tokenizeQueryTerms(query.query);
    const exactQuery = query.query.trim().toLowerCase();

    const scored = candidates.map((c) => {
      const textRank = Math.log1p(Math.max(0, c.ftsRank));
      const ageDays = Math.max(0, (now - c.createdAt.getTime()) / DAY_MS);
      const recencyBoost = 0.25 / (1 + ageDays / 7);
      const fileBoost = fileOverlapScore(c.filePaths, query.file_paths);

      const haystack = `${c.titleText}\n${c.bodyText}`.toLowerCase();
      let termBoost = 0;
      if (exactQuery && haystack.includes(exactQuery)) {
        termBoost += 0.3;
      } else if (terms.length > 0) {
        const matched = terms.filter((t) => haystack.includes(t)).length;
        termBoost += (matched / terms.length) * 0.2;
      }

      const finalScore = Number((textRank + recencyBoost + fileBoost + termBoost).toFixed(6));

      return {
        hit: {
          session_id: c.sessionId,
          message_id: c.messageId,
          thread_id: c.threadId,
          seq: c.seq,
          harness: normalizeHarness(c.harness),
          role: c.role,
          session_title: c.sessionTitle,
          created_at: c.createdAt.toISOString(),
          snippet: extractSnippet(c.bodyText, c.titleText, query.query),
          file_paths: c.filePaths,
          tool_names: c.toolNames,
          score: finalScore,
        } satisfies ScoredSearchHit,
        createdAtMs: c.createdAt.getTime(),
      };
    });

    scored.sort((a, b) => {
      if (b.hit.score !== a.hit.score) return b.hit.score - a.hit.score;
      if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs;
      return b.hit.seq - a.hit.seq;
    });

    return scored.map((item) => item.hit);
  }
}
