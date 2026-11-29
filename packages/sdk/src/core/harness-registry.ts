/**
 * Framework-free mirror of `@kortix/api-contract/harness-registry`.
 *
 * Kept free of `zod`, React, DOM, and `@kortix/api-contract` imports so the
 * SDK core stays isomorphic across web, mobile, CLI, and Workers.
 */

export const HARNESS_IDS = [
  'pi',
  'pi-minimal',
  'claude-code',
  'codex',
  'deepseek-harness',
  'hermes',
] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export const WIRE_DIALECTS = [
  'openai-chat',
  'anthropic-messages',
  'openai-responses',
] as const;
export type WireDialect = (typeof WIRE_DIALECTS)[number];

export type SubagentIsolation = 'separate' | 'same' | 'auto';

export interface HarnessMetadata {
  readonly id: HarnessId;
  readonly displayName: string;
  readonly supportedApis: readonly WireDialect[];
}

export const HARNESS_REGISTRY: Record<HarnessId, HarnessMetadata> = {
  pi: {
    id: 'pi',
    displayName: 'Roys Alpha',
    supportedApis: ['openai-chat', 'anthropic-messages', 'openai-responses'],
  },
  'pi-minimal': {
    id: 'pi-minimal',
    displayName: 'Pi',
    supportedApis: ['openai-chat'],
  },
  'claude-code': {
    id: 'claude-code',
    displayName: 'Claude Code',
    supportedApis: ['anthropic-messages'],
  },
  codex: {
    id: 'codex',
    displayName: 'Codex',
    supportedApis: ['openai-responses'],
  },
  'deepseek-harness': {
    id: 'deepseek-harness',
    displayName: 'DeepSeek Harness',
    supportedApis: ['openai-chat', 'anthropic-messages'],
  },
  hermes: {
    id: 'hermes',
    displayName: 'Hermes',
    supportedApis: ['openai-chat', 'anthropic-messages', 'openai-responses'],
  },
};

export function isHarnessId(value: unknown): value is HarnessId {
  return typeof value === 'string' && (HARNESS_IDS as readonly string[]).includes(value);
}

export function isModelCompatibleWithHarness(
  harness: HarnessId,
  modelWireApis: readonly WireDialect[],
): boolean {
  const allowed = HARNESS_REGISTRY[harness].supportedApis;
  return modelWireApis.some((api) => allowed.includes(api));
}

export function defaultHarnessDisplayName(harness: HarnessId): string {
  return HARNESS_REGISTRY[harness].displayName;
}
