import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '@/harness/harness'
import { requirePiConfig } from '@/harness/pi/config'
import { createPiHarnessService } from '@/harness/pi/service'
import { HarnessMcpBridge } from '@/harness/shared/mcp-bridge'
import { parseTraceparent, runWithTurnTrace } from '@/harness/shared/request-trace'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { loadTools, PLATFORM_TOOLS, runTool } from '@/services/tools/host'
import kortixSessionRead from '@/services/tools/platform/kortix_session_read'
import kortixSessionSearch, { MAX_SESSION_TOOL_OUTPUT_BYTES } from '@/services/tools/platform/kortix_session_search'
import { extractApiErrorDetail } from '@/services/tools/platform/platform'
import { resetWorkspaceRouteMemory } from '@/lib/kortix-api/workspace-routes'

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function startFakeApiServer(
  handler: (req: Request, url: URL, body: unknown) => Response | Promise<Response>,
): { url: string; stop: () => void } {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      let body: unknown = undefined
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const text = await req.text()
        body = text ? JSON.parse(text) : undefined
      }
      return handler(req, url, body)
    },
  })
  const stop = () => server.stop(true)
  cleanups.push(stop)
  return { url: `http://127.0.0.1:${server.port}`, stop }
}

function startFakeOpenAiGateway() {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'chatcmpl-search', object: 'chat.completion.chunk', created: 0, model: 'test-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const url = new URL(req.url)
      if (req.method === 'GET' && url.pathname.endsWith('/models') && url.searchParams.get('scope') === 'picker') {
        return Response.json({ models: { 'test-model': { name: 'Test Model', limit: { context: 128_000, output: 4_096 } } } })
      }
      if (req.method === 'POST' && url.pathname.endsWith('/chat/completions')) {
        const body = [chunk({ role: 'assistant', content: 'ok' }), chunk({}, 'stop'), 'data: [DONE]\n\n'].join('')
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response('not found', { status: 404 })
    },
  })
  const stop = () => server.stop(true)
  cleanups.push(stop)
  return { url: `http://127.0.0.1:${server.port}`, stop }
}

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn()
  }
  resetWorkspaceRouteMemory()
  resetKortixEventBusForTests()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('kortix_session_search', () => {
  test('injects exclude_session_id by default, omits when include_current=true, and forwards Bearer + traceparent + filters', async () => {
    const requests: Array<{ path: string; auth: string | null; traceparent: string | null; body: Record<string, unknown> }> = []
    const api = startFakeApiServer((req, url, body) => {
      requests.push({
        path: url.pathname,
        auth: req.headers.get('authorization'),
        traceparent: req.headers.get('traceparent'),
        body: (body ?? {}) as Record<string, unknown>,
      })
      return Response.json({
        hits: [
          {
            session_id: 'sess-claude-1',
            message_id: 'msg-42',
            thread_id: 'thr-1',
            seq: 8,
            harness: 'claude-code',
            role: 'assistant',
            session_title: 'Auth refactor',
            created_at: '2026-11-29T12:00:00.000Z',
            snippet: 'Updated JWT verification in src/auth.ts',
            file_paths: ['src/auth.ts'],
            tool_names: ['edit'],
            score: 0.94,
          },
        ],
        next_cursor: 'cur-2',
        total_candidates: 12,
        retriever: 'pg-fts',
      })
    })

    const traceId = '0123456789abcdef0123456789abcdef'
    const env = {
      KORTIX_API_URL: api.url,
      KORTIX_PROJECT_ID: 'proj-search-1',
      KORTIX_TOKEN: 'tok-sandbox-secret',
      KORTIX_SESSION_ID: 'sess-current-codex',
    }
    const ctx = {
      sessionId: 'sess-current-codex',
      agent: 'default',
      directory: '/workspace',
      env,
      signal: new AbortController().signal,
      turnId: 'turn-msg-1',
    }

    const firstRaw = await runWithTurnTrace(
      {
        inboundTraceparent: `00-${traceId}-1111111111111111-01`,
        harnessId: 'codex',
        sessionId: 'sess-current-codex',
        messageId: 'turn-msg-1',
      },
      () =>
        runTool(
          { ...kortixSessionSearch, name: 'kortix_session_search' },
          {
            query: 'JWT verification',
            harnesses: ['claude-code', 'codex'],
            file_paths: ['src/auth.ts'],
            roles: ['assistant'],
            limit: 7,
          },
          ctx,
        ),
    )

    const firstParsed = JSON.parse(firstRaw) as { hits: Array<{ session_id: string }>; next_cursor: string }
    expect(firstParsed.hits).toHaveLength(1)
    expect(firstParsed.hits[0]?.session_id).toBe('sess-claude-1')
    expect(firstParsed.next_cursor).toBe('cur-2')

    expect(requests).toHaveLength(1)
    expect(requests[0]?.path).toBe('/v1/workspaces/proj-search-1/sessions/search')
    expect(requests[0]?.auth).toBe('Bearer tok-sandbox-secret')
    expect(parseTraceparent(requests[0]?.traceparent)?.traceId).toBe(traceId)
    expect(parseTraceparent(requests[0]?.traceparent)?.spanId).not.toBe('1111111111111111')
    expect(requests[0]?.body).toEqual({
      query: 'JWT verification',
      harnesses: ['claude-code', 'codex'],
      exclude_session_id: 'sess-current-codex',
      file_paths: ['src/auth.ts'],
      roles: ['assistant'],
      limit: 7,
    })

    // include_current: true must omit exclude_session_id
    await runTool(
      { ...kortixSessionSearch, name: 'kortix_session_search' },
      {
        query: 'JWT verification',
        include_current: true,
      },
      ctx,
    )
    expect(requests).toHaveLength(2)
    expect(requests[1]?.body.exclude_session_id).toBeUndefined()
    expect('exclude_session_id' in requests[1]!.body).toBe(false)
    expect(requests[1]?.body.limit).toBe(10)
  })

  test('handles 503 search_busy and 503 search_timeout with clear retryable error messages', async () => {
    expect(
      extractApiErrorDetail({ error: 'Service Unavailable', code: 'search_busy', message: 'Semaphore saturated' }, '', 503),
    ).toEqual({ code: 'search_busy', message: 'Semaphore saturated' })
    expect(
      extractApiErrorDetail(
        { error: 'Service Unavailable', code: 'search_timeout', message: 'Statement timeout exceeded' },
        '',
        503,
      ),
    ).toEqual({ code: 'search_timeout', message: 'Statement timeout exceeded' })
    expect(
      extractApiErrorDetail({ error: { code: 'search_busy', message: 'Semaphore saturated' } }, '', 503),
    ).toEqual({ code: 'search_busy', message: 'Semaphore saturated' })

    let mode: 'flat-busy' | 'flat-timeout' | 'nested-busy' | 'nested-timeout' = 'flat-busy'
    const api = startFakeApiServer(() => {
      if (mode === 'flat-busy') {
        return Response.json({ error: 'Service Unavailable', code: 'search_busy', message: 'Semaphore saturated' }, { status: 503 })
      }
      if (mode === 'flat-timeout') {
        return Response.json(
          { error: 'Service Unavailable', code: 'search_timeout', message: 'Statement timeout exceeded' },
          { status: 503 },
        )
      }
      if (mode === 'nested-busy') {
        return Response.json({ error: { code: 'search_busy', message: 'Semaphore saturated' } }, { status: 503 })
      }
      return Response.json({ error: { code: 'search_timeout', message: 'Statement timeout exceeded' } }, { status: 503 })
    })

    const ctx = {
      sessionId: 'sess-1',
      agent: 'default',
      directory: '/workspace',
      env: {
        KORTIX_API_URL: api.url,
        KORTIX_PROJECT_ID: 'proj-1',
        KORTIX_TOKEN: 'tok-1',
        KORTIX_SESSION_ID: 'sess-1',
      },
      signal: new AbortController().signal,
    }

    await expect(kortixSessionSearch.execute({ query: 'auth' }, ctx)).rejects.toThrow(
      /503 search_busy.*Semaphore saturated.*Retry/i,
    )
    mode = 'flat-timeout'
    await expect(kortixSessionSearch.execute({ query: 'auth' }, ctx)).rejects.toThrow(
      /503 search_timeout.*Statement timeout exceeded.*Retry/i,
    )
    mode = 'nested-busy'
    await expect(kortixSessionSearch.execute({ query: 'auth' }, ctx)).rejects.toThrow(
      /503 search_busy.*Semaphore saturated.*Retry/i,
    )
    mode = 'nested-timeout'
    await expect(kortixSessionSearch.execute({ query: 'auth' }, ctx)).rejects.toThrow(
      /503 search_timeout.*Statement timeout exceeded.*Retry/i,
    )
  })

  test('enforces <= 49 KiB output cap on huge responses with explicit truncation notice', async () => {
    const hugeSnippet = 'x'.repeat(20_000)
    const api = startFakeApiServer(() =>
      Response.json({
        hits: Array.from({ length: 15 }, (_, i) => ({
          session_id: `sess-${i}`,
          message_id: `msg-${i}`,
          thread_id: 'thr-1',
          seq: i + 1,
          harness: 'claude-code',
          role: 'assistant',
          session_title: `Session ${i}`,
          created_at: '2026-11-29T12:00:00.000Z',
          snippet: hugeSnippet,
          file_paths: [`src/file-${i}.ts`],
          tool_names: ['edit'],
          score: 1 - i * 0.01,
        })),
        next_cursor: 'cur-next',
        total_candidates: 50,
        retriever: 'pg-fts',
      }),
    )

    const output = await kortixSessionSearch.execute(
      { query: 'huge' },
      {
        sessionId: 'sess-current',
        env: {
          KORTIX_API_URL: api.url,
          KORTIX_PROJECT_ID: 'proj-1',
          KORTIX_TOKEN: 'tok-1',
          KORTIX_SESSION_ID: 'sess-current',
        },
      },
    )

    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(MAX_SESSION_TOOL_OUTPUT_BYTES)
    const parsed = JSON.parse(output) as { truncated?: boolean; truncation_notice?: string; hits: unknown[] }
    expect(parsed.truncated).toBe(true)
    expect(parsed.truncation_notice).toContain('49 KiB')
    expect(parsed.hits.length).toBeGreaterThan(0)
    expect(parsed.hits.length).toBeLessThan(15)
  })
})

describe('kortix_session_read', () => {
  test('calls /messages/:messageId when message_id is supplied and /log when omitted', async () => {
    const seenUrls: Array<{ pathname: string; search: string; auth: string | null; traceparent: string | null }> = []
    const api = startFakeApiServer((req, url) => {
      seenUrls.push({
        pathname: url.pathname,
        search: url.search,
        auth: req.headers.get('authorization'),
        traceparent: req.headers.get('traceparent'),
      })
      if (url.pathname.includes('/messages/')) {
        return Response.json({
          session_id: 'sess-target',
          anchor_message_id: 'msg-anchor',
          has_before: true,
          has_after: false,
          messages: [
            {
              schema: 'kortix.session/2',
              v: 1,
              message_id: 'msg-prev',
              thread_id: 'thr-1',
              seq: 11,
              role: 'user',
              kind: 'turn',
              status: 'complete',
              in_context: true,
              model: null,
              usage: null,
              finish: null,
              error: null,
              created_at: '2026-11-29T10:00:00.000Z',
              completed_at: '2026-11-29T10:00:00.000Z',
              producer: { harness: 'claude-code', harness_version: '2.1.0', adapter_version: '1.0.0' },
              blocks: [{ id: 'b1', type: 'text', text: 'Fix auth token expiry' }],
            },
            {
              schema: 'kortix.session/2',
              v: 1,
              message_id: 'msg-anchor',
              thread_id: 'thr-1',
              seq: 12,
              role: 'assistant',
              kind: 'turn',
              status: 'complete',
              in_context: true,
              model: null,
              usage: null,
              finish: 'stop',
              error: null,
              created_at: '2026-11-29T10:00:05.000Z',
              completed_at: '2026-11-29T10:00:06.000Z',
              producer: { harness: 'claude-code', harness_version: '2.1.0', adapter_version: '1.0.0' },
              blocks: [
                {
                  id: 'b2',
                  type: 'tool_call',
                  call_id: 'call-1',
                  name: 'Edit',
                  kind: 'edit',
                  input: { file_path: 'src/auth.ts' },
                  status: 'complete',
                  result: { content: [{ type: 'text', text: 'Updated TTL check' }], is_error: false },
                },
                { id: 'b3', type: 'text', text: 'Patched JWT expiry check.' },
              ],
            },
          ],
        })
      }
      return Response.json({
        session: {},
        generation: 1,
        threads: [],
        thread_id: 'thr-1',
        has_more: true,
        source: 'store',
        messages: [
          {
            schema: 'kortix.session/2',
            v: 1,
            message_id: 'msg-5',
            thread_id: 'thr-1',
            seq: 5,
            role: 'assistant',
            kind: 'turn',
            status: 'complete',
            in_context: true,
            model: null,
            usage: null,
            finish: 'stop',
            error: null,
            created_at: '2026-11-29T09:00:00.000Z',
            completed_at: '2026-11-29T09:00:01.000Z',
            producer: { harness: 'codex', harness_version: '1.0.0', adapter_version: '1.0.0' },
            blocks: [{ id: 'b4', type: 'text', text: 'Earlier log summary' }],
          },
        ],
      })
    })

    const traceId = 'abcdefabcdefabcdefabcdefabcdefab'
    const ctx = {
      sessionId: 'sess-current',
      env: {
        KORTIX_API_URL: api.url,
        KORTIX_PROJECT_ID: 'proj-read-1',
        KORTIX_TOKEN: 'tok-read-secret',
      },
      turnId: 'turn-read-1',
    }

    const windowOut = await runWithTurnTrace(
      {
        inboundTraceparent: `00-${traceId}-2222222222222222-01`,
        harnessId: 'pi',
        sessionId: 'sess-current',
        messageId: 'turn-read-1',
      },
      () =>
        kortixSessionRead.execute(
          {
            session_id: 'sess-target',
            message_id: 'msg-anchor',
            before: 3,
            after: 2,
          },
          ctx,
        ),
    )

    expect(seenUrls[0]?.pathname).toBe('/v1/workspaces/proj-read-1/sessions/sess-target/messages/msg-anchor')
    expect(seenUrls[0]?.search).toBe('?before=3&after=2')
    expect(seenUrls[0]?.auth).toBe('Bearer tok-read-secret')
    expect(parseTraceparent(seenUrls[0]?.traceparent)?.traceId).toBe(traceId)
    expect(windowOut).toContain('[seq=11] user | harness=claude-code | 2026-11-29T10:00:00.000Z')
    expect(windowOut).toContain('[seq=12] assistant | harness=claude-code | 2026-11-29T10:00:05.000Z')
    expect(windowOut).toContain('[ANCHOR]')
    expect(windowOut).toContain('[tool:Edit (complete)')
    expect(windowOut).toContain('Patched JWT expiry check.')
    expect(windowOut).toContain('before_seq=11')

    const logOut = await kortixSessionRead.execute(
      {
        session_id: 'sess-target',
        before_seq: 11,
        limit: 15,
      },
      ctx,
    )
    expect(seenUrls[1]?.pathname).toBe('/v1/workspaces/proj-read-1/sessions/sess-target/log')
    expect(seenUrls[1]?.search).toBe('?limit=15&before_seq=11')
    expect(logOut).toContain('[seq=5] assistant | harness=codex | 2026-11-29T09:00:00.000Z')
    expect(logOut).toContain('Earlier log summary')
    expect(logOut).toContain('before_seq=5')
  })

  test('enforces strict <= 49 KiB byte cap on oversized transcripts with truncation indicator and next before_seq hint', async () => {
    const bigBlock = 'A'.repeat(12_000)
    const api = startFakeApiServer(() =>
      Response.json({
        session: {},
        generation: 1,
        threads: [],
        thread_id: 'thr-big',
        has_more: true,
        messages: Array.from({ length: 12 }, (_, idx) => ({
          schema: 'kortix.session/2',
          v: 1,
          message_id: `msg-${idx + 1}`,
          thread_id: 'thr-big',
          seq: idx + 1,
          role: 'assistant',
          kind: 'turn',
          status: 'complete',
          in_context: true,
          model: null,
          usage: null,
          finish: 'stop',
          error: null,
          created_at: '2026-11-29T12:00:00.000Z',
          completed_at: '2026-11-29T12:00:01.000Z',
          producer: { harness: 'pi', harness_version: '1.0.0', adapter_version: '1.0.0' },
          blocks: [{ id: `b-${idx}`, type: 'text', text: `MSG_${idx + 1}:${bigBlock}` }],
        })),
      }),
    )

    const output = await kortixSessionRead.execute(
      { session_id: 'sess-big', limit: 12 },
      {
        env: {
          KORTIX_API_URL: api.url,
          KORTIX_PROJECT_ID: 'proj-1',
          KORTIX_TOKEN: 'tok-1',
        },
      },
    )

    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(MAX_SESSION_TOOL_OUTPUT_BYTES)
    expect(output).toContain('Output truncated at 49 KiB cap')
    expect(output).toMatch(/before_seq=\d+/)
    // Keeps newest messages so before_seq lets the caller page backward cleanly.
    expect(output).toContain('MSG_12:')
  })
})

describe('Harness registration across all harnesses', () => {
  test('registers kortix_session_search and kortix_session_read in PLATFORM_TOOLS and loadTools', async () => {
    expect(PLATFORM_TOOLS.kortix_session_search).toBeDefined()
    expect(PLATFORM_TOOLS.kortix_session_read).toBeDefined()

    const loaded = await loadTools(null, { kortix_tools: ['kortix_session_search', 'kortix_session_read'] })
    expect(loaded.tools.map((t) => t.name)).toEqual(['kortix_session_search', 'kortix_session_read'])
  })

  test('exposes kortix_session_search and kortix_session_read over HarnessMcpBridge HTTP MCP with Bearer auth and no WAL write', async () => {
    const recordedBodies: Array<{ path: string; body: unknown; traceparent: string | null }> = []
    const api = startFakeApiServer((req, url, body) => {
      recordedBodies.push({ path: url.pathname, body, traceparent: req.headers.get('traceparent') })
      if (url.pathname.endsWith('/sessions/search')) {
        return Response.json({
          hits: [
            {
              session_id: 'sess-prev-pi',
              message_id: 'msg-99',
              thread_id: 'thr-prev',
              seq: 9,
              harness: 'pi',
              role: 'assistant',
              session_title: 'Previous work',
              created_at: '2026-11-29T08:00:00.000Z',
              snippet: 'Implemented session search route',
              file_paths: ['apps/api/src/projects/routes/session-search.ts'],
              tool_names: ['write'],
              score: 0.99,
            },
          ],
          next_cursor: null,
        })
      }
      if (url.pathname.includes('/messages/msg-99')) {
        return Response.json({
          session_id: 'sess-prev-pi',
          anchor_message_id: 'msg-99',
          has_before: false,
          has_after: false,
          messages: [
            {
              schema: 'kortix.session/2',
              v: 1,
              message_id: 'msg-99',
              thread_id: 'thr-prev',
              seq: 9,
              role: 'assistant',
              kind: 'turn',
              status: 'complete',
              in_context: true,
              model: null,
              usage: null,
              finish: 'stop',
              error: null,
              created_at: '2026-11-29T08:00:00.000Z',
              completed_at: '2026-11-29T08:00:01.000Z',
              producer: { harness: 'pi', harness_version: '1.0.0', adapter_version: '1.0.0' },
              blocks: [{ id: 'b1', type: 'text', text: 'Implemented session search route.' }],
            },
          ],
        })
      }
      return new Response('not found', { status: 404 })
    })

    const stateDir = makeTempDir('mcp-session-search-')
    const bridge = new HarnessMcpBridge({
      sessionId: 'sess-mcp-codex',
      agentName: 'default',
      directory: stateDir,
      stateDir,
      cloudTeam: false,
      env: {
        KORTIX_API_URL: api.url,
        KORTIX_PROJECT_ID: 'proj-mcp',
        KORTIX_TOKEN: 'tok-mcp-secret',
        KORTIX_SESSION_ID: 'sess-mcp-codex',
      },
    })
    const info = await bridge.start()
    cleanups.push(() => bridge.stop())

    const unauth = await fetch(info.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(unauth.status).toBe(401)

    const initRes = await fetch(info.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${info.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'codex-test', version: '1.0.0' },
        },
      }),
    })
    expect(initRes.status).toBe(200)
    const mcpSessionId = initRes.headers.get('mcp-session-id')!
    const headers = {
      authorization: `Bearer ${info.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': mcpSessionId,
    }

    const listJson = (await (
      await fetch(info.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      })
    ).json()) as { result: { tools: Array<{ name: string }> } }
    const toolNames = listJson.result.tools.map((t) => t.name)
    expect(toolNames).toContain('kortix_session_search')
    expect(toolNames).toContain('kortix_session_read')

    const traceId = 'fedcba9876543210fedcba9876543210'
    bridge.setActiveTurnMessageId('turn-mcp-1')
    try {
      const searchResult = await runWithTurnTrace(
        {
          inboundTraceparent: `00-${traceId}-3333333333333333-01`,
          harnessId: 'codex',
          sessionId: 'sess-mcp-codex',
          messageId: 'turn-mcp-1',
        },
        async () =>
          (await (
            await fetch(info.url, {
              method: 'POST',
              headers,
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: {
                  name: 'kortix_session_search',
                  arguments: { query: 'session search route', harnesses: ['pi'] },
                },
              }),
            })
          ).json()) as { result: { isError: boolean; content: Array<{ text: string }> } },
      )

      expect(searchResult.result.isError).toBe(false)
      expect(searchResult.result.content[0]?.text).toContain('sess-prev-pi')

      const readResult = (await (
        await fetch(info.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: {
              name: 'kortix_session_read',
              arguments: { session_id: 'sess-prev-pi', message_id: 'msg-99' },
            },
          }),
        })
      ).json()) as { result: { isError: boolean; content: Array<{ text: string }> } }

      expect(readResult.result.isError).toBe(false)
      expect(readResult.result.content[0]?.text).toContain('Implemented session search route.')
    } finally {
      bridge.setActiveTurnMessageId(null)
    }

    expect(recordedBodies).toHaveLength(2)
    expect((recordedBodies[0]?.body as Record<string, unknown>).exclude_session_id).toBe('sess-mcp-codex')
    expect(parseTraceparent(recordedBodies[0]?.traceparent)?.traceId).toBe(traceId)

    // Read-only tools must not write to the side-effecting WAL file.
    const walPath = join(stateDir, 'tool-results-wal.json')
    expect(existsSync(walPath) ? JSON.parse(readFileSync(walPath, 'utf8')).entries : []).toEqual([])
  })

  test('exposes kortix_session_search and kortix_session_read on pi-minimal (Pi) and pi (Roys Alpha)', async () => {
    const gateway = startFakeOpenAiGateway()
    const api = startFakeApiServer(() => new Response('not found', { status: 404 }))
    const workspace = makeTempDir('pi-search-ws-')
    const stateDir = makeTempDir('pi-search-state-')
    const agentDir = makeTempDir('pi-search-agent-')
    const packagesDir = makeTempDir('pi-search-pkgs-')

    const minimalEnv: NodeJS.ProcessEnv = {
      KORTIX_HARNESS: 'pi-minimal',
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_PI_STATE_DIR: stateDir,
      KORTIX_PI_AGENT_DIR: agentDir,
      KORTIX_PI_PACKAGES_DIR: packagesDir,
      KORTIX_LLM_BASE_URL: gateway.url,
      KORTIX_TOKEN: 'tok-pi',
      KORTIX_MODEL: 'kortix/test-model',
      KORTIX_SESSION_ID: 'ses_pi_minimal',
      KORTIX_PROJECT_ID: 'proj_pi',
      KORTIX_API_URL: api.url,
    }
    const minService = createPiHarnessService(requirePiConfig(loadConfig(minimalEnv)), undefined, {
      profile: 'minimal',
      sessionId: 'ses_pi_minimal',
      env: minimalEnv,
    })
    cleanups.push(() => minService.lifecycle.stop())
    await minService.lifecycle.start()
    const minTools = minService.runtime()!.toolNames()
    expect(minTools).toContain('kortix_session_search')
    expect(minTools).toContain('kortix_session_read')

    const fullEnv: NodeJS.ProcessEnv = {
      ...minimalEnv,
      KORTIX_HARNESS: 'pi',
      KORTIX_SESSION_ID: 'ses_pi_full',
      KORTIX_PI_STATE_DIR: makeTempDir('pi-full-state-'),
      KORTIX_PI_AGENT_DIR: makeTempDir('pi-full-agent-'),
    }
    const fullService = createPiHarnessService(requirePiConfig(loadConfig(fullEnv)), undefined, {
      profile: 'full',
      sessionId: 'ses_pi_full',
      env: fullEnv,
    })
    cleanups.push(() => fullService.lifecycle.stop())
    await fullService.lifecycle.start()
    const fullTools = fullService.runtime()!.toolNames()
    expect(fullTools).toContain('kortix_session_search')
    expect(fullTools).toContain('kortix_session_read')
  })

  test('omits kortix_session_search and kortix_session_read across pi-minimal, pi, and HarnessMcpBridge when control-plane env is absent', async () => {
    const gateway = startFakeOpenAiGateway()
    const stateDir = makeTempDir('mcp-no-cp-')

    const bridgeWithoutCp = new HarnessMcpBridge({
      sessionId: 'sess-local',
      agentName: 'default',
      directory: stateDir,
      stateDir,
      cloudTeam: false,
      env: {
        KORTIX_API_URL: undefined,
        KORTIX_TOKEN: undefined,
      },
    })
    await bridgeWithoutCp.reloadTools()
    const bridgeToolsWithoutCp = bridgeWithoutCp.listTools().map((t) => t.name)
    expect(bridgeToolsWithoutCp).not.toContain('kortix_session_search')
    expect(bridgeToolsWithoutCp).not.toContain('kortix_session_read')

    const bridgeWithExplicitOverride = new HarnessMcpBridge({
      sessionId: 'sess-local',
      agentName: 'default',
      directory: stateDir,
      stateDir,
      cloudTeam: false,
      sessionSearch: true,
      env: {
        KORTIX_API_URL: undefined,
        KORTIX_TOKEN: undefined,
      },
    })
    await bridgeWithExplicitOverride.reloadTools()
    const bridgeToolsExplicit = bridgeWithExplicitOverride.listTools().map((t) => t.name)
    expect(bridgeToolsExplicit).toContain('kortix_session_search')
    expect(bridgeToolsExplicit).toContain('kortix_session_read')

    const minEnv: NodeJS.ProcessEnv = {
      KORTIX_HARNESS: 'pi-minimal',
      KORTIX_WORKSPACE: makeTempDir('pi-min-nocp-ws-'),
      KORTIX_PROJECT_TARGET: makeTempDir('pi-min-nocp-tgt-'),
      KORTIX_PI_STATE_DIR: makeTempDir('pi-min-nocp-state-'),
      KORTIX_PI_AGENT_DIR: makeTempDir('pi-min-nocp-agent-'),
      KORTIX_PI_PACKAGES_DIR: makeTempDir('pi-min-nocp-pkgs-'),
      KORTIX_LLM_BASE_URL: gateway.url,
      KORTIX_TOKEN: 'tok-local',
      KORTIX_MODEL: 'kortix/test-model',
      KORTIX_SESSION_ID: 'ses_min_nocp',
    }
    const minService = createPiHarnessService(requirePiConfig(loadConfig(minEnv)), undefined, {
      profile: 'minimal',
      sessionId: 'ses_min_nocp',
      env: minEnv,
    })
    cleanups.push(() => minService.lifecycle.stop())
    await minService.lifecycle.start()
    expect(minService.runtime()!.toolNames()).not.toContain('kortix_session_search')
    expect(minService.runtime()!.toolNames()).not.toContain('kortix_session_read')

    const fullEnv: NodeJS.ProcessEnv = {
      ...minEnv,
      KORTIX_HARNESS: 'pi',
      KORTIX_SESSION_ID: 'ses_full_nocp',
      KORTIX_PI_STATE_DIR: makeTempDir('pi-full-nocp-state-'),
      KORTIX_PI_AGENT_DIR: makeTempDir('pi-full-nocp-agent-'),
    }
    const fullService = createPiHarnessService(requirePiConfig(loadConfig(fullEnv)), undefined, {
      profile: 'full',
      sessionId: 'ses_full_nocp',
      env: fullEnv,
    })
    cleanups.push(() => fullService.lifecycle.stop())
    await fullService.lifecycle.start()
    expect(fullService.runtime()!.toolNames()).not.toContain('kortix_session_search')
    expect(fullService.runtime()!.toolNames()).not.toContain('kortix_session_read')
  })
})
