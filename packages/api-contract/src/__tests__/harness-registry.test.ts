import { describe, expect, test } from 'bun:test';
import {
  HARNESS_IDS,
  HARNESS_REGISTRY,
  HarnessIdSchema,
  SubagentIsolationSchema,
  WireDialectSchema,
  defaultHarnessDisplayName,
  isModelCompatibleWithHarness,
  validateHarnessOptions,
} from '../harness-registry';

describe('harness-registry', () => {
  test('registers all 6 harnesses with exact display names', () => {
    expect(HARNESS_IDS).toEqual([
      'pi',
      'pi-minimal',
      'claude-code',
      'codex',
      'deepseek-harness',
      'hermes',
    ]);
    expect(defaultHarnessDisplayName('pi')).toBe('Roys Alpha');
    expect(defaultHarnessDisplayName('pi-minimal')).toBe('Pi');
    expect(defaultHarnessDisplayName('claude-code')).toBe('Claude Code');
    expect(defaultHarnessDisplayName('codex')).toBe('Codex');
    expect(defaultHarnessDisplayName('deepseek-harness')).toBe('DeepSeek Harness');
    expect(defaultHarnessDisplayName('hermes')).toBe('Hermes');

    for (const id of HARNESS_IDS) {
      expect(HarnessIdSchema.parse(id)).toBe(id);
      expect(HARNESS_REGISTRY[id].id).toBe(id);
      for (const api of HARNESS_REGISTRY[id].supportedApis) {
        expect(WireDialectSchema.parse(api)).toBe(api);
      }
    }
  });

  test('validates strict per-harness options and rejects unknown keys or plugins', () => {
    expect(validateHarnessOptions('pi', undefined).success).toBe(true);
    expect(validateHarnessOptions('pi', { codemode: 'only', context: 'record' }).success).toBe(true);
    expect(validateHarnessOptions('pi', { unknown: true }).success).toBe(false);

    expect(validateHarnessOptions('pi-minimal', { context: 'summary' }).success).toBe(true);
    expect(validateHarnessOptions('pi-minimal', { codemode: 'on' }).success).toBe(false);

    expect(
      validateHarnessOptions('claude-code', {
        permission_mode: 'acceptEdits',
        max_turns: 50,
        thinking_budget: 0,
      }).success,
    ).toBe(true);
    expect(validateHarnessOptions('claude-code', { max_turns: 201 }).success).toBe(false);

    expect(
      validateHarnessOptions('codex', {
        approval_policy: 'on-request',
        sandbox_mode: 'workspace-write',
        reasoning_effort: 'high',
      }).success,
    ).toBe(true);
    expect(validateHarnessOptions('codex', { approval_policy: 'always' }).success).toBe(false);

    expect(
      validateHarnessOptions('deepseek-harness', {
        mode: 'code',
        plugins: ['dsh-agent-teams', 'billion-context'],
      }).success,
    ).toBe(true);
    expect(
      validateHarnessOptions('deepseek-harness', {
        plugins: ['unapproved-plugin'],
      }).success,
    ).toBe(false);

    expect(
      validateHarnessOptions('hermes', {
        profile: 'default',
        enabled_toolsets: ['shell', 'files'],
      }).success,
    ).toBe(true);
    expect(validateHarnessOptions('hermes', { profile: '' }).success).toBe(false);
    expect(validateHarnessOptions('hermes', null).success).toBe(false);
  });

  test('validates ADR-9 subagent_isolation across all 6 harnesses', () => {
    for (const mode of ['separate', 'same', 'auto'] as const) {
      expect(SubagentIsolationSchema.parse(mode)).toBe(mode);
      for (const id of HARNESS_IDS) {
        expect(validateHarnessOptions(id, { subagent_isolation: mode }).success).toBe(true);
      }
    }
    expect(SubagentIsolationSchema.safeParse('isolated').success).toBe(false);
    for (const id of HARNESS_IDS) {
      expect(validateHarnessOptions(id, { subagent_isolation: 'isolated' }).success).toBe(false);
    }
  });

  test('checks model wire dialect compatibility per harness', () => {
    expect(isModelCompatibleWithHarness('claude-code', ['anthropic-messages'])).toBe(true);
    expect(isModelCompatibleWithHarness('claude-code', ['openai-chat'])).toBe(false);
    expect(isModelCompatibleWithHarness('codex', ['openai-responses'])).toBe(true);
    expect(isModelCompatibleWithHarness('codex', ['anthropic-messages'])).toBe(false);
    expect(isModelCompatibleWithHarness('pi-minimal', ['openai-chat'])).toBe(true);
    expect(isModelCompatibleWithHarness('pi-minimal', ['anthropic-messages'])).toBe(false);
    expect(isModelCompatibleWithHarness('deepseek-harness', ['anthropic-messages'])).toBe(true);
    expect(isModelCompatibleWithHarness('hermes', ['openai-responses'])).toBe(true);
    expect(isModelCompatibleWithHarness('pi', [])).toBe(false);
  });
});
