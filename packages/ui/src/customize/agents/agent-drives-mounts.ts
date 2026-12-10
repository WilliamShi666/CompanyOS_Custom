import type { AgentMount, AgentMountPlan, FolderLevel } from '@kortix/sdk';

/** Sentinel target in workspace `/admin/drives` mode: mount for every agent in the workspace. */
export const ALL_MOUNT_AGENTS = '__all__';

export interface WorkspaceMountRow {
  agentName: string;
  mount: AgentMount;
}

export interface AgentMountShareInput {
  driveId: string;
  path: string;
  principalType: 'agent';
  principalId: string;
  level: FolderLevel;
}

/** Deduplicated, non-empty agent names preserving order. */
export function uniqueMountAgents(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** Default agent target in workspace `/admin/drives` mode. */
export function defaultMountTarget(availableAgents: readonly string[]): string {
  const unique = uniqueMountAgents(availableAgents);
  if (unique.length === 0) return '';
  if (unique.length === 1) return unique[0]!;
  return ALL_MOUNT_AGENTS;
}

/**
 * Resolve which agent name(s) receive a folder grant.
 * Always returns concrete agent names so `PUT /v1/drives/:driveId/access`
 * never receives a deprecated `project` principal or missing `principalId`.
 */
export function resolveMountTargetAgents({
  agentName,
  targetAgent,
  availableAgents,
}: {
  agentName?: string;
  targetAgent: string;
  availableAgents: readonly string[];
}): string[] {
  const fixed = agentName?.trim();
  if (fixed) return [fixed];
  const unique = uniqueMountAgents(availableAgents);
  if (targetAgent === ALL_MOUNT_AGENTS) return unique;
  const chosen = targetAgent.trim();
  if (!chosen || !unique.includes(chosen)) return [];
  return [chosen];
}

/** Build valid `PUT /v1/drives/:driveId/access` payloads for the selected folder and target agent(s). */
export function buildMountShareRequests({
  driveId,
  path,
  level,
  agentName,
  targetAgent,
  availableAgents,
}: {
  driveId: string;
  path: string;
  level: FolderLevel;
  agentName?: string;
  targetAgent: string;
  availableAgents: readonly string[];
}): AgentMountShareInput[] {
  if (!path || path === '/') return [];
  return resolveMountTargetAgents({ agentName, targetAgent, availableAgents }).map((principalId) => ({
    driveId,
    path,
    principalType: 'agent' as const,
    principalId,
    level,
  }));
}

/** Combine per-agent mount plans into a deterministic list for `/admin/drives`. */
export function collectWorkspaceMounts(
  plans: ReadonlyArray<{ agentName: string; plan: AgentMountPlan | undefined }>,
): { rows: WorkspaceMountRow[]; skipped: string[]; slots: number } {
  const rows: WorkspaceMountRow[] = [];
  const skipped = new Set<string>();
  let slots = 0;
  for (const { agentName, plan } of plans) {
    if (!plan) continue;
    if (plan.slots > slots) slots = plan.slots;
    for (const path of plan.skipped) skipped.add(path);
    for (const mount of plan.mounts) rows.push({ agentName, mount });
  }
  rows.sort((a, b) => a.mount.path.localeCompare(b.mount.path) || a.agentName.localeCompare(b.agentName));
  return { rows, skipped: [...skipped].sort(), slots };
}

/** True when `path` is already mounted for every agent in `targets`. */
export function isPathMountedForTargets(
  rows: readonly WorkspaceMountRow[],
  path: string,
  targets: readonly string[],
): boolean {
  return targets.length > 0 && targets.every((agent) => rows.some((row) => row.agentName === agent && row.mount.path === path));
}
