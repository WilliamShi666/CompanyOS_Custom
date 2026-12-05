import { afterEach, describe, expect, test } from 'bun:test';
import { customProviderIdError } from '../custom-providers';
import { gatewayModelCatalog } from '../models/catalog-models';
import {
  connectedByokPickerModels,
  flagshipRefForEnvVar,
  isProviderConnected,
  labelForModelRef,
} from '../models/picker-catalog';
import { resolveCatalogUpstream } from '../models/provider-registry';
import { llmCredentialTargetOf } from '../../secrets/llm-credential-move';
import {
  AICODEWITH_CLAUDE_APIS,
  AICODEWITH_ENV_VAR,
  AICODEWITH_NON_CLAUDE_APIS,
  DEFAULT_AICODEWITH_BASE_URL,
  aicodewithCatalog,
  aicodewithProtocolForModel,
  aicodewithProvider,
  normalizeAicodewithBaseUrl,
  resolveAicodewithApiKey,
} from './aicodewith';
import { getFirstClassProvider, listFirstClassProviders } from './registry';

const ORIGINAL_BASE_URL = process.env.AICODEWITH_BASE_URL;
const ORIGINAL_API_KEY = process.env.AICODEWITH_API_KEY;

afterEach(() => {
  if (ORIGINAL_BASE_URL === undefined) delete process.env.AICODEWITH_BASE_URL;
  else process.env.AICODEWITH_BASE_URL = ORIGINAL_BASE_URL;
  if (ORIGINAL_API_KEY === undefined) delete process.env.AICODEWITH_API_KEY;
  else process.env.AICODEWITH_API_KEY = ORIGINAL_API_KEY;
});

describe('First-Class Provider Registry & aicodewithProvider', () => {
  test('registers aicodewith as a first-class provider and reserves its id', () => {
    expect(getFirstClassProvider('aicodewith')).toBe(aicodewithProvider);
    expect(listFirstClassProviders().some((p) => p.id === 'aicodewith')).toBe(true);
    expect(customProviderIdError('aicodewith')).toBe('reserved_provider_id');
  });

  test('maps claude-* models to anthropic /v1 with anthropic-messages ONLY', () => {
    for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'aicodewith/claude-sonnet-4-6']) {
      expect(aicodewithProvider.supportedApis(model)).toEqual(['anthropic-messages']);
      expect(aicodewithProtocolForModel(model, DEFAULT_AICODEWITH_BASE_URL)).toEqual({
        kind: 'anthropic',
        baseUrl: `${DEFAULT_AICODEWITH_BASE_URL}/v1`,
        npm: '@ai-sdk/anthropic',
        supportedApis: AICODEWITH_CLAUDE_APIS,
      });
    }

    const descriptor = aicodewithProvider.resolveDescriptor('claude-sonnet-5-5', 'test-key-1');
    expect(descriptor).toMatchObject({
      provider: 'aicodewith',
      kind: 'anthropic',
      baseUrl: `${DEFAULT_AICODEWITH_BASE_URL}/v1`,
      apiKey: 'test-key-1',
      billingMode: 'none',
      markup: 0,
      resolvedModel: 'claude-sonnet-5-5',
      npm: '@ai-sdk/anthropic',
    });
    expect(resolveCatalogUpstream('aicodewith', 'claude-opus-5-5')).toEqual({
      kind: 'anthropic',
      envVar: AICODEWITH_ENV_VAR,
      baseUrl: `${DEFAULT_AICODEWITH_BASE_URL}/v1`,
      npm: '@ai-sdk/anthropic',
    });
  });

  test('maps gpt-5*, gpt-6*, codex-*, o1*, o3*, o4* to openai-responses /chatgpt/v1 with all 3 wire APIs', () => {
    for (const model of [
      'gpt-6.2-sol',
      'gpt-6.1-sol',
      'gpt-6-astra',
      'gpt-5.6-sol',
      'codex-mini-latest',
      'o1-pro',
      'o3-mini',
      'o4-mini',
      'aicodewith/gpt-6.2-sol',
    ]) {
      expect(aicodewithProvider.supportedApis(model)).toEqual([
        'openai-chat',
        'openai-responses',
        'anthropic-messages',
      ]);
      const descriptor = aicodewithProvider.resolveDescriptor(model, 'test-key-2');
      expect(descriptor).toMatchObject({
        provider: 'aicodewith',
        kind: 'openai-responses',
        baseUrl: `${DEFAULT_AICODEWITH_BASE_URL}/chatgpt/v1`,
        apiKey: 'test-key-2',
        billingMode: 'none',
        markup: 0,
        npm: '@ai-sdk/openai',
      });
    }
    expect(resolveCatalogUpstream('aicodewith', 'gpt-6.2-sol')).toEqual({
      kind: 'openai-responses',
      envVar: AICODEWITH_ENV_VAR,
      baseUrl: `${DEFAULT_AICODEWITH_BASE_URL}/chatgpt/v1`,
      npm: '@ai-sdk/openai',
    });
  });

  test('maps deepseek, gemini, grok, glm, kimi, minimax, qwen, gpt-4* to openai-compat /v1 with all 3 wire APIs', () => {
    for (const model of [
      'deepseek-v4-pro',
      'deepseek-flash',
      'gemini-4-neon',
      'grok-4.7',
      'glm-5.3',
      'kimi-k3.1-pro',
      'minimax-m3.1-flash',
      'qwen3-coder',
      'gpt-4o',
    ]) {
      expect(aicodewithProvider.supportedApis(model)).toEqual(AICODEWITH_NON_CLAUDE_APIS);
      const descriptor = aicodewithProvider.resolveDescriptor(model, 'test-key-3');
      expect(descriptor).toMatchObject({
        provider: 'aicodewith',
        kind: 'openai-compat',
        baseUrl: `${DEFAULT_AICODEWITH_BASE_URL}/v1`,
        apiKey: 'test-key-3',
        billingMode: 'none',
        markup: 0,
        resolvedModel: model,
        npm: '@ai-sdk/openai-compatible',
      });
    }
    expect(resolveCatalogUpstream('aicodewith', 'deepseek-flash')).toEqual({
      kind: 'openai-compat',
      envVar: AICODEWITH_ENV_VAR,
      baseUrl: `${DEFAULT_AICODEWITH_BASE_URL}/v1`,
      npm: '@ai-sdk/openai-compatible',
    });
  });

  test('normalizes AICODEWITH_BASE_URL and explicit baseUrl trailing slashes', () => {
    process.env.AICODEWITH_BASE_URL = 'https://proxy.aicodewith.test///';
    expect(normalizeAicodewithBaseUrl()).toBe('https://proxy.aicodewith.test');
    expect(
      aicodewithProvider.resolveDescriptor('claude-sonnet-5-5', 'k').baseUrl,
    ).toBe('https://proxy.aicodewith.test/v1');
    expect(
      aicodewithProvider.resolveDescriptor('gpt-6.2-sol', 'k').baseUrl,
    ).toBe('https://proxy.aicodewith.test/chatgpt/v1');
    expect(
      aicodewithProvider.resolveDescriptor('claude-sonnet-5-5', 'k', 'https://override.test/').baseUrl,
    ).toBe('https://override.test/v1');
  });

  test('prefers BYOK/pool secret over process.env.AICODEWITH_API_KEY fallback', () => {
    delete process.env.AICODEWITH_API_KEY;
    expect(resolveAicodewithApiKey(null)).toBeNull();

    process.env.AICODEWITH_API_KEY = 'env-fallback-key';
    expect(resolveAicodewithApiKey(null)).toBe('env-fallback-key');
    expect(resolveAicodewithApiKey('   ')).toBe('env-fallback-key');
    expect(resolveAicodewithApiKey('byok-pool-key')).toBe('byok-pool-key');
  });

  test('static fallback catalog drops retired slugs and ships current models with accurate wire_apis', () => {
    const catalog = aicodewithCatalog();
    expect(catalog['aicodewith/gpt-5.3-codex']).toBeUndefined();
    expect(catalog['aicodewith/codex-mini-latest']).toBeUndefined();

    expect(catalog['aicodewith/claude-opus-5-5']?.wire_apis).toEqual(['anthropic-messages']);
    expect(catalog['aicodewith/claude-sonnet-5-5']?.wire_apis).toEqual(['anthropic-messages']);
    expect(catalog['aicodewith/claude-haiku-5-5']?.wire_apis).toEqual(['anthropic-messages']);
    expect(catalog['aicodewith/claude-opus-4-6']?.wire_apis).toEqual(['anthropic-messages']);
    expect(catalog['aicodewith/claude-sonnet-4-6']?.wire_apis).toEqual(['anthropic-messages']);

    for (const nonClaude of [
      'aicodewith/gpt-6.2-sol',
      'aicodewith/gpt-6.1-sol',
      'aicodewith/deepseek-v4-pro',
      'aicodewith/deepseek-flash',
      'aicodewith/gemini-4-neon',
      'aicodewith/glm-5.3',
      'aicodewith/kimi-k3.1-pro',
      'aicodewith/minimax-m3.1-flash',
      'aicodewith/grok-4.7',
    ]) {
      expect(catalog[nonClaude]?.wire_apis).toEqual([
        'openai-chat',
        'openai-responses',
        'anthropic-messages',
      ]);
      expect(catalog[nonClaude]?.limit?.context).toBeGreaterThanOrEqual(500_000);
    }
  });

  test('aicodewith is discoverable in gatewayModelCatalog, picker-catalog, and credential move mappings', () => {
    const projectCatalog = gatewayModelCatalog('proj-1');
    expect(projectCatalog['aicodewith/claude-sonnet-5-5']).toMatchObject({
      provider: 'aicodewith',
      provider_name: 'AICodeWith',
    });
    expect(gatewayModelCatalog(undefined)['aicodewith/claude-sonnet-5-5']).toBeUndefined();

    expect(isProviderConnected('aicodewith', new Set(['AICODEWITH_API_KEY']))).toBe(true);
    expect(flagshipRefForEnvVar('AICODEWITH_API_KEY')).toMatch(/^aicodewith\//);
    expect(labelForModelRef('aicodewith/claude-sonnet-5-5')).toBe('Claude Sonnet 5.5');
    expect(
      connectedByokPickerModels(new Set(['AICODEWITH_API_KEY'])).some((m) => m.provider === 'aicodewith'),
    ).toBe(true);
    expect(llmCredentialTargetOf('AICODEWITH_API_KEY', [])).toEqual({
      providerId: 'aicodewith',
      kind: 'key',
    });
  });
});
