import { describe, test, expect, afterEach } from 'bun:test'
import {
  startLlmProxy,
  setLlmProxyToken,
  setLlmProxyHeaderProvider,
  llmProxyBaseUrl,
  stopLlmProxy,
  normalizeLlmProxyUpstreamPath,
  LLM_PROXY_PLACEHOLDER_KEY,
} from '@/services/llm-proxy/llm-proxy'

// A mock upstream that echoes back the Authorization header + path it received,
// so we can prove the proxy injects the live token (not the placeholder).
function mockUpstream() {
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url)
      return new Response(
        JSON.stringify({
          auth: req.headers.get('authorization'),
          xApiKey: req.headers.get('x-api-key'),
          traceparent: req.headers.get('traceparent'),
          kortixHarness: req.headers.get('x-kortix-harness'),
          kortixTurnId: req.headers.get('x-kortix-turn-id'),
          path: u.pathname + u.search,
          acceptEncoding: req.headers.get('accept-encoding'),
        }),
        { headers: { 'content-type': 'application/json' } },
      )
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) }
}

// Typed read of the mock's echo body — global fetch().json() is `unknown` under
// strict tsc, which the daemon CI's `tsc --noEmit` (not just `bun test`) enforces.
async function fetchJson(
  url: string,
  init?: RequestInit,
): Promise<{
  auth: string | null
  xApiKey: string | null
  traceparent: string | null
  kortixHarness: string | null
  kortixTurnId: string | null
  path: string
  acceptEncoding: string | null
}> {
  const res = await fetch(url, init)
  return (await res.json()) as {
    auth: string | null
    xApiKey: string | null
    traceparent: string | null
    kortixHarness: string | null
    kortixTurnId: string | null
    path: string
    acceptEncoding: string | null
  }
}

describe('credential proxy — live token swap (the no-restart mechanism)', () => {
  afterEach(() => {
    stopLlmProxy()
    setLlmProxyHeaderProvider(null)
  })

  test('fails closed (503) before any token is set — never an open relay', async () => {
    const up = mockUpstream()
    try {
      // fresh proxy, never tokened (the pre-restore window) → must fail closed
      startLlmProxy(14319, up.url)
      const res = await fetch(`${llmProxyBaseUrl()}/v1/llm/models`)
      expect(res.status).toBe(503)
    } finally {
      up.stop()
    }
  })

  test('LLM proxy injects the live token and SWAPS it without a restart', async () => {
    const up = mockUpstream()
    try {
      startLlmProxy(14319, up.url, 'token-A')
      const base = llmProxyBaseUrl()
      expect(base).toBe('http://127.0.0.1:14319')

      // request 1 → upstream sees token-A, path preserved
      const r1 = await fetchJson(`${base}/v1/llm/models`)
      expect(r1.auth).toBe('Bearer token-A')
      expect(r1.path).toBe('/v1/llm/models')
      expect(r1.acceptEncoding).toBe('identity')

      // swap the token LIVE — same proxy process, no restart
      setLlmProxyToken('token-B')
      const r2 = await fetchJson(`${base}/v1/llm/chat/completions`)
      expect(r2.auth).toBe('Bearer token-B')
      expect(r2.path).toBe('/v1/llm/chat/completions')
    } finally {
      up.stop()
    }
  })

  test('returns decompressed upstream content without stale compression headers', async () => {
    const payload = JSON.stringify({ choices: [{ message: { content: 'TURN_OK' } }] })
    const compressed = Bun.gzipSync(payload)
    const upstream = Bun.serve({
      port: 0,
      fetch: () => new Response(compressed, { headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': String(compressed.byteLength),
      } }),
    })
    try {
      startLlmProxy(14319, `http://127.0.0.1:${upstream.port}`, 'token')
      const response = await fetch(`${llmProxyBaseUrl()}/chat/completions`)
      expect(response.headers.get('content-encoding')).toBeNull()
      expect(await response.text()).toBe(payload)
    } finally {
      upstream.stop(true)
    }
  })

  test('strips incoming x-api-key and authorization and stamps injected trace headers', async () => {
    const up = mockUpstream()
    try {
      startLlmProxy(14320, up.url, 'live-kortix-token')
      const base = llmProxyBaseUrl()
      setLlmProxyHeaderProvider(() => ({
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        'x-kortix-harness': 'claude-code',
        'x-kortix-turn-id': 'msg_turn_1',
      }))

      const echoed = await fetchJson(`${base}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${LLM_PROXY_PLACEHOLDER_KEY}`,
          'x-api-key': 'sk-ant-placeholder-leak',
          'X-API-Key': 'sk-ant-placeholder-leak-2',
        },
        body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [] }),
      })

      expect(echoed.auth).toBe('Bearer live-kortix-token')
      expect(echoed.xApiKey).toBeNull()
      expect(echoed.traceparent).toBe('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
      expect(echoed.kortixHarness).toBe('claude-code')
      expect(echoed.kortixTurnId).toBe('msg_turn_1')

      setLlmProxyHeaderProvider(null)
      const withoutProvider = await fetchJson(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': 'placeholder-again' },
        body: '{}',
      })
      expect(withoutProvider.auth).toBe('Bearer live-kortix-token')
      expect(withoutProvider.xApiKey).toBeNull()
      expect(withoutProvider.traceparent).toBeNull()
      expect(withoutProvider.kortixHarness).toBeNull()
    } finally {
      up.stop()
    }
  })

  test('normalizes /anthropic and duplicate /v1 prefixes against versioned upstreams while keeping pi routes intact', async () => {
    expect(normalizeLlmProxyUpstreamPath('http://127.0.0.1:8090/v1', '/anthropic/v1/messages')).toBe('/messages')
    expect(normalizeLlmProxyUpstreamPath('https://api.kortix.com/v1/llm-gateway/v1/', '/anthropic/v1/messages/count_tokens')).toBe('/messages/count_tokens')
    expect(normalizeLlmProxyUpstreamPath('http://127.0.0.1:8090/v1/llm', '/v1/responses')).toBe('/responses')
    expect(normalizeLlmProxyUpstreamPath('http://127.0.0.1:8090/v1/openai', '/v1/chat/completions')).toBe('/chat/completions')
    expect(normalizeLlmProxyUpstreamPath('http://127.0.0.1:8090/v1', '/messages')).toBe('/messages')
    expect(normalizeLlmProxyUpstreamPath('http://127.0.0.1:8090/v1', '/claude-code/v1/messages')).toBe('/claude-code/v1/messages')
    expect(normalizeLlmProxyUpstreamPath('http://127.0.0.1:8090', '/anthropic/v1/messages')).toBe('/v1/messages')

    const up = mockUpstream()
    try {
      // Simulate KORTIX_LLM_BASE_URL ending with /v1 (e.g. .../v1/llm-gateway/v1)
      startLlmProxy(14324, `${up.url}/v1/llm-gateway/v1`, 'live-kortix-token')
      const base = llmProxyBaseUrl()

      const claudeRes = await fetchJson(`${base}/anthropic/v1/messages?beta=true`, { method: 'POST', body: '{}' })
      expect(claudeRes.path).toBe('/v1/llm-gateway/v1/messages?beta=true')

      const codexRes = await fetchJson(`${base}/v1/responses`, { method: 'POST', body: '{}' })
      expect(codexRes.path).toBe('/v1/llm-gateway/v1/responses')

      const hermesRes = await fetchJson(`${base}/v1/chat/completions`, { method: 'POST', body: '{}' })
      expect(hermesRes.path).toBe('/v1/llm-gateway/v1/chat/completions')

      const piNativeRes = await fetchJson(`${base}/messages`, { method: 'POST', body: '{}' })
      expect(piNativeRes.path).toBe('/v1/llm-gateway/v1/messages')

      const piClaudeRes = await fetchJson(`${base}/claude-code/v1/messages`, { method: 'POST', body: '{}' })
      expect(piClaudeRes.path).toBe('/v1/llm-gateway/v1/claude-code/v1/messages')

      // Bare upstream without /v1 still strips /anthropic -> /v1/messages
      startLlmProxy(14325, up.url, 'live-kortix-token')
      const bareClaudeRes = await fetchJson(`${llmProxyBaseUrl()}/anthropic/v1/messages`, { method: 'POST', body: '{}' })
      expect(bareClaudeRes.path).toBe('/v1/messages')
    } finally {
      up.stop()
    }
  })
})

describe('in-sandbox inline image window (SampleCo 2026-08-25: >128 MiB vision bodies 413d at the edge)', () => {
  afterEach(() => {
    stopLlmProxy()
    delete process.env.KORTIX_LLM_MAX_INLINE_IMAGES
  })

  function countingUpstream() {
    let seen: { images: number; bytes: number; contentLength: string | null; auth: string | null } | null = null
    const server = Bun.serve({
      port: 0,
      maxRequestBodySize: 512 * 1024 * 1024,
      async fetch(req) {
        const text = await req.text()
        const body = JSON.parse(text) as { messages: Array<{ content: Array<{ type: string }> }> }
        const images = body.messages.flatMap((m) => m.content).filter((p) => p.type === 'image_url').length
        seen = { images, bytes: text.length, contentLength: req.headers.get('content-length'), auth: req.headers.get('authorization') }
        return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } })
      },
    })
    return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true), seen: () => seen }
  }

  const img = (n: number) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(64 * 1024)}${n}` } })

  test('a model request over the window leaves the sandbox with only the most recent images', async () => {
    const up = countingUpstream()
    try {
      startLlmProxy(14321, up.url, 'real-token')
      const messages = [
        { role: 'user', content: [{ type: 'text', text: 'a' }, ...Array.from({ length: 15 }, (_, i) => img(i))] },
        { role: 'user', content: [{ type: 'text', text: 'b' }, ...Array.from({ length: 15 }, (_, i) => img(15 + i))] },
      ]
      const res = await fetch(`${llmProxyBaseUrl()}/v1/llm/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${LLM_PROXY_PLACEHOLDER_KEY}` },
        body: JSON.stringify({ model: 'x', messages }),
      })
      expect(res.status).toBe(200)
      const seen = up.seen()!
      expect(seen.images).toBe(14) // 30 images: the cut moves in steps of 8 (20 - 12), so 16 drop
      expect(seen.auth).toBe('Bearer real-token')
      expect(Number(seen.contentLength)).toBe(seen.bytes)
      expect(seen.bytes).toBeLessThan(15 * 64 * 1024)
    } finally {
      up.stop()
    }
  })

  test('a request under the window and a non-model path stream through untouched', async () => {
    const up = countingUpstream()
    try {
      startLlmProxy(14322, up.url, 'real-token')
      const messages = [{ role: 'user', content: [{ type: 'text', text: 'a' }, img(1), img(2)] }]
      const res = await fetch(`${llmProxyBaseUrl()}/v1/llm/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages }),
      })
      expect(res.status).toBe(200)
      expect(up.seen()!.images).toBe(2)

      // Only chat-shaped paths are windowed: 25 images to another path all pass.
      const many = [{ role: 'user', content: Array.from({ length: 25 }, (_, i) => img(i)) }]
      const other = await fetch(`${llmProxyBaseUrl()}/v1/llm/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: many }),
      })
      expect(other.status).toBe(200)
      expect(up.seen()!.images).toBe(25)
    } finally {
      up.stop()
    }
  })

  test('KORTIX_LLM_MAX_INLINE_IMAGES=0 disables the window', async () => {
    process.env.KORTIX_LLM_MAX_INLINE_IMAGES = '0'
    const up = countingUpstream()
    try {
      startLlmProxy(14323, up.url, 'real-token')
      const messages = [{ role: 'user', content: Array.from({ length: 25 }, (_, i) => img(i)) }]
      await fetch(`${llmProxyBaseUrl()}/v1/llm/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages }),
      })
      expect(up.seen()!.images).toBe(25)
    } finally {
      up.stop()
    }
  })
})
