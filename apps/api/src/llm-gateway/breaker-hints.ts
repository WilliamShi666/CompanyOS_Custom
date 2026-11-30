const MAX_ACTIVE_BREAKER_HINTS = 1_000;
const activeHints = new Map<string, number>();

function pruneExpiredBreakerHints(now: number): void {
  for (const [key, openUntilMs] of activeHints) {
    if (openUntilMs <= now) activeHints.delete(key);
  }
}

/** Record an active cross-replica upstream circuit breaker hint in a bounded TTL map. */
export function recordActiveBreakerHint(key: string, openUntilMs: number, now = Date.now()): void {
  if (!key || key.length > 512 || !Number.isFinite(openUntilMs) || openUntilMs <= now) return;
  pruneExpiredBreakerHints(now);
  const prev = activeHints.get(key) ?? 0;
  if (!activeHints.has(key) && activeHints.size >= MAX_ACTIVE_BREAKER_HINTS) {
    const oldest = activeHints.keys().next().value;
    if (oldest !== undefined) activeHints.delete(oldest);
  }
  activeHints.set(key, Math.max(prev, openUntilMs));
}

/** Return currently open breaker hints for polling standalone gateway replicas. */
export function getActiveBreakerHints(now = Date.now()): Array<{ key: string; open_until_ms: number }> {
  pruneExpiredBreakerHints(now);
  const hints: Array<{ key: string; open_until_ms: number }> = [];
  for (const [key, open_until_ms] of activeHints) {
    hints.push({ key, open_until_ms });
  }
  return hints;
}

export function clearActiveBreakerHintsForTest(): void {
  activeHints.clear();
}
