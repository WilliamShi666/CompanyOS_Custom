import { beforeEach, describe, expect, test } from 'bun:test';
import {
  canonicalProviderForAicodewithModel,
  clearAicodewithModelsCache,
  defaultEnabledAicodewithModelIds,
  deriveAicodewithDisplayName,
  deriveAicodewithFamily,
  enrichAicodewithCatalogFromIds,
  getCachedAicodewithModelIds,
  isAicodewithChatModelId,
  loadAicodewithCatalogModels,
} from './aicodewith-models';

const SAMPLE_LIVE_MODELS = [
  // Chat models
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-opus-4-6',
  'claude-sonnet-4-6',
  'claude-haiku-4-5-20251001',
  'gpt-6.2-sol',
  'gpt-6.2-astra',
  'gpt-6.1-sol',
  'gpt-5.6-sol',
  'deepseek-v4-pro',
  'deepseek-flash',
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-3.8-flash',
  'gemini-3-flash-preview',
  'grok-4.7',
  'grok-4.7-build-fast',
  'grok-4.6',
  'glm-5.3',
  'glm-5.2',
  'glm-5.1',
  'kimi-k3.1-pro',
  'kimi-k3',
  'kimi-k2.7-code',
  'kimi-k2.6',
  'minimax-m3.1-flash',
  // Non-chat media / social / embedding / audio models that must be filtered out
  'gpt-image-1',
  'nano-banana-pro',
  'seedance-1-pro',
  'minimax-h3-video',
  'veo-3',
  'wan-2.1',
  'grok-imagine-image',
  'seedream-3',
  'tiktok',
  'instagram',
  'twitter',
  'youtube',
  'threads',
  'reddit',
  'linkedin',
  'lemon8',
  'xiaohongshu',
  'jev-render-v1',
  'text-embedding-3-large',
  'whisper-1',
  'tts-1-hd',
  'omni-moderation-latest',
  'dall-e-3',
];

function modelsPayload(ids: readonly string[]) {
  return {
    object: 'list',
    data: ids.map((id) => ({ id, object: 'model', created: 1_760_000_000, owned_by: 'aicodewith' })),
  };
}

let calls: Array<{ url: string; auth: string | null }> = [];
let answer: () => Response = () => Response.json(modelsPayload(SAMPLE_LIVE_MODELS));

const fakeFetch = async (url: string, init?: RequestInit) => {
  calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
  return answer();
};

beforeEach(() => {
  calls = [];
  answer = () => Response.json(modelsPayload(SAMPLE_LIVE_MODELS));
  clearAicodewithModelsCache();
});

describe('isAicodewithChatModelId', () => {
  test('accepts live chat models and rejects media, social, embedding, audio, and moderation models', () => {
    for (const id of [
      'claude-opus-5-5',
      'claude-fable-5-2',
      'gpt-6.2-sol',
      'deepseek-v4-pro',
      'deepseek-flash',
      'gemini-4-neon',
      'grok-4.7-build-fast',
      'glm-5.3',
      'kimi-k3.1-pro',
      'minimax-m3.1-flash',
      'qwen3-coder',
    ]) {
      expect(isAicodewithChatModelId(id)).toBe(true);
    }

    for (const nonChat of [
      'gpt-image-1',
      'gpt-image-1.5',
      'nano-banana',
      'nano-banana-pro',
      'seedance-1-pro',
      'minimax-h3',
      'minimax-h3-pro',
      'veo-3',
      'wan-2.1',
      'grok-imagine-image',
      'grok-imagine-image-pro',
      'seedream-3',
      'tiktok',
      'instagram',
      'twitter',
      'youtube',
      'threads',
      'reddit',
      'linkedin',
      'lemon8',
      'xiaohongshu',
      'jev-alpha',
      'text-embedding-3-large',
      'whisper-1',
      'tts-1',
      'gpt-4o-mini-tts',
      'omni-moderation-latest',
      'dall-e-3',
      '',
      '   ',
    ]) {
      expect(isAicodewithChatModelId(nonChat)).toBe(false);
    }
  });
});

describe('canonicalProviderForAicodewithModel & heuristics', () => {
  test('maps prefixes to canonical models.dev provider ids', () => {
    expect(canonicalProviderForAicodewithModel('claude-opus-5-5')).toBe('anthropic');
    expect(canonicalProviderForAicodewithModel('gpt-6.2-sol')).toBe('openai');
    expect(canonicalProviderForAicodewithModel('codex-mini-latest')).toBe('openai');
    expect(canonicalProviderForAicodewithModel('o1-pro')).toBe('openai');
    expect(canonicalProviderForAicodewithModel('o3-mini')).toBe('openai');
    expect(canonicalProviderForAicodewithModel('o4-mini')).toBe('openai');
    expect(canonicalProviderForAicodewithModel('gemini-4-neon')).toBe('google');
    expect(canonicalProviderForAicodewithModel('deepseek-v4-pro')).toBe('deepseek');
    expect(canonicalProviderForAicodewithModel('grok-4.7')).toBe('xai');
    expect(canonicalProviderForAicodewithModel('glm-5.3')).toBe('zhipuai');
    expect(canonicalProviderForAicodewithModel('kimi-k3.1-pro')).toBe('moonshotai');
    expect(canonicalProviderForAicodewithModel('minimax-m3.1-flash')).toBe('minimax');
    expect(canonicalProviderForAicodewithModel('qwen3-coder')).toBe('alibaba');
    expect(canonicalProviderForAicodewithModel('mystery-model')).toBeNull();
  });

  test('derives clean display names and families for brand-new models not yet in models.dev', () => {
    expect(deriveAicodewithDisplayName('claude-fable-5-2')).toBe('Claude Fable 5.2');
    expect(deriveAicodewithDisplayName('gpt-6.2-sol')).toBe('GPT-6.2 Sol');
    expect(deriveAicodewithDisplayName('gemini-4-neon')).toBe('Gemini 4 Neon');
    expect(deriveAicodewithDisplayName('grok-4.7-build-fast')).toBe('Grok 4.7 Build Fast');
    expect(deriveAicodewithDisplayName('kimi-k3.1-pro')).toBe('Kimi K3.1 Pro');
    expect(deriveAicodewithDisplayName('glm-5.3')).toBe('GLM-5.3');

    expect(deriveAicodewithFamily('claude-fable-5-2')).toBe('claude-fable');
    expect(deriveAicodewithFamily('gpt-6.2-sol')).toBe('gpt-sol');
    expect(deriveAicodewithFamily('gemini-4-neon')).toBe('gemini-neon');
    expect(deriveAicodewithFamily('kimi-k3.1-pro')).toBe('kimi-k3');
  });
});

describe('loadAicodewithCatalogModels', () => {
  test('fetches /v1/models, filters non-chat entries, enriches from models.dev, and stamps wire_apis', async () => {
    const models = await loadAicodewithCatalogModels({
      apiKey: 'acw-live-key',
      baseUrl: 'https://api.aicodewith.test/',
      fetchImpl: fakeFetch,
      now: 1_000,
    });

    expect(calls).toEqual([
      { url: 'https://api.aicodewith.test/v1/models', auth: 'Bearer acw-live-key' },
    ]);

    // Non-chat models are filtered out.
    expect(models['aicodewith/gpt-image-1']).toBeUndefined();
    expect(models['aicodewith/tiktok']).toBeUndefined();
    expect(models['aicodewith/text-embedding-3-large']).toBeUndefined();
    expect(models['aicodewith/veo-3']).toBeUndefined();

    // Known models.dev model enriched with release date, family, limits, and protocol wire_apis.
    expect(models['aicodewith/claude-sonnet-5-5']).toMatchObject({
      name: 'Claude Sonnet 5.5',
      provider: 'aicodewith',
      provider_name: 'AICodeWith',
      family: 'claude-sonnet',
      reasoning: true,
      tool_call: true,
      wire_apis: ['anthropic-messages'],
    });
    expect(models['aicodewith/claude-sonnet-5-5']?.released).toBeTruthy();

    // Brand-new models not yet in models.dev get clean fallback metadata + generous limits.
    expect(models['aicodewith/gpt-6.2-sol']).toMatchObject({
      name: 'GPT-6.2 Sol',
      provider: 'aicodewith',
      provider_name: 'AICodeWith',
      family: 'gpt-sol',
      reasoning: true,
      tool_call: true,
      wire_apis: ['openai-chat', 'openai-responses', 'anthropic-messages'],
    });
    expect(models['aicodewith/gpt-6.2-sol']?.limit?.context).toBeGreaterThanOrEqual(1_000_000);

    expect(models['aicodewith/gemini-4-neon']).toMatchObject({
      name: 'Gemini 4 Neon',
      provider: 'aicodewith',
      provider_name: 'AICodeWith',
      family: 'gemini-neon',
      reasoning: true,
      tool_call: true,
      wire_apis: ['openai-chat', 'openai-responses', 'anthropic-messages'],
    });

    expect(getCachedAicodewithModelIds('https://api.aicodewith.test')).toContain('claude-sonnet-5-5');
    expect(getCachedAicodewithModelIds('https://api.aicodewith.test')).not.toContain('tiktok');
  });

  test('caches per (baseUrl, sha256(apiKey)) for 5 min and separates distinct credentials', async () => {
    await loadAicodewithCatalogModels({ apiKey: 'key-a', fetchImpl: fakeFetch, now: 0 });
    await loadAicodewithCatalogModels({ apiKey: 'key-a', fetchImpl: fakeFetch, now: 299_999 });
    expect(calls).toHaveLength(1);

    await loadAicodewithCatalogModels({ apiKey: 'key-b', fetchImpl: fakeFetch, now: 10 });
    expect(calls).toHaveLength(2);

    await loadAicodewithCatalogModels({ apiKey: 'key-a', fetchImpl: fakeFetch, now: 300_000 });
    expect(calls.map((c) => c.auth)).toEqual(['Bearer key-a', 'Bearer key-b', 'Bearer key-a']);
  });

  test('keeps last-known-good live models on transient 5xx error, and evicts cache on 401/403', async () => {
    answer = () => Response.json(modelsPayload(['claude-fable-5-2', 'deepseek-flash']));
    const initial = await loadAicodewithCatalogModels({ apiKey: 'key-1', fetchImpl: fakeFetch, now: 0 });
    expect(Object.keys(initial)).toEqual(['aicodewith/claude-fable-5-2', 'aicodewith/deepseek-flash']);

    // Transient 503 after TTL keeps last-known-good.
    answer = () => new Response('upstream error', { status: 503 });
    const duringOutage = await loadAicodewithCatalogModels({ apiKey: 'key-1', fetchImpl: fakeFetch, now: 400_000 });
    expect(Object.keys(duringOutage)).toEqual(['aicodewith/claude-fable-5-2', 'aicodewith/deepseek-flash']);
    expect(getCachedAicodewithModelIds()).toEqual(['claude-fable-5-2', 'deepseek-flash']);

    // 401 evicts cache and falls back to enriched static catalog.
    answer = () => new Response('unauthorized', { status: 401 });
    const afterReject = await loadAicodewithCatalogModels({ apiKey: 'key-1', fetchImpl: fakeFetch, now: 800_000 });
    expect(getCachedAicodewithModelIds()).toBeNull();
    expect(afterReject['aicodewith/claude-fable-5-2']).toBeUndefined();
    expect(afterReject['aicodewith/claude-sonnet-5-5']).toBeDefined();
    expect(afterReject['aicodewith/deepseek-flash']).toBeDefined();
  });

  test('falls back to enriched static catalog when cold fetch fails or returns empty', async () => {
    answer = () => Response.json({ object: 'list', data: [] });
    const emptyFallback = await loadAicodewithCatalogModels({ apiKey: 'key-empty', fetchImpl: fakeFetch, now: 0 });
    expect(emptyFallback['aicodewith/claude-sonnet-5-5']?.released).toBeTruthy();
    expect(emptyFallback['aicodewith/gpt-6.2-sol']).toBeDefined();
    expect(emptyFallback['aicodewith/deepseek-flash']).toBeDefined();

    const networkFail = await loadAicodewithCatalogModels({
      apiKey: 'key-net',
      fetchImpl: async () => {
        throw new TypeError('network down');
      },
      now: 0,
    });
    expect(networkFail['aicodewith/claude-opus-5-5']).toBeDefined();
    expect(networkFail['aicodewith/kimi-k3.1-pro']).toBeDefined();
  });
});

describe('defaultEnabledAicodewithModelIds', () => {
  test('enables newest model per family (including brand-new undated models) and hides old/dated snapshots', () => {
    const catalog = enrichAicodewithCatalogFromIds(SAMPLE_LIVE_MODELS);
    const enabled = new Set(defaultEnabledAicodewithModelIds(catalog));

    for (const expectedEnabled of [
      'aicodewith/claude-opus-5-5',
      'aicodewith/claude-sonnet-5-5',
      'aicodewith/claude-haiku-5-5',
      'aicodewith/claude-fable-5-2',
      'aicodewith/gpt-6.2-sol',
      'aicodewith/gpt-6.2-astra',
      'aicodewith/deepseek-v4-pro',
      'aicodewith/deepseek-flash',
      'aicodewith/gemini-4-neon',
      'aicodewith/gemini-4-argon',
      'aicodewith/gemini-3.8-flash',
      'aicodewith/glm-5.3',
      'aicodewith/kimi-k3.1-pro',
      'aicodewith/kimi-k2.7-code',
      'aicodewith/minimax-m3.1-flash',
      'aicodewith/grok-4.7',
    ]) {
      expect(enabled.has(expectedEnabled)).toBe(true);
    }

    for (const expectedDisabled of [
      'aicodewith/claude-opus-4-6',
      'aicodewith/claude-sonnet-4-6',
      'aicodewith/claude-haiku-4-5-20251001',
      'aicodewith/claude-fable-5-1',
      'aicodewith/gpt-6.1-sol',
      'aicodewith/gpt-5.6-sol',
      'aicodewith/gemini-3-flash-preview',
      'aicodewith/grok-4.6',
      'aicodewith/glm-5.2',
      'aicodewith/glm-5.1',
      'aicodewith/kimi-k3',
      'aicodewith/kimi-k2.6',
    ]) {
      expect(enabled.has(expectedDisabled)).toBe(false);
    }
  });
});
