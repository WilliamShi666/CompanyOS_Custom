import {
  HARNESS_REGISTRY,
  type HarnessId,
  type WireDialect,
  isModelCompatibleWithHarness,
} from '@kortix/api-contract';
import { isClaudeAgentModelRef } from '../resolution/claude-agent';
import { toWireModel } from '../resolution/effective';
import { getFirstClassProvider } from '../providers/registry';
import { getRuntimeManagedModel, isKnownManagedModelId } from './managed-models';
import { resolveCatalogUpstream } from './provider-registry';

export const CLAUDE_WIRE_APIS: readonly WireDialect[] = ['anthropic-messages'];
export const UNIVERSAL_NON_CLAUDE_WIRE_APIS: readonly WireDialect[] = [
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
];

/**
 * True when `modelId` identifies an Anthropic Claude model across any route
 * (`claude-agent/*`, `anthropic/*`, bare/managed `claude-*`, `kortix/claude-*`,
 * Bedrock `*anthropic.claude*`, OpenRouter `openrouter/anthropic/claude-*`,
 * `aicodewith/claude-*`, `platinum/claude-*`, etc.).
 */
export function isClaudeModelId(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return false;
  if (isClaudeAgentModelRef(normalized)) return true;

  const slash = normalized.indexOf('/');
  if (slash === -1) {
    return normalized.startsWith('claude-') || normalized.includes('anthropic.claude');
  }

  const provider = normalized.slice(0, slash);
  const rest = normalized.slice(slash + 1);
  if (!rest) return false;
  if (provider === 'anthropic' || provider === 'claude-agent') return true;
  if (rest.startsWith('claude-') || rest.includes('anthropic.claude')) return true;

  const segments = rest.split('/');
  const leaf = segments[segments.length - 1] ?? '';
  return leaf.startsWith('claude-') || segments.includes('anthropic');
}

export function wireApisForUpstreamKind(_kind: string): readonly WireDialect[] {
  return UNIVERSAL_NON_CLAUDE_WIRE_APIS;
}

/**
 * Determine the supported wire dialects for a model ref when known, or `null`
 * if the model cannot be mapped to a known provider or managed lineup entry.
 *
 * Cross-harness policy:
 * - Claude models are Anthropic-Messages only (restricted to `claude-code`).
 * - All non-Claude gateway models support all 3 wire dialects via the gateway's
 *   bidirectional `/chat/completions`, `/responses`, and `/messages` translators.
 */
export function wireApisForModel(
  modelRef: string,
  options?: { explicitProvider?: string | null; customProviderIds?: ReadonlySet<string> },
): readonly WireDialect[] | null {
  const wire = toWireModel(modelRef);
  if (!wire || wire === 'auto' || wire === 'kortix/auto') return null;

  if (isClaudeAgentModelRef(wire)) return CLAUDE_WIRE_APIS;

  const slash = wire.indexOf('/');
  if (slash === -1) {
    if (isClaudeModelId(wire)) return CLAUDE_WIRE_APIS;
    if (
      getRuntimeManagedModel(wire) ||
      isKnownManagedModelId(wire) ||
      options?.explicitProvider === 'kortix' ||
      modelRef.trim().startsWith('kortix/')
    ) {
      return UNIVERSAL_NON_CLAUDE_WIRE_APIS;
    }
    return null;
  }

  const provider = wire.slice(0, slash);
  const bare = wire.slice(slash + 1);
  if (!bare) return null;

  const firstClass = getFirstClassProvider(provider);
  if (firstClass) return firstClass.supportedApis(bare);

  if (isClaudeModelId(wire)) return CLAUDE_WIRE_APIS;

  if (
    provider === 'codex' ||
    provider === 'openai' ||
    provider === 'platinum' ||
    provider === 'deepseek' ||
    provider === 'google'
  ) {
    return UNIVERSAL_NON_CLAUDE_WIRE_APIS;
  }

  const upstream = resolveCatalogUpstream(provider, bare);
  if (upstream) return wireApisForUpstreamKind(upstream.kind);

  if (options?.customProviderIds?.has(provider) || options?.explicitProvider === provider) {
    return UNIVERSAL_NON_CLAUDE_WIRE_APIS;
  }

  return null;
}

export function filterModelsForHarness<T extends { provider?: string; wire_apis?: readonly WireDialect[] }>(
  models: Record<string, T>,
  harness: HarnessId,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [id, entry] of Object.entries(models)) {
    const wireApis =
      entry.wire_apis ??
      wireApisForModel(id, { explicitProvider: entry.provider ?? null });
    // Preserve entries without explicit wire metadata only if compatible; otherwise treat unknown as openai-chat.
    if (isModelCompatibleWithHarness(harness, wireApis ?? ['openai-chat'])) {
      out[id] = entry;
    }
  }
  return out;
}

export function compatibleModelIdsForHarness(
  models: Record<string, { provider?: string; wire_apis?: readonly WireDialect[]; enabled?: boolean; available?: boolean }>,
  harness: HarnessId,
  limit = 10,
): string[] {
  return Object.entries(filterModelsForHarness(models, harness))
    .filter(([, m]) => m.enabled !== false && m.available !== false)
    .slice(0, limit)
    .map(([id]) => id);
}

export function harnessSupportsClaudeSubscription(harness: HarnessId): boolean {
  return HARNESS_REGISTRY[harness].supportedApis.includes('anthropic-messages');
}
