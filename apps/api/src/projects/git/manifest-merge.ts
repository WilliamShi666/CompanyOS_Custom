/**
 * Structural 3-way YAML merge for `kortix.yaml` / `kortix.yml`.
 *
 * Concurrent agent/config change requests frequently append disjoint entries
 * under the same parent map (`agents:`, `triggers:`, `environments:`, etc.)
 * from the same base commit. Git's line-based 3-way merge marks those as
 * adjacent-line conflicts even though the YAML keys do not overlap.
 *
 * This module merges two YAML documents against their common ancestor by
 * structural key equality without running schema rewrites or injecting default
 * fields:
 * - Disjoint additions, disjoint edits, and identical changes merge cleanly.
 * - Conflicting edits to the same scalar, array, or delete-vs-modify pair are
 *   refused and reported with their exact dotted key paths.
 * - Malformed YAML and YAML aliases are never guessed at and fail closed.
 */
import { isAlias, isMap, isScalar, isSeq, parseDocument, stringify, visit, type Document, type Node } from 'yaml';

export type ManifestThreeWayMergeResult =
  | { ok: true; content: string }
  | { ok: false; conflictingKeys: string[] };

const ABSENT = Symbol('absent');

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
}

function parseRawYamlMap(text: string, allowEmpty: boolean): { doc: Document; obj: Record<string, unknown> } | null {
  if (!text.trim()) {
    if (!allowEmpty) return null;
    const doc = parseDocument('{}');
    return { doc, obj: {} };
  }
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length > 0) return null;
  let hasAlias = false;
  visit(doc, {
    Alias() {
      hasAlias = true;
      return visit.BREAK;
    },
  });
  if (hasAlias) return null;
  if (!isMap(doc.contents)) return null;
  const value = doc.toJS();
  if (!isPlainObject(value)) return null;
  return { doc, obj: value };
}

function mergeNodes(
  base: unknown,
  ours: unknown,
  theirs: unknown,
  path: string,
  conflicts: string[],
): unknown {
  if (sameValue(ours, theirs)) return ours;
  if (sameValue(ours, base)) return theirs;
  if (sameValue(theirs, base)) return ours;

  // Both sides diverged from base. Only plain maps merge recursively;
  // scalars, arrays (e.g. permission lists), type changes, and delete-vs-modify
  // remain genuine conflicts so security and ordering semantics are never guessed.
  if (isPlainObject(ours) && isPlainObject(theirs) && (base === ABSENT || isPlainObject(base))) {
    const baseObj = base === ABSENT ? {} : base;
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const k of Object.keys(ours)) {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
    for (const k of Object.keys(theirs)) {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
    for (const k of Object.keys(baseObj)) {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }

    const merged: Record<string, unknown> = {};
    for (const key of keys) {
      const childPath = path ? `${path}.${key}` : key;
      const bVal = Object.hasOwn(baseObj, key) ? baseObj[key] : ABSENT;
      const oVal = Object.hasOwn(ours, key) ? ours[key] : ABSENT;
      const tVal = Object.hasOwn(theirs, key) ? theirs[key] : ABSENT;
      const value = mergeNodes(bVal, oVal, tVal, childPath, conflicts);
      if (value !== ABSENT) merged[key] = value;
    }
    return merged;
  }

  conflicts.push(path || '<root>');
  return ours;
}

/** Sync `node` in-place to match `value` while keeping existing AST comments and formatting. */
function syncYamlNode(doc: Document, node: unknown, value: unknown): unknown {
  if (isMap(node) && isPlainObject(value)) {
    if (node.flow && node.items.length === 0 && Object.keys(value).length > 0) node.flow = false;
    for (const pair of [...node.items]) {
      const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
      if (!Object.hasOwn(value, key)) node.delete(pair.key);
    }
    for (const [key, next] of Object.entries(value)) {
      if (next === undefined) continue;
      const pair = node.items.find((item) => (isScalar(item.key) ? String(item.key.value) : String(item.key)) === key);
      if (!pair) node.set(doc.createNode(key), doc.createNode(next));
      else pair.value = syncYamlNode(doc, pair.value, next) as Node;
    }
    return node;
  }
  if (isSeq(node) && Array.isArray(value) && node.items.length === value.length) {
    node.items = node.items.map((item, i) => syncYamlNode(doc, item, value[i]) as Node);
    return node;
  }
  const current =
    !isAlias(node) && node && typeof node === 'object' && 'toJSON' in node
      ? (node as { toJSON: () => unknown }).toJSON()
      : node;
  if (sameValue(current, value)) return node;
  return doc.createNode(value);
}

/**
 * Structurally merge `oursText` and `theirsText` against `ancestorText`.
 * Preserves comments and untouched formatting from `oursText`.
 */
export function mergeManifestThreeWay(
  ancestorText: string,
  oursText: string,
  theirsText: string,
): ManifestThreeWayMergeResult {
  const baseParsed = parseRawYamlMap(ancestorText, true);
  const oursParsed = parseRawYamlMap(oursText, false);
  const theirsParsed = parseRawYamlMap(theirsText, false);
  if (!baseParsed || !oursParsed || !theirsParsed) {
    return { ok: false, conflictingKeys: [] };
  }

  const conflictingKeys: string[] = [];
  const merged = mergeNodes(baseParsed.obj, oursParsed.obj, theirsParsed.obj, '', conflictingKeys);
  if (conflictingKeys.length > 0 || !isPlainObject(merged)) {
    return { ok: false, conflictingKeys };
  }

  syncYamlNode(oursParsed.doc, oursParsed.doc.contents, merged);
  let rendered = oursParsed.doc.toString({ lineWidth: 0, flowCollectionPadding: false });
  const verify = parseRawYamlMap(rendered, false);
  if (!verify || !sameValue(verify.obj, merged)) {
    rendered = stringify(merged, { aliasDuplicateObjects: false, lineWidth: 0 });
    const fallbackVerify = parseRawYamlMap(rendered, false);
    if (!fallbackVerify || !sameValue(fallbackVerify.obj, merged)) {
      return { ok: false, conflictingKeys: [] };
    }
  }
  return { ok: true, content: rendered };
}
