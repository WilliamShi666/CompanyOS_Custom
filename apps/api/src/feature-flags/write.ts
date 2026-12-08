/**
 * The one write path for a project's feature-flag override. Two routes call
 * it: `PATCH /v1/projects/:id/features` (holders of `project.settings.write`:
 * project admins) and
 * `PUT /v1/admin/api/projects/:id/features` (platform operators).
 */
import type { FeatureFlagKey } from '@kortix/api-contract';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { flushConfigExportBeforeOff, metadataClearSubtreeKey, metadataMergeSubtree } from '../projects/surface';
import { RENAMED_FROM, resolveFeatureFlag } from './registry';
import { runFeatureFlagToggleEffects } from './toggle-effects';
import { projectsView, updateProjectRowsReturning } from '../workspaces/rows';

/**
 * Sets (`true`/`false`) or clears (`null`) one override. Returns the updated
 * project row, or null when the project does not exist.
 *
 * `experimental` is a NESTED object, so the merge runs in SQL on the CURRENT
 * sub-object: two flags toggled concurrently both land. Clearing the last
 * override drops the `experimental` key. The key name `experimental` is a
 * stable storage detail. Every write preserves the routing pin.
 */
export async function writeProjectFeatureFlag(
  projectId: string,
  feature: FeatureFlagKey,
  enabled: boolean | null,
) {
  if (feature === 'config_volume') await flushBeforeConfigVolumeOff(projectId, enabled);
  // A flag's earlier keys go with every write, so a reset returns it to its default (registry.ts RENAMED_FROM).
  const earlier = RENAMED_FROM[feature] ?? [];
  const metadataExpr =
    enabled === null
      ? metadataClearSubtreeKey('experimental', [feature, ...earlier])
      : metadataMergeSubtree('experimental', { [feature]: enabled }, earlier);
  // The value before the write and the write itself in one transaction (row lock), so a
  // toggle effect tells "turned on again" from a repeated "on" even under concurrent PATCHes.
  // `updated_at` is the DB clock truncated to ms: the effect compares `#general`'s
  // `created_at` with it, so both sides use one clock.
  const written = await db.transaction(async (tx) => {
    const [before] = await tx
      .select({ metadata: projectsView.metadata })
      .from(projectsView)
      .where(eq(projectsView.projectId, projectId))
      .for('update');
    if (!before) return null;
    const [updated] = await updateProjectRowsReturning(eq(projectsView.projectId, projectId), { metadata: metadataExpr, updatedAt: sql`date_trunc('milliseconds', now())` }, tx);
    return updated ? { row: updated, previousMetadata: before.metadata } : null;
  });
  if (!written) return null;
  const { row, previousMetadata } = written;
  // Convergence work (connector materialization, sandbox env fan-out) runs
  // behind the response; runFeatureFlagToggleEffects retries once and logs
  // failures at error level. See ./toggle-effects.ts.
  // `chat` is withdrawn into `channels` (registry.ts): its effects (#general, filing sessions) run on that switch too.
  for (const key of feature === 'channels' ? [feature, 'chat' as const] : [feature]) {
    void runFeatureFlagToggleEffects({
      key,
      projectId,
      accountId: row.accountId,
      metadata: row.metadata,
      previousMetadata,
      writtenAt: row.updatedAt,
    });
  }
  return row;
}

/**
 * A switch of `config_volume` from on to off: git serves the config again, so
 * it first gets every version made while on. The export runs while the flag is
 * still on (a config push stays refused until then), and the switch waits for
 * it, within a bound (projects/config-git-export `flushConfigExportBeforeOff`).
 * A clear returns the flag to its default: off only when the default is off.
 */
async function flushBeforeConfigVolumeOff(projectId: string, enabled: boolean | null): Promise<void> {
  const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!row || !resolveFeatureFlag(row.metadata, 'config_volume')) return;
  if (enabled ?? resolveFeatureFlag({}, 'config_volume')) return;
  await flushConfigExportBeforeOff(projectId);
}
