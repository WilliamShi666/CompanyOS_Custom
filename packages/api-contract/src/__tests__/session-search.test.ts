import { describe, expect, test } from 'bun:test';
import {
  SessionMessageWindowResponseSchema,
  SessionSearchHitSchema,
  SessionSearchQuerySchema,
  SessionSearchResponseSchema,
  SessionSearchRoleSchema,
} from '../session-search';

describe('session-search api-contract schemas', () => {
  test('SessionSearchRoleSchema accepts user, assistant, system and rejects others', () => {
    expect(SessionSearchRoleSchema.parse('user')).toBe('user');
    expect(SessionSearchRoleSchema.parse('assistant')).toBe('assistant');
    expect(SessionSearchRoleSchema.parse('system')).toBe('system');
    expect(SessionSearchRoleSchema.safeParse('tool').success).toBe(false);
  });

  test('SessionSearchQuerySchema validates query length, defaults limit to 10, and validates bounds', () => {
    expect(SessionSearchQuerySchema.parse({ query: 'auth token' })).toEqual({
      query: 'auth token',
      limit: 10,
    });

    expect(SessionSearchQuerySchema.safeParse({ query: '' }).success).toBe(false);
    expect(SessionSearchQuerySchema.safeParse({ query: '   ' }).success).toBe(false);
    expect(SessionSearchQuerySchema.safeParse({ query: 'a'.repeat(257) }).success).toBe(false);
    expect(SessionSearchQuerySchema.safeParse({ query: 'a'.repeat(256) }).success).toBe(true);

    expect(SessionSearchQuerySchema.safeParse({ query: 'ok', limit: 0 }).success).toBe(false);
    expect(SessionSearchQuerySchema.safeParse({ query: 'ok', limit: 51 }).success).toBe(false);
    expect(SessionSearchQuerySchema.safeParse({ query: 'ok', limit: 1.5 }).success).toBe(false);

    const full = SessionSearchQuerySchema.parse({
      query: 'fix auth',
      harnesses: ['claude-code', 'codex'],
      session_ids: ['sess-1'],
      exclude_session_id: 'sess-current',
      file_paths: ['src/auth.ts'],
      roles: ['assistant'],
      from: '2026-11-01T00:00:00Z',
      to: '2026-11-30T23:59:59+08:00',
      limit: 25,
      cursor: 'cursor-1',
    });
    expect(full.limit).toBe(25);
    expect(full.harnesses).toEqual(['claude-code', 'codex']);
    expect(full.exclude_session_id).toBe('sess-current');

    expect(
      SessionSearchQuerySchema.safeParse({ query: 'ok', harnesses: ['unknown-harness'] }).success,
    ).toBe(false);
    expect(
      SessionSearchQuerySchema.safeParse({ query: 'ok', from: 'not-a-date' }).success,
    ).toBe(false);
    expect(
      SessionSearchQuerySchema.safeParse({ query: 'ok', unknown_field: true }).success,
    ).toBe(false);
  });

  test('SessionSearchHitSchema and SessionSearchResponseSchema parse search hits and pagination', () => {
    const hit = SessionSearchHitSchema.parse({
      session_id: 'sess-1',
      message_id: 'msg-1',
      thread_id: 'thread-root',
      seq: 4,
      harness: 'claude-code',
      role: 'assistant',
      session_title: 'Refactor auth middleware',
      created_at: '2026-11-29T18:00:00.000Z',
      snippet: 'Updated token verification in src/auth.ts',
      file_paths: ['src/auth.ts'],
      tool_names: ['edit'],
      score: 0.91,
    });
    expect(hit.harness).toBe('claude-code');
    expect(hit.session_title).toBe('Refactor auth middleware');

    const response = SessionSearchResponseSchema.parse({
      hits: [hit],
      next_cursor: 'next-1',
      total_candidates: 40,
      retriever: 'pg-fts',
    });
    expect(response.hits).toHaveLength(1);
    expect(response.next_cursor).toBe('next-1');
    expect(response.retriever).toBe('pg-fts');

    const minimal = SessionSearchResponseSchema.parse({
      hits: [],
      next_cursor: null,
    });
    expect(minimal.next_cursor).toBeNull();
  });

  test('SessionMessageWindowResponseSchema parses anchor window messages', () => {
    const parsed = SessionMessageWindowResponseSchema.parse({
      session_id: 'sess-1',
      anchor_message_id: 'msg-5',
      messages: [
        {
          schema: 'kortix.session/2',
          v: 1,
          message_id: 'msg-5',
          thread_id: 'thread-root',
          seq: 5,
          role: 'assistant',
          kind: 'turn',
          status: 'complete',
          in_context: true,
          model: null,
          usage: null,
          finish: 'stop',
          error: null,
          created_at: '2026-11-29T18:00:00.000Z',
          completed_at: '2026-11-29T18:00:01.000Z',
          producer: { harness: 'claude-code', harness_version: '1.0.0', adapter_version: '1.0.0' },
          blocks: [{ id: 'b1', type: 'text', text: 'Done' }],
        },
      ],
      has_before: true,
      has_after: false,
    });
    expect(parsed.anchor_message_id).toBe('msg-5');
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.has_before).toBe(true);
    expect(parsed.has_after).toBe(false);
  });
});
