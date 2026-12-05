import { describe, expect, test } from 'bun:test';
import { HARNESS_IDS, isModelCompatibleWithHarness } from '@kortix/api-contract';
import {
  CLAUDE_WIRE_APIS,
  UNIVERSAL_NON_CLAUDE_WIRE_APIS,
  filterModelsForHarness,
  harnessSupportsClaudeSubscription,
  isClaudeModelId,
  wireApisForModel,
} from './wire-apis';

describe('isClaudeModelId', () => {
  test.each([
    'claude-agent/opus',
    'claude-agent/sonnet',
    'anthropic/claude-sonnet-4-6',
    'anthropic/claude-opus-4-6',
    'aicodewith/claude-sonnet-4-6',
    'aicodewith/claude-opus-4-6',
    'platinum/claude-opus-4-6',
    'openrouter/anthropic/claude-3.7-sonnet',
    'amazon-bedrock/us.anthropic.claude-sonnet-4-6-v1:0',
    'bedrock/global.anthropic.claude-opus-4-6',
    'claude-sonnet-4-6',
    'claude-opus-4-6',
    'kortix/claude-sonnet-4-6',
    'kortix/anthropic/claude-sonnet-4-6',
    'custom-1/claude-sonnet-4-6',
  ])('recognizes %s as a Claude model', (id) => {
    expect(isClaudeModelId(id)).toBe(true);
  });

  test.each([
    'codex/gpt-5.3-codex',
    'openai/gpt-5',
    'openai/gpt-4.1',
    'deepseek/deepseek-chat',
    'deepseek/deepseek-reasoner',
    'google/gemini-2.5-pro',
    'platinum/deepseek-v4.1-flash',
    'openrouter/google/gemini-2.5-pro',
    'openrouter/qwen/qwen3-coder',
    'amazon-bedrock/amazon.nova-pro-v1:0',
    'kimi-for-coding/k2',
    'minimax/minimax-m1',
    'kortix/glm-5.3-flash',
    'custom-1/my-model',
    '',
  ])('recognizes %s as non-Claude', (id) => {
    expect(isClaudeModelId(id)).toBe(false);
  });
});

describe('wireApisForModel — cross-harness policy', () => {
  test.each([
    'claude-agent/opus',
    'anthropic/claude-sonnet-4-6',
    'openrouter/anthropic/claude-3.7-sonnet',
    'amazon-bedrock/us.anthropic.claude-sonnet-4-6-v1:0',
    'platinum/claude-opus-4-6',
    'claude-sonnet-4-6',
    'kortix/claude-sonnet-4-6',
    'kortix/anthropic/claude-sonnet-4-6',
  ])('restricts Claude model %s to anthropic-messages only', (modelRef) => {
    const apis = wireApisForModel(modelRef);
    expect(apis).toEqual(CLAUDE_WIRE_APIS);
    expect(isModelCompatibleWithHarness('claude-code', apis!)).toBe(true);
    for (const h of ['pi', 'pi-minimal', 'codex', 'deepseek-harness', 'hermes'] as const) {
      expect(isModelCompatibleWithHarness(h, apis!)).toBe(false);
    }
  });

  test.each([
    'codex/gpt-5.3-codex',
    'openai/gpt-5',
    'openai/gpt-4.1',
    'deepseek/deepseek-chat',
    'deepseek/deepseek-reasoner',
    'google/gemini-2.5-pro',
    'platinum/deepseek-v4.1-flash',
    'kortix/glm-5.3-flash',
    'openrouter/qwen/qwen3-coder',
    'openrouter/deepseek/deepseek-r1',
  ])('allows non-Claude gateway model %s across all 6 harnesses', (modelRef) => {
    const apis = wireApisForModel(modelRef);
    expect(apis).toEqual(UNIVERSAL_NON_CLAUDE_WIRE_APIS);
    for (const h of HARNESS_IDS) {
      expect(isModelCompatibleWithHarness(h, apis!)).toBe(true);
    }
  });

  test('supports custom providers with universal non-Claude dialects and Claude restriction', () => {
    const customProviderIds = new Set(['my-vllm']);
    expect(wireApisForModel('my-vllm/qwen3-coder', { customProviderIds })).toEqual(
      UNIVERSAL_NON_CLAUDE_WIRE_APIS,
    );
    expect(wireApisForModel('my-vllm/claude-sonnet-4-6', { customProviderIds })).toEqual(
      CLAUDE_WIRE_APIS,
    );
  });

  test('returns null for auto and unknown unmapped models', () => {
    expect(wireApisForModel('auto')).toBeNull();
    expect(wireApisForModel('kortix/auto')).toBeNull();
    expect(wireApisForModel('nonexistent/model')).toBeNull();
  });
});

describe('harnessSupportsClaudeSubscription', () => {
  test('is true ONLY for claude-code and false for every other harness', () => {
    expect(harnessSupportsClaudeSubscription('claude-code')).toBe(true);
    for (const h of ['pi', 'pi-minimal', 'codex', 'deepseek-harness', 'hermes'] as const) {
      expect(harnessSupportsClaudeSubscription(h)).toBe(false);
    }
  });
});

describe('filterModelsForHarness', () => {
  test('filters Claude models to claude-code only and keeps non-Claude gateway models on all 6 harnesses', () => {
    const models = {
      'anthropic/claude-sonnet-4-6': { provider: 'anthropic' },
      'claude-agent/opus': { provider: 'claude-agent' },
      'deepseek/deepseek-chat': { provider: 'deepseek' },
      'codex/gpt-5.3-codex': { provider: 'codex' },
      'google/gemini-2.5-pro': { provider: 'google' },
    };

    expect(Object.keys(filterModelsForHarness(models, 'claude-code'))).toEqual([
      'anthropic/claude-sonnet-4-6',
      'claude-agent/opus',
      'deepseek/deepseek-chat',
      'codex/gpt-5.3-codex',
      'google/gemini-2.5-pro',
    ]);

    for (const h of ['pi', 'pi-minimal', 'codex', 'deepseek-harness', 'hermes'] as const) {
      expect(Object.keys(filterModelsForHarness(models, h))).toEqual([
        'deepseek/deepseek-chat',
        'codex/gpt-5.3-codex',
        'google/gemini-2.5-pro',
      ]);
    }
  });
});
