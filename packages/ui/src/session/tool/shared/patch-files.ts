import { inputPath, toolCallMetadata, type ToolCallBlock } from '@kortix/sdk';

export interface PatchFileLite {
  filePath?: string;
  relativePath?: string;
  type?: 'add' | 'update' | 'delete' | 'move';
  patch?: string;
  diff?: string;
  before?: string;
  after?: string;
  additions?: number;
  deletions?: number;
  movePath?: string;
}

const PATCH_FILE_TYPES = new Set<NonNullable<PatchFileLite['type']>>([
  'add',
  'update',
  'delete',
  'move',
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function normalizePatchType(value: unknown): PatchFileLite['type'] | undefined {
  const raw = asString(value) ?? asString(asRecord(value)?.type);
  if (!raw) return undefined;
  return PATCH_FILE_TYPES.has(raw as NonNullable<PatchFileLite['type']>)
    ? (raw as PatchFileLite['type'])
    : undefined;
}

function patchFilesFromChanges(changes: unknown): PatchFileLite[] {
  if (Array.isArray(changes)) {
    const out: PatchFileLite[] = [];
    for (const raw of changes) {
      const entry = asRecord(raw);
      const path = entry && (asString(entry.path) ?? asString(entry.relativePath) ?? asString(entry.filePath));
      if (!entry || !path) continue;
      const movePath = asString(entry.move_path) ?? asString(entry.movePath);
      const type = normalizePatchType(entry.kind) ?? normalizePatchType(entry.type);
      const diff = asString(entry.diff);
      const patch = asString(entry.patch);
      out.push({
        relativePath: path,
        ...(type ? { type } : {}),
        ...(diff ? { diff } : {}),
        ...(patch ? { patch } : {}),
        ...(movePath ? { movePath } : {}),
      });
    }
    return out;
  }

  const byPath = asRecord(changes);
  if (!byPath) return [];
  const out: PatchFileLite[] = [];
  for (const [path, raw] of Object.entries(byPath)) {
    if (!path) continue;
    const entry = asRecord(raw);
    if (!entry) continue;
    const movePath = asString(entry.move_path) ?? asString(entry.movePath);
    const type = normalizePatchType(entry.type) ?? normalizePatchType(entry.kind);
    const diff = asString(entry.diff);
    const patch = asString(entry.patch);
    out.push({
      relativePath: path,
      ...(type ? { type } : {}),
      ...(diff ? { diff } : {}),
      ...(patch ? { patch } : {}),
      ...(movePath ? { movePath } : {}),
    });
  }
  return out;
}

function resultChangesOf(call: ToolCallBlock): unknown {
  let text = '';
  for (const item of call.result?.content ?? []) {
    if (item.type === 'text') text += item.text;
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = asRecord(JSON.parse(trimmed));
    return parsed?.changes;
  } catch {
    return undefined;
  }
}

/**
 * The files a patch in the `*** Begin Patch` format names (Codex `apply_patch`, OpenCode
 * `patchText`), each with the before/after text of its hunks, for a call whose harness sent
 * no `files` metadata. Hunks join without their gaps: the diff shows what changed, not where.
 */
export function patchFilesFromText(text: string): PatchFileLite[] {
  const files: Array<PatchFileLite & { before: string; after: string }> = [];
  let file: (typeof files)[number] | undefined;
  for (const line of text.split(/\r?\n/)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (header) {
      const type = header[1] === 'Add' ? 'add' : header[1] === 'Delete' ? 'delete' : 'update';
      file = { relativePath: header[2]!.trim(), type, before: '', after: '', additions: 0, deletions: 0 };
      files.push(file);
    } else if (move && file) {
      file.type = 'move';
      file.movePath = move[1]!.trim();
    } else if (line === '*** End Patch') {
      file = undefined;
    } else if (file && !line.startsWith('***') && !line.startsWith('@@')) {
      const body = line.slice(1) + '\n';
      if (line.startsWith('+')) file.additions! += 1;
      if (line.startsWith('-')) file.deletions! += 1;
      if (!line.startsWith('+')) file.before += body;
      if (!line.startsWith('-')) file.after += body;
    }
  }
  // A file with no hunk (a delete) has no diff to draw.
  return files.map((f) => (f.before || f.after ? f : { ...f, before: undefined, after: undefined }));
}

/**
 * Extract patched files from a patch tool call across all harnesses, in order:
 * 1. OpenCode / runtime `metadata.files`
 * 2. Codex app-server `input.changes` (array or path-keyed record), or `result` JSON `changes`
 * 3. Freeform `*** Begin Patch` text in string `input` / `input.patchText` / `input.input` / `input.patch`
 * 4. Single-file `inputPath(input)` fallback (Hermes `patch({ path, ... })`)
 */
export function patchFilesFromCall(call: ToolCallBlock): PatchFileLite[] {
  const metaFiles = toolCallMetadata(call).files;
  if (Array.isArray(metaFiles) && metaFiles.length > 0) {
    const valid = metaFiles.filter((entry): entry is PatchFileLite => !!entry && typeof entry === 'object');
    if (valid.length > 0) return valid;
  }

  const inputObj = asRecord(call.input);

  const fromInputChanges = patchFilesFromChanges(inputObj?.changes);
  if (fromInputChanges.length > 0) return fromInputChanges;

  const fromResultChanges = patchFilesFromChanges(resultChangesOf(call));
  if (fromResultChanges.length > 0) return fromResultChanges;

  const rawText =
    typeof call.input === 'string'
      ? call.input
      : (asString(inputObj?.patchText) ?? asString(inputObj?.input) ?? asString(inputObj?.patch));
  if (rawText) {
    const fromText = patchFilesFromText(rawText);
    if (fromText.length > 0) return fromText;
  }

  const singlePath = inputPath(inputObj);
  if (singlePath) {
    return [{ relativePath: singlePath, type: 'update' }];
  }

  return [];
}
