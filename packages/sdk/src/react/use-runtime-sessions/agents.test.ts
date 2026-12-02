import { afterEach, describe, expect, jest, test } from 'bun:test';
import React from 'react';
import { act, create } from 'react-test-renderer';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as unknown as { window?: object }).window ??= {};

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { configureKortix } = await import('../../core/http/config');
const { projectConfigAgentsToRuntimeAgents, useRuntimeAgents } = await import('./agents');

const config = (defaultAgent: string | null) =>
  ({
    default_agent: defaultAgent,
    agents: [
      { name: 'kortix', path: 'kortix.md', description: null, mode: 'primary' },
      {
        name: 'memory-reflector',
        path: 'memory-reflector.md',
        description: null,
        mode: 'primary',
      },
    ],
  }) as any;

describe('projectConfigAgentsToRuntimeAgents', () => {
  test('places the declared project default first for fallback consumers', () => {
    expect(
      projectConfigAgentsToRuntimeAgents(config('memory-reflector')).map((agent) => agent.name),
    ).toEqual(['memory-reflector', 'kortix']);
  });

  test('preserves manifest order when there is no declared default', () => {
    expect(projectConfigAgentsToRuntimeAgents(config(null)).map((agent) => agent.name)).toEqual([
      'kortix',
      'memory-reflector',
    ]);
  });
});

describe('useRuntimeAgents transient outage self-heal', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test('recovers agent roster automatically after a transient Failed to fetch settles as error', async () => {
    let fail = true;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      if (fail) throw new TypeError('Failed to fetch');
      return Response.json({
        project: { id: 'p1', account_id: 'a1', name: 'P1' },
        config: {
          default_agent: 'kortix',
          agents: [{ name: 'kortix', path: 'kortix.md', description: null, mode: 'primary' }],
        },
      });
    }) as unknown as typeof fetch;

    configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'tok' });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false } },
    });
    let latest: ReturnType<typeof useRuntimeAgents> | undefined;
    function Probe() {
      latest = useRuntimeAgents({ projectId: 'p1' });
      return null;
    }

    jest.useFakeTimers();
    let mounted: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        mounted = create(
          React.createElement(QueryClientProvider, { client }, React.createElement(Probe)),
        );
        for (let i = 0; i < 30; i++) await Promise.resolve();
      });
      for (let step = 0; step < 5; step++) {
        await act(async () => {
          for (let i = 0; i < 30; i++) await Promise.resolve();
          jest.advanceTimersByTime(500);
          for (let i = 0; i < 30; i++) await Promise.resolve();
        });
      }
      expect(latest?.isError).toBe(true);
      expect(latest?.data).toBeUndefined();

      fail = false;
      for (let step = 0; step < 4; step++) {
        await act(async () => {
          jest.advanceTimersByTime(3_000);
          for (let i = 0; i < 30; i++) await Promise.resolve();
        });
      }
      expect(latest?.isSuccess).toBe(true);
      expect(latest?.data?.map((a) => a.name)).toEqual(['kortix']);
    } finally {
      jest.useRealTimers();
      await act(async () => {
        mounted?.unmount();
      });
      client.clear();
      globalThis.fetch = originalFetch;
    }
  });
});
