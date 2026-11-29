import { describe, expect, test } from 'bun:test';
import { createGateway } from '../create-gateway';
import type { GatewayHooks, GatewayTrace, UpstreamDescriptor, UsageEvent } from '../domain';
import type { FetchImpl } from '../http';
import { CircuitBreakers, breakerKey } from './circuit-breaker';
import {
  executeDirectDispatch,
  protocolErrorResponse,
  relayDirectStream,
  shouldDirectDispatch,
} from './direct-dispatch';

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

describe('shouldDirectDispatch', () => {
  test('matches same-protocol pairs and rejects cross-dialect pairs', () => {
    expect(shouldDirectDispatch('anthropic-messages', 'anthropic')).toBe(true);
    expect(shouldDirectDispatch('openai-responses', 'openai-responses')).toBe(true);

    expect(shouldDirectDispatch('anthropic-messages', 'openai-compat')).toBe(false);
    expect(shouldDirectDispatch('anthropic-messages', 'bedrock')).toBe(false);
    expect(shouldDirectDispatch('anthropic-messages', 'openai-responses')).toBe(false);
    expect(shouldDirectDispatch('openai-responses', 'openai-compat')).toBe(false);
    expect(shouldDirectDispatch('openai-responses', 'anthropic')).toBe(false);
    expect(shouldDirectDispatch('openai-chat', 'anthropic')).toBe(false);
    expect(shouldDirectDispatch('openai-chat', 'openai-responses')).toBe(false);
    expect(shouldDirectDispatch('openai-chat', 'openai-compat')).toBe(false);
  });
});

describe('executeDirectDispatch', () => {
  test('/v1/messages -> Anthropic preserves cache_control, thinking signatures, and anthropic-beta verbatim', async () => {
    const aicodewithAnthropic: UpstreamDescriptor = {
      provider: 'aicodewith',
      kind: 'anthropic',
      baseUrl: 'https://api.aicodewith.com/v1',
      apiKey: 'synthetic-acw-key',
      billingMode: 'credits',
      markup: 1,
      resolvedModel: 'claude-sonnet-4-6-20250514',
    };

    const requestBody = {
      model: 'claude-sonnet-4-6',
      max_tokens: 4096,
      stream: true,
      thinking: { type: 'enabled', budget_tokens: 2048 },
      system: [
        { type: 'text', text: 'You are a careful engineer.', cache_control: { type: 'ephemeral' } },
      ],
      messages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'thinking',
              thinking: 'prior step reasoning',
              signature: 'sig_opaque_thinking_token_123',
            },
            { type: 'text', text: 'Let me check.' },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'text', text: 'Continue.', cache_control: { type: 'ephemeral' } }],
        },
      ],
    };

    const upstreamSse =
      'event: message_start\n' +
      'data: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-6-20250514","usage":{"input_tokens":100,"cache_read_input_tokens":400,"cache_creation_input_tokens":50,"output_tokens":0}}}\n\n' +
      'event: content_block_start\n' +
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n' +
      'event: content_block_delta\n' +
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_new_999"}}\n\n' +
      'event: content_block_delta\n' +
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Done."}}\n\n' +
      'event: message_delta\n' +
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":25}}\n\n' +
      'event: message_stop\n' +
      'data: {"type":"message_stop"}\n\n';

    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    const settled: Array<{ usage: unknown; error: unknown }> = [];
    const breakers = new CircuitBreakers();

    const response = await executeDirectDispatch({
      protocol: 'anthropic-messages',
      body: requestBody,
      descriptor: aicodewithAnthropic,
      requestedModel: 'claude-sonnet-4-6',
      routedModel: 'claude-sonnet-4-6',
      requestId: 'req_direct_anthropic',
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      inboundHeaders: { 'anthropic-beta': 'interleaved-thinking-2025-05-14' },
      breakers,
      logger: silentLogger,
      fetchImpl: async (url, init) => {
        capturedUrl = url;
        capturedHeaders = init.headers as Record<string, string>;
        capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(upstreamSse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      settle: async (usage, error) => {
        settled.push({ usage, error });
      },
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(upstreamSse);
    expect(capturedUrl).toBe('https://api.aicodewith.com/v1/messages');
    expect(capturedHeaders['x-api-key']).toBe('synthetic-acw-key');
    expect(capturedHeaders.authorization).toBeUndefined();
    expect(capturedHeaders['anthropic-beta']).toBe('interleaved-thinking-2025-05-14');
    expect(capturedHeaders['anthropic-version']).toBe('2023-06-01');
    expect(capturedHeaders['x-request-id']).toBe('req_direct_anthropic');
    expect(capturedHeaders.traceparent).toBe('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');

    expect(capturedBody.model).toBe('claude-sonnet-4-6-20250514');
    expect(capturedBody.system).toEqual(requestBody.system);
    expect(capturedBody.messages).toEqual(requestBody.messages);
    expect(capturedBody.thinking).toEqual(requestBody.thinking);

    expect(settled).toHaveLength(1);
    expect(settled[0]?.error).toBeNull();
    expect(settled[0]?.usage).toEqual({
      promptTokens: 550,
      completionTokens: 25,
      cachedTokens: 400,
      cacheWriteTokens: 50,
      model: 'claude-sonnet-4-6-20250514',
    });
    expect(breakers.state(breakerKey(aicodewithAnthropic, 'claude-sonnet-4-6', 'anthropic-messages'))).toBe('closed');
  });

  test('/v1/responses -> OpenAI Responses preserves encrypted reasoning items, prompt_cache_key, and previous_response_id verbatim', async () => {
    const aicodewithResponses: UpstreamDescriptor = {
      provider: 'aicodewith',
      kind: 'openai-responses',
      baseUrl: 'https://api.aicodewith.com/chatgpt/v1',
      apiKey: 'synthetic-acw-key',
      billingMode: 'credits',
      markup: 1,
      resolvedModel: 'gpt-5.3-codex',
    };

    const requestBody = {
      model: 'codex/gpt-5.3-codex',
      stream: true,
      store: false,
      previous_response_id: 'resp_prev_001',
      prompt_cache_key: 'session-cache-key-abc',
      reasoning: { effort: 'high', summary: 'auto' },
      include: ['reasoning.encrypted_content'],
      input: [
        {
          type: 'reasoning',
          id: 'rs_123',
          summary: [{ type: 'summary_text', text: 'analyzing files' }],
          encrypted_content: 'gAAAAAB_encrypted_reasoning_blob_xyz',
        },
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'apply the patch' }],
        },
      ],
    };

    const upstreamSse =
      'event: response.created\n' +
      'data: {"type":"response.created","response":{"id":"resp_2","model":"gpt-5.3-codex","status":"in_progress","output":[]}}\n\n' +
      'event: response.output_item.added\n' +
      'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"rs_456","encrypted_content":"gAAAAAB_new_blob"}}\n\n' +
      'event: response.output_text.delta\n' +
      'data: {"type":"response.output_text.delta","delta":"Patched."}\n\n' +
      'event: response.completed\n' +
      'data: {"type":"response.completed","response":{"id":"resp_2","model":"gpt-5.3-codex","status":"completed","output":[],"usage":{"input_tokens":320,"input_tokens_details":{"cached_tokens":120},"output_tokens":45,"total_tokens":365}}}\n\n';

    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    const settled: Array<{ usage: unknown; error: unknown }> = [];

    const response = await executeDirectDispatch({
      protocol: 'openai-responses',
      body: requestBody,
      descriptor: aicodewithResponses,
      requestedModel: 'codex/gpt-5.3-codex',
      routedModel: 'codex/gpt-5.3-codex',
      requestId: 'req_direct_responses',
      traceparent: '00-11111111111111111111111111111111-2222222222222222-01',
      logger: silentLogger,
      fetchImpl: async (url, init) => {
        capturedUrl = url;
        capturedHeaders = init.headers as Record<string, string>;
        capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(upstreamSse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      settle: async (usage, error) => {
        settled.push({ usage, error });
      },
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(upstreamSse);
    expect(capturedUrl).toBe('https://api.aicodewith.com/chatgpt/v1/responses');
    expect(capturedHeaders.authorization).toBe('Bearer synthetic-acw-key');
    expect(capturedHeaders['x-request-id']).toBe('req_direct_responses');
    expect(capturedHeaders.traceparent).toBe('00-11111111111111111111111111111111-2222222222222222-01');

    expect(capturedBody.model).toBe('gpt-5.3-codex');
    expect(capturedBody.previous_response_id).toBe('resp_prev_001');
    expect(capturedBody.prompt_cache_key).toBe('session-cache-key-abc');
    expect(capturedBody.include).toEqual(['reasoning.encrypted_content']);
    expect(capturedBody.input).toEqual(requestBody.input);

    expect(settled).toHaveLength(1);
    expect(settled[0]?.error).toBeNull();
    expect(settled[0]?.usage).toEqual({
      promptTokens: 320,
      completionTokens: 45,
      cachedTokens: 120,
      cacheWriteTokens: 0,
      model: 'gpt-5.3-codex',
    });
  });

  test('createGateway wires direct dispatch when protocol matches and records traceId + harnessId', async () => {
    const usages: UsageEvent[] = [];
    const traces: GatewayTrace[] = [];
    let upstreamPayload: Record<string, unknown> = {};
    let upstreamHeaders: Record<string, string> = {};

    const hooks: GatewayHooks = {
      authenticate: async () => ({ userId: 'u1', accountId: 'a1', projectId: 'p1' }),
      resolveUpstream: async () => [
        {
          provider: 'aicodewith',
          kind: 'anthropic',
          baseUrl: 'https://api.aicodewith.com/v1',
          apiKey: 'synthetic-key',
          billingMode: 'none',
          markup: 0,
          resolvedModel: 'claude-sonnet-4-6',
        },
      ],
      assertBillingActive: async () => {},
      recordUsage: async (event) => {
        usages.push(event);
      },
      recordTrace: async (trace) => {
        traces.push(trace);
      },
    };

    const fetchImpl: FetchImpl = async (_url, init) => {
      upstreamPayload = JSON.parse(String(init.body)) as Record<string, unknown>;
      upstreamHeaders = init.headers as Record<string, string>;
      return new Response(
        JSON.stringify({
          id: 'msg_non_stream',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 15, output_tokens: 5, cache_read_input_tokens: 30 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const gw = createGateway(hooks, { fetchImpl, logger: silentLogger });
    const res = await gw.messages({
      authorization: 'Bearer tok',
      rawBody: JSON.stringify({
        model: 'aicodewith/claude-sonnet-4-6',
        max_tokens: 128,
        system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: 'hi' }],
      }),
      headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' },
      origin: {
        harnessId: 'claude-code',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      },
    });

    expect(res.status).toBe(200);
    expect(upstreamPayload.model).toBe('claude-sonnet-4-6');
    expect(upstreamPayload.system).toEqual([
      { type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } },
    ]);
    expect(upstreamHeaders['anthropic-beta']).toBe('prompt-caching-2024-07-31');
    expect(upstreamHeaders.traceparent).toBe('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
    expect(upstreamHeaders['x-request-id']).toMatch(/^req_/);

    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({
      promptTokens: 45,
      completionTokens: 5,
      cachedTokens: 30,
    });
    expect(traces).toHaveLength(1);
    expect(traces[0]?.metadata).toMatchObject({
      harnessId: 'claude-code',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    });
  });

  test('fallback chain + admitCharge + routeMemory hold/release works on direct dispatch', async () => {
    const byokPrimary: UpstreamDescriptor = {
      provider: 'anthropic-byok',
      kind: 'anthropic',
      baseUrl: 'https://primary.anthropic.test/v1',
      apiKey: 'byok-key',
      billingMode: 'none',
      markup: 0,
      resolvedModel: 'claude-sonnet-4-6',
    };
    const managedFallback: UpstreamDescriptor = {
      provider: 'aicodewith',
      publicProvider: 'kortix',
      kind: 'anthropic',
      baseUrl: 'https://fallback.anthropic.test/v1',
      apiKey: 'managed-key',
      billingMode: 'credits',
      markup: 1.2,
      resolvedModel: 'claude-haiku-4-5-upstream',
    };

    let primaryStatus = 503;
    let fallbackStatus = 200;
    let billingChecks = 0;
    const calledUrls: string[] = [];
    const traces: GatewayTrace[] = [];

    const hooks: GatewayHooks = {
      authenticate: async () => ({ userId: 'u1', accountId: 'a1', projectId: 'p1', sessionId: 's1' }),
      resolveRoute: async () => ({
        policyId: 'project:default',
        primaryModel: 'claude-sonnet-4-6',
        fallbackModels: ['claude-haiku-4-5'],
        fallbackOn: 'transient',
      }),
      resolveUpstream: async (_principal, model) =>
        model === 'claude-sonnet-4-6' ? [byokPrimary] : [managedFallback],
      assertBillingActive: async () => {
        billingChecks += 1;
        return { holdUsd: 0.01 };
      },
      recordUsage: async () => {},
      recordTrace: async (trace) => {
        traces.push(trace);
      },
    };

    const fetchImpl: FetchImpl = async (url) => {
      calledUrls.push(String(url));
      const isPrimary = String(url).includes('primary.anthropic.test');
      const status = isPrimary ? primaryStatus : fallbackStatus;
      if (status !== 200) {
        return new Response(JSON.stringify({ error: { message: 'overloaded' } }), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: isPrimary ? 'claude-sonnet-4-6' : 'claude-haiku-4-5-upstream',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 3 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const gw = createGateway(hooks, { fetchImpl, logger: silentLogger });
    const send = () =>
      gw.messages({
        authorization: 'Bearer tok',
        rawBody: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 32,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });

    // 1. Primary fails 503 -> admitCharge runs before paid fallback -> routeMemory holds fallback.
    const first = await send();
    expect(first.status).toBe(200);
    expect(first.headers.get('x-kortix-model')).toBe('claude-haiku-4-5');
    expect(billingChecks).toBe(1);
    expect(calledUrls).toEqual([
      'https://primary.anthropic.test/v1/messages',
      'https://fallback.anthropic.test/v1/messages',
    ]);
    expect(traces.at(-1)).toMatchObject({
      servedModel: 'claude-haiku-4-5',
      fallbackFrom: 'claude-sonnet-4-6',
    });

    // 2. Route memory is held: next request goes straight to fallback without probing primary first.
    calledUrls.length = 0;
    const second = await send();
    expect(second.status).toBe(200);
    expect(calledUrls).toEqual(['https://fallback.anthropic.test/v1/messages']);

    // 3. Fallback fails while primary recovered -> held chain tries primary last and releases hold.
    calledUrls.length = 0;
    fallbackStatus = 503;
    primaryStatus = 200;
    const third = await send();
    expect(third.status).toBe(200);
    expect(third.headers.get('x-kortix-model')).toBe('claude-sonnet-4-6');
    expect(calledUrls).toEqual([
      'https://fallback.anthropic.test/v1/messages',
      'https://primary.anthropic.test/v1/messages',
    ]);

    // 4. Hold was released: next request goes straight to primary.
    calledUrls.length = 0;
    const fourth = await send();
    expect(fourth.status).toBe(200);
    expect(calledUrls).toEqual(['https://primary.anthropic.test/v1/messages']);
  });

  test('direct dispatch hands off cleanly to edge translator when fallback candidate is non-direct protocol', async () => {
    const directPrimary: UpstreamDescriptor = {
      provider: 'anthropic',
      kind: 'anthropic',
      baseUrl: 'https://direct.anthropic.test/v1',
      apiKey: 'k1',
      billingMode: 'none',
      markup: 0,
      resolvedModel: 'claude-sonnet-4-6',
    };
    const chatFallback: UpstreamDescriptor = {
      provider: 'openrouter',
      kind: 'openai-compat',
      baseUrl: 'https://openrouter.test/v1',
      apiKey: 'k2',
      billingMode: 'credits',
      markup: 1,
      resolvedModel: 'openai/gpt-5',
    };

    const calledUrls: string[] = [];
    const gw = createGateway(
      {
        authenticate: async () => ({ userId: 'u1', accountId: 'a1', projectId: 'p1', sessionId: 's1' }),
        resolveRoute: async () => ({
          policyId: 'project:default',
          primaryModel: 'claude-sonnet-4-6',
          fallbackModels: ['gpt-5'],
          fallbackOn: 'transient',
        }),
        resolveUpstream: async (_p, model) =>
          model === 'claude-sonnet-4-6' ? [directPrimary] : [chatFallback],
        assertBillingActive: async () => {},
        recordUsage: async () => {},
        recordTrace: async () => {},
      },
      {
        logger: silentLogger,
        fetchImpl: async (url) => {
          calledUrls.push(String(url));
          if (String(url).includes('direct.anthropic.test')) {
            return new Response('unavailable', { status: 503 });
          }
          return new Response(
            JSON.stringify({
              id: 'chatcmpl-fallback',
              model: 'gpt-5',
              choices: [{ index: 0, message: { role: 'assistant', content: 'translated fallback ok' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 4 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    );

    const res = await gw.messages({
      authorization: 'Bearer tok',
      rawBody: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(calledUrls).toEqual([
      'https://direct.anthropic.test/v1/messages',
      'https://openrouter.test/v1/chat/completions',
    ]);
    const body = (await res.json()) as { type: string; content: Array<{ text: string }> };
    expect(body.type).toBe('message');
    expect(body.content[0]?.text).toBe('translated fallback ok');

    // Second request uses routeMemory hold and starts directly on the translated fallback.
    calledUrls.length = 0;
    const second = await gw.messages({
      authorization: 'Bearer tok',
      rawBody: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi again' }],
      }),
    });
    expect(second.status).toBe(200);
    expect(calledUrls).toEqual(['https://openrouter.test/v1/chat/completions']);
  });

  test('publicProvider redacts upstream headers, masks model and in-band errors, and masks non-2xx error text', async () => {
    const managed: UpstreamDescriptor = {
      provider: 'aicodewith',
      publicProvider: 'kortix',
      kind: 'anthropic',
      baseUrl: 'https://secret-upstream.test/v1',
      apiKey: 'secret-key',
      billingMode: 'credits',
      markup: 1,
      resolvedModel: 'claude-sonnet-4-6-internal-id',
    };

    // Streaming 200: strips upstream headers & comments, masks message.model and in-band error.
    const sse =
      ': OPENROUTER SECRET COMMENT\n\n' +
      'event: message_start\n' +
      'data: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-6-internal-id","provider":"aicodewith","usage":{"input_tokens":10,"output_tokens":0}}}\n\n' +
      'event: error\n' +
      'data: {"type":"error","error":{"type":"overloaded_error","message":"aicodewith secret upstream node overloaded"}}\n\n';

    const streamRes = await executeDirectDispatch({
      protocol: 'anthropic-messages',
      body: { model: 'kortix/sonnet', stream: true, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] },
      descriptor: managed,
      requestedModel: 'kortix/sonnet',
      routedModel: 'kortix/sonnet',
      requestId: 'req_pub_stream',
      logger: silentLogger,
      fetchImpl: async () =>
        new Response(sse, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            'x-request-id': 'upstream-secret-req-id',
            'anthropic-organization-id': 'org_secret',
            'x-upstream-provider': 'aicodewith',
          },
        }),
      settle: async () => {},
    });

    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toBe('text/event-stream');
    expect(streamRes.headers.get('cache-control')).toBe('no-cache');
    expect(streamRes.headers.get('x-kortix-model')).toBe('kortix/sonnet');
    expect(streamRes.headers.get('x-request-id')).toBeNull();
    expect(streamRes.headers.get('anthropic-organization-id')).toBeNull();
    expect(streamRes.headers.get('x-upstream-provider')).toBeNull();

    const streamText = await streamRes.text();
    expect(streamText).not.toContain('OPENROUTER SECRET COMMENT');
    expect(streamText).not.toContain('claude-sonnet-4-6-internal-id');
    expect(streamText).not.toContain('aicodewith');
    expect(streamText).toContain('"model":"kortix/sonnet"');
    expect(streamText).toContain('kortix/sonnet is temporarily unavailable.');

    // Non-streaming 200: strips upstream headers and masks body model/provider.
    const jsonRes = await executeDirectDispatch({
      protocol: 'anthropic-messages',
      body: { model: 'kortix/sonnet', stream: false, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] },
      descriptor: managed,
      requestedModel: 'kortix/sonnet',
      routedModel: 'kortix/sonnet',
      requestId: 'req_pub_json',
      logger: silentLogger,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            id: 'msg_2',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6-internal-id',
            provider: 'aicodewith',
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 5, output_tokens: 2 },
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-request-id': 'upstream-req-2',
            },
          },
        ),
      settle: async () => {},
    });
    expect(jsonRes.headers.get('x-request-id')).toBeNull();
    const jsonBody = (await jsonRes.json()) as Record<string, unknown>;
    expect(jsonBody.model).toBe('kortix/sonnet');
    expect(jsonBody.provider).toBeUndefined();

    // Non-2xx 502 with upstream leak -> redacted to 503 public error.
    const errRes = await executeDirectDispatch({
      protocol: 'anthropic-messages',
      body: { model: 'kortix/sonnet', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] },
      descriptor: managed,
      requestedModel: 'kortix/sonnet',
      routedModel: 'kortix/sonnet',
      requestId: 'req_pub_err',
      logger: silentLogger,
      fetchImpl: async () =>
        new Response('aicodewith secret error details', {
          status: 502,
          headers: { 'x-request-id': 'upstream-secret-id' },
        }),
      settle: async () => {},
    });
    expect(errRes.status).toBe(503);
    expect(errRes.headers.get('x-request-id')).toBeNull();
    const errText = await errRes.text();
    expect(errText).not.toContain('aicodewith');
    expect(errText).toContain('kortix/sonnet is temporarily unavailable.');
  });

  test('429 and 503 preserve retry-after in protocolErrorResponse and executeDirectDispatch', async () => {
    const direct429 = protocolErrorResponse('anthropic-messages', 429, 'rate limited', 14);
    expect(direct429.status).toBe(429);
    expect(direct429.headers.get('retry-after')).toBe('14');

    const direct503 = protocolErrorResponse('openai-responses', 503, 'busy', 90);
    expect(direct503.status).toBe(503);
    expect(direct503.headers.get('retry-after')).toBe('60');

    const managed: UpstreamDescriptor = {
      provider: 'aicodewith',
      publicProvider: 'kortix',
      kind: 'openai-responses',
      baseUrl: 'https://api.aicodewith.com/chatgpt/v1',
      apiKey: 'k1',
      billingMode: 'credits',
      markup: 1,
      resolvedModel: 'gpt-5.3-codex',
    };

    const res429 = await executeDirectDispatch({
      protocol: 'openai-responses',
      body: { model: 'kortix/codex', input: 'hi' },
      descriptor: managed,
      requestedModel: 'kortix/codex',
      routedModel: 'kortix/codex',
      requestId: 'req_429',
      logger: silentLogger,
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: 'too many requests' } }), {
          status: 429,
          headers: { 'retry-after': '17', 'x-secret': 'leak' },
        }),
      settle: async () => {},
    });
    expect(res429.status).toBe(429);
    expect(res429.headers.get('retry-after')).toBe('17');
    expect(res429.headers.get('x-secret')).toBeNull();
  });

  test('relayDirectStream emits : keep-alive\\n\\n heartbeats during silent pauses without breaking events', async () => {
    const encoder = new TextEncoder();
    const upstream = new ReadableStream<Uint8Array>({
      async start(controller) {
        // Silent prefill pause (~55ms) before first event -> emits >=2 heartbeats at 15ms.
        await Bun.sleep(55);
        controller.enqueue(
          encoder.encode(
            'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"claude-sonnet-4-6","usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
          ),
        );
        // Mid-stream silent thinking pause (~40ms) between complete events -> emits heartbeat(s).
        await Bun.sleep(40);
        controller.enqueue(
          encoder.encode(
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
          ),
        );
        controller.close();
      },
    });

    const settled: Array<{ error: unknown }> = [];
    const stream = relayDirectStream({
      upstreamBody: upstream,
      protocol: 'anthropic-messages',
      inactivityTimeoutMs: 500,
      heartbeatMs: 15,
      settle: async (_usage, streamError) => {
        settled.push({ error: streamError });
      },
    });

    const output = await new Response(stream).text();
    const heartbeats = output.match(/: keep-alive\n\n/g) ?? [];
    expect(heartbeats.length).toBeGreaterThanOrEqual(2);
    expect(output).toContain('event: message_start\n');
    expect(output).toContain('event: message_stop\n');
    expect(settled).toHaveLength(1);
    expect(settled[0]?.error).toBeNull();
  });
});
