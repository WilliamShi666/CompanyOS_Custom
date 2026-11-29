import type { WireDialect } from '@kortix/api-contract';
import type { UpstreamDescriptor } from '@kortix/llm-gateway';
import type {
  FirstClassProviderAdapter,
  FirstClassProviderCatalogModel,
  FirstClassProviderUpstream,
} from './registry';

export const AICODEWITH_PROVIDER_ID = 'aicodewith';
export const AICODEWITH_DISPLAY_NAME = 'AICodeWith';
export const AICODEWITH_ENV_VAR = 'AICODEWITH_API_KEY';
export const DEFAULT_AICODEWITH_BASE_URL = 'https://api.aicodewith.com';

export function normalizeAicodewithBaseUrl(
  baseUrl?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = baseUrl?.trim() || env.AICODEWITH_BASE_URL?.trim() || DEFAULT_AICODEWITH_BASE_URL;
  return raw.replace(/\/+$/, '');
}

export function resolveAicodewithApiKey(
  poolOrProjectKey?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const byok = poolOrProjectKey?.trim();
  if (byok) return byok;
  const fallback = env.AICODEWITH_API_KEY?.trim();
  return fallback || null;
}

function bareAicodewithModelId(modelId: string): string {
  return modelId.startsWith(`${AICODEWITH_PROVIDER_ID}/`)
    ? modelId.slice(AICODEWITH_PROVIDER_ID.length + 1)
    : modelId;
}

function aicodewithProtocolForModel(
  modelId: string,
  base: string,
): {
  kind: 'anthropic' | 'openai-responses' | 'openai-compat';
  baseUrl: string;
  npm: string;
  supportedApis: readonly WireDialect[];
} {
  const bare = bareAicodewithModelId(modelId);
  if (bare.startsWith('claude-')) {
    return {
      kind: 'anthropic',
      baseUrl: `${base}/v1`,
      npm: '@ai-sdk/anthropic',
      supportedApis: ['anthropic-messages', 'openai-chat'],
    };
  }
  if (bare.startsWith('gpt-5') || bare.startsWith('codex-')) {
    return {
      kind: 'openai-responses',
      baseUrl: `${base}/chatgpt/v1`,
      npm: '@ai-sdk/openai',
      supportedApis: ['openai-responses', 'openai-chat'],
    };
  }
  return {
    kind: 'openai-compat',
    baseUrl: `${base}/v1`,
    npm: '@ai-sdk/openai-compatible',
    supportedApis: ['openai-chat'],
  };
}

const AICODEWITH_CATALOG_MODELS: readonly FirstClassProviderCatalogModel[] = [
  {
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6 (AICodeWith)',
    family: 'claude-opus',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: false,
    limit: { context: 1_000_000, output: 128_000 },
    wire_apis: ['anthropic-messages', 'openai-chat'],
  },
  {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6 (AICodeWith)',
    family: 'claude-sonnet',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: false,
    limit: { context: 1_000_000, output: 64_000 },
    wire_apis: ['anthropic-messages', 'openai-chat'],
  },
  {
    id: 'gpt-5.3-codex',
    name: 'GPT-5.3 Codex (AICodeWith)',
    family: 'gpt-5',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: false,
    limit: { context: 400_000, output: 128_000 },
    wire_apis: ['openai-responses', 'openai-chat'],
  },
  {
    id: 'codex-mini-latest',
    name: 'Codex Mini (AICodeWith)',
    family: 'codex',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: false,
    limit: { context: 200_000, output: 100_000 },
    wire_apis: ['openai-responses', 'openai-chat'],
  },
  {
    id: 'deepseek-chat',
    name: 'DeepSeek Chat (AICodeWith)',
    family: 'deepseek',
    reasoning: false,
    tool_call: true,
    attachment: false,
    temperature: true,
    limit: { context: 128_000, output: 8_192 },
    wire_apis: ['openai-chat'],
  },
  {
    id: 'deepseek-reasoner',
    name: 'DeepSeek Reasoner (AICodeWith)',
    family: 'deepseek',
    reasoning: true,
    tool_call: true,
    attachment: false,
    temperature: false,
    limit: { context: 128_000, output: 64_000 },
    wire_apis: ['openai-chat'],
  },
];

export const aicodewithProvider: FirstClassProviderAdapter = {
  id: AICODEWITH_PROVIDER_ID,
  displayName: AICODEWITH_DISPLAY_NAME,
  envVar: AICODEWITH_ENV_VAR,

  supportedApis(modelId: string): readonly WireDialect[] {
    const base = normalizeAicodewithBaseUrl();
    return aicodewithProtocolForModel(modelId, base).supportedApis;
  },

  resolveUpstream(modelId = '', baseUrl?: string): FirstClassProviderUpstream {
    const base = normalizeAicodewithBaseUrl(baseUrl);
    const proto = aicodewithProtocolForModel(modelId, base);
    return {
      kind: proto.kind,
      envVar: AICODEWITH_ENV_VAR,
      baseUrl: proto.baseUrl,
      npm: proto.npm,
    };
  },

  resolveDescriptor(modelId: string, apiKey: string, baseUrl?: string): UpstreamDescriptor {
    const bare = bareAicodewithModelId(modelId);
    const base = normalizeAicodewithBaseUrl(baseUrl);
    const proto = aicodewithProtocolForModel(bare, base);
    return {
      provider: AICODEWITH_PROVIDER_ID,
      kind: proto.kind,
      baseUrl: proto.baseUrl,
      apiKey,
      billingMode: 'none',
      markup: 0,
      resolvedModel: bare,
      npm: proto.npm,
    };
  },

  catalogModels(): readonly FirstClassProviderCatalogModel[] {
    return AICODEWITH_CATALOG_MODELS;
  },
};

export function aicodewithCatalog(): Record<string, {
  name: string;
  provider: string;
  provider_name: string;
  family?: string;
  reasoning?: boolean;
  tool_call?: boolean;
  attachment?: boolean;
  temperature?: boolean;
  limit?: { context?: number; input?: number; output?: number };
  wire_apis: readonly WireDialect[];
}> {
  const out: Record<string, {
    name: string;
    provider: string;
    provider_name: string;
    family?: string;
    reasoning?: boolean;
    tool_call?: boolean;
    attachment?: boolean;
    temperature?: boolean;
    limit?: { context?: number; input?: number; output?: number };
    wire_apis: readonly WireDialect[];
  }> = {};
  for (const model of AICODEWITH_CATALOG_MODELS) {
    out[`${AICODEWITH_PROVIDER_ID}/${model.id}`] = {
      name: model.name,
      provider: AICODEWITH_PROVIDER_ID,
      provider_name: AICODEWITH_DISPLAY_NAME,
      family: model.family,
      reasoning: model.reasoning,
      tool_call: model.tool_call,
      attachment: model.attachment,
      temperature: model.temperature,
      limit: model.limit,
      wire_apis: model.wire_apis,
    };
  }
  return out;
}
