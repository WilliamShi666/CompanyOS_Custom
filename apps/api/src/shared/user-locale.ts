import { sql } from 'drizzle-orm';
import { db, hasDatabase } from './db';
import { normalizeLocale, type SupportedLocale } from './locale';
import { isUuid } from './validate';

/**
 * Best-effort batch lookup of `auth.users.raw_user_meta_data->>'locale'` for
 * background email/push/account callers that hold user IDs. Never throws.
 */
export async function lookupUserLocales(
  userIds: readonly string[],
): Promise<Map<string, SupportedLocale | null>> {
  const result = new Map<string, SupportedLocale | null>();
  if (!hasDatabase || userIds.length === 0) return result;

  const validIds = [...new Set(userIds)].filter((uid) => isUuid(uid));
  if (validIds.length === 0) return result;

  try {
    const placeholders = sql.join(
      validIds.map((uid) => sql`${uid}::uuid`),
      sql`, `,
    );
    const rows = (await db.execute(
      sql`SELECT id::text AS id, raw_user_meta_data->>'locale' AS locale FROM auth.users WHERE id IN (${placeholders})`,
    )) as unknown as Array<{ id: string; locale: string | null }>;
    for (const row of rows) {
      result.set(row.id, normalizeLocale(row.locale));
    }
  } catch {
    // auth.users unreachable or mocked DB in unit tests — callers fall back to default.
  }

  return result;
}

/** Single-user convenience wrapper around `lookupUserLocales`. Never throws. */
export async function lookupUserLocale(
  userId: string | null | undefined,
): Promise<SupportedLocale | null> {
  if (!userId) return null;
  const map = await lookupUserLocales([userId]);
  return map.get(userId) ?? null;
}
