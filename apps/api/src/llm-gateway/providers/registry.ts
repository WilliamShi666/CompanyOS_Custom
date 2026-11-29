import type { WireDialect } from '@kortix/api-contract';
import type { ProviderKind, UpstreamDescriptor } from '@kortix/llm-gateway';
import { aicodewithProvider } from './aicodewith';

export interface FirstClassProviderCatalogModel {
  id: string;
  name: string;
  family?: string;
  reasoning?: boolean;
  tool_call?: boolean;
  attachment?: boolean;
  temperature?: boolean;
  limit?: { context?: number; input?: number; output?: number };
  wire_apis: readonly WireDialect[];
}

export interface FirstClassProviderUpstream {
  kind: Exclude<ProviderKind, 'bedrock'>;
  envVar: string;
  baseUrl: string;
  npm?: string;
}

export interface FirstClassProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly envVar: string;
  supportedApis(modelId: string): readonly WireDialect[];
  resolveUpstream(modelId?: string, baseUrl?: string): FirstClassProviderUpstream;
  resolveDescriptor(modelId: string, apiKey: string, baseUrl?: string): UpstreamDescriptor;
  catalogModels?(): readonly FirstClassProviderCatalogModel[];
}

const FIRST_CLASS_PROVIDERS = new Map<string, FirstClassProviderAdapter>();

export function registerFirstClassProvider(adapter: FirstClassProviderAdapter): void {
  FIRST_CLASS_PROVIDERS.set(adapter.id, adapter);
}

export function getFirstClassProvider(providerId: string): FirstClassProviderAdapter | undefined {
  return FIRST_CLASS_PROVIDERS.get(providerId);
}

export function listFirstClassProviders(): readonly FirstClassProviderAdapter[] {
  return [...FIRST_CLASS_PROVIDERS.values()];
}

registerFirstClassProvider(aicodewithProvider);
