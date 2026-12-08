/**
 * Bots — the point of contact people chat with, behind `kortix_bot`.
 * Spec: tests/spec/end-to-end.md § 7a4. Source of truth:
 * apps/api/src/projects/routes/bots.ts + projects/lib/bots/service.ts;
 * wire contract @kortix/api-contract bots.ts.
 *
 * The local profile has no sandbox, so a Bot chat's FIRST session cannot be
 * created here (session create answers 503). The flow seeds each Bot's one
 * chat with a minted session (`bots.current_session_id`, `generation = 1`, a
 * `chat` run, and the session's `kortix.bot.version`) and asserts the
 * get-or-create returns it.
 *
 * BOT-2 (Bots over iMessage, and a Bot task's plan) runs against the local
 * profile's `local` iMessage provider (tests/src/core/local-stack.ts): it
 * signs webhooks with `LOCAL_IMESSAGE_WEBHOOK_SECRET` and waits for the
 * `imessage.inbound` job the API's job worker runs.
 */
import { createHash, createHmac } from 'node:crypto';
import {
  BotChannelListResponseSchema,
  BotChannelSchema,
  BotChatSchema,
  BotImessageHandleListResponseSchema,
  BotImessagePairingSchema,
  BotInboxItemSchema,
  BotInboxListResponseSchema,
  BotListResponseSchema,
  BotMemberListResponseSchema,
  BotMemberSchema,
  BotRunListResponseSchema,
  BotRunSchema,
  BotSchema,
  type Bot,
  type BotChat,
  type BotImessagePairing,
  type BotInboxItem,
  type BotListResponse,
  type BotRunListResponse,
} from '@kortix/api-contract';
import { flow, flowMeta } from '../core/flow';
import { LOCAL_IMESSAGE_LINE_HANDLE, LOCAL_IMESSAGE_WEBHOOK_SECRET } from '../core/local-profile';
import { waitFor } from '../core/poll';
import { openWorld, type AgentPrincipalsWorld } from '../fixtures/agent-principals';
import type { Space } from '../fixtures/space';

const ROUTES = [
  'GET /v1/projects/:projectId/bots',
  'POST /v1/projects/:projectId/bots',
  'GET /v1/projects/:projectId/bots/:botId',
  'PATCH /v1/projects/:projectId/bots/:botId',
  'POST /v1/projects/:projectId/bots/:botId/archive',
  'POST /v1/projects/:projectId/bots/:botId/unarchive',
  'POST /v1/projects/:projectId/bots/:botId/chat',
  'GET /v1/projects/:projectId/bots/:botId/runs',
  'GET /v1/projects/:projectId/bots/:botId/inbox',
  'POST /v1/projects/:projectId/bots/:botId/inbox',
  'POST /v1/projects/:projectId/bots/:botId/inbox/:itemId/resolve',
  'GET /v1/projects/:projectId/bots/:botId/channels',
  'PUT /v1/projects/:projectId/bots/:botId/channels/:spaceId',
  'DELETE /v1/projects/:projectId/bots/:botId/channels/:spaceId',
  'GET /v1/projects/:projectId/bots/:botId/members',
  'PUT /v1/projects/:projectId/bots/:botId/members/:principalType/:principalId',
  'DELETE /v1/projects/:projectId/bots/:botId/members/:principalType/:principalId',
  'POST /v1/projects/:projectId/spaces',
  'PATCH /v1/projects/:projectId/features',
  'GET /v1/projects/:projectId/sessions/:sessionId/scope',
  'POST /v1/projects/:projectId/sessions/:sessionId/prompts',
];
const BOTS = '/v1/workspaces/:projectId/bots';
const BOT = `${BOTS}/:botId`;
const CHANNEL = `${BOT}/channels/:spaceId`;
const MEMBER = `${BOT}/members/:principalType/:principalId`;
const SCOPE = '/v1/workspaces/:projectId/sessions/:sessionId/scope';
const PROMPTS = '/v1/workspaces/:projectId/sessions/:sessionId/prompts';
const promptBody = (text: string) => ({
  client_message_id: crypto.randomUUID(),
  message_id: `msg_${Date.now().toString(16).padStart(12, '0').slice(-12)}${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
  parts: [{ type: 'text', text }],
});

/**
 * The `kortix.bot.version` a chat session on the Bot's current prompt carries
 * (api projects/lib/bots/prompt.ts `botPromptVersion`, `BOT_PROMPT_REVISION`
 * 11). A seeded session without it would run "an old prompt" and be replaced,
 * and the replacement's create answers 503 here.
 */
function botPromptVersion(bot: { name: string; description: string; instructions: string }): string {
  return createHash('sha256')
    .update(JSON.stringify([11, bot.name.trim(), bot.description.trim(), bot.instructions.trim()]))
    .digest('hex')
    .slice(0, 16);
}

/** Seed `bot` with its one chat at generation 1: the current session, a chat run, and the prompt version. */
async function seedBotChat(world: AgentPrincipalsWorld, bot: Bot, sessionId: string): Promise<void> {
  await world.db.query('UPDATE kortix.bots SET current_session_id = $2, generation = 1 WHERE bot_id = $1', [bot.bot_id, sessionId]);
  await world.db.query(
    "INSERT INTO kortix.bot_runs (bot_id, session_id, trigger, requested_by_user_id, title) VALUES ($1, $2, 'chat', $3, $4)",
    [bot.bot_id, sessionId, world.ownerUserId, `Chat with ${bot.name}`],
  );
  const context = JSON.stringify({ 'kortix.bot.version': botPromptVersion(bot) });
  await world.db.query(
    `INSERT INTO kortix.project_session_runtime_contexts (session_id, context, byte_size) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (session_id) DO UPDATE SET context = EXCLUDED.context, byte_size = EXCLUDED.byte_size`,
    [sessionId, context, Buffer.byteLength(context)],
  );
}

flow('BOT-1', flowMeta('spaces', ROUTES, { timeoutMs: 180_000 }), async (ctx) => {
  const { team, project, world } = await openWorld(ctx, { manifest: 'bots' });
  await world.writeManifest('default_agent: kortix\nagents:\n  kortix:\n    kortix_permissions: all\n    connectors: all\n', 'ke2e: bot connector scope');
  const params = { projectId: project.id };
  const botIds: string[] = [];
  const seedChat = (bot: Bot, sessionId: string) => seedBotChat(world, bot, sessionId);
  try {
    await ctx.step('with kortix_bot off (the default), GET /bots and POST /bots → 403 feature_disabled', async () => {
      (await world.owner.get(BOTS, { params })).status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'kortix_bot');
      (await world.owner.post(BOTS, { name: 'Off' }, { params })).status(403).body().has('$.code', 'feature_disabled');
    });

    await ctx.step('an anonymous caller → 401', async () => {
      (await ctx.client.as(ctx.P.ANON).get(BOTS, { params })).status(401);
    });

    await world.setFeature('kortix_bot', true);

    let shared = {} as Bot;
    let secret = {} as Bot;
    await ctx.step('the owner creates a workspace Bot → 201: idle, default agent, full access, memory folders named', async () => {
      const res = await world.owner.post(BOTS, { name: '  Release helper ', description: 'Ships releases', instructions: 'Answer in short lists.', visibility: 'workspace' }, { params });
      res.status(201).body().schema(BotSchema)
        .has('$.name', 'Release helper').has('$.visibility', 'workspace').has('$.agent_name', null).has('$.status', 'idle')
        .has('$.open_inbox_count', 0).has('$.access.use', true).has('$.access.configure', true).has('$.access.share', true);
      shared = res.json<Bot>();
      botIds.push(shared.bot_id);
      if (shared.memory_paths.bot !== `/Bots/${shared.bot_id}/Memory`) throw new Error(`memory_paths.bot ${shared.memory_paths.bot}`);
      if (!shared.memory_paths.mine.endsWith(`/Memory/bots/${shared.bot_id}`)) throw new Error(`memory_paths.mine ${shared.memory_paths.mine}`);
    });

    await ctx.step('a Bot with no visibility is private (the default), here on the kortix agent → 201; an unknown agent or a blank name → 400 bot_invalid', async () => {
      const res = await world.owner.post(BOTS, { name: 'Owner notes', agent_name: 'kortix' }, { params });
      res.status(201).body().schema(BotSchema).has('$.agent_name', 'kortix').has('$.visibility', 'private');
      secret = res.json<Bot>();
      botIds.push(secret.bot_id);
      (await world.owner.post(BOTS, { name: 'Ghost', agent_name: 'ghost' }, { params })).status(400).body().has('$.code', 'bot_invalid');
      (await world.owner.post(BOTS, { name: '   ' }, { params })).status(400).body().has('$.code', 'bot_invalid');
    });

    await ctx.step('the owner lists both Bots', async () => {
      const res = await world.owner.get(BOTS, { params });
      res.status(200).body().schema(BotListResponseSchema);
      const ids = res.json<BotListResponse>().bots.map((bot) => bot.bot_id);
      if (!ids.includes(shared.bot_id) || !ids.includes(secret.bot_id)) throw new Error(`owner list ${ids.join(',')}`);
    });

    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    const asMember = ctx.client.as(member);

    await ctx.step('before an invite, a workspace member lists the workspace Bot only (not the private one), with use but not configure or share', async () => {
      const list = (await asMember.get(BOTS, { params })).status(200).json<BotListResponse>().bots.map((bot) => bot.bot_id);
      if (list.length !== 1 || list[0] !== shared.bot_id) throw new Error(`member list ${list.join(',')}`);
      (await asMember.get(BOT, { params: { ...params, botId: shared.bot_id } }))
        .status(200).body().schema(BotSchema).has('$.access.use', true).has('$.access.configure', false).has('$.access.share', false);
    });

    await ctx.step('the private Bot is hidden from the member: GET, chat, inbox → 404 bot_not_found', async () => {
      const p = { ...params, botId: secret.bot_id };
      (await asMember.get(BOT, { params: p })).status(404).body().has('$.code', 'bot_not_found');
      (await asMember.post(`${BOT}/chat`, {}, { params: p })).status(404).body().has('$.code', 'bot_not_found');
      (await asMember.get(`${BOT}/inbox`, { params: p })).status(404).body().has('$.code', 'bot_not_found');
    });

    await ctx.step('PATCH by the member → 403 bot_forbidden; by the owner → 200 with the new instructions', async () => {
      const p = { ...params, botId: shared.bot_id };
      (await asMember.patch(BOT, { instructions: 'x' }, { params: p })).status(403).body().has('$.code', 'bot_forbidden');
      const res = await world.owner.patch(BOT, { instructions: 'Answer in short lists. Link every PR.' }, { params: p });
      res.status(200).body().schema(BotSchema).has('$.instructions', 'Answer in short lists. Link every PR.');
      shared = res.json<Bot>();
    });

    // Each Bot's one chat, seeded: the local profile cannot create its first session.
    const botSession = await world.mintAgentSession({ agent: 'kortix', launcher: ctx.P.OWNER });
    await seedChat(shared, botSession.sessionId);
    const secretSession = await world.mintAgentSession({ agent: 'kortix', launcher: ctx.P.OWNER });
    await seedChat(secret, secretSession.sessionId);

    await ctx.step('POST /chat twice by the owner and once by the member → 200 with the same session, generation 1, no older session', async () => {
      const p = { ...params, botId: shared.bot_id };
      const first = (await world.owner.post(`${BOT}/chat`, {}, { params: p })).status(200);
      first.body().schema(BotChatSchema).has('$.session_id', botSession.sessionId).has('$.generation', 1).has('$.previous_session_ids.length', 0);
      const second = (await world.owner.post(`${BOT}/chat`, {}, { params: p })).status(200).json<BotChat>();
      const theirs = (await asMember.post(`${BOT}/chat`, {}, { params: p })).status(200).json<BotChat>();
      for (const chat of [second, theirs]) {
        if (chat.session_id !== botSession.sessionId || chat.generation !== 1) throw new Error(`chat ${JSON.stringify(chat)}`);
      }
      // A workspace Bot's chat holds every workspace member: at least the owner and the member.
      if (theirs.member_count < 2) throw new Error(`workspace member_count ${theirs.member_count}`);
    });

    await ctx.step('the owner invites the member to the private Bot → 200; the member now lists it with use but not configure', async () => {
      const p = { ...params, botId: secret.bot_id, principalType: 'member', principalId: member.userId! };
      (await world.owner.put(MEMBER, {}, { params: p }))
        .status(200).body().schema(BotMemberSchema).has('$.principal_type', 'member').has('$.principal_id', member.userId!).has('$.added_by_user_id', world.ownerUserId);
      (await world.owner.put(MEMBER, {}, { params: p })).status(200).body().has('$.principal_id', member.userId!);
      (await world.owner.get(`${BOT}/members`, { params: p })).status(200).body().schema(BotMemberListResponseSchema).has('$.members.length', 1);
      const list = (await asMember.get(BOTS, { params })).status(200).json<BotListResponse>().bots.map((bot) => bot.bot_id);
      if (!list.includes(secret.bot_id)) throw new Error(`member list after invite ${list.join(',')}`);
      (await asMember.get(BOT, { params: p }))
        .status(200).body().schema(BotSchema).has('$.access.use', true).has('$.access.configure', false).has('$.access.share', false);
    });

    await ctx.step('POST /chat by owner and by member → 200 with the same session_id and generation', async () => {
      const p = { ...params, botId: secret.bot_id };
      const mine = (await world.owner.post(`${BOT}/chat`, {}, { params: p })).status(200);
      mine.body().schema(BotChatSchema).has('$.session_id', secretSession.sessionId).has('$.generation', 1).has('$.member_count', 2);
      (await asMember.post(`${BOT}/chat`, {}, { params: p }))
        .status(200).body().has('$.session_id', secretSession.sessionId).has('$.generation', 1).has('$.member_count', 2);
    });

    await ctx.step('the chat session grants: the session is restricted and both people read GET /sessions/:id/scope → 200', async () => {
      const row = (await world.db.query<{ visibility: string }>('SELECT visibility FROM kortix.project_sessions WHERE session_id = $1', [secretSession.sessionId])).rows[0];
      if (row?.visibility !== 'restricted') throw new Error(`chat session visibility ${row?.visibility}`);
      const sp = { ...params, sessionId: secretSession.sessionId };
      (await world.owner.get(SCOPE, { params: sp })).status(200);
      (await asMember.get(SCOPE, { params: sp })).status(200);
    });

    await ctx.step('the invited member, who holds no agent grant, prompts the chat → 202 queued (not 403 no_agent_access); naming another agent → 403', async () => {
      const sp = { ...params, sessionId: secretSession.sessionId };
      (await asMember.post(PROMPTS, promptBody('Hi, I am from design.'), { params: sp })).status(202).body().has('$.state', 'queued');
      (await asMember.post(PROMPTS, { ...promptBody('switch agent'), overrides: { agent: 'reviewer' } }, { params: sp })).status(403);
    });

    await ctx.step('PUT member with a non-workspace user → 400 bot_invalid; by the member (no share) → 403 bot_forbidden', async () => {
      const p = { ...params, botId: secret.bot_id };
      (await world.owner.put(MEMBER, {}, { params: { ...p, principalType: 'member', principalId: ctx.P.NONMEMBER.userId! } }))
        .status(400).body().has('$.code', 'bot_invalid');
      (await world.owner.put(MEMBER, {}, { params: { ...p, principalType: 'group', principalId: crypto.randomUUID() } }))
        .status(400).body().has('$.code', 'bot_invalid');
      (await asMember.put(MEMBER, {}, { params: { ...p, principalType: 'member', principalId: world.ownerUserId } }))
        .status(403).body().has('$.code', 'bot_forbidden');
    });

    await ctx.step('the owner removes the member → 204; the member reads the Bot → 404, the chat session scope → 404 and a prompt to the chat → 404', async () => {
      const p = { ...params, botId: secret.bot_id, principalType: 'member', principalId: member.userId! };
      (await world.owner.del(MEMBER, { params: p })).status(204);
      (await world.owner.del(MEMBER, { params: p })).status(204);
      (await world.owner.get(`${BOT}/members`, { params: p })).status(200).body().has('$.members.length', 0);
      (await asMember.get(BOT, { params: p })).status(404).body().has('$.code', 'bot_not_found');
      (await asMember.get(SCOPE, { params: { ...params, sessionId: secretSession.sessionId } })).status(404);
      (await asMember.post(PROMPTS, promptBody('still here?'), { params: { ...params, sessionId: secretSession.sessionId } })).status(404);
      (await world.owner.post(`${BOT}/chat`, {}, { params: p })).status(200).body().has('$.member_count', 1);
      // One person again: the chat is the owner's private session (their personal connector accounts resolve only here).
      const row = (await world.db.query<{ visibility: string }>('SELECT visibility FROM kortix.project_sessions WHERE session_id = $1', [secretSession.sessionId])).rows[0];
      if (row?.visibility !== 'private') throw new Error(`one-person chat session visibility ${row?.visibility}`);
    });

    await ctx.step('apps: the member cannot block (403), a bad slug → 400; the owner blocks one connector → 200, and the open chat binds only the other', async () => {
      const p = { ...params, botId: shared.bot_id };
      const [{ account_id: accountId }] = (
        await world.db.query<{ account_id: string }>('SELECT account_id FROM kortix.projects WHERE project_id = $1', [project.id])
      ).rows;
      for (const slug of ['flow-crm', 'flow-wiki']) {
        const [{ connector_id: connectorId }] = (
          await world.db.query<{ connector_id: string }>(
            `INSERT INTO kortix.connectors (account_id, project_id, slug, name, provider_type, config)
             VALUES ($1, $2, $3, $3, 'http', '{"baseUrl":"https://example.test","auth":{"type":"none"}}') RETURNING connector_id`,
            [accountId, project.id, slug],
          )
        ).rows;
        await world.db.query(
          `INSERT INTO kortix.connector_connections (account_id, project_id, connector_id, owner_type, owner_id, label, is_default, status)
           VALUES ($1, $2, $3, 'project', NULL, $4, true, 'active')`,
          [accountId, project.id, connectorId, `${slug} shared`],
        );
      }
      (await asMember.patch(BOT, { blocked_connectors: ['flow-wiki'] }, { params: p })).status(403).body().has('$.code', 'bot_forbidden');
      (await world.owner.patch(BOT, { blocked_connectors: ['Not A Slug'] }, { params: p })).status(400).body().has('$.code', 'bot_invalid');
      const blocked = (await world.owner.patch(BOT, { blocked_connectors: ['flow-wiki'] }, { params: p })).status(200).json<Bot>();
      if (JSON.stringify(blocked.blocked_connectors) !== '["flow-wiki"]') throw new Error(`blocked ${JSON.stringify(blocked.blocked_connectors)}`);
      if (blocked.memory_layer_keys.bot !== `bot:${shared.bot_id}` || blocked.memory_layer_keys.mine !== `bot:${shared.bot_id}:me`) {
        throw new Error(`memory keys ${JSON.stringify(blocked.memory_layer_keys)}`);
      }
      const scope = (await world.owner.get('/v1/workspaces/:projectId/sessions/:sessionId/scope', { params: { ...params, sessionId: botSession.sessionId } }))
        .status(200)
        .json<{ connector_bindings: Record<string, unknown>; connector_bindings_configured: boolean; connector_bindings_inherit_unbound: boolean }>();
      if (!scope.connector_bindings['flow-crm'] || scope.connector_bindings['flow-wiki'] || !scope.connector_bindings_configured || scope.connector_bindings_inherit_unbound) {
        throw new Error(`limited scope ${JSON.stringify(scope)}`);
      }
      // Every app back on: the chat inherits again.
      (await world.owner.patch(BOT, { blocked_connectors: [] }, { params: p })).status(200);
      const open = (await world.owner.get('/v1/workspaces/:projectId/sessions/:sessionId/scope', { params: { ...params, sessionId: botSession.sessionId } }))
        .status(200)
        .json<{ connector_bindings_configured: boolean; connector_bindings_inherit_unbound: boolean }>();
      if (open.connector_bindings_configured || !open.connector_bindings_inherit_unbound) throw new Error(`restored scope ${JSON.stringify(open)}`);
    });

    await ctx.step('runs: the owner and the member both read the one chat run', async () => {
      const p = { ...params, botId: shared.bot_id };
      (await world.owner.get(`${BOT}/runs`, { params: p }))
        .status(200).body().schema(BotRunListResponseSchema).has('$.runs.length', 1).has('$.runs[0].trigger', 'chat').has('$.runs[0].session_id', botSession.sessionId);
      (await asMember.get(`${BOT}/runs`, { params: p })).status(200).body().has('$.runs.length', 1).has('$.runs[0].session_id', botSession.sessionId);
    });

    let item = {} as BotInboxItem;
    await ctx.step('inbox: a person cannot raise an item (403); a one-option decision → 400; the chat session raises one → 201 for everyone in the chat', async () => {
      const p = { ...params, botId: shared.bot_id };
      const decision = { kind: 'decision', title: 'Ship today?', body: 'Tests are green.', options: ['yes', 'no'], recommended: 'yes' };
      (await world.owner.post(`${BOT}/inbox`, decision, { params: p })).status(403).body().has('$.code', 'bot_forbidden');
      (await botSession.client.post(`${BOT}/inbox`, { ...decision, options: ['yes'], recommended: null }, { params: p })).status(400).body().has('$.code', 'bot_invalid');
      const res = await botSession.client.post(`${BOT}/inbox`, decision, { params: p });
      res.status(201).body().schema(BotInboxItemSchema)
        .has('$.status', 'open').has('$.for_user_id', null).has('$.session_id', botSession.sessionId).has('$.recommended', 'yes');
      item = res.json<BotInboxItem>();
    });

    await ctx.step('the owner and the member both see it open and the Bot waiting', async () => {
      const p = { ...params, botId: shared.bot_id };
      (await world.owner.get(`${BOT}/inbox`, { params: p, query: { status: 'open' } })).status(200).body().schema(BotInboxListResponseSchema).has('$.items.length', 1);
      (await world.owner.get(BOT, { params: p })).status(200).body().has('$.status', 'waiting').has('$.open_inbox_count', 1);
      (await asMember.get(`${BOT}/inbox`, { params: p })).status(200).body().has('$.items.length', 1).has('$.items[0].item_id', item.item_id);
      (await asMember.get(BOT, { params: p })).status(200).body().has('$.status', 'waiting');
    });

    await ctx.step('the owner resolves it → 200; the answer is queued into the Bot session; the Bot is idle again', async () => {
      const p = { ...params, botId: shared.bot_id };
      (await world.owner.post(`${BOT}/inbox/:itemId/resolve`, { answer: 'yes' }, { params: { ...p, itemId: item.item_id } }))
        .status(200).body().schema(BotInboxItemSchema).has('$.status', 'resolved').has('$.answer', 'yes').has('$.answered_by_user_id', world.ownerUserId);
      const queued = await world.db.query<{ session_id: string; text: string }>(
        "SELECT session_id, payload->>'text' AS text FROM kortix.session_lifecycle_commands WHERE idempotency_key = $1",
        [`bot-inbox:${item.item_id}`],
      );
      const row = queued.rows[0];
      if (!row || row.session_id !== botSession.sessionId || row.text !== 'Inbox answer for Ship today?: yes') throw new Error(`queued answer ${JSON.stringify(queued.rows)}`);
      (await world.owner.get(BOT, { params: p })).status(200).body().has('$.status', 'idle').has('$.open_inbox_count', 0);
      (await world.owner.get(`${BOT}/inbox`, { params: p, query: { status: 'resolved' } })).status(200).body().has('$.items.length', 1);
    });

    await world.setFeature('channels', true);
    let launch = '';
    await ctx.step('channels: the owner adds the Bot to #launch (200, twice), the member cannot (403), the owner removes it (204)', async () => {
      launch = (await world.owner.post('/v1/workspaces/:projectId/spaces', { name: 'Launch' }, { params })).status(201).json<Space>().space_id;
      const p = { ...params, botId: shared.bot_id, spaceId: launch };
      (await world.owner.put(CHANNEL, {}, { params: p })).status(200).body().schema(BotChannelSchema).has('$.space_id', launch).has('$.added_by_user_id', world.ownerUserId);
      (await world.owner.put(CHANNEL, {}, { params: p })).status(200);
      (await world.owner.get(`${BOT}/channels`, { params: p })).status(200).body().schema(BotChannelListResponseSchema).has('$.channels.length', 1);
      (await asMember.put(CHANNEL, {}, { params: p })).status(403).body().has('$.code', 'bot_forbidden');
      (await world.owner.put(CHANNEL, {}, { params: { ...p, spaceId: crypto.randomUUID() } })).status(400).body().has('$.code', 'bot_invalid');
      (await world.owner.del(CHANNEL, { params: p })).status(204);
      (await world.owner.get(`${BOT}/channels`, { params: p })).status(200).body().has('$.channels.length', 0);
    });

    await ctx.step('archive: archived for the owner, gone for the member, listed only with ?archived=1; chat → 403; unarchive → idle', async () => {
      const p = { ...params, botId: shared.bot_id };
      (await world.owner.post(`${BOT}/archive`, {}, { params: p })).status(200).body().schema(BotSchema).has('$.status', 'archived').has('$.access.use', false);
      (await asMember.get(BOT, { params: p })).status(404).body().has('$.code', 'bot_not_found');
      const plain = (await world.owner.get(BOTS, { params })).status(200).json<BotListResponse>().bots.map((bot) => bot.bot_id);
      if (plain.includes(shared.bot_id)) throw new Error('an archived Bot is in the plain list');
      const all = (await world.owner.get(BOTS, { params, query: { archived: 1 } })).status(200).json<BotListResponse>().bots.map((bot) => bot.bot_id);
      if (!all.includes(shared.bot_id)) throw new Error('an archived Bot is missing from ?archived=1');
      (await world.owner.post(`${BOT}/chat`, {}, { params: p })).status(403).body().has('$.code', 'bot_forbidden');
      (await asMember.post(`${BOT}/archive`, {}, { params: p })).status(404);
      (await world.owner.post(`${BOT}/unarchive`, {}, { params: p })).status(200).body().has('$.status', 'idle').has('$.archived_at', null);
    });
  } finally {
    if (botIds.length > 0) await world.db.query('DELETE FROM kortix.bots WHERE bot_id = ANY($1::uuid[])', [botIds]).catch(() => {});
    await world.close();
  }
});

const IMESSAGE_ROUTES = [
  'POST /v1/projects/:projectId/bots',
  'GET /v1/projects/:projectId/bots/:botId/runs',
  'POST /v1/projects/:projectId/bots/:botId/imessage/pairing',
  'GET /v1/projects/:projectId/bots/:botId/imessage/handles',
  'DELETE /v1/projects/:projectId/bots/:botId/imessage/handles/:handle',
  'PUT /v1/projects/:projectId/sessions/:sessionId/plan',
  'POST /v1/webhooks/imessage',
  'PATCH /v1/projects/:projectId/features',
];
const PAIRING = `${BOT}/imessage/pairing`;
const HANDLES = `${BOT}/imessage/handles`;
const HANDLE = `${HANDLES}/:handle`;
const PLAN = '/v1/workspaces/:projectId/sessions/:sessionId/plan';
const WEBHOOK = '/v1/webhooks/imessage';
/** The line id: the local profile sets no IMESSAGE_LINE_ID, so the line handle is the id. */
const LINE = LOCAL_IMESSAGE_LINE_HANDLE;

/** A synthetic E.164 number in the fictional 555 range. */
const fictionalNumber = () => `+1555${String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0')}`;
const newMessageId = () => `ke2e-${crypto.randomUUID()}`;

/** A `message.received` event of the local provider, as the raw body it signs. `service: null` leaves the field out. */
function imessageEvent(input: { messageId: string; from: string; text: string; service?: 'imessage' | 'sms' | null }): string {
  const service = input.service === undefined ? 'imessage' : input.service;
  return JSON.stringify({
    type: 'message.received',
    message_id: input.messageId,
    from: input.from,
    to: LINE,
    text: input.text,
    ...(service ? { service } : {}),
    sent_at: new Date().toISOString(),
  });
}

/** The local provider's signature headers: hex HMAC-SHA256 of `<unix seconds>.<raw body>`. */
function signedHeaders(rawBody: string, secret = LOCAL_IMESSAGE_WEBHOOK_SECRET): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return { 'content-type': 'application/json', 'x-imessage-timestamp': timestamp, 'x-imessage-signature': `sha256=${signature}` };
}

/** The `imessage.inbound` job rows of one provider message (key `<line>:<message id>`). */
async function inboundJobs(world: AgentPrincipalsWorld, messageId: string) {
  const { rows } = await world.db.query<{ status: string; last_error: string | null }>(
    "SELECT status, last_error FROM kortix.job_queue WHERE queue = 'imessage.inbound' AND job_key = $1",
    [`${LINE}:${messageId}`],
  );
  return rows;
}

/** Wait until the API's job worker ran the inbound job of `messageId`; fail with its error when it failed. */
async function inboundHandled(world: AgentPrincipalsWorld, messageId: string): Promise<void> {
  const [job] = await waitFor(() => inboundJobs(world, messageId), {
    until: ([row]) => Boolean(row && (row.status !== 'queued' || row.last_error)),
    timeoutMs: 30_000,
    intervalMs: 250,
    description: `the imessage.inbound job of ${messageId}`,
  });
  if (job?.status !== 'done') throw new Error(`imessage.inbound job ${messageId}: ${job?.status} ${job?.last_error ?? ''}`);
}

async function identityOf(world: AgentPrincipalsWorld, handle: string) {
  const { rows } = await world.db.query<{ user_id: string; revoked_at: Date | null }>(
    "SELECT user_id, revoked_at FROM kortix.chat_user_identities WHERE platform = 'imessage' AND workspace_id = $1 AND platform_user_id = $2",
    [LINE, handle],
  );
  return rows[0] ?? null;
}

flow('BOT-2', flowMeta('spaces', IMESSAGE_ROUTES, { timeoutMs: 240_000 }), async (ctx) => {
  const { team, project, world } = await openWorld(ctx, { manifest: 'bots-imessage' });
  const params = { projectId: project.id };
  const asAnon = ctx.client.as(ctx.P.ANON);
  const webhook = (rawBody: string, headers: Record<string, string> = signedHeaders(rawBody)) => asAnon.post(WEBHOOK, rawBody, { headers });
  const botIds: string[] = [];
  const numbers: string[] = [];
  try {
    await ctx.step('with kortix_bot off (the default), POST /bots/:id/imessage/pairing → 403 feature_disabled', async () => {
      (await world.owner.post(PAIRING, {}, { params: { ...params, botId: crypto.randomUUID() } }))
        .status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'kortix_bot');
    });

    await world.setFeature('kortix_bot', true);
    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    const asMember = ctx.client.as(member);

    let bot = {} as Bot;
    let secret = {} as Bot;
    await ctx.step('the owner creates a workspace Bot and a private Bot → 201; the provider is on: GET /imessage/handles → 200 {available: true, handles: []}', async () => {
      bot = (await world.owner.post(BOTS, { name: 'Ops desk', visibility: 'workspace' }, { params })).status(201).json<Bot>();
      botIds.push(bot.bot_id);
      secret = (await world.owner.post(BOTS, { name: 'Owner notes' }, { params })).status(201).json<Bot>();
      botIds.push(secret.bot_id);
      (await world.owner.get(HANDLES, { params: { ...params, botId: bot.bot_id } }))
        .status(200).body().schema(BotImessageHandleListResponseSchema).has('$.available', true).has('$.handles', []);
    });

    const p = { ...params, botId: bot.bot_id };
    await ctx.step('a person with use issues a pairing code → 201: 6 characters, expires in 15 min, sms_url = qr_url = sms:<line>&body=Connect to <name>: <code>', async () => {
      const before = Date.now();
      const res = await world.owner.post(PAIRING, {}, { params: p });
      res.status(201).body().schema(BotImessagePairingSchema).has('$.line_handle', LINE).matches('$.code', /^[A-HJKMNP-Z2-9]{6}$/);
      const pairing = res.json<BotImessagePairing>();
      const ttlMs = Date.parse(pairing.expires_at) - before;
      if (ttlMs < 14 * 60_000 || ttlMs > 16 * 60_000) throw new Error(`expires_at ${pairing.expires_at} is ${ttlMs} ms away, not ~15 min`);
      const smsUrl = `sms:${LINE}&body=Connect%20to%20Ops%20desk%3A%20${pairing.code}`;
      if (pairing.sms_url !== smsUrl || pairing.qr_url !== smsUrl) throw new Error(`sms_url ${pairing.sms_url} qr_url ${pairing.qr_url}`);
      // The member uses the workspace Bot too, so they get their own code.
      (await asMember.post(PAIRING, {}, { params: p })).status(201).body().schema(BotImessagePairingSchema);
    });

    let code = '';
    await ctx.step('a fourth code leaves 3 live codes for the person', async () => {
      for (let i = 0; i < 3; i++) code = (await world.owner.post(PAIRING, {}, { params: p })).status(201).json<BotImessagePairing>().code;
      const { rows } = await world.db.query<{ live: number }>(
        'SELECT count(*)::int AS live FROM kortix.bot_pairing_codes WHERE bot_id = $1 AND user_id = $2 AND used_at IS NULL AND expires_at > now()',
        [bot.bot_id, world.ownerUserId],
      );
      if (rows[0]?.live !== 3) throw new Error(`live codes after 4: ${rows[0]?.live}`);
    });

    await ctx.step('a person without use on a private Bot: pairing → 404 bot_not_found', async () => {
      (await asMember.post(PAIRING, {}, { params: { ...params, botId: secret.bot_id } })).status(404).body().has('$.code', 'bot_not_found');
    });

    // The Bot's one chat, seeded: the local profile cannot create its first session.
    const chat = await world.mintAgentSession({ agent: 'kortix', launcher: ctx.P.OWNER });
    await seedBotChat(world, bot, chat.sessionId);
    const phone = fictionalNumber();
    numbers.push(phone);

    await ctx.step('a session token (the Bot chat\'s) on pairing, the handle list and unpair → 403 bot_forbidden', async () => {
      (await chat.client.post(PAIRING, {}, { params: p })).status(403).body().has('$.code', 'bot_forbidden');
      (await chat.client.get(HANDLES, { params: p })).status(403).body().has('$.code', 'bot_forbidden');
      (await chat.client.del(HANDLE, { params: { ...p, handle: phone } })).status(403).body().has('$.code', 'bot_forbidden');
    });

    await ctx.step('a signed webhook from a new number with "Connect to <name>: <code>" → 200 {ok: true}; the number is paired with and linked to the person', async () => {
      const messageId = newMessageId();
      (await webhook(imessageEvent({ messageId, from: phone, text: `Connect to ${bot.name}: ${code}` })))
        .status(200).body().has('$.ok', true).has('$.duplicate', undefined);
      await inboundHandled(world, messageId);
      (await world.owner.get(HANDLES, { params: p }))
        .status(200).body().schema(BotImessageHandleListResponseSchema)
        .has('$.available', true).has('$.handles.length', 1)
        .has('$.handles[0].handle', phone).has('$.handles[0].user_id', world.ownerUserId).has('$.handles[0].bot_id', bot.bot_id);
      const identity = await identityOf(world, phone);
      if (identity?.user_id !== world.ownerUserId || identity.revoked_at !== null) throw new Error(`identity ${JSON.stringify(identity)}`);
    });

    await ctx.step('the same code again, from another new number, pairs nothing', async () => {
      const other = fictionalNumber();
      numbers.push(other);
      const messageId = newMessageId();
      (await webhook(imessageEvent({ messageId, from: other, text: `Connect to ${bot.name}: ${code}` }))).status(200).body().has('$.ok', true);
      await inboundHandled(world, messageId);
      const { rows } = await world.db.query('SELECT 1 FROM kortix.bot_handles WHERE line_id = $1 AND handle = $2', [LINE, other]);
      if (rows.length !== 0) throw new Error('a spent code paired a second number');
      if (await identityOf(world, other)) throw new Error('a spent code linked a second number');
      (await world.owner.get(HANDLES, { params: p })).status(200).body().has('$.handles.length', 1).has('$.handles[0].handle', phone);
    });

    const promptId = newMessageId();
    const promptBody = imessageEvent({ messageId: promptId, from: phone, text: 'What is on the release list today?' });
    const promptKey = `prompt:${chat.sessionId}:imessage:${promptId}`;
    const imessageCommands = async () =>
      (await world.db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM kortix.session_lifecycle_commands WHERE session_id = $1 AND source = 'imessage'",
        [chat.sessionId],
      )).rows[0]?.n ?? 0;

    await ctx.step('a text from the paired number queues a continue_session command into the Bot chat, as the person, keyed prompt:<session>:imessage:<message id>', async () => {
      (await webhook(promptBody)).status(200).body().has('$.ok', true).has('$.duplicate', undefined);
      await inboundHandled(world, promptId);
      const { rows } = await world.db.query<{ command_type: string; source: string; session_id: string; actor_user_id: string; bind: boolean | null }>(
        `SELECT command_type, source, session_id, actor_user_id, (payload->'bindTurnIdentity')::boolean AS bind
           FROM kortix.session_lifecycle_commands WHERE idempotency_key = $1`,
        [promptKey],
      );
      const row = rows[0];
      if (rows.length !== 1 || row?.command_type !== 'continue_session' || row.source !== 'imessage' || row.session_id !== chat.sessionId
        || row.actor_user_id !== world.ownerUserId || row.bind !== true) {
        throw new Error(`queued prompt ${JSON.stringify(rows)}`);
      }
    });

    await ctx.step('the same webhook replayed → 200 {ok: true, duplicate: true}; no second job and no second command', async () => {
      (await webhook(promptBody)).status(200).body().has('$.ok', true).has('$.duplicate', true);
      const jobs = await inboundJobs(world, promptId);
      if (jobs.length !== 1) throw new Error(`inbound jobs for one message: ${jobs.length}`);
      const commands = await imessageCommands();
      if (commands !== 1) throw new Error(`iMessage commands in the chat after a replay: ${commands}`);
    });

    await ctx.step('a bad signature → 401 and no signature → 401; nothing is stored', async () => {
      const messageId = newMessageId();
      const raw = imessageEvent({ messageId, from: phone, text: 'forged' });
      (await webhook(raw, signedHeaders(raw, 'not-the-line-secret'))).status(401);
      (await webhook(raw, { 'content-type': 'application/json' })).status(401);
      if ((await inboundJobs(world, messageId)).length !== 0) throw new Error('a refused webhook stored a job');
    });

    await ctx.step('a signed message with service sms, or with no service → 200 {ok: true, ignored: true} and no job', async () => {
      for (const service of ['sms', null] as const) {
        const messageId = newMessageId();
        (await webhook(imessageEvent({ messageId, from: phone, text: 'Ship it', service })))
          .status(200).body().has('$.ok', true).has('$.ignored', true);
        if ((await inboundJobs(world, messageId)).length !== 0) throw new Error(`a ${service ?? 'service-less'} message stored a job`);
      }
      const commands = await imessageCommands();
      if (commands !== 1) throw new Error(`iMessage commands after ignored messages: ${commands}`);
    });

    await ctx.step('the text "stop" unpairs the number: the handle list is empty and the chat identity is revoked', async () => {
      const messageId = newMessageId();
      (await webhook(imessageEvent({ messageId, from: phone, text: 'stop' }))).status(200).body().has('$.ok', true);
      await inboundHandled(world, messageId);
      (await world.owner.get(HANDLES, { params: p })).status(200).body().has('$.available', true).has('$.handles', []);
      const identity = await identityOf(world, phone);
      if (!identity?.revoked_at) throw new Error(`identity after stop ${JSON.stringify(identity)}`);
    });

    await ctx.step('unpair: paired again, another member without configure → 403 bot_forbidden; the number\'s owner → 204, then 404', async () => {
      const fresh = (await world.owner.post(PAIRING, {}, { params: p })).status(201).json<BotImessagePairing>();
      const messageId = newMessageId();
      (await webhook(imessageEvent({ messageId, from: phone, text: `Connect to ${bot.name}: ${fresh.code}` }))).status(200);
      await inboundHandled(world, messageId);
      (await world.owner.get(HANDLES, { params: p })).status(200).body().has('$.handles.length', 1);
      const h = { ...p, handle: phone };
      (await asMember.del(HANDLE, { params: h })).status(403).body().has('$.code', 'bot_forbidden');
      (await world.owner.del(HANDLE, { params: h })).status(204);
      (await world.owner.del(HANDLE, { params: h })).status(404).body().has('$.code', 'bot_not_found');
      (await world.owner.get(HANDLES, { params: p })).status(200).body().has('$.handles', []);
      const identity = await identityOf(world, phone);
      if (!identity?.revoked_at) throw new Error(`identity after unpair ${JSON.stringify(identity)}`);
    });

    // A Bot task: a `child` run of the chat, on its own session. The local profile cannot start one.
    const task = await world.mintAgentSession({ agent: 'kortix', launcher: ctx.P.OWNER });
    await world.db.query(
      "INSERT INTO kortix.bot_runs (bot_id, session_id, parent_session_id, trigger, requested_by_user_id, title) VALUES ($1, $2, $3, 'child', $4, 'Draft the release notes')",
      [bot.bot_id, task.sessionId, chat.sessionId, world.ownerUserId],
    );
    const steps = [
      { title: 'Read the merged pull requests', status: 'completed' },
      { title: 'Draft the notes', status: 'in_progress' },
    ];
    const tp = { ...params, sessionId: task.sessionId };

    await ctx.step('task plan: no token → 401; a person\'s token → 403 bot_forbidden; another session\'s token → 403 bot_forbidden', async () => {
      (await asAnon.put(PLAN, { steps }, { params: tp })).status(401);
      (await world.owner.put(PLAN, { steps }, { params: tp })).status(403).body().has('$.code', 'bot_forbidden');
      (await chat.client.put(PLAN, { steps }, { params: tp })).status(403).body().has('$.code', 'bot_forbidden');
    });

    await ctx.step('task plan: the task\'s own session token with {steps: "x"} → 400; with two steps → 200, and the owner reads them on the run', async () => {
      (await task.client.put(PLAN, { steps: 'x' }, { params: tp })).status(400);
      (await task.client.put(PLAN, { steps }, { params: tp }))
        .status(200).body().schema(BotRunSchema).has('$.session_id', task.sessionId).has('$.trigger', 'child').has('$.steps', steps);
      const runs = (await world.owner.get(`${BOT}/runs`, { params: p })).status(200);
      runs.body().schema(BotRunListResponseSchema);
      const run = runs.json<BotRunListResponse>().runs.find((r) => r.session_id === task.sessionId);
      if (JSON.stringify(run?.steps) !== JSON.stringify(steps)) throw new Error(`run steps ${JSON.stringify(run?.steps)}`);
    });

    await ctx.step('task plan: the Bot chat session\'s own token on its own path → 404 bot_not_found (a chat is no task)', async () => {
      (await chat.client.put(PLAN, { steps }, { params: { ...params, sessionId: chat.sessionId } })).status(404).body().has('$.code', 'bot_not_found');
    });
  } finally {
    // Cascades to bot_runs, bot_handles and bot_pairing_codes.
    if (botIds.length > 0) await world.db.query('DELETE FROM kortix.bots WHERE bot_id = ANY($1::uuid[])', [botIds]).catch(() => {});
    if (numbers.length > 0) {
      for (const [sql, args] of [
        ["DELETE FROM kortix.chat_user_identities WHERE platform = 'imessage' AND workspace_id = $1 AND platform_user_id = ANY($2::text[])", [LINE, numbers]],
        ["DELETE FROM kortix.bot_handle_throttle WHERE platform = 'imessage' AND line_id = $1 AND handle = ANY($2::text[])", [LINE, numbers]],
        [
          `DELETE FROM kortix.job_queue WHERE queue IN ('imessage.inbound', 'imessage.outbound')
             AND (payload->'message'->>'from' = ANY($1::text[]) OR payload->>'to' = ANY($1::text[]))`,
          [numbers],
        ],
      ] as const) {
        await world.db.query(sql, [...args]).catch(() => {});
      }
    }
    await world.close();
  }
});
