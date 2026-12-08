/**
 * `/health/ready`'s database check: one `SELECT 1` through the request pool.
 *
 * A task whose pool cannot get a connection answers every logged-in request
 * with an error, yet it kept answering readiness 200, so the load balancer kept
 * routing to it. Dev, 2026-12-07: the database pooler (session mode, 50 clients)
 * was full, the newest tasks could not connect, and their share of all traffic
 * failed for 25+ minutes. With this check such a task answers 503; the load
 * balancer stops routing to it after 3 failed checks 15 s apart and ECS
 * replaces it. A task that holds its connections answers from one of them
 * (an open idle connection serves the SELECT), so a full pooler does not take
 * the healthy tasks out.
 *
 * Bounded: the check gives up after `POOL_PROBE_TIMEOUT_MS`, inside the load
 * balancer's 5 s health-check timeout.
 */
import { sql } from 'drizzle-orm';
import { db } from '../shared/db';

export const POOL_PROBE_TIMEOUT_MS = 2_000;

/** True when the request pool ran `SELECT 1` within the bound. Never throws. */
export async function poolAnswers(timeoutMs = POOL_PROBE_TIMEOUT_MS): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([
      db.execute(sql`select 1`).then(
        () => true,
        () => false,
      ),
      timedOut,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
