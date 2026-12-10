import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { act, create } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configureKortix } from '../core/http/config';
import { qk } from './query-keys';
import {
  driveConflictsQueryOptions,
  driveFolderQueryOptions,
  agentMountsQueryOptions,
  folderAccessQueryOptions,
  folderPrincipalsQueryOptions,
  workspaceDriveQueryOptions,
  sessionDrivesQueryOptions,
  useShareFolder,
} from './use-project-files';

const D = '11111111-2222-4333-8444-555555555555';

describe('project Files queries', () => {
  test('the project drive is keyed by user and waits for one', () => {
    expect(workspaceDriveQueryOptions('p1', 'u1').queryKey).toEqual(qk.drives.list('u1', { projectId: 'p1' }));
    expect(workspaceDriveQueryOptions('p1', 'u1').enabled).toBe(true);
    expect(workspaceDriveQueryOptions('p1', null).enabled).toBe(false);
    expect(workspaceDriveQueryOptions('p1', 'u1', false).enabled).toBe(false);
  });

  test('every Files query sits under the drives scope, so one write refreshes them all', () => {
    const scope = qk.drives.scope();
    for (const options of [
      workspaceDriveQueryOptions('p1', 'u1'),
      driveFolderQueryOptions(D, '/a'),
      folderAccessQueryOptions(D, '/a'),
      folderPrincipalsQueryOptions(D),
      driveConflictsQueryOptions(D),
      sessionDrivesQueryOptions('p1', 's1', true),
      agentMountsQueryOptions(D, 'support'),
    ]) {
      expect(options.queryKey.slice(0, scope.length)).toEqual([...scope]);
    }
  });

  test('nothing is fetched without the ids it needs, or with the session flag off', () => {
    expect(driveFolderQueryOptions(null, '/').enabled).toBe(false);
    expect(agentMountsQueryOptions(null, 'support').enabled).toBe(false);
    expect(folderAccessQueryOptions(D, '/a', false).enabled).toBe(false);
    expect(sessionDrivesQueryOptions('p1', 's1', false).enabled).toBe(false);
    expect(sessionDrivesQueryOptions('p1', undefined, true).enabled).toBe(false);
  });
});

// A transient storage failure must not freeze an open folder until reload.
test('folder listings continue polling after a failed refresh', () => {
  const options = driveFolderQueryOptions(D, '/Company');
  const interval = options.refetchInterval as number | ((query: { state: { status: string } }) => number | false);
  expect(typeof interval === 'function' ? interval({ state: { status: 'error' } }) : interval).toBe(10_000);
});

test('useShareFolder sends only the ShareBody fields without leaking driveId into the PUT body', async () => {
  const prevAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const sent: Array<{ url: string; method: string; body: unknown }> = [];
  configureKortix({
    backendUrl: 'http://test.local',
    getToken: async () => 'synthetic-token',
    fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      sent.push({
        url: String(input instanceof Request ? input.url : input),
        method: init.method ?? 'GET',
        body: JSON.parse(String(init.body ?? '{}')),
      });
      return Response.json({ grantId: 'grant-1' });
    }) as typeof fetch,
  });
  let mutateAsync!: ReturnType<typeof useShareFolder>['mutateAsync'];
  function Probe() {
    mutateAsync = useShareFolder().mutateAsync;
    return null;
  }
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  let tree!: ReturnType<typeof create>;
  try {
    await act(async () => {
      tree = create(createElement(QueryClientProvider, { client }, createElement(Probe)));
    });
    await act(async () => {
      await mutateAsync({
        driveId: D,
        path: '/01-Company-Handbook',
        principalType: 'agent',
        principalId: 'eng-builder',
        level: 'read',
      });
    });
    expect(sent).toEqual([
      {
        url: `http://test.local/drives/${D}/access`,
        method: 'PUT',
        body: {
          path: '/01-Company-Handbook',
          principalType: 'agent',
          principalId: 'eng-builder',
          level: 'read',
        },
      },
    ]);
  } finally {
    await act(async () => {
      tree?.unmount();
    });
    client.clear();
    configureKortix({ backendUrl: '', getToken: async () => null });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevAct;
  }
});
