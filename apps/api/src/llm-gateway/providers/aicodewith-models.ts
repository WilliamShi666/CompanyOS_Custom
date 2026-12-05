import { createHash } from 'node:crypto';
import type { WireDialect } from '@kortix/api-contract';
import type {
  Catalog,
  CatalogCost,
  CatalogModalities,
  CatalogModel,
  CatalogReasoningOption,
} from '@kortix/llm-catalog';
import { logger } from '../../lib/logger';
import { runtimeModelCatalog } from '../models/runtime-catalog';
import {
  AICODEWITH_CATALOG_MODELS,
  AICODEWITH_DISPLAY_NAME,
  AICODEWITH_PROVIDER_ID,
  aicodewithProtocolForModel,
  bareAicodewithModelId,
  normalizeAicodewithBaseUrl,
} from './aicodewith';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const TTL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 5_000;
const MODEL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;

const NON_CHAT_PREFIXES = [
  'gpt-image-',
  'nano-banana',
  'seedance-',
  'minimax-h3',
  'veo-',
  'wan-',
  'grok-imagine',
  'seedream-',
  'jev-',
  'dall-e',
  'whisper',
  'tts-',
  'imagen-',
  'sora-',
] as const;

const SOCIAL_PLATFORM_RE =
  /^(?:tiktok|instagram|twitter|youtube|threads|reddit|linkedin|lemon8|xiaohongshu)(?:$|[-_./])/;

const STANDARD_NON_CHAT_TOKEN_RE = /(?:^|[-_./])(?:whisper|tts|dall-e)(?:$|[-_./])/;

const DATED_SNAPSHOT_RE = /-(?:20\d{6})$/;
const PREVIEW_RE = /(?:^|[-_.:/])preview(?:$|[-_.:/])/i;

export interface ServableCatalogModel {
  name: string;
  provider: string;
  provider_name: string;
  released?: string | null;
  release_date?: string | null;
  family?: string;
  reasoning?: boolean;
  reasoning_options?: CatalogReasoningOption[];
  tool_call?: boolean;
  attachment?: boolean;
  temperature?: boolean;
  structured_output?: boolean;
  knowledge?: string;
  modalities?: CatalogModalities;
  limit?: { context?: number; input?: number; output?: number };
  cost?: CatalogCost;
  description?: string;
  open_weights?: boolean;
  last_updated?: string;
  status?: string;
  wire_apis: readonly WireDialect[];
}

interface CacheEntry {
  baseUrl: string;
  at: number;
  ids: readonly string[];
}

const MAX_CACHE_ENTRIES = 128;

// Replica-local bounded cache keyed by `(baseUrl, sha256(apiKey))`; each
// replica refreshes at most once per TTL per credential.
const cache = new Map<string, CacheEntry>();

function setCacheEntry(key: string, entry: CacheEntry, now: number): void {
  cache.delete(key);
  if (cache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, existing] of cache) {
      if (now - existing.at >= TTL_MS) cache.delete(k);
    }
    while (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }
  cache.set(key, entry);
}

class AicodewithModelsError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = 'AicodewithModelsError';
  }
}

function keyFingerprint(apiKey: string | null | undefined): string {
  const trimmed = apiKey?.trim();
  if (!trimmed) return 'anon';
  return createHash('sha256').update(trimmed).digest('hex');
}

function cacheKeyFor(baseUrl: string, apiKey: string | null | undefined): string {
  return `${baseUrl}::${keyFingerprint(apiKey)}`;
}

/**
 * True when an AICodeWith `/v1/models` id represents a chat/coding model
 * rather than an image/video/audio/embedding/social endpoint.
 */
export function isAicodewithChatModelId(modelId: string): boolean {
  const bare = bareAicodewithModelId(modelId).trim();
  if (!bare || !MODEL_SLUG_RE.test(bare)) return false;
  const lower = bare.toLowerCase();
  if (NON_CHAT_PREFIXES.some((prefix) => lower.startsWith(prefix))) return false;
  if (SOCIAL_PLATFORM_RE.test(lower)) return false;
  if (lower.includes('embedding') || lower.includes('moderation')) return false;
  if (STANDARD_NON_CHAT_TOKEN_RE.test(lower)) return false;
  return true;
}

/**
 * Canonical upstream provider id in models.dev for an AICodeWith bare model id,
 * used to look up authoritative metadata before scanning other providers.
 */
export function canonicalProviderForAicodewithModel(modelId: string): string | null {
  const lower = bareAicodewithModelId(modelId).trim().toLowerCase();
  if (lower.startsWith('claude-')) return 'anthropic';
  if (
    lower.startsWith('gpt-') ||
    lower.startsWith('codex-') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4')
  ) {
    return 'openai';
  }
  if (lower.startsWith('gemini-')) return 'google';
  if (lower.startsWith('deepseek-')) return 'deepseek';
  if (lower.startsWith('grok-')) return 'xai';
  if (lower.startsWith('glm-')) return 'zhipuai';
  if (lower.startsWith('kimi-')) return 'moonshotai';
  if (lower.startsWith('minimax-')) return 'minimax';
  if (lower.startsWith('qwen')) return 'alibaba';
  return null;
}

export function deriveAicodewithFamily(modelId: string): string {
  const lower = bareAicodewithModelId(modelId).trim().toLowerCase();
  if (lower.startsWith('claude-opus-')) return 'claude-opus';
  if (lower.startsWith('claude-sonnet-')) return 'claude-sonnet';
  if (lower.startsWith('claude-haiku-')) return 'claude-haiku';
  if (lower.startsWith('claude-fable-')) return 'claude-fable';
  if (lower.startsWith('claude-')) return 'claude';

  if (lower.startsWith('gpt-')) {
    if (lower.includes('-sol')) return 'gpt-sol';
    if (lower.includes('-astra')) return 'gpt-astra';
    if (lower.includes('-terra')) return 'gpt-terra';
    if (lower.includes('-codex')) return 'gpt-codex';
    return 'gpt';
  }
  if (lower.startsWith('codex-')) return 'gpt-codex';
  if (lower.startsWith('o1') || lower.startsWith('o3') || lower.startsWith('o4')) return 'o';

  if (lower.startsWith('deepseek-')) {
    if (lower.includes('flash')) return 'deepseek-flash';
    if (lower.includes('pro') || lower.includes('reason') || lower.startsWith('deepseek-r')) {
      return 'deepseek-thinking';
    }
    return 'deepseek';
  }

  if (lower.startsWith('gemini-')) {
    if (lower.includes('flash')) return 'gemini-flash';
    if (lower.includes('pro')) return 'gemini-pro';
    if (lower.includes('neon')) return 'gemini-neon';
    if (lower.includes('hydrogen')) return 'gemini-hydrogen';
    if (lower.includes('carbon')) return 'gemini-carbon';
    if (lower.includes('argon')) return 'gemini-argon';
    return 'gemini';
  }

  if (lower.startsWith('grok-')) {
    if (lower.includes('fast')) return 'grok-fast';
    return 'grok';
  }
  if (lower.startsWith('glm-')) return 'glm';
  if (lower.startsWith('kimi-k3')) return 'kimi-k3';
  if (lower.startsWith('kimi-k2')) return 'kimi-k2';
  if (lower.startsWith('kimi-')) return 'kimi';
  if (lower.startsWith('minimax-')) return 'minimax';
  if (lower.startsWith('qwen')) return 'qwen';
  return lower.split('-')[0] || lower;
}

const BRAND_CASING: Record<string, string> = {
  gpt: 'GPT',
  glm: 'GLM',
  claude: 'Claude',
  deepseek: 'DeepSeek',
  gemini: 'Gemini',
  grok: 'Grok',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  qwen: 'Qwen',
  codex: 'Codex',
};

function formatToken(token: string): string {
  const lower = token.toLowerCase();
  if (BRAND_CASING[lower]) return BRAND_CASING[lower]!;
  if (/^[a-z]\d/.test(lower)) return `${lower[0]!.toUpperCase()}${lower.slice(1)}`;
  if (/^\d/.test(lower)) return lower;
  return `${lower[0]?.toUpperCase() ?? ''}${lower.slice(1)}`;
}

export function deriveAicodewithDisplayName(modelId: string): string {
  const bare = bareAicodewithModelId(modelId).trim();
  const rawTokens = bare.split(/[-_]+/).filter(Boolean);
  if (rawTokens.length === 0) return bare;

  // Collapse hyphenated minor versions like `claude-fable-5-2` → `5.2`,
  // while leaving 8-digit snapshot dates (`20251001`) intact.
  const merged: string[] = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const cur = rawTokens[i]!;
    const next = rawTokens[i + 1];
    if (/^\d{1,2}$/.test(cur) && next && /^\d{1,2}$/.test(next)) {
      merged.push(`${cur}.${next}`);
      i += 1;
    } else {
      merged.push(cur);
    }
  }

  const head = merged[0]!.toLowerCase();
  if ((head === 'gpt' || head === 'glm') && merged.length >= 2 && /^\d/.test(merged[1]!)) {
    const prefix = `${BRAND_CASING[head]}-${merged[1]}`;
    const rest = merged.slice(2).map(formatToken);
    return rest.length > 0 ? `${prefix} ${rest.join(' ')}` : prefix;
  }

  return merged.map(formatToken).join(' ');
}

function deriveAicodewithReasoning(bareId: string): boolean {
  const lower = bareId.toLowerCase();
  if (
    lower.startsWith('gpt-4') ||
    lower.startsWith('gpt-3') ||
    lower === 'deepseek-chat' ||
    lower.startsWith('claude-3-haiku') ||
    lower.startsWith('claude-3-5-')
  ) {
    return false;
  }
  if (
    lower.startsWith('claude-') ||
    lower.startsWith('gpt-5') ||
    lower.startsWith('gpt-6') ||
    lower.startsWith('codex-') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4') ||
    lower.startsWith('gemini-4') ||
    lower.startsWith('gemini-3') ||
    lower.startsWith('gemini-2.5') ||
    lower.startsWith('grok-4') ||
    lower.startsWith('deepseek-v4') ||
    lower.startsWith('deepseek-r') ||
    lower.startsWith('deepseek-flash') ||
    lower.startsWith('glm-5') ||
    lower.startsWith('kimi-k3') ||
    lower.startsWith('kimi-k2') ||
    lower.startsWith('minimax-m3')
  ) {
    return true;
  }
  return /(?:reason|think|r1|pro)/.test(lower);
}

function deriveAicodewithAttachment(bareId: string): boolean {
  const lower = bareId.toLowerCase();
  if (lower.startsWith('deepseek-') || lower.startsWith('minimax-')) return false;
  return (
    lower.startsWith('claude-') ||
    lower.startsWith('gpt-') ||
    lower.startsWith('codex-') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4') ||
    lower.startsWith('gemini-') ||
    lower.startsWith('grok-') ||
    lower.startsWith('glm-') ||
    lower.startsWith('kimi-')
  );
}

function deriveAicodewithTemperature(bareId: string): boolean {
  const lower = bareId.toLowerCase();
  if (
    lower.startsWith('claude-') ||
    lower.startsWith('gpt-5') ||
    lower.startsWith('gpt-6') ||
    lower.startsWith('codex-') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4')
  ) {
    return false;
  }
  return true;
}

function deriveAicodewithDefaultLimit(bareId: string): { context: number; output: number } {
  const lower = bareId.toLowerCase();
  if (lower.startsWith('gemini-')) return { context: 1_048_576, output: 65_536 };
  if (lower.startsWith('grok-')) return { context: 500_000, output: 128_000 };
  if (
    lower.startsWith('claude-') ||
    lower.startsWith('gpt-5') ||
    lower.startsWith('gpt-6') ||
    lower.startsWith('codex-') ||
    lower.startsWith('deepseek-') ||
    lower.startsWith('glm-') ||
    lower.startsWith('kimi-') ||
    lower.startsWith('minimax-')
  ) {
    return { context: 1_000_000, output: 128_000 };
  }
  return { context: 200_000, output: 64_000 };
}

function sanitizeLimit(
  limit: { context?: number; input?: number; output?: number } | undefined,
): { context?: number; input?: number; output?: number } | undefined {
  if (!limit) return undefined;
  const out: { context?: number; input?: number; output?: number } = {};
  for (const key of ['context', 'input', 'output'] as const) {
    const value = limit[key];
    if (typeof value === 'number' && value > 0) out[key] = value;
  }
  return out.context ? out : undefined;
}

function buildSnapshotIndexes(catalog: Catalog): {
  byQualified: Map<string, CatalogModel>;
  byBare: Map<string, CatalogModel>;
} {
  const byQualified = new Map<string, CatalogModel>();
  const byBare = new Map<string, CatalogModel>();

  for (const provider of catalog.providers) {
    for (const model of provider.models) {
      byQualified.set(`${provider.id}/${model.id}`, model);
      const existing = byBare.get(model.id);
      if (!existing) {
        byBare.set(model.id, model);
        continue;
      }
      // Prefer an active, capability-enriched models.dev entry over a stub/deprecated one.
      const existingScore =
        (existing.status !== 'deprecated' ? 2 : 0) + (existing.attachment !== undefined ? 1 : 0);
      const candidateScore =
        (model.status !== 'deprecated' ? 2 : 0) + (model.attachment !== undefined ? 1 : 0);
      if (candidateScore > existingScore) byBare.set(model.id, model);
    }
  }
  return { byQualified, byBare };
}

const FALLBACK_BY_ID = new Map(AICODEWITH_CATALOG_MODELS.map((m) => [m.id, m]));

export function enrichAicodewithCatalogFromIds(
  bareIds: readonly string[],
  options?: { baseUrl?: string | null; catalog?: Catalog },
): Record<string, ServableCatalogModel> {
  const base = normalizeAicodewithBaseUrl(options?.baseUrl);
  const catalog = options?.catalog ?? runtimeModelCatalog.snapshot();
  const { byQualified, byBare } = buildSnapshotIndexes(catalog);
  const out: Record<string, ServableCatalogModel> = {};

  for (const rawId of bareIds) {
    const bare = bareAicodewithModelId(rawId).trim();
    if (!isAicodewithChatModelId(bare)) continue;

    const canonical = canonicalProviderForAicodewithModel(bare);
    const matched =
      (canonical ? byQualified.get(`${canonical}/${bare}`) : undefined) ?? byBare.get(bare);
    const fallbackHint = FALLBACK_BY_ID.get(bare);
    const proto = aicodewithProtocolForModel(bare, base);

    const limit =
      sanitizeLimit(matched?.limit) ??
      sanitizeLimit(fallbackHint?.limit) ??
      deriveAicodewithDefaultLimit(bare);

    out[`${AICODEWITH_PROVIDER_ID}/${bare}`] = {
      name: matched?.name || fallbackHint?.name || deriveAicodewithDisplayName(bare),
      provider: AICODEWITH_PROVIDER_ID,
      provider_name: AICODEWITH_DISPLAY_NAME,
      ...(matched?.released !== undefined ? { released: matched.released, release_date: matched.released } : {}),
      family: matched?.family || fallbackHint?.family || deriveAicodewithFamily(bare),
      reasoning:
        typeof matched?.reasoning === 'boolean'
          ? matched.reasoning
          : (fallbackHint?.reasoning ?? deriveAicodewithReasoning(bare)),
      ...(matched?.reasoning_options?.length ? { reasoning_options: matched.reasoning_options } : {}),
      tool_call: typeof matched?.tool_call === 'boolean' ? matched.tool_call : (fallbackHint?.tool_call ?? true),
      attachment:
        typeof matched?.attachment === 'boolean'
          ? matched.attachment
          : (fallbackHint?.attachment ?? deriveAicodewithAttachment(bare)),
      temperature:
        typeof matched?.temperature === 'boolean'
          ? matched.temperature
          : (fallbackHint?.temperature ?? deriveAicodewithTemperature(bare)),
      ...(typeof matched?.structured_output === 'boolean'
        ? { structured_output: matched.structured_output }
        : {}),
      ...(typeof matched?.knowledge === 'string' ? { knowledge: matched.knowledge } : {}),
      ...(matched?.modalities ? { modalities: matched.modalities } : {}),
      ...(limit ? { limit } : {}),
      ...(matched?.cost ? { cost: matched.cost } : {}),
      ...(typeof matched?.description === 'string' ? { description: matched.description } : {}),
      ...(typeof matched?.open_weights === 'boolean' ? { open_weights: matched.open_weights } : {}),
      ...(typeof matched?.last_updated === 'string' ? { last_updated: matched.last_updated } : {}),
      ...(typeof matched?.status === 'string' ? { status: matched.status } : {}),
      wire_apis: proto.supportedApis,
    };
  }

  return out;
}

function extractVersionTuple(bareId: string): number[] {
  const withoutDate = bareId.replace(DATED_SNAPSHOT_RE, '');
  const match = /(?:^|[-_a-z])(\d+(?:\.\d+)*(?:-\d+)*)(?=$|[-_a-z])/i.exec(withoutDate);
  if (!match?.[1]) return [];
  return match[1]
    .split(/[.-]/)
    .map((part) => Number.parseInt(part, 10))
    .filter((n) => Number.isFinite(n));
}

function compareVersionTuples(a: readonly number[], b: readonly number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

function releasedTimestamp(entry: { released?: string | null; release_date?: string | null }): number {
  const raw = entry.released ?? entry.release_date;
  if (!raw) return 0;
  const ms = new Date(raw).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Picks the single newest model per family for AICodeWith so brand-new live
 * models (even before models.dev records a release date) and families whose
 * latest release is slightly older than 6 months are enabled cleanly without
 * flooding the picker with older versions or dated snapshots.
 */
export function defaultEnabledAicodewithModelIds(
  models: Record<string, Pick<ServableCatalogModel, 'family' | 'released' | 'release_date' | 'status'>>,
): string[] {
  const byFamily = new Map<string, Array<{ id: string; bare: string; entry: Pick<ServableCatalogModel, 'family' | 'released' | 'release_date' | 'status'> }>>();

  for (const [id, entry] of Object.entries(models)) {
    const bare = bareAicodewithModelId(id);
    const family = entry.family || deriveAicodewithFamily(bare);
    const group = byFamily.get(family);
    if (group) group.push({ id, bare, entry });
    else byFamily.set(family, [{ id, bare, entry }]);
  }

  const winners: string[] = [];
  for (const group of byFamily.values()) {
    const best = group.reduce((winner, candidate) => {
      const winnerDeprecated = winner.entry.status === 'deprecated';
      const candDeprecated = candidate.entry.status === 'deprecated';
      if (winnerDeprecated !== candDeprecated) return candDeprecated ? winner : candidate;

      const versionCmp = compareVersionTuples(
        extractVersionTuple(candidate.bare),
        extractVersionTuple(winner.bare),
      );
      if (versionCmp !== 0) return versionCmp > 0 ? candidate : winner;

      const winnerPreview = PREVIEW_RE.test(winner.bare);
      const candPreview = PREVIEW_RE.test(candidate.bare);
      if (winnerPreview !== candPreview) return candPreview ? winner : candidate;

      const winnerDated = DATED_SNAPSHOT_RE.test(winner.bare);
      const candDated = DATED_SNAPSHOT_RE.test(candidate.bare);
      if (winnerDated !== candDated) return candDated ? winner : candidate;

      const candReleased = releasedTimestamp(candidate.entry);
      const winnerReleased = releasedTimestamp(winner.entry);
      if (candReleased !== winnerReleased) return candReleased > winnerReleased ? candidate : winner;

      return winner;
    });
    if (best.entry.status !== 'deprecated') winners.push(best.id);
  }
  return winners;
}

async function fetchAicodewithModelIds(
  baseUrl: string,
  apiKey: string | null | undefined,
  fetchImpl: FetchLike,
): Promise<string[]> {
  const headers: Record<string, string> = { accept: 'application/json' };
  const trimmedKey = apiKey?.trim();
  if (trimmedKey) headers.authorization = `Bearer ${trimmedKey}`;

  const res = await fetchImpl(`${baseUrl}/v1/models`, {
    method: 'GET',
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new AicodewithModelsError(`AICodeWith /v1/models returned HTTP ${res.status}`, res.status);
  }
  const body = (await res.json()) as { data?: unknown };
  if (!Array.isArray(body?.data)) {
    throw new AicodewithModelsError('AICodeWith /v1/models response has no data array', null);
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of body.data) {
    const id = typeof (item as { id?: unknown } | null)?.id === 'string'
      ? bareAicodewithModelId((item as { id: string }).id).trim()
      : '';
    if (!id || seen.has(id) || !isAicodewithChatModelId(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function fallbackCatalog(
  baseUrl: string,
  catalog?: Catalog,
): Record<string, ServableCatalogModel> {
  return enrichAicodewithCatalogFromIds(
    AICODEWITH_CATALOG_MODELS.map((m) => m.id),
    { baseUrl, catalog },
  );
}

/**
 * Loads the live AICodeWith chat catalog from `GET {baseUrl}/v1/models`,
 * enriched with metadata from `runtimeModelCatalog.snapshot()` (`models.dev`).
 *
 * - Caches per `(baseUrl, sha256(apiKey))` for 5 minutes.
 * - Transient failures preserve the last-known-good live list (or fall back
 *   to the enriched static fallback catalog on cold failure).
 * - HTTP 401/403 evicts the cached entry and falls back to the enriched static catalog.
 */
export async function loadAicodewithCatalogModels(options?: {
  apiKey?: string | null;
  baseUrl?: string | null;
  fetchImpl?: FetchLike;
  now?: number;
  catalog?: Catalog;
}): Promise<Record<string, ServableCatalogModel>> {
  const baseUrl = normalizeAicodewithBaseUrl(options?.baseUrl);
  const apiKey = options?.apiKey ?? null;
  const fetchImpl: FetchLike = options?.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = options?.now ?? Date.now();
  const cacheKey = cacheKeyFor(baseUrl, apiKey);

  const hit = cache.get(cacheKey);
  if (hit && now - hit.at < TTL_MS) {
    return enrichAicodewithCatalogFromIds(hit.ids, { baseUrl, catalog: options?.catalog });
  }

  try {
    const ids = await fetchAicodewithModelIds(baseUrl, apiKey, fetchImpl);
    if (ids.length === 0) {
      logger.warn('[aicodewith-models] /v1/models returned no chat models', { kept: Boolean(hit) });
      return hit
        ? enrichAicodewithCatalogFromIds(hit.ids, { baseUrl, catalog: options?.catalog })
        : fallbackCatalog(baseUrl, options?.catalog);
    }
    setCacheEntry(cacheKey, { baseUrl, at: now, ids }, now);
    return enrichAicodewithCatalogFromIds(ids, { baseUrl, catalog: options?.catalog });
  } catch (err) {
    const status = err instanceof AicodewithModelsError ? err.status : null;
    const rejected = status === 401 || status === 403;
    if (rejected) cache.delete(cacheKey);
    logger.warn('[aicodewith-models] /v1/models failed', {
      status,
      kept: !rejected && Boolean(hit),
    });
    if (!rejected && hit) {
      return enrichAicodewithCatalogFromIds(hit.ids, { baseUrl, catalog: options?.catalog });
    }
    return fallbackCatalog(baseUrl, options?.catalog);
  }
}

/**
 * Returns the most recently cached live AICodeWith bare model ids for `baseUrl`,
 * or `null` if no live list is cached.
 */
export function getCachedAicodewithModelIds(baseUrl?: string | null): readonly string[] | null {
  const normalized = normalizeAicodewithBaseUrl(baseUrl);
  let freshest: CacheEntry | null = null;
  for (const entry of cache.values()) {
    if (entry.baseUrl !== normalized) continue;
    if (!freshest || entry.at > freshest.at) freshest = entry;
  }
  return freshest ? freshest.ids : null;
}

export function clearAicodewithModelsCache(): void {
  cache.clear();
}
