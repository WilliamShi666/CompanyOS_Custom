import { beforeEach, expect, mock, test } from 'bun:test';

const keepPreviousData = (previous: unknown) => previous;
mock.module('@tanstack/react-query', () => ({
  keepPreviousData,
  useQuery: (config: Record<string, unknown>) => config,
}));

const { useSessionSearch } = await import('./use-session-search');
const { qk } = await import('./query-keys');
const { configureKortix } = await import('../core/http/config');

let calls: Array<{ url: string; method: string; body: unknown }> = [];
beforeEach(() => {
  calls = [];
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({
      url: String(url),
      method: opts.method ?? 'GET',
      body: opts.body ? JSON.parse(opts.body) : undefined,
    });
    return new Response(JSON.stringify({ hits: [], next_cursor: null }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
});

test('useSessionSearch queries POST /workspaces/:id/sessions/search with trimmed query and keeps previous data', async () => {
  const search = useSessionSearch('P1', {
    query: '  auth token  ',
    harnesses: ['claude-code'],
    limit: 5,
  }) as any;

  expect(search.queryKey).toEqual(
    qk.project.sessionSearch('P1', {
      query: 'auth token',
      harnesses: ['claude-code'],
      limit: 5,
    }),
  );
  const sessionsScope = qk.project.sessionsScope('P1');
  expect(search.queryKey.slice(0, sessionsScope.length)).toEqual([...sessionsScope]);
  expect(search.enabled).toBe(true);
  expect(search.placeholderData).toBe(keepPreviousData);
  expect(await search.queryFn()).toEqual({ hits: [], next_cursor: null });
  expect(calls).toEqual([
    {
      url: 'http://test.local/workspaces/P1/sessions/search',
      method: 'POST',
      body: {
        query: 'auth token',
        harnesses: ['claude-code'],
        limit: 5,
      },
    },
  ]);
});

test('useSessionSearch stays disabled for blank or >256 char query, null projectId, or enabled: false', () => {
  expect((useSessionSearch('P1', { query: '   ' }) as any).enabled).toBe(false);
  expect((useSessionSearch('P1', { query: 'x'.repeat(257) }) as any).enabled).toBe(false);
  expect((useSessionSearch(null, { query: 'auth' }) as any).enabled).toBe(false);
  expect((useSessionSearch('P1', { query: 'auth' }, { enabled: false }) as any).enabled).toBe(false);
  expect((useSessionSearch('P1', { query: 'x'.repeat(256) }) as any).enabled).toBe(true);
});
