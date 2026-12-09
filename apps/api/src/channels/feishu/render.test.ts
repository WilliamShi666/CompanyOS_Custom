import { describe, expect, test } from 'bun:test';
import {
  buildFeishuApprovalCard,
  buildFeishuApprovalOutcomeCard,
  buildFeishuCommandMenuCard,
  buildFeishuQuestionCard,
  clipFeishuText,
  extractFeishuMessageText,
  parseFeishuCardActionValue,
} from './render';

describe('feishu render helpers', () => {
  test('clipFeishuText respects maxChars and never splits surrogate pairs', () => {
    expect(clipFeishuText('hello', 10)).toBe('hello');
    expect(clipFeishuText('abcdef', 5)).toBe('abcd…');
    // '😀' is 2 UTF-16 code units: 'ab😀cd' has indices 0='a', 1='b', 2..3='😀', 4='c', 5='d'.
    // maxChars=4 => slice(0, 3) ends on high surrogate -> trimmed to 'ab' + '…'.
    const clipped = clipFeishuText('ab😀cd', 4);
    expect(clipped).toBe('ab…');
    expect(/[\uD800-\uDBFF]/.test(clipped)).toBe(false);
    expect(clipFeishuText('anything', 0)).toBe('');
  });

  test('extractFeishuMessageText handles text messages, strips bot @_user_N mention, and keeps other mentions readable', () => {
    const res = extractFeishuMessageText(
      'text',
      JSON.stringify({ text: '@_user_1 please summarize for @_user_2' }),
      [
        { key: '@_user_1', id: { open_id: 'ou_bot_001' }, name: 'Kortix' },
        { key: '@_user_2', id: { open_id: 'ou_user_002' }, name: 'Alice' },
      ],
      'ou_bot_001',
    );
    expect(res).toEqual({
      text: 'please summarize for @Alice',
      mentionedBot: true,
    });

    const withoutBotMention = extractFeishuMessageText(
      'text',
      JSON.stringify({ text: 'hello @_user_2' }),
      [{ key: '@_user_2', id: { open_id: 'ou_user_002' }, name: 'Alice' }],
      'ou_bot_001',
    );
    expect(withoutBotMention).toEqual({
      text: 'hello @Alice',
      mentionedBot: false,
    });
  });

  test('extractFeishuMessageText extracts rich post messages (localized and direct) with bot @ detection', () => {
    const localized = JSON.stringify({
      zh_cn: {
        title: 'Weekly Update',
        content: [
          [
            { tag: 'at', user_id: 'ou_bot_001', user_name: 'Kortix' },
            { tag: 'text', text: ' check ' },
            { tag: 'a', text: 'Spec', href: 'https://example.com/spec' },
          ],
          [{ tag: 'text', text: 'Second paragraph' }],
        ],
      },
    });
    expect(extractFeishuMessageText('post', localized, undefined, 'ou_bot_001')).toEqual({
      text: 'Weekly Update\ncheck Spec (https://example.com/spec)\nSecond paragraph',
      mentionedBot: true,
    });

    const direct = JSON.stringify({
      title: 'Direct Post',
      content: [[{ tag: 'text', text: 'Plain body' }]],
    });
    expect(extractFeishuMessageText('post', direct, undefined, 'ou_bot_001')).toEqual({
      text: 'Direct Post\nPlain body',
      mentionedBot: false,
    });

    expect(extractFeishuMessageText('text', 'not-valid-json')).toEqual({
      text: '',
      mentionedBot: false,
    });
  });

  test('buildFeishuApprovalCard builds header, risk badge, redacted params, Allow/Deny buttons, and optional URL button', () => {
    const card = buildFeishuApprovalCard({
      executionId: 'exec_123',
      actionPath: 'feishu.bitable_delete_record',
      risk: 'destructive',
      approvalContext: 'Delete obsolete row',
      argsPreview: { app_token: 'app_1', token: '[redacted]' },
      approvalUrl: 'https://app.kortix.com/approvals/exec_123',
      approvable: true,
    });

    const header = card.header as { template: string; title: { content: string } };
    expect(header.template).toBe('red');
    expect(header.title.content).toBe('需要审批');

    const elements = card.elements as Array<Record<string, unknown>>;
    const markdownContent = elements
      .filter((e) => e.tag === 'markdown')
      .map((e) => String(e.content))
      .join('\n');
    expect(markdownContent).toContain('feishu.bitable_delete_record');
    expect(markdownContent).toContain('风险等级：破坏性');
    expect(markdownContent).toContain('_已隐藏凭据_');

    const actionBlock = elements.find((e) => e.tag === 'action') as {
      actions: Array<{ text: { content: string }; type: string; value?: unknown; url?: string }>;
    };
    expect(actionBlock.actions).toHaveLength(3);
    expect(actionBlock.actions[0]?.text.content).toBe('允许');
    expect(actionBlock.actions[0]?.type).toBe('primary');
    expect(actionBlock.actions[0]?.value).toEqual({
      k: 'ka',
      call_id: 'exec_123',
      decision: 'allow',
    });
    expect(actionBlock.actions[1]?.text.content).toBe('拒绝');
    expect(actionBlock.actions[1]?.type).toBe('danger');
    expect(actionBlock.actions[1]?.value).toEqual({
      k: 'ka',
      call_id: 'exec_123',
      decision: 'deny',
    });
    expect(actionBlock.actions[2]?.text.content).toBe('在 Kortix 中打开');
    expect(actionBlock.actions[2]?.url).toBe('https://app.kortix.com/approvals/exec_123');

    const enCard = buildFeishuApprovalCard({
      executionId: 'exec_123',
      actionPath: 'feishu.bitable_delete_record',
      risk: 'destructive',
      approvalContext: 'Delete obsolete row',
      argsPreview: { app_token: 'app_1', token: '[redacted]' },
      approvalUrl: 'https://app.kortix.com/approvals/exec_123',
      approvable: true,
      locale: 'en',
    });
    const enHeader = enCard.header as { title: { content: string } };
    expect(enHeader.title.content).toBe('Approval Required');
    const enElements = enCard.elements as Array<Record<string, unknown>>;
    const enMarkdown = enElements
      .filter((e) => e.tag === 'markdown')
      .map((e) => String(e.content))
      .join('\n');
    expect(enMarkdown).toContain('RISK: DESTRUCTIVE');
    expect(enMarkdown).toContain('_hidden credential_');
    const enActions = enElements.find((e) => e.tag === 'action') as {
      actions: Array<{ text: { content: string }; value?: unknown }>;
    };
    expect(enActions.actions.map((a) => a.text.content)).toEqual([
      'Allow',
      'Deny',
      'Open in Kortix',
    ]);
  });

  test('buildFeishuApprovalCard omits Allow button when approvable is false', () => {
    const card = buildFeishuApprovalCard({
      executionId: 'exec_456',
      actionPath: 'feishu.im_send_message',
      approvable: false,
    });
    const elements = card.elements as Array<Record<string, unknown>>;
    const actionBlock = elements.find((e) => e.tag === 'action') as {
      actions: Array<{ text: { content: string } }>;
    };
    expect(actionBlock.actions.map((a) => a.text.content)).toEqual(['拒绝']);

    const enCard = buildFeishuApprovalCard({
      executionId: 'exec_456',
      actionPath: 'feishu.im_send_message',
      approvable: false,
      locale: 'en',
    });
    const enActionBlock = (enCard.elements as Array<Record<string, unknown>>).find(
      (e) => e.tag === 'action',
    ) as { actions: Array<{ text: { content: string } }> };
    expect(enActionBlock.actions.map((a) => a.text.content)).toEqual(['Deny']);
  });

  test('buildFeishuApprovalOutcomeCard handles all statuses and removes all interactive buttons', () => {
    const statuses = ['approved', 'running', 'succeeded', 'failed', 'denied', 'expired'] as const;
    for (const status of statuses) {
      const card = buildFeishuApprovalOutcomeCard({
        actionPath: 'feishu.docx_create_document',
        status,
        decidedBy: 'Alice',
        note: status === 'denied' ? 'Wrong folder' : undefined,
      });
      const elements = card.elements as Array<Record<string, unknown>>;
      expect(elements.some((e) => e.tag === 'action')).toBe(false);
      const md = elements
        .filter((e) => e.tag === 'markdown')
        .map((e) => String(e.content))
        .join('\n');
      expect(md).toContain('feishu.docx_create_document');
      expect(md).toContain('Alice');
    }
  });

  test('buildFeishuQuestionCard and buildFeishuCommandMenuCard carry structured kq:/kc: payloads', () => {
    const qCard = buildFeishuQuestionCard({
      title: 'Deploy target',
      question: 'Which environment?',
      step: { at: 1, count: 2 },
      multiple: true,
      options: [
        { label: 'Dev', description: 'Development cluster' },
        { label: 'Staging', description: 'Pre-production' },
      ],
      buttons: [
        { label: 'Dev', data: 'kq:11111111-1111-4111-8111-111111111111:0', ticked: true },
        { label: 'Staging', data: 'kq:11111111-1111-4111-8111-111111111111:1' },
      ],
      more: 'kq:11111111-1111-4111-8111-111111111111:p1',
      done: 'kq:11111111-1111-4111-8111-111111111111:d',
      footer: 'Tap options then Done.',
    });

    const qElements = qCard.elements as Array<Record<string, unknown>>;
    const actionBlocks = qElements.filter((e) => e.tag === 'action') as Array<{
      actions: Array<{ text: { content: string }; value: unknown }>;
    }>;
    expect(actionBlocks).toHaveLength(2);
    expect(actionBlocks[0]!.actions[0]!.text.content).toBe('✓ Dev');
    expect(parseFeishuCardActionValue(actionBlocks[0]!.actions[0]!.value)).toEqual({
      k: 'kq',
      data: 'kq:11111111-1111-4111-8111-111111111111:0',
    });
    expect(parseFeishuCardActionValue(actionBlocks[1]!.actions[1]!.value)).toEqual({
      k: 'kq',
      data: 'kq:11111111-1111-4111-8111-111111111111:d',
    });

    const cmdCard = buildFeishuCommandMenuCard({
      title: 'Model',
      body: 'Choose a model for this chat.',
      buttons: [
        { label: 'Default', data: 'kc:model:=d', current: true },
        { label: 'Fast', data: 'kc:model:=abc12345678' },
      ],
      more: 'kc:model:p1',
      url: 'https://app.kortix.com/projects/p1',
    });
    const cmdElements = cmdCard.elements as Array<Record<string, unknown>>;
    const cmdActions = cmdElements.filter((e) => e.tag === 'action') as Array<{
      actions: Array<{ text: { content: string }; value?: unknown; url?: string }>;
    }>;
    expect(cmdActions).toHaveLength(2);
    expect(parseFeishuCardActionValue(cmdActions[0]!.actions[0]!.value)).toEqual({
      k: 'kc',
      data: 'kc:model:=d',
    });
    expect(cmdActions[1]!.actions[1]!.url).toBe('https://app.kortix.com/projects/p1');

    // Invalid payloads parse to null
    expect(parseFeishuCardActionValue({ k: 'ka', call_id: 'c1', decision: 'invalid' })).toBeNull();
    expect(parseFeishuCardActionValue({ k: 'kq', data: 'not-kq' })).toBeNull();
    expect(parseFeishuCardActionValue('bad-json')).toBeNull();
  });
});
