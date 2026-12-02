import { describe, expect, test } from 'bun:test';
import type { ConnectorSpec } from '../projects/connectors';
import { SecretUndecryptableError } from '../secrets/undecryptable';
import type { GitBackedProject } from '../projects/git';
import { listMcpTools } from './call';
import {
  catalogPersistenceState,
  discoverConnectorAuthFromSource,
  mcpCatalogCredentialError,
  rematerializeCatalogAfterCredentialUpdate,
  resolveCatalog,
  resolveMcpCatalogCredential,
  shouldReuseConnectorCatalog,
} from './sync';

const MCP_SPEC = {
  slug: 'records',
  path: 'kortix.yaml#connectors.records',
  name: 'Records',
  enabled: true,
  provider: 'mcp',
  credentialMode: 'shared',
  authorizationStrategy: 'project',
  sensitive: false,
  app: null,
  account: null,
  url: 'https://mcp.example.com/mcp',
  transport: 'http',
  endpoint: null,
  baseUrl: null,
  platform: null,
  spec: null,
  auth: {
    type: 'bearer',
    in: 'header',
    name: null,
    prefix: null,
    secret: null,
  },
  headers: { 'X-Tenant': 'tenant-123' },
  policies: [],
} satisfies ConnectorSpec;

const UNUSED_PROJECT = {} as GitBackedProject;

describe('Composio catalog materialization', () => {
  test('uses a catalog-only tool fetch and normalizes actions', async () => {
    const previous = process.env.COMPOSIO_API_KEY;
    process.env.COMPOSIO_API_KEY = 'test-key';
    try {
      const result = await resolveCatalog(
        { projectId: 'project-1' } as GitBackedProject,
        {
          ...MCP_SPEC,
          slug: 'search',
          provider: 'composio',
          app: 'composio_search',
          url: null,
          transport: null,
        },
        {
          composioCatalogTools: async (input) => {
            expect(input).toMatchObject({
              projectId: 'project-1',
              connectorSlug: 'search',
              toolkit: 'composio_search',
            });
            return [
              {
                type: 'function',
                function: {
                  name: 'COMPOSIO_SEARCH_QUERY',
                  description: 'Search',
                  parameters: { type: 'object' },
                },
              },
            ];
          },
        },
      );

      expect(result).toMatchObject({
        server: null,
        actions: [
          {
            path: 'query',
            binding: {
              kind: 'composio',
              toolkit: 'composio_search',
              toolSlug: 'COMPOSIO_SEARCH_QUERY',
            },
          },
        ],
      });
    } finally {
      if (previous === undefined) delete process.env.COMPOSIO_API_KEY;
      else process.env.COMPOSIO_API_KEY = previous;
    }
  });
});

describe('MCP catalog materialization', () => {
  test('uses the execution credential path and normalizes authenticated tools', async () => {
    const requests: Array<{ headers: Record<string, string>; body?: string }> = [];
    const result = await resolveCatalog(UNUSED_PROJECT, MCP_SPEC, {
      credential: 'catalog-access-token',
      mcpFetchImpl: async (_url, init) => {
        requests.push({ headers: init.headers, body: init.body });
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                tools: [
                  {
                    name: 'queryRecords',
                    description: 'Query records',
                    inputSchema: { type: 'object' },
                    annotations: { readOnlyHint: true },
                  },
                ],
              },
            }),
        };
      },
    });

    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (!request) throw new Error('expected one MCP catalog request');
    expect(request.headers.Authorization).toBe('Bearer catalog-access-token');
    expect(request.headers['X-Tenant']).toBe('tenant-123');
    expect(JSON.parse(request.body ?? '')).toMatchObject({
      method: 'tools/list',
    });
    expect(result).toMatchObject({
      server: 'https://mcp.example.com/mcp',
      actions: [{ path: 'queryrecords', risk: 'read' }],
    });
  });

  test('turns an upstream 401 into a useful catalog error without leaking the credential', async () => {
    const result = await resolveCatalog(UNUSED_PROJECT, MCP_SPEC, {
      credential: 'catalog-access-token',
      mcpFetchImpl: async () => ({
        status: 401,
        ok: false,
        text: async () => 'catalog-access-token is invalid',
      }),
    });

    expect(result.actions).toEqual([]);
    expect(result.error).toBe('MCP tools/list failed: HTTP 401');
    expect(catalogPersistenceState(true, result)).toEqual({
      status: 'error',
      lastError: 'MCP tools/list failed: HTTP 401',
    });
    expect(JSON.stringify(result)).not.toContain('catalog-access-token');
  });

  test('a 401 before anyone signed in is not an error: the connector stays active and awaits sign-in', async () => {
    for (const status of [401, 403]) {
      const result = await resolveCatalog(UNUSED_PROJECT, MCP_SPEC, {
        credential: null,
        mcpFetchImpl: async () => ({ status, ok: false, text: async () => 'sign in required' }),
      });
      expect(result).toEqual({ actions: [], server: 'https://mcp.example.com/mcp', awaitsSignIn: true });
      // Active, no error: the listing derives needs_auth, whose action is Sign in.
      expect(catalogPersistenceState(true, result)).toEqual({ status: 'active', lastError: null });
    }
  });

  test('a 401 to a server that declares no auth, or any other failure, stays an error', async () => {
    const noAuth = await resolveCatalog(UNUSED_PROJECT, { ...MCP_SPEC, auth: { ...MCP_SPEC.auth, type: 'none' } }, {
      credential: null,
      mcpFetchImpl: async () => ({ status: 401, ok: false, text: async () => '' }),
    });
    expect(noAuth.error).toBe('MCP tools/list failed: HTTP 401');
    const down = await resolveCatalog(UNUSED_PROJECT, MCP_SPEC, {
      credential: null,
      mcpFetchImpl: async () => ({ status: 500, ok: false, text: async () => '' }),
    });
    expect(down.error).toBe('MCP tools/list failed: HTTP 500');
    expect(catalogPersistenceState(true, down).status).toBe('error');
  });

  test('retries an existing active MCP connector whose catalog has zero actions', () => {
    expect(
      shouldReuseConnectorCatalog({
        force: false,
        hasExisting: true,
        existingStatus: 'active',
        provider: 'mcp',
        mcpHasActions: false,
        manifestMatches: true,
      }),
    ).toBe(false);
    expect(
      shouldReuseConnectorCatalog({
        force: false,
        hasExisting: true,
        existingStatus: 'active',
        provider: 'mcp',
        mcpHasActions: true,
        manifestMatches: true,
      }),
    ).toBe(true);
  });

  test('never reuses error rows or any catalog when force is requested', () => {
    const base = {
      hasExisting: true,
      provider: 'mcp' as const,
      mcpHasActions: true,
      manifestMatches: true,
    };
    expect(
      shouldReuseConnectorCatalog({
        ...base,
        force: false,
        existingStatus: 'error',
      }),
    ).toBe(false);
    expect(
      shouldReuseConnectorCatalog({
        ...base,
        force: true,
        existingStatus: 'active',
      }),
    ).toBe(false);
  });

  test('a project default forces its token, a member sign-in re-syncs, a non-default project account never publishes', async () => {
    const calls: Array<{
      projectId: string;
      accountId: string;
      force?: boolean;
      credential?: string;
      only?: string;
    }> = [];
    const sync = async (
      projectId: string,
      accountId: string,
      options: {
        force?: boolean;
        mcpCredentialOverrides?: ReadonlyMap<string, string>;
        onlyConnectorId?: string;
      } = {},
    ) => {
      calls.push({
        projectId,
        accountId,
        force: options.force,
        credential: options.mcpCredentialOverrides?.get('connector-1'),
        ...(options.onlyConnectorId ? { only: options.onlyConnectorId } : {}),
      });
      return { synced: 1, errors: [] };
    };
    expect(
      await rematerializeCatalogAfterCredentialUpdate(
        {
          projectId: 'project-1',
          accountId: 'account-1',
          provider: 'mcp',
          ownerType: 'project',
          isDefault: true,
          connectorId: 'connector-1',
          credential: 'connection-access-token',
        },
        sync,
      ),
    ).toEqual({ synced: 1, errors: [] });
    expect(
      await rematerializeCatalogAfterCredentialUpdate(
        {
          projectId: 'project-1',
          accountId: 'account-1',
          provider: 'openapi',
          ownerType: 'project',
          isDefault: true,
        },
        sync,
      ),
    ).toBeUndefined();
    // A member's sign-in re-syncs, but never forces its own token: the catalog
    // credential resolver still prefers the project account's.
    expect(
      await rematerializeCatalogAfterCredentialUpdate(
        {
          projectId: 'project-1',
          accountId: 'account-1',
          provider: 'mcp',
          ownerType: 'member',
          isDefault: true,
          connectorId: 'connector-1',
          credential: 'member-access-token',
        },
        sync,
      ),
    ).toEqual({ synced: 1, errors: [] });
    expect(
      await rematerializeCatalogAfterCredentialUpdate(
        {
          projectId: 'project-1',
          accountId: 'account-1',
          provider: 'mcp',
          ownerType: 'project',
          isDefault: false,
          connectorId: 'connector-1',
          credential: 'non-default-access-token',
        },
        sync,
      ),
    ).toBeUndefined();
    expect(calls).toEqual([
      {
        projectId: 'project-1',
        accountId: 'account-1',
        force: true,
        credential: 'connection-access-token',
      },
      {
        projectId: 'project-1',
        accountId: 'account-1',
        force: true,
        credential: undefined,
        only: 'connector-1',
      },
    ]);
  });

  test('a connection-specific refresh credential wins over the project default', async () => {
    let fallbackCalls = 0;
    const resolveDefault = async () => {
      fallbackCalls += 1;
      return 'project-default-token';
    };
    expect(
      await resolveMcpCatalogCredential(
        'connector-1',
        new Map([['connector-1', 'connection-access-token']]),
        resolveDefault,
      ),
    ).toEqual({ value: 'connection-access-token', member: false });
    expect(fallbackCalls).toBe(0);
    expect(await resolveMcpCatalogCredential('connector-1', undefined, resolveDefault)).toEqual({
      value: 'project-default-token',
      member: false,
    });
    expect(fallbackCalls).toBe(1);
  });

  test('with no project credential, the first signed-in member account loads the catalog', async () => {
    const none = async () => null;
    expect(
      await resolveMcpCatalogCredential('connector-1', undefined, none, async () => 'member-token'),
    ).toEqual({ value: 'member-token', member: true });
    // The project account still wins when it has a credential.
    expect(
      await resolveMcpCatalogCredential(
        'connector-1',
        undefined,
        async () => 'project-default-token',
        async () => 'member-token',
      ),
    ).toEqual({ value: 'project-default-token', member: false });
  });

  // `kortix connectors secret <slug> <ID>` stores the binding on the connector
  // row only. Sync ignored it and sent tools/list with no Authorization (401).
  test('a bound project secret loads the catalog: after the project account, before any member', async () => {
    const none = async () => null;
    const bound = async () => 'bound-secret-token';
    expect(
      await resolveMcpCatalogCredential('connector-1', undefined, none, async () => 'member-token', bound),
    ).toEqual({ value: 'bound-secret-token', member: false });
    expect(
      await resolveMcpCatalogCredential('connector-1', undefined, async () => 'project-default-token', none, bound),
    ).toEqual({ value: 'project-default-token', member: false });
    expect(
      await resolveMcpCatalogCredential('connector-1', undefined, none, async () => 'member-token', none),
    ).toEqual({ value: 'member-token', member: true });
  });

  test('credential-resolution errors retain safe OAuth codes and redact unknown messages', () => {
    expect(
      mcpCatalogCredentialError(new Error('OAuth2 token request failed (401): invalid_client')),
    ).toBe(
      'MCP catalog credential resolution failed: OAuth2 token request failed (401): invalid_client',
    );
    expect(
      mcpCatalogCredentialError(new Error('secret catalog-access-token failed to decrypt')),
    ).toBe('MCP catalog credential resolution failed');
  });

  test('an undecryptable stored credential names its connector, never a value', () => {
    const error = new SecretUndecryptableError('The credential of connector records');
    expect(mcpCatalogCredentialError(error)).toBe(`MCP catalog credential resolution failed: ${error.message}`);
    expect(mcpCatalogCredentialError(error)).toContain('connector records cannot be decrypted');
  });

  test('passes spec.transport=sse through resolveCatalog to listMcpTools', async () => {
    const seenMethods: string[] = [];
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const sseStream = new ReadableStream<Uint8Array>({
      start(c) {
        streamController = c;
        c.enqueue(encoder.encode('event: endpoint\ndata: /messages?sid=sync1\n\n'));
      },
    });
    const result = await resolveCatalog(
      UNUSED_PROJECT,
      { ...MCP_SPEC, url: 'https://mcp.example.com/sse', transport: 'sse' },
      {
        credential: 'sse-token',
        mcpFetchImpl: async (_url, init) => {
          seenMethods.push(init.method);
          if (init.method === 'GET') {
            return {
              status: 200,
              ok: true,
              text: async () => '',
              body: sseStream,
              headers: { get: (n) => (n.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
            };
          }
          const rpc = JSON.parse(init.body ?? '{}') as { id?: number; method: string };
          if (rpc.method === 'initialize') {
            streamController?.enqueue(
              encoder.encode(
                `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2024-11-05', capabilities: {} } })}\n\n`,
              ),
            );
            return { status: 202, ok: true, text: async () => 'Accepted' };
          }
          if (rpc.method === 'notifications/initialized') {
            return { status: 202, ok: true, text: async () => '' };
          }
          streamController?.enqueue(
            encoder.encode(
              `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'sseTool', description: 'SSE tool', inputSchema: { type: 'object' } }] } })}\n\n`,
            ),
          );
          return { status: 202, ok: true, text: async () => 'Accepted' };
        },
      },
    );
    expect(seenMethods).toEqual(['GET', 'POST', 'POST', 'POST']);
    expect(result.error).toBeUndefined();
    expect(result.actions.map((a) => a.path)).toEqual(['ssetool']);
  });

  test('listMcpTools aborts cleanly when upstream exceeds timeoutMs', async () => {
    await expect(
      listMcpTools({
        url: 'https://slow.example.com/mcp',
        timeoutMs: 25,
        fetchImpl: async (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError')),
              { once: true },
            );
          }),
      }),
    ).rejects.toThrow(/timed out/i);
  });

  test('discoverConnectorAuthFromSource returns bearer for cn.mcp.kortix.com without DNS lookup', async () => {
    const discovery = await discoverConnectorAuthFromSource(UNUSED_PROJECT, {
      provider: 'mcp',
      url: 'https://cn.mcp.kortix.com/wecom',
    });
    expect(discovery.status).toBe('detected');
    expect(discovery.recommended?.type).toBe('bearer');
  });
});
