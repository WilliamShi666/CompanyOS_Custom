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
  let cleaned = raw;
  while (cleaned.endsWith('/')) cleaned = cleaned.slice(0, -1);
  try {
    const parsed = new URL(cleaned);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
      return DEFAULT_AICODEWITH_BASE_URL;
    }
  } catch {
    return DEFAULT_AICODEWITH_BASE_URL;
  }
  return cleaned;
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

export const AICODEWITH_CLAUDE_APIS: readonly WireDialect[] = ['anthropic-messages'];
export const AICODEWITH_NON_CLAUDE_APIS: readonly WireDialect[] = [
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
];

export function bareAicodewithModelId(modelId: string): string {
  return modelId.startsWith(`${AICODEWITH_PROVIDER_ID}/`)
    ? modelId.slice(AICODEWITH_PROVIDER_ID.length + 1)
    : modelId;
}

export function aicodewithProtocolForModel(
  modelId: string,
  base: string = normalizeAicodewithBaseUrl(),
): {
  kind: 'anthropic' | 'openai-responses' | 'openai-compat';
  baseUrl: string;
  npm: string;
  supportedApis: readonly WireDialect[];
} {
  const bare = bareAicodewithModelId(modelId);
  const lower = bare.toLowerCase();
  if (lower.startsWith('claude-')) {
    return {
      kind: 'anthropic',
      baseUrl: `${base}/v1`,
      npm: '@ai-sdk/anthropic',
      supportedApis: AICODEWITH_CLAUDE_APIS,
    };
  }
  if (
    lower.startsWith('gpt-5') ||
    lower.startsWith('gpt-6') ||
    lower.startsWith('codex-') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4')
  ) {
    return {
      kind: 'openai-responses',
      baseUrl: `${base}/chatgpt/v1`,
      npm: '@ai-sdk/openai',
      supportedApis: AICODEWITH_NON_CLAUDE_APIS,
    };
  }
  return {
    kind: 'openai-compat',
    baseUrl: `${base}/v1`,
    npm: '@ai-sdk/openai-compatible',
    supportedApis: AICODEWITH_NON_CLAUDE_APIS,
  };
}

export const AICODEWITH_CATALOG_MODELS: readonly FirstClassProviderCatalogModel[] = [
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    family: 'claude-opus',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: false,
    limit: { context: 1_000_000, output: 128_000 },
    wire_apis: AICODEWITH_CLAUDE_APIS,
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    family: 'claude-sonnet',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: false,
    limit: { context: 1_000_000, output: 128_000 },
    wire_apis: AICODEWITH_CLAUDE_APIS,
  },
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    family: 'claude-haiku',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: false,
    limit: { context: 1_000_000, output: 128_000 },
    wire_apis: AICODEWITH_CLAUDE_APIS,
  },
  {
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    family: 'claude-opus',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: false,
    limit: { context: 1_000_000, output: 128_000 },
    wire_apis: AICODEWITH_CLAUDE_APIS,
  },
  {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    family: 'claude-sonnet',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: false,
    limit: { context: 1_000_000, output: 64_000 },
    wire_apis: AICODEWITH_CLAUDE_APIS,
  },
  {
    id: 'gpt-6.2-sol',
    name: 'GPT-6.2 Sol',
    family: 'gpt-sol',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: false,
    limit: { context: 1_050_000, input: 922_000, output: 128_000 },
    wire_apis: AICODEWITH_NON_CLAUDE_APIS,
  },
  {
    id: 'gpt-6.1-sol',
    name: 'GPT-6.1 Sol',
    family: 'gpt-sol',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: false,
    limit: { context: 1_050_000, input: 922_000, output: 128_000 },
    wire_apis: AICODEWITH_NON_CLAUDE_APIS,
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    family: 'deepseek-thinking',
    reasoning: true,
    tool_call: true,
    attachment: false,
    temperature: false,
    limit: { context: 1_000_000, output: 64_000 },
    wire_apis: AICODEWITH_NON_CLAUDE_APIS,
  },
  {
    id: 'deepseek-flash',
    name: 'DeepSeek Flash',
    family: 'deepseek-flash',
    reasoning: true,
    tool_call: true,
    attachment: false,
    temperature: true,
    limit: { context: 1_048_576, output: 393_216 },
    wire_apis: AICODEWITH_NON_CLAUDE_APIS,
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    family: 'gemini-neon',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: true,
    limit: { context: 1_048_576, output: 65_536 },
    wire_apis: AICODEWITH_NON_CLAUDE_APIS,
  },
  {
    id: 'glm-5.3',
    name: 'GLM-5.3',
    family: 'glm',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: true,
    limit: { context: 1_000_000, output: 131_072 },
    wire_apis: AICODEWITH_NON_CLAUDE_APIS,
  },
  {
    id: 'kimi-k3.1-pro',
    name: 'Kimi K3.1 Pro',
    family: 'kimi-k3',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: true,
    limit: { context: 1_048_576, output: 131_072 },
    wire_apis: AICODEWITH_NON_CLAUDE_APIS,
  },
  {
    id: 'minimax-m3.1-flash',
    name: 'MiniMax M3.1 Flash',
    family: 'minimax',
    reasoning: true,
    tool_call: true,
    attachment: false,
    temperature: true,
    limit: { context: 1_000_000, output: 128_000 },
    wire_apis: AICODEWITH_NON_CLAUDE_APIS,
  },
  {
    id: 'grok-4.7',
    name: 'Grok 4.7',
    family: 'grok',
    reasoning: true,
    tool_call: true,
    attachment: true,
    temperature: true,
    limit: { context: 500_000, output: 128_000 },
    wire_apis: AICODEWITH_NON_CLAUDE_APIS,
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
