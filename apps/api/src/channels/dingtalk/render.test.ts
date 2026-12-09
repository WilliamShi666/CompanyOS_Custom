import { describe, expect, test } from 'bun:test';
import {
  buildDingTalkApprovalCard,
  buildDingTalkApprovalOutcomeCard,
  buildDingTalkCommandMenuCard,
  buildDingTalkQuestionCard,
  clipDingTalkText,
  extractDingTalkMessageText,
  parseDingTalkCardActionValue,
} from './render';

describe('clipDingTalkText', () => {
  test('preserves short text and clips without splitting surrogate pairs', () => {
    expect(clipDingTalkText('hello', 10)).toBe('hello');
    expect(clipDingTalkText('hello world', 6)).toBe('hello…');
    expect(clipDingTalkText('abc🚀def', 5)).toBe('abc…');
    expect(clipDingTalkText('hello', 0)).toBe('');
    expect(clipDingTalkText('hello', 1)).toBe('…');
  });
});

describe('extractDingTalkMessageText', () => {
  test('extracts text and richText messages and reports bot mention status', () => {
    const dm = extractDingTalkMessageText({
      conversationId: 'cid_dm',
      conversationType: '1',
      msgtype: 'text',
      text: { content: '  hello   world \n\n\n  second   line  ' },
    });
    expect(dm).toEqual({ text: 'hello world\n\nsecond line', mentionedBot: false });

    const grp = extractDingTalkMessageText({
      conversationId: 'cid_grp',
      conversationType: '2',
      msgtype: 'richText',
      isInAtList: true,
      content: {
        richText: [{ text: 'run ' }, { pictureDownloadCode: 'pic_1' }, { text: 'tests now' }],
      },
    });
    expect(grp).toEqual({ text: 'run tests now', mentionedBot: true });

    const byAtUsers = extractDingTalkMessageText({
      conversationId: 'cid_grp',
      conversationType: '2',
      msgtype: 'text',
      chatbotUserId: '$:LWCP_v1:$bot1',
      atUsers: [{ dingtalkId: '$:LWCP_v1:$bot1' }],
      text: { content: 'ping' },
    });
    expect(byAtUsers).toEqual({ text: 'ping', mentionedBot: true });
  });
});

describe('parseDingTalkCardActionValue', () => {
  test('parses direct objects, JSON strings, cardPrivateData envelopes, and compact action strings', () => {
    expect(parseDingTalkCardActionValue({ k: 'ka', call_id: 'exec_1', decision: 'allow' })).toEqual({
      k: 'ka',
      call_id: 'exec_1',
      decision: 'allow',
    });

    expect(
      parseDingTalkCardActionValue(
        JSON.stringify({
          cardPrivateData: {
            actionIds: ['ka:deny:exec_2'],
            params: { k: 'ka', call_id: 'exec_2', decision: 'deny' },
          },
        }),
      ),
    ).toEqual({ k: 'ka', call_id: 'exec_2', decision: 'deny' });

    expect(
      parseDingTalkCardActionValue({
        cardPrivateData: { actionIds: ['ka:allow:exec_3'] },
      }),
    ).toEqual({ k: 'ka', call_id: 'exec_3', decision: 'allow' });

    expect(parseDingTalkCardActionValue('kq:q1:optA')).toEqual({ k: 'kq', data: 'kq:q1:optA' });
    expect(parseDingTalkCardActionValue('kc:model:pro')).toEqual({ k: 'kc', data: 'kc:model:pro' });

    expect(parseDingTalkCardActionValue('ka:allow:')).toBeNull();
    expect(parseDingTalkCardActionValue({ k: 'ka', call_id: '', decision: 'allow' })).toBeNull();
    expect(parseDingTalkCardActionValue('not-valid')).toBeNull();
    expect(parseDingTalkCardActionValue('{bad json')).toBeNull();
  });
});

describe('DingTalk interactive card builders', () => {
  test('buildDingTalkApprovalCard renders risk, masked credentials, Allow/Deny actions, and safe URL only', () => {
    const card = buildDingTalkApprovalCard({
      executionId: 'exec_42',
      actionPath: 'github.delete_repo',
      risk: 'destructive',
      argsPreview: { repo: 'demo', token: '[redacted]' },
      approvalContext: 'Delete temporary test repo',
      approvalUrl: 'https://app.kortix.com/approvals/exec_42',
    });

    expect((card.header as Record<string, unknown>).tone).toBe('red');
    const contents = card.contents as Array<Record<string, unknown>>;
    const mdTexts = contents
      .filter((c) => c.type === 'markdown')
      .map((c) => String(c.text))
      .join('\n');
    expect(mdTexts).toContain('github.delete_repo');
    expect(mdTexts).toContain('风险等级：破坏性');
    expect(mdTexts).toContain('_已隐藏凭据_');

    const actionBlock = contents.find((c) => c.type === 'action');
    const actions = (actionBlock?.actions as Array<Record<string, unknown>>) ?? [];
    expect(actions).toHaveLength(3);
    expect((actions[0]?.label as { text: string }).text).toBe('允许');
    expect(actions[0]?.params).toEqual({ k: 'ka', call_id: 'exec_42', decision: 'allow' });
    expect((actions[1]?.label as { text: string }).text).toBe('拒绝');
    expect(actions[1]?.params).toEqual({ k: 'ka', call_id: 'exec_42', decision: 'deny' });
    expect(actions[2]?.url).toEqual({ all: 'https://app.kortix.com/approvals/exec_42' });

    const enCard = buildDingTalkApprovalCard({
      executionId: 'exec_42',
      actionPath: 'github.delete_repo',
      risk: 'destructive',
      argsPreview: { repo: 'demo', token: '[redacted]' },
      approvalContext: 'Delete temporary test repo',
      approvalUrl: 'https://app.kortix.com/approvals/exec_42',
      locale: 'en',
    });
    const enMdTexts = (enCard.contents as Array<Record<string, unknown>>)
      .filter((c) => c.type === 'markdown')
      .map((c) => String(c.text))
      .join('\n');
    expect(enMdTexts).toContain('RISK: DESTRUCTIVE');
    expect(enMdTexts).toContain('_hidden credential_');

    // Unsafe URL is omitted; non-approvable omits Allow button
    const restricted = buildDingTalkApprovalCard({
      executionId: 'exec_43',
      actionPath: 'shell.run',
      approvalUrl: 'javascript:alert(1)',
      approvable: false,
    });
    const restrictedActions = (
      (restricted.contents as Array<Record<string, unknown>>).find((c) => c.type === 'action')
        ?.actions as Array<Record<string, unknown>>
    ) ?? [];
    expect(restrictedActions).toHaveLength(1);
    expect(restrictedActions[0]?.params).toEqual({ k: 'ka', call_id: 'exec_43', decision: 'deny' });
  });

  test('buildDingTalkApprovalOutcomeCard removes interactive buttons and includes metadata', () => {
    const card = buildDingTalkApprovalOutcomeCard({
      actionPath: 'slack.post_message',
      status: 'succeeded',
      decidedBy: 'Alice',
      detail: 'Posted to #eng',
      note: 'Looks good',
    });
    expect((card.header as Record<string, unknown>).tone).toBe('green');
    const contents = card.contents as Array<Record<string, unknown>>;
    expect(contents.some((c) => c.type === 'action')).toBe(false);
    const fullText = contents.map((c) => String(c.text ?? '')).join('\n');
    expect(fullText).toContain('Alice');
    expect(fullText).toContain('Posted to #eng');
    expect(fullText).toContain('Looks good');
  });

  test('buildDingTalkQuestionCard and buildDingTalkCommandMenuCard wire kq: and kc: buttons', () => {
    const qCard = buildDingTalkQuestionCard({
      title: 'Deploy Target',
      question: 'Pick environment',
      step: { at: 1, count: 2 },
      multiple: true,
      options: [{ label: 'Staging', description: 'Safe test env' }],
      buttons: [{ label: 'Staging', data: 'kq:1:staging', ticked: true }],
      back: 'kq:1:back',
      done: 'kq:1:done',
      footer: 'Reply anytime',
    });
    const qHeader = qCard.header as { title: { text: string } };
    expect(qHeader.title.text).toBe('第 1 题（共 2 题） · Deploy Target');
    const qCardEn = buildDingTalkQuestionCard({
      title: 'Deploy Target',
      question: 'Pick environment',
      step: { at: 1, count: 2 },
      locale: 'en',
    });
    expect((qCardEn.header as { title: { text: string } }).title.text).toBe(
      'Question 1 of 2 · Deploy Target',
    );
    const qContents = qCard.contents as Array<Record<string, unknown>>;
    const qActions = qContents.filter((c) => c.type === 'action');
    expect(qActions).toHaveLength(2);
    expect((qActions[0]?.actions as Array<Record<string, unknown>>)[0]?.params).toEqual({
      k: 'kq',
      data: 'kq:1:staging',
    });

    const cmdCard = buildDingTalkCommandMenuCard({
      title: 'Models',
      body: 'Choose default model',
      buttons: [{ label: 'Fast', data: 'kc:model:fast', current: true }],
      url: 'https://app.kortix.com/settings',
    });
    const cmdContents = cmdCard.contents as Array<Record<string, unknown>>;
    const cmdActions = cmdContents.filter((c) => c.type === 'action');
    expect((cmdActions[0]?.actions as Array<Record<string, unknown>>)[0]?.params).toEqual({
      k: 'kc',
      data: 'kc:model:fast',
    });
    expect((cmdActions[1]?.actions as Array<Record<string, unknown>>)[0]?.url).toEqual({
      all: 'https://app.kortix.com/settings',
    });
  });
});
