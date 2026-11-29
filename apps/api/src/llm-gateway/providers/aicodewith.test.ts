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
  AICODEWITH_ENV_VAR,
  DEFAULT_AICODEWITH_BASE_URL,
  aicodewithCatalog,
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

  test('maps claude-* models to anthropic /v1', () => {
    expect(aicodewithProvider.supportedApis('claude-sonnet-4-6')).toEqual([
      'anthropic-messages',
      'openai-chat',
    ]);
    const descriptor = aicodewithProvider.resolveDescriptor('claude-sonnet-4-6', 'test-key-1');
    expect(descriptor).toMatchObject({
      provider: 'aicodewith',
      kind: 'anthropic',
      baseUrl: `${DEFAULT_AICODEWITH_BASE_URL}/v1`,
      apiKey: 'test-key-1',
      billingMode: 'none',
      markup: 0,
      resolvedModel: 'claude-sonnet-4-6',
      npm: '@ai-sdk/anthropic',
    });
    expect(resolveCatalogUpstream('aicodewith', 'claude-opus-4-6')).toEqual({
      kind: 'anthropic',
      envVar: AICODEWITH_ENV_VAR,
      baseUrl: `${DEFAULT_AICODEWITH_BASE_URL}/v1`,
      npm: '@ai-sdk/anthropic',
    });
  });

  test('maps gpt-5* and codex-* models to openai-responses /chatgpt/v1', () => {
    for (const model of ['gpt-5.3-codex', 'codex-mini-latest', 'aicodewith/gpt-5.2']) {
      expect(aicodewithProvider.supportedApis(model)).toEqual([
        'openai-responses',
        'openai-chat',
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
    expect(resolveCatalogUpstream('aicodewith', 'gpt-5.3-codex')).toEqual({
      kind: 'openai-responses',
      envVar: AICODEWITH_ENV_VAR,
      baseUrl: `${DEFAULT_AICODEWITH_BASE_URL}/chatgpt/v1`,
      npm: '@ai-sdk/openai',
    });
  });

  test('maps deepseek-* and other compatible models to openai-compat /v1', () => {
    for (const model of ['deepseek-chat', 'deepseek-reasoner', 'qwen3-coder']) {
      expect(aicodewithProvider.supportedApis(model)).toEqual(['openai-chat']);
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
    expect(resolveCatalogUpstream('aicodewith', 'deepseek-chat')).toEqual({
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
      aicodewithProvider.resolveDescriptor('claude-sonnet-4-6', 'k').baseUrl,
    ).toBe('https://proxy.aicodewith.test/v1');
    expect(
      aicodewithProvider.resolveDescriptor('gpt-5.3-codex', 'k').baseUrl,
    ).toBe('https://proxy.aicodewith.test/chatgpt/v1');
    expect(
      aicodewithProvider.resolveDescriptor('claude-sonnet-4-6', 'k', 'https://override.test/').baseUrl,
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

  test('catalog entries include wire_apis for each protocol family', () => {
    const catalog = aicodewithCatalog();
    expect(catalog['aicodewith/claude-opus-4-6']?.wire_apis).toEqual([
      'anthropic-messages',
      'openai-chat',
    ]);
    expect(catalog['aicodewith/gpt-5.3-codex']?.wire_apis).toEqual([
      'openai-responses',
      'openai-chat',
    ]);
    expect(catalog['aicodewith/deepseek-chat']?.wire_apis).toEqual(['openai-chat']);
  });

  test('aicodewith is discoverable in gatewayModelCatalog, picker-catalog, and credential move mappings', () => {
    const projectCatalog = gatewayModelCatalog('proj-1');
    expect(projectCatalog['aicodewith/claude-opus-4-6']).toMatchObject({
      provider: 'aicodewith',
      provider_name: 'AICodeWith',
    });
    expect(gatewayModelCatalog(undefined)['aicodewith/claude-opus-4-6']).toBeUndefined();

    expect(isProviderConnected('aicodewith', new Set(['AICODEWITH_API_KEY']))).toBe(true);
    expect(flagshipRefForEnvVar('AICODEWITH_API_KEY')).toMatch(/^aicodewith\//);
    expect(labelForModelRef('aicodewith/claude-opus-4-6')).toBe('Claude Opus 4.6 (AICodeWith)');
    expect(
      connectedByokPickerModels(new Set(['AICODEWITH_API_KEY'])).some((m) => m.provider === 'aicodewith'),
    ).toBe(true);
    expect(llmCredentialTargetOf('AICODEWITH_API_KEY', [])).toEqual({
      providerId: 'aicodewith',
      kind: 'key',
    });
  });
});
