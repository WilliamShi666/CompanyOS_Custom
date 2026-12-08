/**
 * The agent rules on the Kortix API: one decision per operation, allow, ask
 * or block, for every request an agent session makes. The `kortix` connector
 * is a connector like every other, so its rules use the connector rule engine
 * (`connectors/policy.ts`) with the operation id as the action path.
 *
 * Order (first answer wins):
 *   1. exposure `human`: block. An operation for people only.
 *   1b. the session is untrusted (shared/session-trust.ts): the untrusted
 *      rules, which no workspace rule can loosen.
 *   1c. a HUMAN_ONLY action (minting a credential, paying, deleting the
 *      workspace): always ask a person. A workspace rule can block it, never
 *      allow it; the approved run passes authorize's HUMAN_ONLY wall.
 *   2. the agent's policy set on `kortix`; else its `kortix_permissions`
 *      list read as rules (allow a listed action, block every other one)
 *      together with the `kortix` connector's base rules, the stricter
 *      answer winning; else the base rules alone.
 *   3. the default: a workspace administration write asks, anything else
 *      runs. The IAM role (the ceiling) still decides in the handler.
 *   4. project `policies:` that name `kortix.` (`kortix.secrets.*`) only
 *      tighten: their Block or Ask applies over 2 and 3, their Allow is
 *      ignored. kortix.yaml is a file agents write, so a rule there never
 *      loosens what an agent may do. A pattern that does not name `kortix`
 *      (`*`, `*.delete*`) is about the other connectors and does not apply.
 *
 * Design: `.agents/skills/learnings/work/kortix-surface/README.md`.
 */
import type { AgentGrant } from '@kortix/db';
import { type Policy, type PolicyAction, resolveEffectiveRule } from '../connectors/policy';
import type { Operation } from '../shared/operation-registry';
import { isHumanOnlyAction, toLegacyAction } from '@kortix/shared/workspace-actions';
import { agentListAllows } from './agent-scope';

export { agentListAllows };

export const KORTIX_CONNECTOR_SLUG = 'kortix';

/**
 * What an untrusted session may never do, by IAM action prefix: read or
 * change secrets, credentials, keys, members, IAM or billing. A hijacked
 * session must not reach what would let its author in.
 */
const UNTRUSTED_BLOCKED_PREFIXES = [
  'project.secret.',
  'project.credentials.',
  'project.gateway.keys.',
  'project.members.',
  'member.',
  'token.',
  'iam.',
  'billing.',
  'account.',
] as const;

/**
 * Operations that are the connector gateway itself: the gateway applies the
 * untrusted rules to the connector action inside (a read passes, a write asks),
 * so the call to the gateway has no untrusted answer of its own.
 */
const GATEWAY_OPERATIONS: ReadonlySet<string> = new Set(['connectors.call', 'connectors.session.call']);

/** The untrusted rules: block the sensitive actions, ask before any other write, allow reads. Null: no say. */
export function untrustedDecision(operation: Pick<Operation, 'id' | 'action' | 'method'>): KortixRuleDecision | null {
  if (GATEWAY_OPERATIONS.has(operation.id)) return null;
  if (UNTRUSTED_BLOCKED_PREFIXES.some((prefix) => operation.action.startsWith(prefix))) return { action: 'block', source: 'untrusted' };
  if (operation.method !== 'GET' && operation.method !== 'HEAD') return { action: 'require_approval', source: 'untrusted' };
  return null;
}

export type KortixRuleSource = 'exposure' | 'untrusted' | 'always_ask' | 'project' | 'policy_set' | 'agent_permissions' | 'connector' | 'default';

export interface KortixRuleDecision {
  action: PolicyAction;
  source: KortixRuleSource;
  /** The rule that decided, when a rule did. */
  rule?: Policy;
}

export interface KortixRuleInput {
  operation: Operation;
  grant: AgentGrant | null;
  /** Every project rule; only those that name `kortix.` apply. */
  projectPolicies: Policy[];
  /** The agent's set on `kortix`: undefined = no set assigned, null = assigned but missing. */
  setPolicies?: Policy[] | null;
  connectorPolicies?: Policy[];
  /** The calling session's trust; absent = principal. */
  trust?: 'principal' | 'untrusted';
  /** The request's arguments (path parameters, query, JSON body), for rules with conditions. */
  args?: Record<string, unknown> | null;
  argsAvailable?: boolean;
}

/** A project rule about the `kortix` connector: its pattern starts with `kortix.`. */
export function isKortixPolicy(policy: Policy): boolean {
  return policy.match.toLowerCase().startsWith(`${KORTIX_CONNECTOR_SLUG}.`);
}

/** The one decision. Pure. */
export function decideKortixOperation(input: KortixRuleInput): KortixRuleDecision {
  const { operation } = input;
  if (operation.exposure === 'human') return { action: 'block', source: 'exposure' };
  const workspace = workspaceRules(input);
  // The guards below only tighten: a block from the workspace's own rules wins over their ask.
  if (input.trust === 'untrusted') {
    const untrusted = untrustedDecision(operation);
    if (untrusted?.action === 'block') return untrusted;
    if (untrusted) return workspace.action === 'block' ? workspace : untrusted;
  }
  if (alwaysAsks(operation)) {
    return workspace.action === 'block' ? workspace : { action: 'require_approval', source: 'always_ask' };
  }
  return workspace;
}

/**
 * The decision with the rules switched off (`KORTIX_AGENT_RULES=0`): what the
 * handlers checked before the gate. People-only operations and actions only a
 * person may take are blocked (never asked); a `kortix_permissions` list
 * allows its actions only. No rule, rule set, trust or hold is read. Pure.
 *
 * A safety switch for the rollout, to be deleted with `KORTIX_AGENT_RULES`
 * once the rules have run clean (work/kortix-surface/README.md, "Retire the
 * old system"). Never build a feature on it.
 */
export function decideListOnly(operation: Operation, grant: AgentGrant | null): KortixRuleDecision {
  if (operation.exposure === 'human' || alwaysAsks(operation)) return { action: 'block', source: 'exposure' };
  if (grant && grant.permissions !== 'all') {
    return { action: agentListAllows(grant, operation.action) ? 'always_run' : 'block', source: 'agent_permissions' };
  }
  return { action: 'always_run', source: 'default' };
}

/** The workspace's own rules: project rules, the agent's set or list, the base rules, else allow. */
function workspaceRules(input: KortixRuleInput): KortixRuleDecision {
  const { operation } = input;
  const scoped = (policies: { project?: Policy[]; set?: Policy[] | null; connector?: Policy[] }) =>
    resolveEffectiveRule({
      fullPath: `${KORTIX_CONNECTOR_SLUG}.${operation.id}`,
      relPath: operation.id,
      projectPolicies: policies.project ?? [],
      setPolicies: policies.set ?? undefined,
      setMissing: policies.set === null,
      connectorPolicies: policies.connector ?? [],
      risk: 'read',
      defaultMode: 'allow_all',
      args: input.args ?? null,
      argsAvailable: input.argsAvailable ?? false,
    });

  const decided = (r: ReturnType<typeof scoped>, source: KortixRuleSource): KortixRuleDecision => ({
    action: r.action,
    source,
    ...(r.rule ? { rule: r.rule } : {}),
  });
  const base = scoped({ connector: input.connectorPolicies });
  const baseRule = base.source === 'connector' ? decided(base, 'connector') : null;
  let own: KortixRuleDecision;
  const set = input.setPolicies === undefined ? null : scoped({ set: input.setPolicies });
  if (set && set.source === 'policy_set') {
    own = decided(set, 'policy_set');
  } else if (input.setPolicies === undefined && input.grant && input.grant.permissions !== 'all') {
    // The list, and the base rules a person set on the connector: the stricter wins.
    const listed: KortixRuleDecision = {
      action: agentListAllows(input.grant, operation.action) ? 'always_run' : 'block',
      source: 'agent_permissions',
    };
    own = baseRule ? stricter(listed, baseRule) : listed;
  } else {
    own = baseRule ?? { action: asksByDefault(operation) ? 'require_approval' : 'always_run', source: 'default' };
  }
  // kortix.yaml `policies:` only tighten.
  const project = scoped({ project: input.projectPolicies.filter(isKortixPolicy) });
  if (project.source === 'project' && project.action !== 'always_run') return stricter(own, decided(project, 'project'));
  return own;
}

const STRICTNESS: Record<PolicyAction, number> = { always_run: 0, require_approval: 1, block: 2 };

/** The stricter of two decisions (block over ask over allow); `a` on a tie. */
function stricter(a: KortixRuleDecision, b: KortixRuleDecision): KortixRuleDecision {
  return (STRICTNESS[b.action] ?? 0) > (STRICTNESS[a.action] ?? 0) ? b : a;
}

/**
 * Writes that change the rules governing agents, or share a credential with a
 * person: an agent may propose one, and a person always approves it. No list
 * or rule turns it into Allow (a rule may still Block), so an agent never
 * loosens the rules it runs under. Grants an agent passes on within its own
 * authority (`agents.scope.set`, `secrets.grant`) are capped by their
 * handlers' non-escalation check (`assertNoGrantEscalation`) instead.
 */
const GOVERNANCE_OPERATIONS: ReadonlySet<string> = new Set([
  'connectors.policies.set',
  'connectors.workspace_policies.set',
  'connectors.policy_sets.set',
  'connectors.policy_sets.rename',
  'connectors.policy_sets.delete',
  'connectors.sensitive.set',
  'secret_resources.grants.set',
  // Sharing a credential with the whole workspace: a larger share than grants.set.
  'secret_resources.access.set',
]);

/** HUMAN_ONLY actions and governance writes: Ask, or Block by a rule, never Allow. */
export function alwaysAsks(operation: Operation): boolean {
  return isHumanOnlyAction(operation.action) || GOVERNANCE_OPERATIONS.has(operation.id);
}

/**
 * Workspace administration: who and what is in the workspace and how it is
 * configured. A write here asks a person unless a rule or the agent's list
 * says otherwise; every read, and every write of ordinary work (sessions,
 * files, triggers, automations, apps, artifacts, reviews, git, skills,
 * secrets, connector setup and account sharing, which an agent does exactly
 * as its person does), runs. Saving a secret and binding a channel
 * thread are what agents do all day; a secret request already goes to a person.
 * (Marko, 2026-12-03: reads allow by default, sensitive writes ask.)
 */
const ADMIN_ACTIONS: ReadonlySet<string> = new Set([
  'account.write',
  'account.delete',
  'capture.manage',
  'project.create',
  'project.write',
  'project.delete',
  'project.settings.write',
  'project.members.manage',
  'project.gateway.budget.set',
  'project.gateway.keys.manage',
  'project.credentials.issue',
  'project.sandbox.write',
  'project.model.write',
  'project.app.admin',
  'project.config.automerge',
]);
const ADMIN_PREFIXES = ['member.', 'group.', 'role.', 'policy.', 'token.'];
/** Operations under an administration action that are an agent's own work. */
const WORK_OPERATION_PREFIXES = ['automations.'];

/** True for a write that administers the workspace (`ADMIN_ACTIONS`): its default is Ask. */
export function asksByDefault(operation: Operation): boolean {
  if (operation.method === 'GET' || operation.method === 'HEAD') return false;
  if (WORK_OPERATION_PREFIXES.some((prefix) => operation.id.startsWith(prefix))) return false;
  const action = toLegacyAction(operation.action);
  return ADMIN_ACTIONS.has(action) || ADMIN_PREFIXES.some((prefix) => action.startsWith(prefix));
}
