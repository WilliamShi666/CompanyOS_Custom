import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { createKortix } from '../../client/kortix';
import { ApiError } from '../../http/api/errors';
import { configureKortix } from '../../http/config';
import { isReportedWriteFailure } from '../../http/response-error';
import {
  getProjectModelPicker,
  getWorkspaceModelPicker,
  listProjectModels,
  listWorkspaceModels,
} from './projects';
import {
  getProjectSessionMessageWindow,
  getWorkspaceSessionMessageWindow,
  listProjectSessions,
  listWorkspaceSessions,
  searchProjectSessions,
  searchWorkspaceSessions,
} from './sessions';

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

let calls: FetchCall[] = [];
let nextResponse: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  nextResponse = { status: 200, body: {} };
  configureKortix({
    backendUrl: 'http://test.local',
    getToken: async () => 'tok',
  });
  globalThis.fetch = mock(
    async (url: unknown, opts: { method?: string; body?: string } = {}) => {
      calls.push({
        url: String(url),
        method: opts.method ?? 'GET',
        body: opts.body ? JSON.parse(opts.body) : undefined,
      });
      return new Response(JSON.stringify(nextResponse.body), {
        status: nextResponse.status,
        headers: { 'content-type': 'application/json' },
      });
    },
  ) as unknown as typeof fetch;
});

describe('cross-harness session search & message window REST client', () => {
  test('searchProjectSessions / searchWorkspaceSessions POSTs /workspaces/:id/sessions/search', async () => {
    const payload = {
      hits: [
        {
          session_id: 'S1',
          message_id: 'M1',
          thread_id: 'T1',
          seq: 3,
          harness: 'claude-code' as const,
          role: 'assistant' as const,
          session_title: 'Auth fix',
          created_at: '2026-11-29T18:00:00.000Z',
          snippet: 'Updated auth middleware',
          file_paths: ['src/auth.ts'],
          tool_names: ['edit'],
          score: 0.95,
        },
      ],
      next_cursor: 'cursor-2',
      total_candidates: 12,
      retriever: 'pg-fts',
    };
    nextResponse = { status: 200, body: payload };

    expect(searchProjectSessions).toBe(searchWorkspaceSessions);
    const result = await searchProjectSessions('P1', {
      query: 'auth middleware',
      harnesses: ['claude-code', 'codex'],
      exclude_session_id: 'S2',
      limit: 15,
    });
    expect(result).toEqual(payload);
    expect(calls[0]).toEqual({
      url: 'http://test.local/workspaces/P1/sessions/search',
      method: 'POST',
      body: {
        query: 'auth middleware',
        harnesses: ['claude-code', 'codex'],
        exclude_session_id: 'S2',
        limit: 15,
      },
    });
  });

  test('getProjectSessionMessageWindow / getWorkspaceSessionMessageWindow GETs /messages/:messageId with optional before/after', async () => {
    const windowPayload = {
      session_id: 'S1',
      anchor_message_id: 'M5',
      messages: [],
      has_before: true,
      has_after: false,
    };
    nextResponse = { status: 200, body: windowPayload };

    expect(getProjectSessionMessageWindow).toBe(getWorkspaceSessionMessageWindow);
    const withParams = await getProjectSessionMessageWindow('P1', 'S1', 'M5', {
      before: 4,
      after: 2,
    });
    expect(withParams).toEqual(windowPayload);
    expect(calls[0]).toEqual({
      url: 'http://test.local/workspaces/P1/sessions/S1/messages/M5?before=4&after=2',
      method: 'GET',
      body: undefined,
    });

    await getWorkspaceSessionMessageWindow('P1', 'S1', 'M5');
    expect(calls[1]).toEqual({
      url: 'http://test.local/workspaces/P1/sessions/S1/messages/M5',
      method: 'GET',
      body: undefined,
    });
  });

  test('listProjectSessions / listWorkspaceSessions forwards ?harness=', async () => {
    nextResponse = { status: 200, body: [] };
    await listProjectSessions('P1', { harness: 'codex', limit: 20 });
    expect(calls[0]?.url).toBe('http://test.local/workspaces/P1/sessions?limit=20&harness=codex');

    await listWorkspaceSessions('P1', { harness: 'claude-code' });
    expect(calls[1]?.url).toBe('http://test.local/workspaces/P1/sessions?harness=claude-code');
  });

  test('listProjectModels / listWorkspaceModels and getWorkspaceModelPicker forward ?harness=', async () => {
    nextResponse = { status: 200, body: { models: {} } };
    expect(listProjectModels).toBe(listWorkspaceModels);
    expect(getProjectModelPicker).toBe(getWorkspaceModelPicker);

    await listProjectModels('P1', { harness: 'codex' });
    expect(calls[0]?.url).toBe('http://test.local/workspaces/P1/model-picker?harness=codex');

    await getWorkspaceModelPicker('P1', { harness: 'claude-code' });
    expect(calls[1]?.url).toBe('http://test.local/workspaces/P1/model-picker?harness=claude-code');

    await listWorkspaceModels('P1');
    expect(calls[2]?.url).toBe('http://test.local/workspaces/P1/model-picker');
  });

  test('Kortix facade forwards sessions.search, session.messageWindow, and modelPicker({ harness })', async () => {
    const kortix = createKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
    nextResponse = { status: 200, body: { hits: [], next_cursor: null } };
    await kortix.project('P1').sessions.search({ query: 'token' });
    expect(calls[0]).toEqual({
      url: 'http://test.local/workspaces/P1/sessions/search',
      method: 'POST',
      body: { query: 'token' },
    });

    nextResponse = {
      status: 200,
      body: { session_id: 'S1', anchor_message_id: 'M1', messages: [], has_before: false, has_after: false },
    };
    await kortix.session('P1', 'S1').messageWindow('M1', { before: 3 });
    expect(calls[1]?.url).toBe('http://test.local/workspaces/P1/sessions/S1/messages/M1?before=3');

    nextResponse = { status: 200, body: { models: {} } };
    await kortix.workspace('P1').modelPicker({ harness: 'hermes' });
    expect(calls[2]?.url).toBe('http://test.local/workspaces/P1/model-picker?harness=hermes');
  });

  test.each([
    ['search_busy', 'Search capacity saturated; retry shortly'],
    ['search_timeout', 'Search query timed out after 3000ms'],
  ] as const)('flat 503 %s parses into ApiError and stays silent to onError', async (code, message) => {
    const reported: unknown[] = [];
    configureKortix({
      backendUrl: 'http://test.local',
      getToken: async () => 'tok',
      onError: (err) => {
        reported.push(err);
      },
    });
    nextResponse = { status: 503, body: { error: message, code, message } };

    let caught: unknown;
    try {
      await searchWorkspaceSessions('P1', { query: 'auth' }, { showErrors: true });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({ status: 503, code, message });
    expect(isReportedWriteFailure(caught as ApiError)).toBe(false);
    expect(reported).toHaveLength(0);
  });
});
