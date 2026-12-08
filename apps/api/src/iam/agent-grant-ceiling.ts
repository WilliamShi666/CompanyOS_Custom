/**
 * Non-escalation: a governed agent writes into any agent's grant only what it
 * holds itself.
 *
 * `kortix_permissions` is the real limit of a governed agent (its default
 * ceiling is every grantable action, see agent-principal.ts). A principal that
 * may rewrite a grant without this bound may hand itself `all`: an agent with
 * `project.agent.write` + `project.gitops.merge` merged a CR raising itself to
 * `all`, and one with a narrow `secrets:` list granted itself another secret
 * (Strix, staging promotion #9016, 2026-10-03). People are bounded the same way
 * by `assertWriterMayAssign` in IAM.
 *
 * Every path that writes an agent grant checks the grants before and after
 * the write: a route through `assertNoGrantEscalation`
 * (`middleware/agent-grant-ceiling.ts`), the change request merge service
 * and the config write path through `assertNoGrantEscalationBy` here. Only
 * ADDED items are checked: narrowing, disabling or removing an agent is
 * allowed. An agent dropped from a governed manifest resolves to an empty
 * grant: a narrowing.
 *
 * Two grants are not per agent. Both sides of every write path come from the
 * shared builder (`grantsByAgent`, an `AgentGrantMap`), which carries them:
 * - Governance. A manifest that declares agents (or holds an agent error, or
 *   does not read) governs them; one that declares none runs every agent with
 *   no grant (unrestricted up to the launcher's role, `grantFromLoadedAgents`).
 *   A write from governed to ungoverned is a widening, allowed only to a
 *   writer that holds every grant (`holdsEveryGrant`).
 * - The `default` session. It runs with the grant of `default_agent`, or with
 *   no restriction when none names an enabled agent. It is checked as one
 *   more target: removing `default_agent`, or pointing it at a wider agent,
 *   adds what the writer must hold.
 * Humans and sessions that borrow a human's authority are not affected.
 */
import type { AgentGrant } from '@kortix/db';
import { AGENT_DEFAULT_CEILING } from './agent-principal';
import { AgentGrantMap } from './agent-grant-map';
import { authorize } from './authorize';
import { buildDenialError } from './denial-message';
import type { Actor } from './actor';
import { DEFAULT_TARGET, findGrantEscalation, POLICY_SET_WRITE_PERMISSION, type GrantEscalation } from './grant-escalation';

// The request readers `isGovernedAgentWriter` and `assertNoGrantEscalation`
// read the Hono context, so they live in `middleware/agent-grant-ceiling.ts`;
// route handlers import them from there. Not re-exported here: the change
// request merge service (projects/change-request-merge.ts) imports this module,
// and the worker must not load the request middleware.

// The grant comparison lives in `grant-escalation.ts`, which loads no HTTP layer.
export {
  changedPolicySet,
  DEFAULT_TARGET,
  findGrantEscalation,
  grantAdditions,
  holdsEveryGrant,
  POLICY_SET_WRITE_PERMISSION,
  type GrantDimension,
  type GrantEscalation,
} from './grant-escalation';

/**
 * The 403 text for the `default` target, worded from the outcome: what a
 * default session would run with after the change, and why (`default_agent`
 * is missing, names no enabled agent, or names an agent with a wider grant).
 */
function defaultSessionDenial(writer: string, escalation: GrantEscalation, after: AgentGrantMap['governance'] | null): string {
  const item = escalation.dimension === 'permissions' ? `"${escalation.item}"` : `${escalation.dimension} "${escalation.item}"`;
  const unrestricted = after !== null && after.defaultGrant === null;
  const name = after?.defaultAgent ?? null;
  const why = !after
    ? 'default_agent changed'
    : name === null
      ? 'kortix.yaml sets no default_agent'
      : unrestricted
        ? `default_agent "${name}" names no enabled agent`
        : `default_agent "${name}" names an agent with a wider grant`;
  const runs = unrestricted ? `no restriction (it would gain ${item})` : item;
  return `After this change a default session would run with ${runs}, which agent "${writer}" does not hold: ${why}. Only a writer that holds it may make this change.`;
}

/** A governed agent principal that writes a grant: the request's actor and its own agent grant. */
export interface GovernedAgentWriter {
  actor: Actor;
  grant: AgentGrant;
}

/**
 * 403 `agent_grant_escalation` when a governed agent's write would give any
 * agent a permission, connector, secret, App or subagent the writer does not hold. A
 * no-op when `governed` is null (every other caller).
 */
export async function assertNoGrantEscalationBy(
  governed: GovernedAgentWriter | null,
  projectId: string,
  before: Map<string, AgentGrant>,
  after: Map<string, AgentGrant>,
): Promise<void> {
  if (!governed) return;
  const { actor } = governed;
  const writer = governed.grant;
  const escalation = await findGrantEscalation({
    writer,
    writerMayPerform: async (action) => (await authorize(actor, action, { type: 'project', id: projectId })).allowed,
    allPermissions: AGENT_DEFAULT_CEILING,
    before,
    after,
  });
  if (!escalation) return;
  if (escalation.dimension === 'governance') {
    throw buildDenialError(
      'project.agent.write',
      'agent_grant_escalation',
      `Agent "${writer.agent}" cannot leave the workspace with no agent in its agents map: every agent would then run with no grant. Only a writer that holds every grant may.`,
    );
  }
  if (escalation.target === DEFAULT_TARGET && escalation.dimension !== 'policy_sets') {
    throw buildDenialError(
      escalation.dimension === 'permissions' ? escalation.item : 'project.agent.write',
      'agent_grant_escalation',
      defaultSessionDenial(writer.agent, escalation, after instanceof AgentGrantMap ? after.governance : null),
    );
  }
  if (escalation.dimension === 'policy_sets') {
    throw buildDenialError(
      POLICY_SET_WRITE_PERMISSION,
      'agent_grant_escalation',
      `Agent "${writer.agent}" cannot change the policy set of agent "${escalation.target}" on connector "${escalation.item}": changing policy_sets needs ${POLICY_SET_WRITE_PERMISSION}.`,
    );
  }
  const what = escalation.dimension === 'permissions' ? `"${escalation.item}"` : `${escalation.dimension} "${escalation.item}"`;
  throw buildDenialError(
    escalation.dimension === 'permissions' ? escalation.item : 'project.agent.write',
    'agent_grant_escalation',
    `Agent "${writer.agent}" cannot grant ${what} to agent "${escalation.target}": it does not hold it. An agent grants only what it holds.`,
  );
}
