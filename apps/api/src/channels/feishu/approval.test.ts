import { describe, expect, test } from 'bun:test';
import { channelCatalog } from '../../connectors/channels';
import { feishuWriteRefusal } from '../../connectors/channel-write-scope';
import { connectorConfig } from '../../connectors/materialize';
import type { PendingApprovalRow } from '../../projects/lib/connector-approval-decision';
import { type FeishuApprovalActionDeps, handleFeishuApprovalAction } from './approval';
import { feishuRequester } from './installs';
import { feishuChatTypeOfThread, feishuEnvelope, feishuThreadId, shouldProcessFeishuMessage } from './session';
import { type FeishuCardActionPayload, feishuApiBase } from './types';

const PROJECT_ID = 'proj-feishu-001';
const ACCOUNT_ID = 'acct-feishu-001';
const ACTOR_ID = 'user-automation-001';
const SESSION_ID = 'sess-feishu-001';
const EXEC_ID = 'exec-call-001';
const CHAT_ID = 'oc_syntheticchat001';
const MSG_ID = 'om_syntheticmsg001';
const ALLOWED_USER = 'ou_alloweduser12345';
const STRANGER_USER = 'ou_strangeruser9999';

function makeRow(overrides: Partial<PendingApprovalRow> = {}): PendingApprovalRow {
  return {
    executionId: EXEC_ID,
    sessionId: SESSION_ID,
    actingUserId: ACTOR_ID,
    connectorId: 'conn-001',
    actionPath: 'github.create_issue',
    status: 'pending_approval',
    approvedBy: null,
    resolvedAt: null,
    resultSummary: {
      args_preview: { title: 'Test issue' },
      chat_card: { platform: 'feishu', chat_id: CHAT_ID, message_id: MSG_ID },
    },
    expiresAt: new Date(Date.now() + 60_000),
    ...overrides,
  };
}

function makeCardPayload(opts: {
  operatorOpenId?: string;
  decision?: 'allow' | 'deny';
  callId?: string;
  chatId?: string;
  messageId?: string;
} = {}): FeishuCardActionPayload {
  return {
    schema: '2.0',
    header: {
      event_id: 'evt-card-001',
      event_type: 'card.action.trigger',
      app_id: 'cli_syntheticapp001',
    },
    event: {
      operator: { open_id: opts.operatorOpenId ?? ALLOWED_USER },
      action: {
        tag: 'button',
        value: {
          k: 'ka',
          call_id: opts.callId ?? EXEC_ID,
          decision: opts.decision ?? 'allow',
        },
      },
      context: {
        open_chat_id: opts.chatId ?? CHAT_ID,
        open_message_id: opts.messageId ?? MSG_ID,
      },
    },
  };
}

describe('Feishu approval card callbacks (fail-closed)', () => {
  test('refuses non-allowed open_id without mutating card or calling decideConnectorApproval', async () => {
    let decided = false;
    let patched = false;
    const deps: Partial<FeishuApprovalActionDeps> = {
      loadApprovalRow: async () => makeRow(),
      decideConnectorApproval: async () => {
        decided = true;
        return 'resolved';
      },
      patchMessage: async () => {
        patched = true;
      },
    };

    const res = await handleFeishuApprovalAction(
      PROJECT_ID,
      { appId: 'cli_syntheticapp001', allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ operatorOpenId: STRANGER_USER, decision: 'allow' }),
      deps,
    );

    expect(res.toast?.type).toBe('error');
    expect(res.toast?.content).toContain(STRANGER_USER);
    expect(res.card).toBeUndefined();
    expect(decided).toBe(false);
    expect(patched).toBe(false);
  });

  test('refuses cross-chat / cross-session replay even for an allowed open_id', async () => {
    let decided = false;
    const deps: Partial<FeishuApprovalActionDeps> = {
      loadApprovalRow: async () => makeRow(),
      sessionBelongsToChat: async () => false,
      decideConnectorApproval: async () => {
        decided = true;
        return 'resolved';
      },
    };

    const wrongChatRes = await handleFeishuApprovalAction(
      PROJECT_ID,
      { appId: 'cli_syntheticapp001', allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ chatId: 'oc_otherchat99999' }),
      deps,
    );
    expect(wrongChatRes.toast?.type).toBe('error');
    expect(wrongChatRes.card).toBeUndefined();
    expect(decided).toBe(false);

    const unboundSessionRes = await handleFeishuApprovalAction(
      PROJECT_ID,
      { appId: 'cli_syntheticapp001', allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ chatId: CHAT_ID }),
      deps,
    );
    expect(unboundSessionRes.toast?.type).toBe('error');
    expect(unboundSessionRes.card).toBeUndefined();
    expect(decided).toBe(false);
  });

  test('fails closed when open_chat_id is missing or open_message_id is missing/mismatched', async () => {
    let decided = false;
    let checkedChat = false;
    const deps: Partial<FeishuApprovalActionDeps> = {
      loadApprovalRow: async () => makeRow(),
      sessionBelongsToChat: async () => {
        checkedChat = true;
        return true;
      },
      decideConnectorApproval: async () => {
        decided = true;
        return 'resolved';
      },
    };

    // Missing open_chat_id must fail closed (must NOT fall back to recordedCard.chat_id).
    const missingChatPayload: FeishuCardActionPayload = {
      ...makeCardPayload(),
      event: {
        ...makeCardPayload().event,
        context: { open_message_id: MSG_ID },
      },
    };
    const missingChatRes = await handleFeishuApprovalAction(
      PROJECT_ID,
      { appId: 'cli_syntheticapp001', allowedUserIds: [ALLOWED_USER] },
      missingChatPayload,
      deps,
    );
    expect(missingChatRes.toast?.type).toBe('error');
    expect(missingChatRes.card).toBeUndefined();
    expect(checkedChat).toBe(false);
    expect(decided).toBe(false);

    // Missing open_message_id when recordedCard exists must fail closed.
    const missingMsgPayload: FeishuCardActionPayload = {
      ...makeCardPayload(),
      event: {
        ...makeCardPayload().event,
        context: { open_chat_id: CHAT_ID },
      },
    };
    const missingMsgRes = await handleFeishuApprovalAction(
      PROJECT_ID,
      { appId: 'cli_syntheticapp001', allowedUserIds: [ALLOWED_USER] },
      missingMsgPayload,
      deps,
    );
    expect(missingMsgRes.toast?.type).toBe('error');
    expect(missingMsgRes.card).toBeUndefined();
    expect(checkedChat).toBe(false);
    expect(decided).toBe(false);

    // Mismatched open_message_id when recordedCard exists must fail closed.
    const wrongMsgRes = await handleFeishuApprovalAction(
      PROJECT_ID,
      { appId: 'cli_syntheticapp001', allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ chatId: CHAT_ID, messageId: 'om_differentcard999' }),
      deps,
    );
    expect(wrongMsgRes.toast?.type).toBe('error');
    expect(wrongMsgRes.card).toBeUndefined();
    expect(checkedChat).toBe(false);
    expect(decided).toBe(false);
  });

  test('allowed open_id approves call, queues resume, returns updated card, and best-effort patches message', async () => {
    const decideCalls: Array<Record<string, unknown>> = [];
    const patchCalls: Array<{ messageId: string; content: Record<string, unknown> }> = [];
    let loadCount = 0;

    const deps: Partial<FeishuApprovalActionDeps> = {
      loadApprovalRow: async () => {
        loadCount += 1;
        return loadCount === 1 ? makeRow() : makeRow({ status: 'approved', approvedBy: ACTOR_ID });
      },
      isApprovalExpired: () => false,
      isPendingApproval: () => true,
      sessionBelongsToChat: async () => true,
      accountKeyOfWorkspace: async () => ACCOUNT_ID,
      resolveProjectAutomationActor: async () => ACTOR_ID,
      decideConnectorApproval: async (input) => {
        decideCalls.push(input as unknown as Record<string, unknown>);
        return 'resolved';
      },
      loadCredentials: async () => ({ appId: 'cli_syntheticapp001', appSecret: 'sec_synthetic', region: 'cn' }),
      patchMessage: async (_creds, params) => {
        patchCalls.push(params);
      },
    };

    const res = await handleFeishuApprovalAction(
      PROJECT_ID,
      { appId: 'cli_syntheticapp001', allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ operatorOpenId: ALLOWED_USER, decision: 'allow' }),
      deps,
    );

    // Allow microtask queue to flush best-effort patchMessage.
    await Promise.resolve();
    await Promise.resolve();

    expect(res.toast).toEqual({ type: 'success', content: 'Approved.' });
    expect(res.card?.type).toBe('raw');
    const cardData = res.card?.data as { header?: { title?: { content?: string } }; elements?: Array<{ tag?: string }> };
    expect(cardData.header?.title?.content).toContain('Approved');
    expect(cardData.elements?.some((el) => el.tag === 'action')).toBe(false);

    expect(decideCalls).toHaveLength(1);
    expect(decideCalls[0]).toMatchObject({
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
      decision: 'approve',
      actorUserId: ACTOR_ID,
      auditSource: 'feishu',
      resume: 'queue',
    });

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.messageId).toBe(MSG_ID);
  });

  test('allowed open_id denies call and returns Denied card without buttons', async () => {
    const decideCalls: Array<Record<string, unknown>> = [];
    const deps: Partial<FeishuApprovalActionDeps> = {
      loadApprovalRow: async () => makeRow(),
      isApprovalExpired: () => false,
      isPendingApproval: () => true,
      sessionBelongsToChat: async () => true,
      accountKeyOfWorkspace: async () => ACCOUNT_ID,
      resolveProjectAutomationActor: async () => ACTOR_ID,
      decideConnectorApproval: async (input) => {
        decideCalls.push(input as unknown as Record<string, unknown>);
        return 'resolved';
      },
      loadCredentials: async () => null,
    };

    const res = await handleFeishuApprovalAction(
      PROJECT_ID,
      { appId: 'cli_syntheticapp001', allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ operatorOpenId: ALLOWED_USER, decision: 'deny' }),
      deps,
    );

    expect(res.toast).toEqual({ type: 'success', content: 'Denied.' });
    expect(decideCalls[0]?.decision).toBe('deny');
    const cardData = res.card?.data as { header?: { template?: string; title?: { content?: string } } };
    expect(cardData.header?.template).toBe('red');
    expect(cardData.header?.title?.content).toBe('Denied');
  });
});

describe('Feishu message mention gating, thread IDs, and requester validation', () => {
  const BOT_OPEN_ID = 'ou_botopen12345678';

  test('ignores bot own messages by sender_type or matching botOpenId', () => {
    expect(
      shouldProcessFeishuMessage({
        senderType: 'app',
        senderOpenId: ALLOWED_USER,
        botOpenId: BOT_OPEN_ID,
        chatType: 'p2p',
        mentionedBot: true,
        hasExistingThread: false,
      }),
    ).toBe(false);

    expect(
      shouldProcessFeishuMessage({
        senderType: 'user',
        senderOpenId: BOT_OPEN_ID,
        botOpenId: BOT_OPEN_ID,
        chatType: 'p2p',
        mentionedBot: false,
        hasExistingThread: false,
      }),
    ).toBe(false);
  });

  test('allows p2p without mention, requires @Bot or existing bound thread in group', () => {
    expect(
      shouldProcessFeishuMessage({
        senderType: 'user',
        senderOpenId: ALLOWED_USER,
        botOpenId: BOT_OPEN_ID,
        chatType: 'p2p',
        mentionedBot: false,
        hasExistingThread: false,
      }),
    ).toBe(true);

    // Group without @Bot and without existing thread → ignored.
    expect(
      shouldProcessFeishuMessage({
        senderType: 'user',
        senderOpenId: ALLOWED_USER,
        botOpenId: BOT_OPEN_ID,
        chatType: 'group',
        mentionedBot: false,
        hasExistingThread: false,
      }),
    ).toBe(false);

    // Group with @Bot mention → processed.
    expect(
      shouldProcessFeishuMessage({
        senderType: 'user',
        senderOpenId: ALLOWED_USER,
        botOpenId: BOT_OPEN_ID,
        chatType: 'group',
        mentionedBot: true,
        hasExistingThread: false,
      }),
    ).toBe(true);

    // Group follow-up inside an existing bound root_id thread → processed without @Bot.
    expect(
      shouldProcessFeishuMessage({
        senderType: 'user',
        senderOpenId: ALLOWED_USER,
        botOpenId: BOT_OPEN_ID,
        chatType: 'group',
        mentionedBot: false,
        rootId: 'om_rootmsg001',
        hasExistingThread: true,
      }),
    ).toBe(true);

    // Group reply with root_id that is NOT a Kortix thread → ignored without @Bot.
    expect(
      shouldProcessFeishuMessage({
        senderType: 'user',
        senderOpenId: ALLOWED_USER,
        botOpenId: BOT_OPEN_ID,
        chatType: 'group',
        mentionedBot: false,
        rootId: 'om_unrelated001',
        hasExistingThread: false,
      }),
    ).toBe(false);
  });

  test('computes p2p and group thread IDs and prompt envelopes accurately', () => {
    expect(feishuThreadId({ chat_id: CHAT_ID, chat_type: 'p2p', message_id: MSG_ID })).toBe(CHAT_ID);
    expect(feishuThreadId({ chat_id: CHAT_ID, chat_type: 'group', message_id: MSG_ID })).toBe(`${CHAT_ID}:${MSG_ID}`);
    expect(
      feishuThreadId({ chat_id: CHAT_ID, chat_type: 'group', root_id: 'om_root001', message_id: MSG_ID }),
    ).toBe(`${CHAT_ID}:om_root001`);
    expect(feishuChatTypeOfThread(CHAT_ID)).toBe('p2p');
    expect(feishuChatTypeOfThread(`${CHAT_ID}:om_root001`)).toBe('group');

    const dmEnv = feishuEnvelope({
      chatId: CHAT_ID,
      chatType: 'p2p',
      messageId: MSG_ID,
      senderOpenId: ALLOWED_USER,
      text: 'Hello agent',
    });
    expect(dmEnv.platform).toBe('Feishu');
    expect(dmEnv.reply).toContain('kortix_feishu.send_message');

    const groupEnv = feishuEnvelope({
      chatId: CHAT_ID,
      chatType: 'group',
      rootId: 'om_root001',
      messageId: MSG_ID,
      senderOpenId: ALLOWED_USER,
      text: 'Check status',
    });
    expect(groupEnv.reply).toContain('kortix_feishu.reply_message');
    expect(groupEnv.reply).toContain('om_root001');
  });

  test('feishuRequester validates open_id against CHANNELS.feishu.access.userId', () => {
    expect(feishuRequester('ou_validuser1234', 'Alice')).toEqual({
      id: 'ou_validuser1234',
      username: null,
      first_name: 'Alice',
      last_name: null,
    });
    expect(feishuRequester({ open_id: 'ou_validuser5678', name: 'Bob' })).toEqual({
      id: 'ou_validuser5678',
      username: null,
      first_name: 'Bob',
      last_name: null,
    });
    expect(feishuRequester('invalid_id')).toBeNull();
    expect(feishuRequester('ou_short')).toBeNull();
  });
});

describe('kortix_feishu connector catalog, regional baseUrl, and write scope', () => {
  test('catalog exposes the 6 Feishu actions and materializer preserves regional intl baseUrl', () => {
    const actions = channelCatalog('feishu');
    expect(actions.map((a) => a.path)).toEqual([
      'send_message',
      'reply_message',
      'update_message',
      'add_reaction',
      'list_messages',
      'get_chat',
    ]);

    const intlCfg = connectorConfig({
      slug: 'kortix_feishu',
      path: 'kortix.yaml#connectors.kortix_feishu',
      name: 'Feishu',
      enabled: true,
      provider: 'channel',
      credentialMode: 'shared',
      authorizationStrategy: 'project',
      sensitive: false,
      app: null,
      account: null,
      url: null,
      transport: null,
      endpoint: null,
      baseUrl: feishuApiBase('intl'),
      platform: 'feishu',
      spec: null,
      auth: { type: 'none', in: 'header', name: null, prefix: null, secret: null },
      headers: {},
      policies: [],
    });
    expect(intlCfg.baseUrl).toBe('https://open.larksuite.com/open-apis');
  });

  test('write confinement restricts Feishu sessions to their own chat_id', () => {
    expect(
      feishuWriteRefusal('send_message', { receive_id_type: 'chat_id', receive_id: CHAT_ID }, [CHAT_ID]),
    ).toBeNull();
    expect(
      feishuWriteRefusal('send_message', { receive_id_type: 'chat_id', receive_id: 'oc_otherchat001' }, [CHAT_ID]),
    ).not.toBeNull();
  });
});
