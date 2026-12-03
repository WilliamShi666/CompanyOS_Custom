import { describe, expect, test } from 'bun:test';
import { channelAuth, channelCatalog } from '../../connectors/channels';
import { dingtalkWriteRefusal } from '../../connectors/channel-write-scope';
import { connectorConfig } from '../../connectors/materialize';
import type { PendingApprovalRow } from '../../projects/lib/connector-approval-decision';
import { type DingTalkApprovalActionDeps, handleDingTalkApprovalAction } from './approval';
import { dingtalkRequester } from './installs';
import { dingtalkEnvelope, dingtalkThreadId, shouldProcessDingTalkMessage } from './session';
import type { DingTalkCardCallbackPayload } from './types';

const PROJECT_ID = 'proj-dingtalk-001';
const ACCOUNT_ID = 'acct-dingtalk-001';
const ACTOR_ID = 'user-automation-001';
const SESSION_ID = 'sess-dingtalk-001';
const EXEC_ID = 'exec-dt-call-001';
const CONV_ID = 'cidSyntheticConv001==';
const TRACK_ID = `ka_${EXEC_ID}`;
const ALLOWED_USER = 'staff_allowed_001';
const STRANGER_USER = 'staff_stranger_999';
const APP_KEY = 'dingSyntheticAppKey001';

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
      chat_card: {
        platform: 'dingtalk',
        conversation_id: CONV_ID,
        conversation_type: '2',
        out_track_id: TRACK_ID,
      },
    },
    expiresAt: new Date(Date.now() + 60_000),
    ...overrides,
  };
}

function makeCardPayload(opts: {
  userId?: string;
  decision?: 'allow' | 'deny';
  callId?: string;
  conversationId?: string;
  outTrackId?: string;
  omitConversation?: boolean;
  omitTrackId?: boolean;
} = {}): DingTalkCardCallbackPayload {
  const decision = opts.decision ?? 'allow';
  const callId = opts.callId ?? EXEC_ID;
  return {
    userId: opts.userId ?? ALLOWED_USER,
    ...(opts.omitConversation ? {} : { openConversationId: opts.conversationId ?? CONV_ID }),
    ...(opts.omitTrackId ? {} : { outTrackId: opts.outTrackId ?? TRACK_ID }),
    content: JSON.stringify({
      cardPrivateData: {
        actionIds: [`ka:${decision}:${callId}`],
        params: { k: 'ka', call_id: callId, decision },
      },
    }),
  };
}

describe('DingTalk approval card callbacks (fail-closed)', () => {
  test('refuses non-allowed staffId without mutating card or calling decideConnectorApproval', async () => {
    let decided = false;
    let updated = false;
    const deps: Partial<DingTalkApprovalActionDeps> = {
      loadApprovalRow: async () => makeRow(),
      decideConnectorApproval: async () => {
        decided = true;
        return 'resolved';
      },
      updateCard: async () => {
        updated = true;
      },
    };

    const res = await handleDingTalkApprovalAction(
      PROJECT_ID,
      { appKey: APP_KEY, allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ userId: STRANGER_USER, decision: 'allow' }),
      deps,
    );

    expect(res.toast?.type).toBe('error');
    expect(res.toast?.content).toContain(STRANGER_USER);
    expect(res.card).toBeUndefined();
    expect(decided).toBe(false);
    expect(updated).toBe(false);
  });

  test('refuses cross-chat / cross-session replay even for an allowed staffId', async () => {
    let decided = false;
    const deps: Partial<DingTalkApprovalActionDeps> = {
      loadApprovalRow: async () => makeRow(),
      sessionBelongsToChat: async () => false,
      decideConnectorApproval: async () => {
        decided = true;
        return 'resolved';
      },
    };

    const wrongConvRes = await handleDingTalkApprovalAction(
      PROJECT_ID,
      { appKey: APP_KEY, allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ conversationId: 'cidOtherGroup999==' }),
      deps,
    );
    expect(wrongConvRes.toast?.type).toBe('error');
    expect(wrongConvRes.card).toBeUndefined();
    expect(decided).toBe(false);

    const unboundSessionRes = await handleDingTalkApprovalAction(
      PROJECT_ID,
      { appKey: APP_KEY, allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ conversationId: CONV_ID }),
      deps,
    );
    expect(unboundSessionRes.toast?.type).toBe('error');
    expect(unboundSessionRes.card).toBeUndefined();
    expect(decided).toBe(false);
  });

  test('fails closed when conversationId is missing or outTrackId is missing/mismatched', async () => {
    let decided = false;
    let checkedChat = false;
    const deps: Partial<DingTalkApprovalActionDeps> = {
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

    const missingConvRes = await handleDingTalkApprovalAction(
      PROJECT_ID,
      { appKey: APP_KEY, allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ omitConversation: true }),
      deps,
    );
    expect(missingConvRes.toast?.type).toBe('error');
    expect(missingConvRes.card).toBeUndefined();
    expect(checkedChat).toBe(false);
    expect(decided).toBe(false);

    const missingTrackRes = await handleDingTalkApprovalAction(
      PROJECT_ID,
      { appKey: APP_KEY, allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ omitTrackId: true }),
      deps,
    );
    expect(missingTrackRes.toast?.type).toBe('error');
    expect(missingTrackRes.card).toBeUndefined();
    expect(checkedChat).toBe(false);
    expect(decided).toBe(false);

    const wrongTrackRes = await handleDingTalkApprovalAction(
      PROJECT_ID,
      { appKey: APP_KEY, allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ outTrackId: 'ka_other_card' }),
      deps,
    );
    expect(wrongTrackRes.toast?.type).toBe('error');
    expect(wrongTrackRes.card).toBeUndefined();
    expect(checkedChat).toBe(false);
    expect(decided).toBe(false);
  });

  test('allowed staffId approves call, queues resume, returns updated card, and best-effort updates card', async () => {
    const decideCalls: Array<Record<string, unknown>> = [];
    const updateCalls: Array<{ outTrackId: string; cardData: Record<string, unknown> }> = [];
    let loadCount = 0;

    const deps: Partial<DingTalkApprovalActionDeps> = {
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
      loadCredentials: async () => ({ appKey: APP_KEY, appSecret: 'sec_synthetic', robotCode: APP_KEY }),
      updateCard: async (_creds, params) => {
        updateCalls.push(params);
      },
    };

    const res = await handleDingTalkApprovalAction(
      PROJECT_ID,
      { appKey: APP_KEY, allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ userId: ALLOWED_USER, decision: 'allow' }),
      deps,
    );

    await Promise.resolve();
    await Promise.resolve();

    expect(res.toast).toEqual({ type: 'success', content: 'Approved.' });
    const cardData = res.card as { header?: { title?: { text?: string } }; contents?: Array<{ type?: string }> };
    expect(cardData.header?.title?.text).toContain('Approved');
    expect(cardData.contents?.some((el) => el.type === 'action')).toBe(false);

    expect(decideCalls).toHaveLength(1);
    expect(decideCalls[0]).toMatchObject({
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
      decision: 'approve',
      actorUserId: ACTOR_ID,
      auditSource: 'dingtalk',
      resume: 'queue',
    });

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]?.outTrackId).toBe(TRACK_ID);
  });

  test('allowed staffId denies call and returns Denied card without action buttons', async () => {
    const decideCalls: Array<Record<string, unknown>> = [];
    const deps: Partial<DingTalkApprovalActionDeps> = {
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

    const res = await handleDingTalkApprovalAction(
      PROJECT_ID,
      { appKey: APP_KEY, allowedUserIds: [ALLOWED_USER] },
      makeCardPayload({ userId: ALLOWED_USER, decision: 'deny' }),
      deps,
    );

    expect(res.toast).toEqual({ type: 'success', content: 'Denied.' });
    expect(decideCalls[0]?.decision).toBe('deny');
    const cardData = res.card as { header?: { tone?: string; title?: { text?: string } } };
    expect(cardData.header?.tone).toBe('red');
    expect(cardData.header?.title?.text).toBe('Denied');
  });
});

describe('DingTalk message mention gating, thread IDs, requester validation, and connector catalog', () => {
  test('ignores bot own messages, allows 1:1 DM without mention, requires @Bot in group', () => {
    expect(
      shouldProcessDingTalkMessage({
        conversationType: '1',
        mentionedBot: false,
        senderId: 'bot_001',
        chatbotUserId: 'bot_001',
      }),
    ).toBe(false);

    expect(
      shouldProcessDingTalkMessage({
        conversationType: '1',
        mentionedBot: false,
        senderStaffId: ALLOWED_USER,
        chatbotUserId: 'bot_001',
      }),
    ).toBe(true);

    expect(
      shouldProcessDingTalkMessage({
        conversationType: '2',
        mentionedBot: false,
        senderStaffId: ALLOWED_USER,
      }),
    ).toBe(false);

    expect(
      shouldProcessDingTalkMessage({
        conversationType: '2',
        mentionedBot: true,
        senderStaffId: ALLOWED_USER,
      }),
    ).toBe(true);
  });

  test('computes 1:1 DM and group thread IDs and prompt envelopes accurately', () => {
    expect(
      dingtalkThreadId({ conversationId: CONV_ID, conversationType: '1', senderStaffId: ALLOWED_USER }),
    ).toBe(`${CONV_ID}:${ALLOWED_USER}`);
    expect(
      dingtalkThreadId({ conversationId: CONV_ID, conversationType: '2', senderStaffId: ALLOWED_USER }),
    ).toBe(CONV_ID);

    const dmEnv = dingtalkEnvelope({
      conversationId: CONV_ID,
      conversationType: '1',
      senderStaffId: ALLOWED_USER,
      robotCode: APP_KEY,
      text: 'Hello DingTalk',
    });
    expect(dmEnv.platform).toBe('DingTalk');
    expect(dmEnv.reply).toContain('kortix_dingtalk.send_oto_message');
    expect(dmEnv.reply).toContain(ALLOWED_USER);

    const groupEnv = dingtalkEnvelope({
      conversationId: CONV_ID,
      conversationType: '2',
      senderStaffId: ALLOWED_USER,
      robotCode: APP_KEY,
      text: 'Status check',
    });
    expect(groupEnv.reply).toContain('kortix_dingtalk.send_group_message');
    expect(groupEnv.reply).toContain(CONV_ID);
  });

  test('dingtalkRequester validates staff IDs against CHANNELS.dingtalk.access.userId', () => {
    expect(dingtalkRequester('staff_12345', 'Alice')).toEqual({
      id: 'staff_12345',
      username: null,
      first_name: 'Alice',
      last_name: null,
    });
    expect(dingtalkRequester({ senderStaffId: 'manager.01', senderNick: 'Bob' })).toEqual({
      id: 'manager.01',
      username: null,
      first_name: 'Bob',
      last_name: null,
    });
    expect(dingtalkRequester('x')).toBeNull();
    expect(dingtalkRequester('bad id with spaces')).toBeNull();
  });

  test('kortix_dingtalk catalog uses x-acs-dingtalk-access-token auth and enforces write scope', () => {
    expect(channelCatalog('dingtalk').map((a) => a.path)).toEqual([
      'send_oto_message',
      'send_group_message',
      'update_card',
    ]);
    expect(channelAuth('dingtalk')).toEqual({
      type: 'custom',
      in: 'header',
      name: 'x-acs-dingtalk-access-token',
      prefix: null,
    });
    const cfg = connectorConfig({
      slug: 'kortix_dingtalk',
      path: 'kortix.yaml#connectors.kortix_dingtalk',
      name: 'DingTalk',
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
      baseUrl: null,
      platform: 'dingtalk',
      spec: null,
      auth: { type: 'none', in: 'header', name: null, prefix: null, secret: null },
      headers: {},
      policies: [],
    });
    expect(cfg.baseUrl).toBe('https://api.dingtalk.com');
    expect(
      dingtalkWriteRefusal('send_group_message', { openConversationId: CONV_ID }, [CONV_ID]),
    ).toBeNull();
    expect(
      dingtalkWriteRefusal('send_group_message', { openConversationId: 'cidOther001==' }, [CONV_ID]),
    ).not.toBeNull();
  });
});
