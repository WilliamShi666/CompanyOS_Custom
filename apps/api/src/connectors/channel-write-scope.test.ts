/**
 * The decisions of the Slack and Telegram write confinement. Slack: one Slack
 * workspace runs in one Kortix workspace, so the link decides (a fake link
 * state here; the rows behind the real one are proven on PostgreSQL in
 * `__tests__/integration-channel-write-scope.test.ts`).
 */
import { describe, expect, test } from 'bun:test';
import { CHANNEL_READ_SCOPES, CONVERSATION_NOT_IN_PROJECT } from './channel-read-scope';
import {
  FEISHU_READS,
  type FeishuScopeDeps,
  SLACK_WRITE_TARGETS,
  type SimpleChannelScopeDeps,
  type SlackLinkState,
  TELEGRAM_READS,
  WECOM_READS,
  dingtalkWriteRefusal,
  feishuCallRefusal,
  feishuWriteRefusal,
  gateChannelWrite,
  slackWriteRefusal,
  telegramReplyRefusal,
  telegramWriteRefusal,
  wecomWriteRefusal,
} from './channel-write-scope';
import { SLACK_NOT_LINKED, SLACK_PRIVATE_CONVERSATION, type SlackReadDeps } from './slack-visibility';
import { channelCatalog } from './channels';

const MINE = 'project-mine';

function linkOf(state: SlackLinkState) {
  const asked: string[] = [];
  return {
    asked,
    linkState: async (projectId: string) => {
      asked.push(projectId);
      return state;
    },
  };
}

/** The linked Slack workspace: G0PRIVATE1 is private and the person is in it, G0EXEC private and they are not. */
const READS: SlackReadDeps = {
  link: async () => ({ teamId: 'T0SYNTH01' }),
  view: async () => ({ privateIds: new Set(['G0PRIVATE1', 'G0EXEC', 'D0WITHSAM']), allowedIds: new Set(['G0PRIVATE1']), hasPerson: true }),
};

async function write(actionPath: string, args: Record<string, unknown>, state: SlackLinkState = 'linked') {
  return (
    await gateChannelWrite({ projectId: MINE, userId: 'user-1', platform: 'slack', actionPath, args }, linkOf(state).linkState, READS)
  ).refusal;
}

describe('every Slack write is classified', () => {
  test('the write table covers exactly the catalog actions that are not reads', () => {
    const writes = channelCatalog('slack')
      .filter((a) => a.risk !== 'read')
      .map((a) => a.path)
      .sort();
    expect(Object.keys(SLACK_WRITE_TARGETS).sort()).toEqual(writes);
    expect(writes).toEqual(
      Object.entries(CHANNEL_READ_SCOPES.slack)
        .filter(([, scope]) => scope === 'write')
        .map(([path]) => path)
        .sort(),
    );
  });

  test('reads and other platforms are left to their own gates', async () => {
    expect(await write('get_history', { channel: 'C0ANY00001' }, 'not_linked')).toBeNull();
    expect(
      (await gateChannelWrite({ projectId: MINE, platform: 'email', actionPath: 'send_message', args: {} }, linkOf('not_linked').linkState, READS))
        .refusal,
    ).toBeNull();
  });
});

describe('Slack writes follow the link', () => {
  test('the Kortix workspace holding the Slack workspace posts, replies, edits, reacts and joins anywhere its bot may', async () => {
    expect(await write('send_message', { channel: 'C0ANY00001', text: 'hi' })).toBeNull();
    expect(await write('send_message', { channel: 'U0PERSON01', text: 'hi' })).toBeNull();
    expect(await write('send_message', { channel: 'G0PRIVATE1', thread_ts: '100.000100', text: 'hi' })).toBeNull();
    expect(await write('update_message', { channel: 'C0ANY00001', ts: '100.000100', text: 'edit' })).toBeNull();
    expect(await write('add_reaction', { channel: 'C0ANY00001', timestamp: '100.000100', name: 'eyes' })).toBeNull();
    expect(await write('join_channel', { channel: 'C0ANY00001' })).toBeNull();
  });

  test('private content follows the person: no post, reaction or join in a private channel the person is not in; DMs stay open', async () => {
    for (const [action, args] of [
      ['send_message', { channel: 'G0EXEC', text: 'hi' }],
      ['add_reaction', { channel: 'G0EXEC', timestamp: '100.000100', name: 'eyes' }],
      ['join_channel', { channel: 'G0EXEC' }],
    ] as const) {
      expect((await write(action, args))?.reason).toBe(SLACK_PRIVATE_CONVERSATION);
    }
    expect(await write('send_message', { channel: 'G0PRIVATE1', text: 'hi' })).toBeNull();
    // A DM is to one person: the agent asks a teammate there.
    expect(await write('send_message', { channel: 'D0WITHSAM', text: 'can you approve?' })).toBeNull();
    expect(await write('send_message', { channel: 'U0SOMEONE1', text: 'can you approve?' })).toBeNull();
  });

  test('a session with no person posts only in public channels and DMs', async () => {
    const noPerson: SlackReadDeps = { ...READS, view: async () => ({ privateIds: new Set(['G0PRIVATE1']), allowedIds: new Set(), hasPerson: false }) };
    const gate = (channel: string) =>
      gateChannelWrite({ projectId: MINE, userId: null, platform: 'slack', actionPath: 'send_message', args: { channel, text: 'hi' } }, linkOf('linked').linkState, noPerson);
    expect((await gate('G0PRIVATE1')).refusal?.reason).toBe(SLACK_PRIVATE_CONVERSATION);
    expect((await gate('C0PUBLIC01')).refusal).toBeNull();
  });

  test('when Slack does not answer what is private, a write is refused as a read is; with no Slack token nothing is reachable', async () => {
    const gate = (reads: SlackReadDeps) =>
      gateChannelWrite(
        { projectId: MINE, userId: 'user-1', platform: 'slack', actionPath: 'send_message', args: { channel: 'C0ANY00001', text: 'hi' } },
        linkOf('linked').linkState,
        reads,
      );
    expect((await gate({ ...READS, view: async () => null })).refusal?.reason).toBe(SLACK_PRIVATE_CONVERSATION);
    expect((await gate({ ...READS, view: async () => 'no_slack' })).refusal).toBeNull();
  });

  test('a Kortix workspace that does not hold the Slack workspace writes nothing', async () => {
    for (const [action, args] of [
      ['send_message', { channel: 'C0ANY00001', text: 'hi' }],
      ['join_channel', { channel: 'C0ANY00001' }],
      ['delete_message', { channel: 'C0ANY00001', ts: '100.000100' }],
    ] as const) {
      const refusal = await write(action, args, 'not_linked');
      expect(refusal?.reason).toBe(SLACK_NOT_LINKED);
      expect(refusal?.message).toContain('another Kortix workspace is connected to it');
    }
  });

  test('edits, deletes and reactions need the message ts', async () => {
    for (const [action, arg] of [
      ['update_message', 'ts'],
      ['delete_message', 'ts'],
      ['add_reaction', 'timestamp'],
      ['remove_reaction', 'timestamp'],
    ] as const) {
      const refusal = await write(action, { channel: 'C0ANY00001' });
      expect(refusal?.reason).toBe(CONVERSATION_NOT_IN_PROJECT);
      expect(refusal?.message).toBe(`\`${arg}\` is required.`);
    }
  });
});

describe('ids and installs', () => {
  test('a channel name, a lowercase id or a padded id is refused before the link is read: Slack resolves names', async () => {
    for (const channel of ['general', '#general', 'c0other001', ' C0OTHER001', 'C0OTHER001\n', ['C0MINE0001'], 42, undefined]) {
      const { linkState, asked } = linkOf('linked');
      const refusal = await slackWriteRefusal(MINE, { channel }, linkState);
      expect(refusal?.kind).toBe('invalid');
      expect(refusal?.message).toContain('`channel` must be one Slack conversation or user id');
      expect(asked).toEqual([]);
    }
  });

  test('a malformed thread_ts is refused; an empty one means no thread', async () => {
    expect((await write('send_message', { channel: 'C0MINE0001', thread_ts: 1700000000.0001 }))?.message).toBe(
      '`thread_ts` must be one Slack message timestamp, for example 1700000000.000100.',
    );
    expect((await write('send_message', { channel: 'C0MINE0001', thread_ts: 'latest' }))?.message).toContain('`thread_ts`');
    expect(await write('send_message', { channel: 'C0MINE0001', thread_ts: '', text: 'hi' })).toBeNull();
  });

  test('the refusal kinds the routes map to statuses', async () => {
    const kind = async (state: SlackLinkState, channel = 'C0ANY00001') =>
      (await slackWriteRefusal(MINE, { channel }, linkOf(state).linkState))?.kind ?? null;
    expect(await kind('linked', 'nope')).toBe('invalid');
    expect(await kind('no_install')).toBe('install');
    expect(await kind('not_linked')).toBe('not_linked');
    expect(await kind('linked')).toBeNull();
  });
});

describe('where a post landed', () => {
  const gate = (actionPath: string, args: Record<string, unknown>) =>
    gateChannelWrite({ projectId: MINE, userId: 'user-1', platform: 'slack', actionPath, args }, linkOf('linked').linkState, READS);

  test('a post that landed in the checked conversation, or a DM for a user id, stands', async () => {
    expect((await gate('send_message', { channel: 'C0NOBODY01', text: 'hi' })).misfire({ ok: true, channel: 'C0NOBODY01', ts: '1.2' })).toBeNull();
    expect((await gate('send_message', { channel: 'U0PERSON01', text: 'hi' })).misfire({ ok: true, channel: 'D0PERSON01', ts: '1.2' })).toBeNull();
    expect((await gate('send_message', { channel: 'U0PERSON01', text: 'hi' })).misfire({ ok: true, channel: 'U0PERSON01', ts: '1.2' })).toBeNull();
  });

  test('a post Slack delivered elsewhere (a resolved name) is refused, with the call that takes it back', async () => {
    const byName = await gate('send_message', { channel: 'GENERAL', text: 'hi' });
    expect(byName.refusal).toBeNull();
    expect(byName.misfire({ ok: true, channel: 'C0OTHER001', ts: '1700000900.000900' })).toEqual({
      refusal: {
        reason: CONVERSATION_NOT_IN_PROJECT,
        message:
          'Slack posted the message to C0OTHER001, not to GENERAL, the conversation that was checked. Address a conversation by its id.',
      },
      undo: { path: '/chat.delete', args: { channel: 'C0OTHER001', ts: '1700000900.000900' } },
    });
    // "User id" that Slack read as a channel name: it landed in a channel, not a DM.
    expect((await gate('send_message', { channel: 'UIUX', text: 'hi' })).misfire({ ok: true, channel: 'C0UIUX0001', ts: '1.2' })?.undo)
      .toEqual({ path: '/chat.delete', args: { channel: 'C0UIUX0001', ts: '1.2' } });
    // An answer that names no conversation cannot be trusted or taken back.
    expect((await gate('send_message', { channel: 'C0NOBODY01', text: 'hi' })).misfire({ ok: true })?.undo).toBeNull();
  });

  test('only a post is checked where it landed: every other write takes an id', async () => {
    const reaction = await gate('add_reaction', { channel: 'C0ANY00001', timestamp: '1.2', name: 'eyes' });
    expect(reaction.misfire({ ok: true, channel: 'C0ELSEWHERE' })).toBeNull();
  });
});


describe('Telegram writes', () => {
  const OTHER_CHAT = 'This session answers Telegram chat 111222333 only. It does not send to, edit or delete messages in other chats.';

  test('every Telegram action but the two reads is a write into the chat its `chat_id` names', () => {
    const writes = channelCatalog('telegram').filter((a) => !TELEGRAM_READS.has(a.path));
    expect(writes.map((a) => a.path).sort()).toEqual(['delete_message', 'edit_message_text', 'send_chat_action', 'send_message']);
    for (const action of writes) {
      expect((action.inputSchema as { required: string[] }).required).toContain('chat_id');
    }
    expect([...TELEGRAM_READS].sort()).toEqual(['get_chat', 'get_me']);
  });

  test('a session no Telegram chat started or is bound to writes to any chat of the bot', () => {
    for (const chatId of [111222333, 444555666, '-1001234567890', '@any_channel']) {
      expect(telegramWriteRefusal(chatId, null)).toBeNull();
    }
  });

  test("a chat's session writes to its own chat, as a number or a string", () => {
    expect(telegramWriteRefusal(111222333, ['111222333'])).toBeNull();
    expect(telegramWriteRefusal('111222333', ['111222333'])).toBeNull();
    expect(telegramWriteRefusal(-1001234567890, ['-1001234567890'])).toBeNull();
  });

  test('another chat, a channel username and a malformed id are refused', () => {
    for (const chatId of [444555666, '444555666', '@other_channel', '111222333 ', '0111222333', 'abc', 111222333.5, '', undefined, null, [111222333]]) {
      expect(telegramWriteRefusal(chatId, ['111222333'])).toBe(OTHER_CHAT);
    }
  });

  test('a session bound to several chats writes to each of them and to no other', () => {
    expect(telegramWriteRefusal(111222333, ['111222333', '-100777888'])).toBeNull();
    expect(telegramWriteRefusal(-100777888, ['111222333', '-100777888'])).toBeNull();
    expect(telegramWriteRefusal(444555666, ['111222333', '-100777888'])).toBe(
      'This session answers Telegram chat 111222333 or -100777888 only. It does not send to, edit or delete messages in other chats.',
    );
  });

  test('a reply quotes a message of one of the chats the session answers, given as an object', () => {
    const own = ['111222333'];
    expect(telegramReplyRefusal(undefined, own)).toBeNull();
    expect(telegramReplyRefusal({ message_id: 5 }, own)).toBeNull();
    expect(telegramReplyRefusal({ chat_id: 111222333, message_id: 5 }, own)).toBeNull();
    expect(telegramReplyRefusal({ chat_id: 444555666, message_id: 5 }, own)).toBe(OTHER_CHAT);
    expect(telegramReplyRefusal({ chat_id: '@other_channel', message_id: 5 }, own)).toBe(OTHER_CHAT);
    for (const notAnObject of ['{"chat_id":444555666,"message_id":5}', null, 5, [5]]) {
      expect(telegramReplyRefusal(notAnObject, own)).toBe('`reply_parameters` must be an object, for example {"message_id": 5}.');
    }
    // A session no chat started quotes any chat, in any shape Telegram reads.
    expect(telegramReplyRefusal({ chat_id: 444555666, message_id: 5 }, null)).toBeNull();
    expect(telegramReplyRefusal('{"chat_id":444555666,"message_id":5}', null)).toBeNull();
  });

  test('a confined session whose chat is not on record writes nowhere', () => {
    expect(telegramWriteRefusal(111222333, [])).toBe(
      "This session's Telegram chat is not on record, so it writes to no chat. It does not send to, edit or delete messages in other chats.",
    );
  });
});

describe('Feishu writes', () => {
  const OWN_CHAT = 'oc_a1b2c3d4e5f6';
  const OTHER_CHAT = 'oc_999988887777';

  test('every Feishu action except the two reads is classified as a write', () => {
    const writes = channelCatalog('feishu').filter((a) => !FEISHU_READS.has(a.path));
    expect(writes.map((a) => a.path).sort()).toEqual([
      'add_reaction',
      'reply_message',
      'send_message',
      'update_message',
    ]);
    expect([...FEISHU_READS].sort()).toEqual(['get_chat', 'list_messages']);
  });

  test('a session no Feishu chat started writes to any chat or recipient', () => {
    expect(
      feishuWriteRefusal('send_message', { receive_id_type: 'chat_id', receive_id: OTHER_CHAT }, null),
    ).toBeNull();
    expect(
      feishuWriteRefusal('send_message', { receive_id_type: 'open_id', receive_id: 'ou_1234567890' }, null),
    ).toBeNull();
  });

  test("a Feishu chat's session sends only to its own chat_id", () => {
    expect(
      feishuWriteRefusal('send_message', { receive_id_type: 'chat_id', receive_id: OWN_CHAT }, [OWN_CHAT]),
    ).toBeNull();
    expect(
      feishuWriteRefusal('send_message', { receive_id: OWN_CHAT }, [OWN_CHAT]),
    ).toBeNull();
    expect(
      feishuWriteRefusal('send_message', { receive_id_type: 'chat_id', receive_id: OTHER_CHAT }, [OWN_CHAT]),
    ).toContain(OWN_CHAT);
    expect(
      feishuWriteRefusal('send_message', { receive_id_type: 'open_id', receive_id: 'ou_1234567890' }, [OWN_CHAT]),
    ).toContain('chat_id');
    expect(
      feishuWriteRefusal('send_message', { receive_id_type: 'chat_id', receive_id: 'not-a-chat' }, [OWN_CHAT]),
    ).toContain(OWN_CHAT);
  });

  test('message-targeted Feishu writes require a valid om_ message id and fail closed when own chats are empty', () => {
    for (const action of ['reply_message', 'update_message', 'add_reaction'] as const) {
      expect(feishuWriteRefusal(action, { message_id: 'om_abcdef123456' }, [OWN_CHAT])).toBeNull();
      expect(feishuWriteRefusal(action, { message_id: 'bad_id' }, [OWN_CHAT])).toContain('message_id');
      expect(feishuWriteRefusal(action, { message_id: 'om_abcdef123456' }, [])).toContain('not on record');
    }
  });

  test('gateChannelWrite resolves message_id chat_id for reply_message, update_message, and add_reaction', async () => {
    const msgToChat: Record<string, string | null> = {
      om_own_msg_001: OWN_CHAT,
      om_other_msg_002: OTHER_CHAT,
      om_missing_003: null,
    };
    const deps: FeishuScopeDeps = {
      sessionChats: async () => [OWN_CHAT],
      resolveMessageChatId: async (_projectId, messageId) => {
        if (messageId === 'om_throws_004') throw new Error('feishu down');
        return msgToChat[messageId] ?? null;
      },
    };
    const gate = (actionPath: string, args: Record<string, unknown>) =>
      gateChannelWrite(
        { projectId: MINE, sessionId: 'sess-feishu-1', platform: 'feishu', actionPath, args },
        linkOf('linked').linkState,
        READS,
        deps,
      );

    for (const action of ['reply_message', 'update_message', 'add_reaction'] as const) {
      // Message belonging to own chat A is allowed.
      expect((await gate(action, { message_id: 'om_own_msg_001' })).refusal).toBeNull();
      // Message belonging to chat B is refused.
      expect((await gate(action, { message_id: 'om_other_msg_002' })).refusal?.reason).toBe(
        CONVERSATION_NOT_IN_PROJECT,
      );
      // Unresolvable message (null or thrown error) fails closed.
      expect((await gate(action, { message_id: 'om_missing_003' })).refusal?.reason).toBe(
        CONVERSATION_NOT_IN_PROJECT,
      );
      expect((await gate(action, { message_id: 'om_throws_004' })).refusal?.reason).toBe(
        CONVERSATION_NOT_IN_PROJECT,
      );
    }
  });

  test('gateChannelWrite confines list_messages and get_chat for Feishu sessions while keeping unconfined sessions open', async () => {
    const confinedDeps: FeishuScopeDeps = {
      sessionChats: async () => [OWN_CHAT],
      resolveMessageChatId: async () => OWN_CHAT,
    };
    const gateConfined = (actionPath: string, args: Record<string, unknown>) =>
      gateChannelWrite(
        { projectId: MINE, sessionId: 'sess-feishu-1', platform: 'feishu', actionPath, args },
        linkOf('linked').linkState,
        READS,
        confinedDeps,
      );

    // list_messages: own chat allowed, other chat refused, thread/unknown container refused fail-closed.
    expect(
      (await gateConfined('list_messages', { container_id_type: 'chat', container_id: OWN_CHAT })).refusal,
    ).toBeNull();
    expect(
      (await gateConfined('list_messages', { container_id_type: 'chat', container_id: OTHER_CHAT })).refusal?.reason,
    ).toBe(CONVERSATION_NOT_IN_PROJECT);
    expect(
      (await gateConfined('list_messages', { container_id_type: 'thread', container_id: 'omt_123456' })).refusal?.reason,
    ).toBe(CONVERSATION_NOT_IN_PROJECT);

    // get_chat: own chat allowed, other chat refused.
    expect((await gateConfined('get_chat', { chat_id: OWN_CHAT })).refusal).toBeNull();
    expect((await gateConfined('get_chat', { chat_id: OTHER_CHAT })).refusal?.reason).toBe(
      CONVERSATION_NOT_IN_PROJECT,
    );

    // Unconfined session (web/trigger: sessionChats returns null) may read any chat.
    const unconfinedDeps: FeishuScopeDeps = {
      sessionChats: async () => null,
      resolveMessageChatId: async () => null,
    };
    for (const [action, args] of [
      ['list_messages', { container_id_type: 'chat', container_id: OTHER_CHAT }],
      ['get_chat', { chat_id: OTHER_CHAT }],
      ['reply_message', { message_id: 'om_any_001' }],
    ] as const) {
      expect(
        (
          await gateChannelWrite(
            { projectId: MINE, platform: 'feishu', actionPath: action, args },
            linkOf('linked').linkState,
            READS,
            unconfinedDeps,
          )
        ).refusal,
      ).toBeNull();
    }

    // Direct helper check for unconfined null.
    expect(await feishuCallRefusal(MINE, 'get_chat', { chat_id: OTHER_CHAT }, null)).toBeNull();
  });
});

describe('DingTalk writes', () => {
  const OWN_GROUP = 'cidOwnGroup001==';
  const OTHER_GROUP = 'cidOtherGroup999==';
  const OWN_DM_CONV = 'cidOwnDm001==';
  const OWN_STAFF = 'staff_own_001';
  const OTHER_STAFF = 'staff_other_999';

  test('unconfined session (null) may send to any DingTalk user or group', () => {
    expect(dingtalkWriteRefusal('send_group_message', { openConversationId: OTHER_GROUP }, null)).toBeNull();
    expect(dingtalkWriteRefusal('send_oto_message', { userIds: [OTHER_STAFF] }, null)).toBeNull();
    expect(dingtalkWriteRefusal('update_card', { outTrackId: 'ka_1' }, null)).toBeNull();
  });

  test('confined DingTalk group session may only send_group_message to its own openConversationId', () => {
    expect(
      dingtalkWriteRefusal('send_group_message', { openConversationId: OWN_GROUP }, [OWN_GROUP]),
    ).toBeNull();
    expect(
      dingtalkWriteRefusal('send_group_message', { openConversationId: OTHER_GROUP }, [OWN_GROUP]),
    ).toContain(OWN_GROUP);
    // Group session cannot send arbitrary 1:1 OTO DMs or update arbitrary cards.
    expect(
      dingtalkWriteRefusal('send_oto_message', { userIds: [OWN_STAFF] }, [OWN_GROUP]),
    ).toContain('1:1');
    expect(
      dingtalkWriteRefusal('update_card', { outTrackId: 'ka_1' }, [OWN_GROUP]),
    ).toContain('does not run action');
  });

  test('confined DingTalk 1:1 DM session may only send_oto_message to its own staffId', () => {
    const ownDm = [`${OWN_DM_CONV}:${OWN_STAFF}`];
    expect(dingtalkWriteRefusal('send_oto_message', { userIds: [OWN_STAFF] }, ownDm)).toBeNull();
    expect(dingtalkWriteRefusal('send_oto_message', { userIds: [OTHER_STAFF] }, ownDm)).not.toBeNull();
    expect(dingtalkWriteRefusal('send_oto_message', { userIds: [OWN_STAFF, OTHER_STAFF] }, ownDm)).not.toBeNull();
    expect(dingtalkWriteRefusal('send_oto_message', { userIds: [] }, ownDm)).not.toBeNull();
    // DM session cannot message arbitrary group conversations.
    expect(dingtalkWriteRefusal('send_group_message', { openConversationId: OWN_DM_CONV }, ownDm)).not.toBeNull();
    // Empty own fails closed.
    expect(dingtalkWriteRefusal('send_oto_message', { userIds: [OWN_STAFF] }, [])).toContain('not on record');
  });

  test('gateChannelWrite enforces DingTalk session confinement', async () => {
    const deps: SimpleChannelScopeDeps = { sessionChats: async () => [`${OWN_DM_CONV}:${OWN_STAFF}`] };
    const gate = (actionPath: string, args: Record<string, unknown>) =>
      gateChannelWrite(
        { projectId: MINE, sessionId: 'sess-dt-1', platform: 'dingtalk', actionPath, args },
        linkOf('linked').linkState,
        READS,
        undefined,
        deps,
      );

    expect((await gate('send_oto_message', { userIds: [OWN_STAFF] })).refusal).toBeNull();
    expect((await gate('send_oto_message', { userIds: [OTHER_STAFF] })).refusal?.reason).toBe(
      CONVERSATION_NOT_IN_PROJECT,
    );
    expect((await gate('send_group_message', { openConversationId: OTHER_GROUP })).refusal?.reason).toBe(
      CONVERSATION_NOT_IN_PROJECT,
    );
  });
});

describe('WeCom writes', () => {
  const OWN_USER = 'ZhangSan';
  const OTHER_USER = 'LiSi';

  test('WECOM_READS classifies get_user cleanly', () => {
    expect([...WECOM_READS]).toEqual(['get_user']);
    expect(channelCatalog('wecom').map((a) => a.path).sort()).toEqual([
      'get_user',
      'send_message',
      'update_template_card',
    ]);
  });

  test('unconfined session (null) may send to any WeCom recipient', () => {
    expect(wecomWriteRefusal('send_message', { touser: '@all' }, null)).toBeNull();
    expect(wecomWriteRefusal('send_message', { touser: OTHER_USER, toparty: '1' }, null)).toBeNull();
    expect(wecomWriteRefusal('get_user', { userid: OTHER_USER }, null)).toBeNull();
  });

  test('confined WeCom session may only message its own touser (refusing @all, other users, toparty, totag, chatid)', () => {
    expect(wecomWriteRefusal('send_message', { touser: OWN_USER }, [OWN_USER])).toBeNull();
    expect(wecomWriteRefusal('send_message', { touser: OTHER_USER }, [OWN_USER])).toContain(OWN_USER);
    expect(wecomWriteRefusal('send_message', { touser: `${OWN_USER}|${OTHER_USER}` }, [OWN_USER])).toContain(OWN_USER);
    expect(wecomWriteRefusal('send_message', { touser: '@all' }, [OWN_USER])).toContain(OWN_USER);
    expect(wecomWriteRefusal('send_message', { touser: OWN_USER, toparty: '1' }, [OWN_USER])).toContain('departments');
    expect(wecomWriteRefusal('send_message', { touser: OWN_USER, totag: '2' }, [OWN_USER])).toContain('tags');
    expect(wecomWriteRefusal('send_message', { touser: OWN_USER, chatid: 'chat_001' }, [OWN_USER])).toContain('other chats');
    // Non-string broadcast args must also be refused (gateway skips JSON schema type checks for channels).
    expect(wecomWriteRefusal('send_message', { touser: OWN_USER, toparty: 1 }, [OWN_USER])).toContain('departments');
    expect(wecomWriteRefusal('send_message', { touser: OWN_USER, totag: 2 }, [OWN_USER])).toContain('tags');
    expect(wecomWriteRefusal('send_message', { touser: OWN_USER, chatid: 99 }, [OWN_USER])).toContain('other chats');
    expect(wecomWriteRefusal('send_message', { touser: OWN_USER, toparty: '' }, [OWN_USER])).toBeNull();
    expect(wecomWriteRefusal('send_message', { touser: '' }, [OWN_USER])).not.toBeNull();
    expect(wecomWriteRefusal('send_message', { touser: OWN_USER }, [])).toContain('not on record');
  });

  test('confined WeCom session confines update_template_card and get_user', async () => {
    expect(wecomWriteRefusal('update_template_card', { userids: [OWN_USER] }, [OWN_USER])).toBeNull();
    expect(wecomWriteRefusal('update_template_card', { userids: [OWN_USER], atall: 0, partyids: [], tagids: [] }, [OWN_USER])).toBeNull();
    expect(wecomWriteRefusal('update_template_card', { userids: [OWN_USER], atall: false }, [OWN_USER])).toBeNull();
    expect(wecomWriteRefusal('update_template_card', { userids: [OTHER_USER] }, [OWN_USER])).not.toBeNull();
    expect(wecomWriteRefusal('update_template_card', { userids: [OWN_USER], atall: 1 }, [OWN_USER])).not.toBeNull();
    expect(wecomWriteRefusal('update_template_card', { userids: [OWN_USER], atall: '1' }, [OWN_USER])).not.toBeNull();
    expect(wecomWriteRefusal('update_template_card', { userids: [OWN_USER], atall: true }, [OWN_USER])).not.toBeNull();
    expect(wecomWriteRefusal('update_template_card', { userids: [OWN_USER], atall: 2 }, [OWN_USER])).not.toBeNull();
    expect(wecomWriteRefusal('update_template_card', { userids: [OWN_USER], partyids: 1 }, [OWN_USER])).not.toBeNull();
    expect(wecomWriteRefusal('update_template_card', { userids: [OWN_USER], tagids: '1' }, [OWN_USER])).not.toBeNull();
    expect(wecomWriteRefusal('update_template_card', {}, [OWN_USER])).not.toBeNull();

    expect(wecomWriteRefusal('get_user', { userid: OWN_USER }, [OWN_USER])).toBeNull();
    expect(wecomWriteRefusal('get_user', { userid: OTHER_USER }, [OWN_USER])).not.toBeNull();

    const deps: SimpleChannelScopeDeps = { sessionChats: async () => [OWN_USER] };
    const gate = (actionPath: string, args: Record<string, unknown>) =>
      gateChannelWrite(
        { projectId: MINE, sessionId: 'sess-wc-1', platform: 'wecom', actionPath, args },
        linkOf('linked').linkState,
        READS,
        undefined,
        undefined,
        deps,
      );

    expect((await gate('send_message', { touser: OWN_USER })).refusal).toBeNull();
    expect((await gate('send_message', { touser: OTHER_USER })).refusal?.reason).toBe(
      CONVERSATION_NOT_IN_PROJECT,
    );
    expect((await gate('get_user', { userid: OTHER_USER })).refusal?.reason).toBe(
      CONVERSATION_NOT_IN_PROJECT,
    );
  });
});
