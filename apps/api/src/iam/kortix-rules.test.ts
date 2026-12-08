import { describe, expect, test } from 'bun:test';
import type { AgentGrant } from '@kortix/db';
import type { Policy } from '../connectors/policy';
import type { Operation } from '../shared/operation-registry';
import { agentListAllows, decideKortixOperation, decideListOnly } from './kortix-rules';

const op = (id: string, action: string, exposure: Operation['exposure'] = 'agent', method = 'POST'): Operation => ({
  id,
  action,
  exposure,
  method,
  summary: null,
  tags: [],
});
const grant = (permissions: AgentGrant['permissions']): AgentGrant => ({ agent: 'worker', permissions, connectors: 'all' });
const secretsSet = op('secrets.set', 'project.secret.write');

describe('decideKortixOperation', () => {
  test('an operation for people only is blocked for every agent, whatever the rules say', () => {
    const d = decideKortixOperation({
      operation: op('billing.checkout.create', 'billing.write', 'human'),
      grant: null,
      projectPolicies: [{ match: 'kortix.*', action: 'always_run' }],
    });
    expect(d).toEqual({ action: 'block', source: 'exposure' });
  });

  test('no list and no rule: the default decides (the IAM role decides in the handler)', () => {
    const sessionsStart = op('sessions.start', 'project.session.start');
    expect(decideKortixOperation({ operation: sessionsStart, grant: null, projectPolicies: [] })).toEqual({
      action: 'always_run',
      source: 'default',
    });
    expect(decideKortixOperation({ operation: sessionsStart, grant: grant('all'), projectPolicies: [] }).action).toBe('always_run');
    expect(decideKortixOperation({ operation: secretsSet, grant: grant('all'), projectPolicies: [] }).action).toBe('always_run');
  });

  test('an old kortix_permissions list allows its actions and blocks every other one', () => {
    const g = grant(['project.secret.write']);
    expect(decideKortixOperation({ operation: secretsSet, grant: g, projectPolicies: [] })).toEqual({
      action: 'always_run',
      source: 'agent_permissions',
    });
    expect(
      decideKortixOperation({ operation: op('sessions.create', 'project.session.start'), grant: g, projectPolicies: [] }),
    ).toEqual({ action: 'block', source: 'agent_permissions' });
  });

  test('a list never has to name the membership tiers or an operation without an IAM check', () => {
    const g = grant([]);
    for (const action of ['project.read', 'project.write', 'none']) {
      expect(decideKortixOperation({ operation: op('x.get', action), grant: g, projectPolicies: [] }).action).toBe('always_run');
    }
  });

  test('a project rule that names kortix decides before the list, first match wins', () => {
    const projectPolicies: Policy[] = [
      { match: 'kortix.secrets.*', action: 'require_approval', position: 0 },
      { match: 'kortix.*', action: 'block', position: 1 },
    ];
    const d = decideKortixOperation({ operation: secretsSet, grant: grant(['project.secret.write']), projectPolicies });
    expect(d.action).toBe('require_approval');
    expect(d.source).toBe('project');
    expect(d.rule?.match).toBe('kortix.secrets.*');
  });

  test('a project rule that does not name kortix is about the other connectors', () => {
    const projectPolicies: Policy[] = [
      { match: '*', action: 'block' },
      { match: '*.set', action: 'require_approval' },
    ];
    expect(decideKortixOperation({ operation: secretsSet, grant: null, projectPolicies }).action).toBe('always_run');
  });

  test('a condition on the arguments decides with the request arguments', () => {
    const projectPolicies: Policy[] = [
      { match: 'kortix.secrets.set', action: 'block', conditions: [{ arg: 'name', match: 'PROD_*' }] },
    ];
    const decide = (args: Record<string, unknown> | null, argsAvailable: boolean) =>
      decideKortixOperation({ operation: secretsSet, grant: null, projectPolicies, args, argsAvailable }).action;
    expect(decide({ name: 'PROD_DB' }, true)).toBe('block');
    expect(decide({ name: 'DEV_DB' }, true)).toBe('always_run');
    // Arguments unknown: a restrictive rule applies (it is never skipped unevaluated).
    expect(decide(null, false)).toBe('block');
  });

  test("the agent's policy set on kortix replaces its list; a missing set blocks", () => {
    const g = grant([]);
    const set: Policy[] = [{ match: 'secrets.*', action: 'always_run' }];
    expect(decideKortixOperation({ operation: secretsSet, grant: g, projectPolicies: [], setPolicies: set })).toEqual({
      action: 'always_run',
      source: 'policy_set',
      rule: set[0],
    });
    expect(decideKortixOperation({ operation: secretsSet, grant: g, projectPolicies: [], setPolicies: null }).action).toBe('block');
  });

  test("the connector's base rules decide when nothing above did", () => {
    const d = decideKortixOperation({
      operation: secretsSet,
      grant: null,
      projectPolicies: [],
      connectorPolicies: [{ match: 'secrets.set', action: 'require_approval' }],
    });
    expect(d.action).toBe('require_approval');
    expect(d.source).toBe('connector');
  });
});

describe('agentListAllows', () => {
  test('sessions.stop needs project.session.stop: a list with only session.start is refused', () => {
    const g = grant(['project.session.start']);
    expect(decideKortixOperation({ operation: op('sessions.stop', 'project.session.stop'), grant: g, projectPolicies: [] }).action).toBe('block');
    expect(agentListAllows(grant(['project.session.stop']), 'project.session.stop')).toBe(true);
    expect(agentListAllows(null, 'project.session.stop')).toBe(true);
  });
});

describe('an untrusted session', () => {
  const untrusted = (operation: Operation, projectPolicies: Policy[] = []) =>
    decideKortixOperation({ operation, grant: null, projectPolicies, trust: 'untrusted' });

  test('reads stay allowed', () => {
    expect(untrusted(op('sessions.list', 'project.session.read', 'agent', 'GET')).action).toBe('always_run');
  });

  test('every other write asks first, even when a workspace rule allows it', () => {
    const d = untrusted(op('sessions.create', 'project.session.start'), [{ match: 'kortix.*', action: 'always_run' }]);
    expect(d).toEqual({ action: 'require_approval', source: 'untrusted' });
  });

  test('secrets, credentials, members, IAM and billing are blocked, reads included', () => {
    for (const [id, action, method] of [
      ['secrets.list', 'project.secret.read', 'GET'],
      ['secrets.set', 'project.secret.write', 'POST'],
      ['members.update', 'member.update', 'PATCH'],
      ['iam.assignments.create', 'iam.assignment.write', 'POST'],
    ] as const) {
      expect(untrusted(op(id, action, 'agent', method))).toEqual({ action: 'block', source: 'untrusted' });
    }
  });

  test("a workspace rule's block still wins over an untrusted ask", () => {
    const d = untrusted(op('sessions.create', 'project.session.start'), [{ match: 'kortix.sessions.create', action: 'block' }]);
    expect(d.action).toBe('block');
    expect(d.source).toBe('project');
  });
});

describe('a HUMAN_ONLY action: always ask, never allow', () => {
  const mint = op('keys.create', 'token.create');
  test('an agent with every permission is asked, even when a workspace rule allows it', () => {
    expect(decideKortixOperation({ operation: mint, grant: grant('all'), projectPolicies: [{ match: 'kortix.*', action: 'always_run' }] })).toEqual({
      action: 'require_approval',
      source: 'always_ask',
    });
  });
  test("a list that names the action is asked too; a list without it, or a workspace block, blocks", () => {
    expect(decideKortixOperation({ operation: mint, grant: grant(['token.create']), projectPolicies: [] }).action).toBe('require_approval');
    expect(decideKortixOperation({ operation: mint, grant: grant(['project.read']), projectPolicies: [] }).action).toBe('block');
    expect(decideKortixOperation({ operation: mint, grant: null, projectPolicies: [{ match: 'kortix.keys.*', action: 'block' }] }).action).toBe('block');
  });
});

describe('decideListOnly (KORTIX_AGENT_RULES off: the checks from before the rules)', () => {
  test('rules, untrusted sessions and asks are not read: a listed or unlisted-all action runs', () => {
    expect(decideListOnly(secretsSet, grant(['project.secret.write']))).toEqual({ action: 'always_run', source: 'agent_permissions' });
    expect(decideListOnly(secretsSet, grant('all'))).toEqual({ action: 'always_run', source: 'default' });
    expect(decideListOnly(secretsSet, null)).toEqual({ action: 'always_run', source: 'default' });
  });

  test('an action outside the list is blocked, as the handlers refused it', () => {
    expect(decideListOnly(secretsSet, grant(['project.file.read']))).toEqual({ action: 'block', source: 'agent_permissions' });
  });

  test('an operation for people only, and an action only a person may take, are blocked, never asked', () => {
    expect(decideListOnly(op('billing.checkout.create', 'billing.write', 'human'), grant('all'))).toEqual({ action: 'block', source: 'exposure' });
    expect(decideListOnly(op('tokens.create', 'project.credentials.issue'), grant('all'))).toEqual({ action: 'block', source: 'exposure' });
  });
});

describe('the default when no rule decides (reads allow, administration writes ask)', () => {
  const noRules = (operation: Operation) => decideKortixOperation({ operation, grant: grant('all'), projectPolicies: [] });

  test('a read runs, an ordinary write runs', () => {
    expect(noRules(op('secrets.list', 'project.secret.read', 'agent', 'GET'))).toEqual({ action: 'always_run', source: 'default' });
    expect(noRules(op('sessions.start', 'project.session.start'))).toEqual({ action: 'always_run', source: 'default' });
    expect(noRules(op('files.write', 'project.file.write', 'agent', 'PUT'))).toEqual({ action: 'always_run', source: 'default' });
    // An agent's own work under a broad action: secrets, channel threads, automations.
    expect(noRules(secretsSet)).toEqual({ action: 'always_run', source: 'default' });
    expect(noRules(op('channels.slack.bind_thread', 'project.connector.write'))).toEqual({ action: 'always_run', source: 'default' });
    expect(noRules(op('automations.update', 'account.write', 'agent', 'PATCH'))).toEqual({ action: 'always_run', source: 'default' });
  });

  test('a write that administers the workspace asks a person', () => {
    for (const [id, action] of [
      ['access.members.invite', 'member.invite'],
      ['workspaces.update', 'project.settings.write'],
      ['iam.sso.update', 'account.write'],
      ['gateway.budgets.set', 'project.gateway.budget.set'],
    ] as const) {
      expect(noRules(op(id, action))).toEqual({ action: 'require_approval', source: 'default' });
    }
  });

  test('the same administration read runs; a rule or an agent list still decides first', () => {
    expect(noRules(op('access.members.list', 'project.members.manage', 'agent', 'GET')).action).toBe('always_run');
    const invite = op('access.members.invite', 'member.invite');
    // A person allows it on the connector's base rules; kortix.yaml `policies:` cannot.
    expect(decideKortixOperation({ operation: invite, grant: grant('all'), projectPolicies: [], connectorPolicies: [{ match: 'access.members.invite', action: 'always_run' }] }).action).toBe('always_run');
    expect(decideKortixOperation({ operation: invite, grant: grant(['member.invite']), projectPolicies: [] }).action).toBe('always_run');
  });
});

describe('the stricter rule wins: kortix.yaml only tightens, a list does not skip the base rules', () => {
  const invite = op('access.members.invite', 'member.invite');
  const list = op('keys.list', 'project.read', 'agent', 'GET');
  test('a kortix.yaml `policies:` Allow never loosens an Ask; its Block and Ask still apply', () => {
    expect(decideKortixOperation({ operation: invite, grant: grant('all'), projectPolicies: [{ match: 'kortix.access.members.invite', action: 'always_run' }] }).action).toBe('require_approval');
    expect(decideKortixOperation({ operation: list, grant: grant('all'), projectPolicies: [{ match: 'kortix.keys.list', action: 'block' }] })).toMatchObject({ action: 'block', source: 'project' });
    expect(decideKortixOperation({ operation: list, grant: grant(['project.read']), projectPolicies: [{ match: 'kortix.keys.list', action: 'require_approval' }] })).toMatchObject({ action: 'require_approval', source: 'project' });
  });
  test("an agent with a permission list still gets the connector's Block and Ask", () => {
    const listed = grant(['project.read']);
    expect(decideKortixOperation({ operation: list, grant: listed, projectPolicies: [] }).action).toBe('always_run');
    expect(decideKortixOperation({ operation: list, grant: listed, projectPolicies: [], connectorPolicies: [{ match: 'keys.list', action: 'block' }] })).toMatchObject({ action: 'block', source: 'connector' });
    expect(decideKortixOperation({ operation: list, grant: listed, projectPolicies: [], connectorPolicies: [{ match: 'keys.list', action: 'require_approval' }] }).action).toBe('require_approval');
    // A base Allow does not widen the list.
    expect(decideKortixOperation({ operation: invite, grant: listed, projectPolicies: [], connectorPolicies: [{ match: 'access.members.invite', action: 'always_run' }] }).action).toBe('block');
  });
  test('sharing a credential with the whole workspace always asks', () => {
    expect(decideKortixOperation({ operation: op('secret_resources.access.set', 'project.secret.write', 'agent', 'PUT'), grant: grant('all'), projectPolicies: [] }).source).toBe('always_ask');
  });
});

describe('governance writes: an agent never loosens the rules that govern it unasked', () => {
  const setRules = op('connectors.policies.set', 'project.connector.write', 'agent', 'PUT');
  test('they always ask, even for an agent whose list names the action or a rule that allows them', () => {
    expect(decideKortixOperation({ operation: setRules, grant: grant('all'), projectPolicies: [] })).toEqual({ action: 'require_approval', source: 'always_ask' });
    expect(decideKortixOperation({ operation: setRules, grant: grant(['project.connector.write']), projectPolicies: [] }).action).toBe('require_approval');
    expect(decideKortixOperation({ operation: setRules, grant: grant('all'), projectPolicies: [{ match: 'kortix.connectors.policies.set', action: 'always_run' }] }).action).toBe('require_approval');
    for (const [id, action] of [['connectors.policy_sets.set', 'project.connector.write'], ['connectors.sensitive.set', 'project.connector.write'], ['secret_resources.grants.set', 'project.secret.write']] as const) {
      expect(decideKortixOperation({ operation: op(id, action, 'agent', 'PUT'), grant: grant('all'), projectPolicies: [] }).source).toBe('always_ask');
    }
  });
  test('passing on a grant within its own authority is not a governance write (its handler caps it)', () => {
    expect(decideKortixOperation({ operation: op('secrets.grant', 'project.agent.write'), grant: grant('all'), projectPolicies: [] }).source).not.toBe('always_ask');
    expect(decideKortixOperation({ operation: op('agents.scope.set', 'project.agent.write', 'agent', 'PUT'), grant: grant('all'), projectPolicies: [] }).source).not.toBe('always_ask');
  });
  test('a rule may still block them; reading them is untouched', () => {
    expect(decideKortixOperation({ operation: setRules, grant: grant('all'), projectPolicies: [{ match: 'kortix.connectors.*', action: 'block' }] }).action).toBe('block');
    expect(decideKortixOperation({ operation: op('connectors.policies.get', 'project.connector.write', 'agent', 'GET'), grant: grant('all'), projectPolicies: [] }).action).toBe('always_run');
  });
  test('the kill switch refuses them rather than asking', () => {
    expect(decideListOnly(setRules, grant('all'))).toEqual({ action: 'block', source: 'exposure' });
  });
});
