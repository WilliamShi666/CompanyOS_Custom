/**
 * The workspace's project-level rules (`policies:` in kortix.yaml), and the
 * `kortix` connector's own rules, as the rule engine reads them. Small on
 * purpose: the agent rule gate runs inside auth on every agent request and
 * loads only this.
 */
import { requestMemo } from '../lib/request-context';
import { connectorPolicies, connectorPolicySets, connectorProjectPolicies, connectors } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { type Policy, type PolicyAction, parseStoredConditions } from './policy';

export function toPolicy(r: { match: string; action: PolicyAction; position: number; conditions: unknown }): Policy {
  return {
    match: r.match,
    action: r.action,
    position: r.position,
    // Conditions are re-validated on READ, never trusted from storage.
    ...parseStoredConditions(r.conditions),
  };
}

/** One stored set's rules → `Policy[]`, or null when the stored shape is not
 *  a rule list (read as a missing set: the caller blocks). */
export function policiesOfStoredSet(raw: unknown): Policy[] | null {
  if (!Array.isArray(raw)) return null;
  const out: Policy[] = [];
  for (const [position, rule] of raw.entries()) {
    if (!rule || typeof rule !== 'object') return null;
    const { match, action, conditions } = rule as Record<string, unknown>;
    if (typeof match !== 'string' || (action !== 'always_run' && action !== 'require_approval' && action !== 'block')) {
      return null;
    }
    out.push(toPolicy({ match, action, position, conditions }));
  }
  return out;
}

/**
 * The rule gate and the gateway read the same rows in one request: read once
 * per request (`requestMemo`). The sync that rewrites them drops the memo.
 */
export function loadProjectPoliciesFor(projectId: string): Promise<Policy[]> {
  return requestMemo(projectPoliciesMemoKey(projectId), async () => {
    const rows = await db.select().from(connectorProjectPolicies).where(eq(connectorProjectPolicies.projectId, projectId));
    return rows.map((r) => toPolicy({ ...r, action: r.action as PolicyAction }));
  });
}

export const projectPoliciesMemoKey = (projectId: string) => `connector_project_policies:${projectId}`;

/**
 * A platform connector's own rules and, when the agent is assigned one, its
 * rule set on it, by project. The gate decides a direct API call with them,
 * exactly as the gateway decides a call through the connector.
 * `setPolicies`: undefined = no set assigned, null = assigned but missing
 * (the caller blocks).
 */
export async function loadPlatformConnectorRules(
  projectId: string,
  slug: string,
  setName: string | null,
): Promise<{ connectorPolicies: Policy[]; setPolicies: Policy[] | null | undefined }> {
  const [row] = await db
    .select({ id: connectors.connectorId })
    .from(connectors)
    .where(and(eq(connectors.projectId, projectId), eq(connectors.slug, slug)))
    .limit(1);
  if (!row) return { connectorPolicies: [], setPolicies: setName ? null : undefined };
  const [rules, set] = await Promise.all([
    db.select().from(connectorPolicies).where(eq(connectorPolicies.connectorId, row.id)),
    setName
      ? db
          .select({ policies: connectorPolicySets.policies })
          .from(connectorPolicySets)
          .where(and(eq(connectorPolicySets.connectorId, row.id), eq(connectorPolicySets.name, setName)))
          .limit(1)
      : Promise.resolve(null),
  ]);
  return {
    connectorPolicies: rules.map((r) => toPolicy({ ...r, action: r.action as PolicyAction })),
    setPolicies: set === null ? undefined : set[0] ? policiesOfStoredSet(set[0].policies) : null,
  };
}
