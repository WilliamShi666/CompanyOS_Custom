/**
 * Pure search projection extractor for `SessionLogMessage` (ADR-5).
 *
 * Extracts flattened text + tool summaries, redacts secret values, strips NUL
 * bytes / lone surrogates, truncates `bodyText` to <= 16 KiB, and collects
 * deduplicated, normalized `filePaths` and `toolNames`.
 */
import { RUNTIME_AUDIT_SECRET_VALUE_RE } from '@kortix/api-contract/runtime-relay';
import type { SessionLogBlock, SessionLogMessage } from '@kortix/api-contract/session-log';
import { jsonbSafeValue } from '../../shared/jsonb-safe';

export const SESSION_SEARCH_MAX_BODY_BYTES = 16 * 1024;
const MAX_TITLE_CHARS = 2_048;
const MAX_TOOL_INPUT_PREVIEW_CHARS = 1_024;
const MAX_TOOL_RESULT_PREVIEW_CHARS = 4_096;
const MAX_FILE_PATHS = 128;

const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----[\s\S]*?-----END\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----/gi,
  /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----/gi,
  /\bx-api-key\s*[:=]\s*[^\s"',;]+/gi,
  /\bauthorization\s*[:=]\s*(?:bearer|basic|token)\s+[^\s"',;]+/gi,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bsk-[a-zA-Z0-9_-]{8,}\b/g,
];

const FILE_INPUT_KEYS = new Set([
  'file_path',
  'filepath',
  'path',
  'paths',
  'target_file',
  'targetfile',
  'filename',
  'file',
  'notebook_path',
  'source_path',
  'old_path',
  'new_path',
  'destination',
  'dest',
  'src',
  'files',
]);

const COMMAND_INPUT_KEYS = new Set(['command', 'cmd', 'script']);

export interface SearchEntryUpsert {
  sessionId: string;
  messageId: string;
  accountId: string;
  projectId: string;
  threadId: string;
  seq: number;
  harness: string;
  role: 'user' | 'assistant' | 'system';
  createdAt: Date;
  titleText: string;
  bodyText: string;
  filePaths: string[];
  toolNames: string[];
}

/**
 * Only settled, non-context messages are indexed into `session_log_search_entries`.
 */
export function isIndexableSearchMessage(
  msg: Pick<SessionLogMessage, 'status' | 'kind'>,
): boolean {
  return msg.status !== 'streaming' && msg.kind !== 'context';
}

/**
 * Redacts credentials, bearer tokens, API keys, JWTs, AWS access keys, and
 * private key blocks using `RUNTIME_AUDIT_SECRET_VALUE_RE` plus additional
 * common credential patterns.
 */
export function redactSecretValues(text: string): string {
  if (!text) return '';
  const basePattern = new RegExp(RUNTIME_AUDIT_SECRET_VALUE_RE.source, 'gi');
  let out = text.replace(basePattern, '[REDACTED]');
  for (const pattern of EXTRA_SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  return out;
}

/**
 * Truncates `text` so both UTF-8 byte length and UTF-16 code unit length are
 * `<= maxBytes` without splitting surrogate pairs.
 */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (text.length <= maxBytes && Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  let lo = 0;
  let hi = Math.min(text.length, maxBytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const slice = text.slice(0, mid);
    if (Buffer.byteLength(slice, 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let end = lo;
  // Avoid leaving an orphaned high surrogate at the end of the slice.
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

/**
 * Normalizes a candidate file path for `file_paths` indexing and filtering.
 * Returns `null` for empty strings, URLs, flags, or invalid path values.
 */
export function normalizeSearchFilePath(raw: string): string | null {
  const trimmed = jsonbSafeValue(raw)
    .trim()
    .replace(/^['"`]+|['"`,;:]+$/g, '');
  if (!trimmed || trimmed.length > 512) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return null;
  if (trimmed.startsWith('-')) return null;
  if (/[\0\r\n]/.test(trimmed)) return null;
  let normalized = trimmed.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  while (normalized.startsWith('./') && normalized.length > 2) {
    normalized = normalized.slice(2);
  }
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (!normalized || normalized === '.' || normalized === '..') return null;
  // Require at least a path separator or extension-bearing filename.
  if (!normalized.includes('/') && !/\.[a-z0-9]{1,16}$/i.test(normalized)) return null;
  return normalized;
}

function collectPathsFromText(text: string, out: Set<string>): void {
  if (!text || out.size >= MAX_FILE_PATHS) return;
  // Match patch headers (apply_patch / unified diff) first.
  for (const match of text.matchAll(/^(?:\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*|(?:---|\+\+\+)\s+(?:[ab]\/)?)([^\r\n]+)/gm)) {
    const candidate = normalizeSearchFilePath(match[1] ?? '');
    if (candidate) {
      out.add(candidate);
      if (out.size >= MAX_FILE_PATHS) return;
    }
  }
  // Match path-like tokens (must contain `/` or a file extension with slash prefix).
  for (const match of text.matchAll(/(?:^|[\s"'`(=:])((?:\.\.?\/|\/|[a-zA-Z0-9_.-]+\/)[a-zA-Z0-9_./@-]+)/g)) {
    const token = match[1] ?? '';
    if (token.startsWith('//')) continue;
    const candidate = normalizeSearchFilePath(token);
    if (candidate) {
      out.add(candidate);
      if (out.size >= MAX_FILE_PATHS) return;
    }
  }
}

function collectPathsFromInput(value: unknown, out: Set<string>, depth = 0): void {
  if (value == null || depth > 4 || out.size >= MAX_FILE_PATHS) return;
  if (typeof value === 'string') {
    const candidate = normalizeSearchFilePath(value);
    if (candidate) out.add(candidate);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectPathsFromInput(item, out, depth + 1);
      if (out.size >= MAX_FILE_PATHS) return;
    }
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (FILE_INPUT_KEYS.has(lower)) {
      if (typeof child === 'string') {
        const candidate = normalizeSearchFilePath(child);
        if (candidate) out.add(candidate);
      } else if (Array.isArray(child)) {
        collectPathsFromInput(child, out, depth + 1);
      }
    } else if (COMMAND_INPUT_KEYS.has(lower) && typeof child === 'string') {
      collectPathsFromText(child, out);
    } else if (lower === 'patch' || lower === 'diff' || lower === 'content') {
      if (typeof child === 'string') collectPathsFromText(child.slice(0, 4_096), out);
    } else if (child && typeof child === 'object') {
      collectPathsFromInput(child, out, depth + 1);
    }
    if (out.size >= MAX_FILE_PATHS) return;
  }
}

export function extractNormalizedFilePaths(blocks: readonly SessionLogBlock[]): string[] {
  const out = new Set<string>();
  for (const block of blocks) {
    if (out.size >= MAX_FILE_PATHS) break;
    if (block.type === 'attachment' && block.source_path) {
      const candidate = normalizeSearchFilePath(block.source_path);
      if (candidate) out.add(candidate);
    } else if (block.type === 'tool_call') {
      collectPathsFromInput(block.input, out);
      if (block.title) collectPathsFromText(block.title, out);
      if (block.result?.content) {
        for (const item of block.result.content) {
          if (item.type === 'text') {
            collectPathsFromText(item.text.slice(0, MAX_TOOL_RESULT_PREVIEW_CHARS), out);
          }
        }
      }
    }
  }
  return [...out];
}

export function extractToolNames(blocks: readonly SessionLogBlock[]): string[] {
  const names = new Set<string>();
  for (const block of blocks) {
    if (block.type === 'tool_call' && block.name.trim()) {
      names.add(jsonbSafeValue(block.name.trim()));
    }
  }
  return [...names];
}

function summarizeToolInput(input: unknown): string {
  if (input == null) return '';
  if (typeof input === 'string') return input.slice(0, MAX_TOOL_INPUT_PREVIEW_CHARS);
  try {
    return JSON.stringify(input).slice(0, MAX_TOOL_INPUT_PREVIEW_CHARS);
  } catch {
    return '';
  }
}

export function flattenBlocksTextAndToolSummaries(blocks: readonly SessionLogBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        if (block.text) parts.push(block.text);
        break;
      case 'reasoning':
        if (block.summary?.length) {
          parts.push(block.summary.join(' '));
        } else if (!block.redacted && block.text) {
          parts.push(block.text);
        }
        break;
      case 'tool_call': {
        const toolParts: string[] = [block.name];
        if (block.title) toolParts.push(block.title);
        const inputSummary = summarizeToolInput(block.input);
        if (inputSummary) toolParts.push(inputSummary);
        if (block.result) {
          for (const item of block.result.content) {
            if (item.type === 'text' && item.text) {
              toolParts.push(item.text.slice(0, MAX_TOOL_RESULT_PREVIEW_CHARS));
            }
          }
          if (block.result.error?.message) {
            toolParts.push(block.result.error.message);
          }
        }
        parts.push(toolParts.join(' '));
        break;
      }
      case 'compaction':
        if (block.summary) parts.push(block.summary);
        break;
      case 'subtask':
        parts.push([block.agent, block.description].filter(Boolean).join(' '));
        break;
      case 'harness':
        if (block.fallback_text) parts.push(block.fallback_text);
        break;
      case 'attachment':
        parts.push([block.name, block.label, block.source_path].filter(Boolean).join(' '));
        break;
      case 'step':
        break;
    }
  }
  return parts.filter(Boolean).join('\n');
}

export function extractSearchEntry(
  sessionId: string,
  projectId: string,
  accountId: string,
  sessionTitle: string | null | undefined,
  message: SessionLogMessage,
  fallbackHarness = 'pi',
): SearchEntryUpsert {
  const blocks = Array.isArray(message.blocks) ? message.blocks : [];
  const rawParts = [flattenBlocksTextAndToolSummaries(blocks)];
  if (message.error?.message) rawParts.push(message.error.message);
  const rawBody = rawParts.filter(Boolean).join('\n');
  const safeBody = jsonbSafeValue(rawBody);
  const redactedBody = redactSecretValues(safeBody);
  const bodyText = truncateUtf8Bytes(redactedBody, SESSION_SEARCH_MAX_BODY_BYTES);

  const filePaths = extractNormalizedFilePaths(blocks);
  const toolNames = extractToolNames(blocks);
  const safeTitle = redactSecretValues(
    jsonbSafeValue([sessionTitle ?? '', ...toolNames].filter(Boolean).join(' ')),
  ).slice(0, MAX_TITLE_CHARS);

  const parsedDate = Date.parse(message.created_at);
  const createdAt = Number.isFinite(parsedDate) ? new Date(parsedDate) : new Date();
  const harness = message.producer?.harness?.trim() || fallbackHarness || 'pi';

  return {
    sessionId,
    messageId: message.message_id,
    accountId,
    projectId,
    threadId: message.thread_id,
    seq: message.seq,
    harness,
    role: message.role,
    createdAt,
    titleText: safeTitle,
    bodyText,
    filePaths,
    toolNames,
  };
}
