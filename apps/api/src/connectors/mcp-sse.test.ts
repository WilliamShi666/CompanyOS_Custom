import { afterEach, describe, expect, test } from 'bun:test';
import { createConnectorEgressFetch } from './egress';
import { executeCall, listMcpTools, type FetchImpl } from './call';
import { toGatewayConnector } from './db-deps-gateway';
import { transportOf, type ConnectorRow } from './db-deps-rows';
import { handleCall, type GatewayDeps } from './gateway';
import { performMcpSseExchange } from './mcp-sse';

const BEARER = {
  type: 'bearer' as const,
  in: 'header' as const,
  name: 'Authorization',
  prefix: 'Bearer',
};

const QUERY_KEY = {
  type: 'custom' as const,
  in: 'query' as const,
  name: 'key',
  prefix: null,
};

interface ActiveServer {
  server: ReturnType<typeof Bun.serve>;
  baseUrl: string;
}

const servers: ActiveServer[] = [];

afterEach(() => {
  while (servers.length > 0) {
    servers.pop()!.server.stop(true);
  }
});

/**
 * Localhost-exempt connector egress fetch so tests exercise the real
 * `createConnectorEgressFetch` -> `safeEgressFetch` -> `ReadableStream` body path.
 */
const localEgressFetch: FetchImpl = createConnectorEgressFetch({
  allowPrivateHosts: () => ['127.0.0.1', 'localhost'],
});

interface FakeSseOptions {
  /** Path for the SSE GET endpoint. Defaults to `/sse`. */
  ssePath?: string;
  /** Value sent in the initial endpoint event. Defaults to `/messages?sid=1`. */
  endpointData?: string;
  /** Omit `event: endpoint` line (compat mode). */
  omitEndpointEventName?: boolean;
  /** Return 200 JSON synchronously on POST instead of 202 + SSE push. */
  syncJsonPost?: boolean;
  /** Status to return on `POST <ssePath>` (e.g. 405 or 404). */
  postOnSseStatus?: number;
  /** Never push anything after `GET /sse` (for timeout tests). */
  hangAfterConnect?: boolean;
  /** Hang after sending `event: endpoint`. */
  hangAfterEndpoint?: boolean;
  /** Require this `Authorization` header on every request. */
  expectedAuth?: string;
  /** Require this `?key=` query param on every request. */
  expectedQueryKey?: string;
  /** Oversized data frame to send to test 4MB cap. */
  oversizedDataBytes?: number;
}

function startFakeSseServer(opts: FakeSseOptions = {}) {
  const ssePath = opts.ssePath ?? '/sse';
  const endpointData = opts.endpointData ?? '/messages?sid=1';
  const requests: Array<{ method: string; path: string; search: string; auth: string | null; body?: string }> = [];
  let openStreams = 0;
  let closedStreams = 0;
  const closeWaiters: Array<() => void> = [];

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      const authHeader = req.headers.get('authorization');

      if (opts.expectedAuth && authHeader !== opts.expectedAuth) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), {
          status: 401,
          headers: {
            'Content-Type': 'application/json',
            'WWW-Authenticate': 'Bearer realm="mcp"',
          },
        });
      }
      if (opts.expectedQueryKey && url.searchParams.get('key') !== opts.expectedQueryKey) {
        return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
      }

      if (req.method === 'GET' && url.pathname === ssePath) {
        requests.push({ method: 'GET', path: url.pathname, search: url.search, auth: authHeader });
        const encoder = new TextEncoder();
        let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
        let closed = false;
        const markClosed = () => {
          if (closed) return;
          closed = true;
          openStreams--;
          closedStreams++;
          while (closeWaiters.length > 0) closeWaiters.shift()!();
        };

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            openStreams++;
            if (opts.hangAfterConnect) return;
            if (opts.oversizedDataBytes) {
              const payload = `event: message\ndata: ${'x'.repeat(opts.oversizedDataBytes)}\n\n`;
              controller.enqueue(encoder.encode(payload));
              return;
            }
            const frame = opts.omitEndpointEventName
              ? `data: ${endpointData}\r\n\r\n`
              : `event: endpoint\ndata: ${endpointData}\n\n`;
            controller.enqueue(encoder.encode(frame));
          },
          cancel() {
            markClosed();
          },
        });

        req.signal.addEventListener('abort', () => {
          markClosed();
          try {
            streamController?.close();
          } catch {
            /* already closed */
          }
        });

        // Attach push helper for POST handler via closure map
        activeControllers.set(url.searchParams.get('sid') ?? '1', {
          push(event: string, data: unknown) {
            if (closed || !streamController) return;
            const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
            streamController.enqueue(encoder.encode(frame));
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
          },
        });
      }

      if (req.method === 'POST' && url.pathname === ssePath && opts.postOnSseStatus) {
        const body = await req.text();
        requests.push({ method: 'POST', path: url.pathname, search: url.search, auth: authHeader, body });
        return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
          status: opts.postOnSseStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (req.method === 'POST' && url.pathname === '/messages') {
        const body = await req.text();
        requests.push({ method: 'POST', path: url.pathname, search: url.search, auth: authHeader, body });
        const rpc = JSON.parse(body) as { id?: number | string; method: string; params?: Record<string, unknown> };
        const sid = url.searchParams.get('sid') ?? '1';

        if (opts.hangAfterEndpoint) {
          return new Response('Accepted', { status: 202 });
        }

        if (rpc.method === 'notifications/initialized') {
          return new Response('', { status: 202 });
        }

        let responsePayload: unknown;
        if (rpc.method === 'initialize') {
          responsePayload = {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'fake-sse', version: '1.0' },
            },
          };
        } else if (rpc.method === 'tools/list') {
          responsePayload = {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                {
                  name: 'echo_cn',
                  description: 'Echo message',
                  inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
                },
              ],
            },
          };
        } else if (rpc.method === 'tools/call') {
          responsePayload = {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{ type: 'text', text: `echo:${String((rpc.params?.arguments as any)?.msg ?? '')}` }],
            },
          };
        } else {
          responsePayload = {
            jsonrpc: '2.0',
            id: rpc.id,
            error: { code: -32601, message: 'Method not found' },
          };
        }

        if (opts.syncJsonPost) {
          return new Response(JSON.stringify(responsePayload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        const conn = activeControllers.get(sid);
        conn?.push('message', responsePayload);
        return new Response('Accepted', { status: 202 });
      }

      return new Response('Not Found', { status: 404 });
    },
  });

  const activeControllers = new Map<string, { push: (event: string, data: unknown) => void }>();
  const baseUrl = `http://127.0.0.1:${server.port}`;
  servers.push({ server, baseUrl });

  return {
    baseUrl,
    sseUrl: `${baseUrl}${ssePath}`,
    requests,
    openStreams: () => openStreams,
    closedStreams: () => closedStreams,
    waitForAllStreamsClosed: async (timeoutMs = 1000) => {
      if (openStreams === 0) return;
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`Expected 0 open streams, still ${openStreams}`)), timeoutMs);
        closeWaiters.push(() => {
          if (openStreams === 0) {
            clearTimeout(t);
            resolve();
          }
        });
      });
    },
  };
}

describe('P0-T1: MCP Legacy SSE handshake & execution', () => {
  test('syncs tools and executes a tool call with transport: sse, closing GET /sse on completion', async () => {
    const fake = startFakeSseServer({ expectedAuth: 'Bearer sse-tok' });
    const tools = await listMcpTools({
      url: fake.sseUrl,
      transport: 'sse',
      auth: BEARER,
      secret: 'sse-tok',
      headers: { 'X-Custom-Header': 'cn-1' },
      fetchImpl: localEgressFetch,
    });
    expect(tools).toHaveLength(1);
    expect(tools[0]!.name).toBe('echo_cn');

    const callResult = await executeCall({
      binding: { kind: 'mcp', tool: 'echo_cn' },
      baseUrl: fake.sseUrl,
      transport: 'sse',
      auth: BEARER,
      secret: 'sse-tok',
      args: { msg: 'nihao' },
      fetchImpl: localEgressFetch,
    });
    expect(callResult.ok).toBe(true);
    expect((callResult.data as any).result.content[0].text).toBe('echo:nihao');

    await fake.waitForAllStreamsClosed();
    expect(fake.openStreams()).toBe(0);
    expect(fake.closedStreams()).toBe(2);

    const methods = fake.requests
      .filter((r) => r.method === 'POST')
      .map((r) => JSON.parse(r.body!).method);
    expect(methods).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'initialize',
      'notifications/initialized',
      'tools/call',
    ]);
  });

  test('supports omitted event: endpoint line compatibility variant', async () => {
    const fake = startFakeSseServer({ omitEndpointEventName: true });
    const tools = await listMcpTools({
      url: fake.sseUrl,
      transport: 'sse',
      fetchImpl: localEgressFetch,
    });
    expect(tools.map((t) => t.name)).toEqual(['echo_cn']);
    await fake.waitForAllStreamsClosed();
    expect(fake.openStreams()).toBe(0);
  });

  test('supports synchronous 200 application/json POST fast-path and closes GET /sse', async () => {
    const fake = startFakeSseServer({ syncJsonPost: true });
    const result = await executeCall({
      binding: { kind: 'mcp', tool: 'echo_cn' },
      baseUrl: fake.sseUrl,
      transport: 'sse',
      args: { msg: 'fast' },
      fetchImpl: localEgressFetch,
    });
    expect(result.ok).toBe(true);
    expect((result.data as any).result.content[0].text).toBe('echo:fast');
    await fake.waitForAllStreamsClosed();
    expect(fake.openStreams()).toBe(0);
  });
});

describe('P0-T2: Streamable HTTP fallback on /sse', () => {
  test('falls back to Legacy SSE once when transport=http and POST /sse returns 405', async () => {
    const fake = startFakeSseServer({ ssePath: '/v1/sse', postOnSseStatus: 405 });
    const result = await executeCall({
      binding: { kind: 'mcp', tool: 'echo_cn' },
      baseUrl: fake.sseUrl,
      transport: 'http',
      args: { msg: 'fallback-405' },
      fetchImpl: localEgressFetch,
    });
    expect(result.ok).toBe(true);
    expect((result.data as any).result.content[0].text).toBe('echo:fallback-405');
    expect(fake.requests[0]!.method).toBe('POST');
    expect(fake.requests[0]!.path).toBe('/v1/sse');
    expect(fake.requests[1]!.method).toBe('GET');
    expect(fake.requests[1]!.path).toBe('/v1/sse');
    await fake.waitForAllStreamsClosed();
  });

  test('falls back to Legacy SSE once when transport=http and POST /sse returns 404', async () => {
    const fake = startFakeSseServer({ ssePath: '/sse', postOnSseStatus: 404 });
    const tools = await listMcpTools({
      url: fake.sseUrl,
      transport: 'http',
      fetchImpl: localEgressFetch,
    });
    expect(tools.map((t) => t.name)).toEqual(['echo_cn']);
    await fake.waitForAllStreamsClosed();
  });

  test('does NOT fall back to Legacy SSE on 405 when path does not end with /sse', async () => {
    const fake = startFakeSseServer({ ssePath: '/mcp', postOnSseStatus: 405 });
    const result = await executeCall({
      binding: { kind: 'mcp', tool: 'echo_cn' },
      baseUrl: fake.sseUrl,
      transport: 'http',
      args: { msg: 'no-fallback' },
      fetchImpl: localEgressFetch,
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(405);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.method).toBe('POST');
  });
});

describe('P0-T3: Same-origin SSRF rejection on event: endpoint', () => {
  test.each([
    ['http://169.254.169.254/latest/meta-data'],
    ['https://evil.example/steal'],
    ['//evil.example/steal'],
    ['javascript:alert(1)'],
    ['CROSS_PORT_EVIL'],
  ])('rejects cross-origin endpoint %s with 0 requests sent to target', async (maliciousEndpoint) => {
    let evilHits = 0;
    const evilServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        evilHits++;
        return new Response('stolen', { status: 200 });
      },
    });
    servers.push({ server: evilServer, baseUrl: `http://127.0.0.1:${evilServer.port}` });

    const target = maliciousEndpoint === 'CROSS_PORT_EVIL'
      ? `http://127.0.0.1:${evilServer.port}/steal`
      : maliciousEndpoint;

    const fake = startFakeSseServer({ endpointData: target });
    const fetchCalls: string[] = [];
    const wrappedFetch: FetchImpl = (url, init) => {
      fetchCalls.push(url);
      return localEgressFetch(url, init);
    };

    await expect(
      executeCall({
        binding: { kind: 'mcp', tool: 'echo_cn' },
        baseUrl: fake.sseUrl,
        transport: 'sse',
        auth: BEARER,
        secret: 'super-secret-token',
        fetchImpl: wrappedFetch,
      }),
    ).rejects.toThrow('connector_egress_blocked: sse_endpoint_origin_mismatch');

    expect(evilHits).toBe(0);
    expect(fetchCalls).toEqual([fake.sseUrl]);
    await fake.waitForAllStreamsClosed();
    expect(fake.openStreams()).toBe(0);
  });
});

describe('Timeout, abort cleanup, size cap & secret redaction', () => {
  test('aborts hanging SSE stream within <= 500ms on 200ms deadline without leaking secrets', async () => {
    const fake = startFakeSseServer({
      hangAfterConnect: true,
      expectedQueryKey: 'secret-query-xyz',
    });
    const started = Date.now();
    let caught: Error | null = null;
    try {
      await performMcpSseExchange({
        url: `${fake.sseUrl}?key=secret-query-xyz`,
        auth: QUERY_KEY,
        headers: null,
        secret: 'secret-query-xyz',
        method: 'tools/call',
        params: { name: 'echo_cn', arguments: {} },
        fetchImpl: localEgressFetch,
        now: () => new Date(),
        timeoutMs: 200,
      });
    } catch (err) {
      caught = err as Error;
    }
    const elapsed = Date.now() - started;
    expect(caught).not.toBeNull();
    expect(caught!.name).toBe('TimeoutError');
    expect(caught!.message).not.toContain('secret-query-xyz');
    expect(caught!.message).not.toContain('Authorization');
    expect(elapsed).toBeLessThan(500);
    await fake.waitForAllStreamsClosed();
    expect(fake.openStreams()).toBe(0);
  });

  test('aborts hanging SSE stream via caller AbortSignal within <= 500ms', async () => {
    const fake = startFakeSseServer({ hangAfterEndpoint: true });
    const started = Date.now();
    await expect(
      executeCall({
        binding: { kind: 'mcp', tool: 'echo_cn' },
        baseUrl: fake.sseUrl,
        transport: 'sse',
        signal: AbortSignal.timeout(200),
        fetchImpl: localEgressFetch,
      }),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(500);
    await fake.waitForAllStreamsClosed();
  });

  test('rejects SSE frames larger than 4MB', async () => {
    const fake = startFakeSseServer({ oversizedDataBytes: 4 * 1024 * 1024 + 128 });
    await expect(
      executeCall({
        binding: { kind: 'mcp', tool: 'echo_cn' },
        baseUrl: fake.sseUrl,
        transport: 'sse',
        fetchImpl: localEgressFetch,
      }),
    ).rejects.toThrow(/upstream_response_too_large/);
    await fake.waitForAllStreamsClosed();
  });
});

describe('Transport propagation across db-deps, gateway, and auth discovery', () => {
  test('transportOf and toGatewayConnector extract transport from row.config', () => {
    expect(transportOf({ transport: 'sse' })).toBe('sse');
    expect(transportOf({ transport: ' SSE ' })).toBe('sse');
    expect(transportOf({ transport: 'http' })).toBe('http');
    expect(transportOf(null)).toBe('http');

    const baseRow = {
      connectorId: 'conn-1',
      projectId: 'proj-1',
      slug: 'cn-mcp',
      name: 'CN MCP',
      providerType: 'mcp',
      enabled: true,
      status: 'active',
      authSecret: null,
      config: { url: 'https://example.com/sse', transport: 'sse', auth: { type: 'none', in: 'header', name: null, prefix: null } },
    } as unknown as ConnectorRow;

    const gw = toGatewayConnector(baseRow);
    expect(gw?.transport).toBe('sse');
  });

  test('gateway handleCall forwards connector.transport to executeCall', async () => {
    const fake = startFakeSseServer();
    const deps: GatewayDeps = {
      loadConnectorBySlug: async () => ({
        connectorId: 'conn-1',
        slug: 'cn-mcp',
        provider: 'mcp',
        baseUrl: fake.sseUrl,
        transport: 'sse',
        auth: { type: 'none', in: 'header', name: null, prefix: null },
        hasAuth: false,
        credentialMode: 'shared',
        enabled: true,
      }),
      loadAction: async () => ({
        path: 'cn-mcp.echo_cn',
        relPath: 'echo_cn',
        inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
        risk: 'read',
        binding: { kind: 'mcp', tool: 'echo_cn' },
      }),
      resolveCredential: async () => null,
      loadPolicies: async () => [],
      loadProjectPolicies: async () => [],
      loadDefaultMode: async () => 'allow_all',
      recordExecution: async () => 'exec-1',
      fetchImpl: localEgressFetch,
    };

    const res = await handleCall(deps, {
      accountId: 'acc-1',
      projectId: 'proj-1',
      connectorSlug: 'cn-mcp',
      actionPath: 'echo_cn',
      args: { msg: 'via-gateway' },
      subject: { userId: 'user-1', groupIds: [] },
    });

    expect(res.status).toBe('ok');
    if (res.status === 'ok') {
      expect(res.output).toEqual([{ type: 'text', text: 'echo:via-gateway' }]);
    }
    await fake.waitForAllStreamsClosed();
  });
});
