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

const OPENAI_RESPONSES_PREFIXES = ['gpt-5', 'codex-', 'o1', 'o3', 'o4'] as const;

export function wireApisForUpstreamKind(kind: string): readonly WireDialect[] {
  if (kind === 'anthropic') return ['anthropic-messages', 'openai-chat'];
  if (kind === 'openai-responses') return ['openai-responses', 'openai-chat'];
  return ['openai-chat'];
}

/**
 * Determine the supported wire dialects for a model ref when known, or `null`
 * if the model cannot be mapped to a known provider or managed lineup entry.
 */
export function wireApisForModel(
  modelRef: string,
  options?: { explicitProvider?: string | null; customProviderIds?: ReadonlySet<string> },
): readonly WireDialect[] | null {
  const wire = toWireModel(modelRef);
  if (!wire || wire === 'auto' || wire === 'kortix/auto') return null;

  if (isClaudeAgentModelRef(wire)) return ['anthropic-messages'];

  const slash = wire.indexOf('/');
  if (slash === -1) {
    if (
      getRuntimeManagedModel(wire) ||
      isKnownManagedModelId(wire) ||
      options?.explicitProvider === 'kortix' ||
      modelRef.trim().startsWith('kortix/')
    ) {
      return ['openai-chat'];
    }
    return null;
  }

  const provider = wire.slice(0, slash);
  const bare = wire.slice(slash + 1);
  if (!bare) return null;

  const firstClass = getFirstClassProvider(provider);
  if (firstClass) return firstClass.supportedApis(bare);

  if (provider === 'codex') return ['openai-responses', 'openai-chat'];
  if (provider === 'anthropic') return ['anthropic-messages', 'openai-chat'];
  if (provider === 'platinum') return ['openai-chat'];
  if (provider === 'openai') {
    return OPENAI_RESPONSES_PREFIXES.some((prefix) => bare.startsWith(prefix))
      ? ['openai-responses', 'openai-chat']
      : ['openai-chat'];
  }

  const upstream = resolveCatalogUpstream(provider, bare);
  if (upstream) return wireApisForUpstreamKind(upstream.kind);

  if (options?.customProviderIds?.has(provider) || options?.explicitProvider === provider) {
    return ['openai-chat'];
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
