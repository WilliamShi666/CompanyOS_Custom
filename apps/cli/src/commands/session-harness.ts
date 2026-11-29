import { HARNESS_IDS, isHarnessId, type HarnessId, type SubagentIsolation } from '@kortix/sdk';

export const SUBAGENT_ISOLATION_VALUES = ['auto', 'separate', 'same'] as const;

/** Validate a single `--harness` flag value against `HARNESS_IDS`. */
export function parseHarnessId(raw: string): HarnessId {
  const value = raw.trim();
  if (!isHarnessId(value)) {
    throw new Error(`Invalid --harness "${raw}". Valid harnesses: ${HARNESS_IDS.join(', ')}`);
  }
  return value;
}

/** Parse repeatable or comma-separated `--harness` values into a deduplicated list. */
export function parseHarnessList(rawValues: readonly string[]): HarnessId[] | undefined {
  if (rawValues.length === 0) return undefined;
  const seen = new Set<HarnessId>();
  for (const entry of rawValues) {
    const parts = entry.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) {
      throw new Error(`Invalid --harness "${entry}". Valid harnesses: ${HARNESS_IDS.join(', ')}`);
    }
    for (const part of parts) {
      seen.add(parseHarnessId(part));
    }
  }
  return [...seen];
}

/** Validate `--subagent-isolation <auto|separate|same>` for ADR-9 isolation. */
export function parseSubagentIsolation(raw: string): SubagentIsolation {
  const value = raw.trim();
  if ((SUBAGENT_ISOLATION_VALUES as readonly string[]).includes(value)) {
    return value as SubagentIsolation;
  }
  throw new Error(
    `Invalid --subagent-isolation "${raw}". Expected one of: ${SUBAGENT_ISOLATION_VALUES.join(', ')}`,
  );
}
