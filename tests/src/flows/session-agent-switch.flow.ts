/**
 * `PUT /workspaces/:id/sessions/:sid/agent` (SESS-68): a person switches their
 * session's agent and keeps the conversation. The local profile has no
 * sandbox, so the sessions here are stopped: the switch is stored and applies
 * at the next start (`applied_live: false`). The live runtime swap is the
 * same reload core as `POST …/reload`.
 */
import { flow } from '../core/flow';
import { waitFor } from '../core/poll';
import { insertSession, openWorld } from '../fixtures/agent-principals';

const AGENT = '/v1/workspaces/:projectId/sessions/:sessionId/agent';
const SESSION = '/v1/workspaces/:projectId/sessions/:sessionId';

const MANIFEST =
  'project:\n  name: ke2e-agent-switch\ndefault_agent: kortix\nagents:\n' +
  '  kortix:\n    kortix_permissions: all\n' +
  '  reviewer:\n    prompt: Review the change.\n';

flow(
  'SESS-68',
  {
    domain: 'sessions',
    routes: [`PUT ${AGENT}`, `GET ${SESSION}`],
    timeoutMs: 120_000,
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    try {
      await world.writeManifest(MANIFEST, 'ke2e: agent switch');
      const member = await team.addMember('member');
      await team.grantProjectRole(project.id, member.userId!, 'member');
      await world.grantRun('kortix', member);
      const owner = world.owner;
      const asMember = ctx.client.as(member);
      const ownSession = await insertSession(world, ctx.P.OWNER.userId!, 'private');
      const memberSession = await insertSession(world, member.userId!, 'private');
      const own = { projectId: project.id, sessionId: ownSession };
      const agentOf = async (params: typeof own, reader = owner) =>
        (await reader.get(SESSION, { params })).status(200).json<{ agent_name: string | null }>().agent_name;

      await ctx.step('the owner switches a stopped session to another declared agent → 200, stored for the next start', async () => {
        // The manifest mirror refreshes on a timer: retry until `reviewer` is declared.
        let switched = await owner.put(AGENT, { agent_name: 'reviewer' }, { params: own });
        for (let attempt = 0; attempt < 15 && switched.statusCode === 400; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          switched = await owner.put(AGENT, { agent_name: 'reviewer' }, { params: own });
        }
        switched.status(200).body().has('$.agent_name', 'reviewer').has('$.previous_agent', 'kortix').has('$.applied_live', false);
        if ((await agentOf(own)) !== 'reviewer') throw new Error('the session does not read back agent_name reviewer');
      });

      await ctx.step('the switch leaves one audit row naming both agents', async () => {
        // The audit queue writes in the background: poll.
        const rows = await waitFor(
          async () =>
            (await world.db.query<{ before: unknown; after: unknown }>(
              `SELECT before, after FROM kortix.audit_events WHERE session_id = $1 AND action = 'SESSION_AGENT_SWITCHED'`,
              [ownSession],
            )).rows,
          { until: (found) => found.length > 0, timeoutMs: 15_000, intervalMs: 250, description: 'the agent switch audit row' },
        );
        if (rows.length !== 1) throw new Error(`${rows.length} audit rows, want 1`);
        const text = JSON.stringify(rows[0]);
        if (!text.includes('"kortix"') || !text.includes('"reviewer"')) throw new Error(`audit row ${text}`);
      });

      await ctx.step('the same agent again → 200, nothing changes', async () => {
        (await owner.put(AGENT, { agent_name: 'reviewer' }, { params: own }))
          .status(200).body().has('$.agent_name', 'reviewer').has('$.previous_agent', 'reviewer').has('$.applied_live', false);
      });

      await ctx.step('an agent the workspace does not declare → 400 AGENT_NOT_DECLARED; no name → 400; the session keeps reviewer', async () => {
        (await owner.put(AGENT, { agent_name: 'no-such-agent' }, { params: own })).status(400).body().has('$.code', 'AGENT_NOT_DECLARED');
        (await owner.put(AGENT, {}, { params: own })).status(400);
        if ((await agentOf(own)) !== 'reviewer') throw new Error('a refused switch changed the session agent');
      });

      await ctx.step('a member may not switch their own session to an agent they were not granted → 403; it keeps kortix', async () => {
        const params = { projectId: project.id, sessionId: memberSession };
        (await asMember.put(AGENT, { agent_name: 'reviewer' }, { params })).status(403);
        if ((await agentOf(params, asMember)) !== 'kortix') throw new Error('a refused switch changed the member session agent');
      });

      await ctx.step("a member cannot see, so cannot switch, the owner's private session → 404", async () => {
        (await asMember.put(AGENT, { agent_name: 'kortix' }, { params: own })).status(404);
        if ((await agentOf(own)) !== 'reviewer') throw new Error("another person's switch changed the session agent");
      });
    } finally {
      await world.close();
    }
  },
);
