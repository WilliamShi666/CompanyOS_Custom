import { expect, test } from 'bun:test';
import * as contract from '../../../api-contract/src/harness-registry';
import * as sdk from '../index';
import * as subpath from './harness-registry';

test('SDK harness registry mirrors api-contract harnesses, display names, and supported APIs', () => {
  expect(subpath.HARNESS_IDS).toEqual(contract.HARNESS_IDS);
  expect(sdk.HARNESS_IDS).toEqual(contract.HARNESS_IDS);
  expect(subpath.WIRE_DIALECTS).toEqual(['openai-chat', 'anthropic-messages', 'openai-responses']);

  expect(subpath.defaultHarnessDisplayName('pi')).toBe('Roys Alpha');
  expect(subpath.defaultHarnessDisplayName('pi-minimal')).toBe('Pi');
  expect(subpath.defaultHarnessDisplayName('claude-code')).toBe('Claude Code');
  expect(subpath.defaultHarnessDisplayName('codex')).toBe('Codex');
  expect(subpath.defaultHarnessDisplayName('deepseek-harness')).toBe('DeepSeek Harness');
  expect(subpath.defaultHarnessDisplayName('hermes')).toBe('Hermes');

  for (const id of contract.HARNESS_IDS) {
    expect(subpath.isHarnessId(id)).toBe(true);
    expect(subpath.defaultHarnessDisplayName(id)).toBe(contract.defaultHarnessDisplayName(id));
    expect(subpath.HARNESS_REGISTRY[id]).toEqual({
      id: contract.HARNESS_REGISTRY[id].id,
      displayName: contract.HARNESS_REGISTRY[id].displayName,
      supportedApis: contract.HARNESS_REGISTRY[id].supportedApis,
    });
  }

  expect(subpath.isHarnessId('opencode')).toBe(false);
  expect(subpath.isHarnessId(null)).toBe(false);
});

test('HARNESS_REGISTRY defines exact supportedApis for all 6 harnesses', () => {
  expect(sdk.HARNESS_REGISTRY.pi.supportedApis).toEqual(['openai-chat', 'openai-responses']);
  expect(sdk.HARNESS_REGISTRY['pi-minimal'].supportedApis).toEqual(['openai-chat', 'openai-responses']);
  expect(sdk.HARNESS_REGISTRY.codex.supportedApis).toEqual(['openai-responses']);
  expect(sdk.HARNESS_REGISTRY['deepseek-harness'].supportedApis).toEqual(['openai-chat', 'openai-responses']);
  expect(sdk.HARNESS_REGISTRY.hermes.supportedApis).toEqual(['openai-chat', 'openai-responses']);
  expect(sdk.HARNESS_REGISTRY['claude-code'].supportedApis).toEqual(['anthropic-messages']);
});

test('isModelCompatibleWithHarness matches api-contract decisions', () => {
  // Claude models (['anthropic-messages']) match ONLY claude-code.
  expect(sdk.isModelCompatibleWithHarness('claude-code', ['anthropic-messages'])).toBe(true);
  for (const nonClaudeHarness of ['pi', 'pi-minimal', 'codex', 'deepseek-harness', 'hermes'] as const) {
    expect(sdk.isModelCompatibleWithHarness(nonClaudeHarness, ['anthropic-messages'])).toBe(false);
  }

  // Universal non-Claude gateway models match all 6 harnesses.
  const universal = ['openai-chat', 'openai-responses', 'anthropic-messages'] as const;
  for (const id of sdk.HARNESS_IDS) {
    expect(sdk.isModelCompatibleWithHarness(id, universal)).toBe(true);
  }

  expect(sdk.isModelCompatibleWithHarness('claude-code', ['openai-chat'])).toBe(false);
  expect(sdk.isModelCompatibleWithHarness('codex', ['openai-responses'])).toBe(true);
  expect(sdk.isModelCompatibleWithHarness('codex', ['openai-chat'])).toBe(false);
  expect(sdk.isModelCompatibleWithHarness('pi-minimal', ['openai-chat'])).toBe(true);
  expect(sdk.isModelCompatibleWithHarness('pi-minimal', ['openai-responses'])).toBe(true);
  expect(sdk.isModelCompatibleWithHarness('deepseek-harness', ['openai-responses'])).toBe(true);
  expect(sdk.isModelCompatibleWithHarness('hermes', ['openai-responses'])).toBe(true);
  expect(sdk.isModelCompatibleWithHarness('pi', [])).toBe(false);
});

test('session create input and session types accept optional harness and harness_options', () => {
  const createInput: sdk.CreateProjectSessionInput = {
    harness: 'claude-code',
    harness_options: { permission_mode: 'acceptEdits', max_turns: 10 },
  };
  const workspaceInput: sdk.CreateWorkspaceSessionInput = createInput;
  expect(workspaceInput.harness).toBe('claude-code');
  expect(workspaceInput.harness_options).toEqual({ permission_mode: 'acceptEdits', max_turns: 10 });

  const session: Pick<sdk.ProjectSession & sdk.WorkspaceSession, 'harness' | 'harness_options'> = {
    harness: 'codex',
    harness_options: { approval_policy: 'on-request', subagent_isolation: 'separate' },
  };
  const isolation: sdk.SubagentIsolation = 'separate';
  expect(isolation).toBe('separate');
  expect(session.harness).toBe('codex');
  expect(session.harness_options).toEqual({ approval_policy: 'on-request', subagent_isolation: 'separate' });
});
