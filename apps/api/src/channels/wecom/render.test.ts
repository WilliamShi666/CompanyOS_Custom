import { describe, expect, test } from 'bun:test';
import {
  buildWeComApprovalCard,
  buildWeComApprovalOutcomeUpdate,
  buildWeComQuestionCard,
  clipWeComText,
  parseWeComEventKey,
} from './render';

describe('clipWeComText', () => {
  test('clips safely without splitting surrogate pairs', () => {
    expect(clipWeComText('hello', 10)).toBe('hello');
    expect(clipWeComText('hello world', 6)).toBe('hello…');
    expect(clipWeComText('ab🚀cd', 4)).toBe('ab…');
    expect(clipWeComText('hello', 0)).toBe('');
    expect(clipWeComText('hello', 1)).toBe('…');
  });
});

describe('parseWeComEventKey', () => {
  test('parses ka:allow, ka:deny, kq:, and kc: keys and rejects malformed inputs', () => {
    expect(parseWeComEventKey('ka:allow:exec_101')).toEqual({
      k: 'ka',
      call_id: 'exec_101',
      decision: 'allow',
    });
    expect(parseWeComEventKey('ka:deny:exec_102')).toEqual({
      k: 'ka',
      call_id: 'exec_102',
      decision: 'deny',
    });
    expect(parseWeComEventKey('kq:q1:opt2')).toEqual({ k: 'kq', data: 'kq:q1:opt2' });
    expect(parseWeComEventKey('kc:cmd:help')).toEqual({ k: 'kc', data: 'kc:cmd:help' });

    expect(parseWeComEventKey('ka:allow:')).toBeNull();
    expect(parseWeComEventKey('ka:deny:   ')).toBeNull();
    expect(parseWeComEventKey('kq:')).toBeNull();
    expect(parseWeComEventKey('unknown_key')).toBeNull();
    expect(parseWeComEventKey(null)).toBeNull();
  });
});

describe('WeCom template_card builders', () => {
  test('buildWeComApprovalCard builds button_interaction card with Allow/Deny keys, masked creds, and approvalUrl', () => {
    const card = buildWeComApprovalCard({
      executionId: 'exec_55',
      actionPath: 'wecom.send_broadcast',
      risk: 'high',
      argsPreview: { target: '@all', secret: '[redacted]' },
      approvalContext: 'Broadcast quarterly update',
      approvalUrl: 'https://app.kortix.com/approvals/exec_55',
    });

    expect(card.card_type).toBe('button_interaction');
    expect(card.task_id).toBe('ka_exec_55');
    expect(card.source).toEqual({ desc: '风险等级：高', desc_color: 3 });
    expect(card.button_list).toEqual([
      { text: '允许', style: 1, key: 'ka:allow:exec_55' },
      { text: '拒绝', style: 3, key: 'ka:deny:exec_55' },
    ]);
    expect(card.card_action).toEqual({
      type: 1,
      url: 'https://app.kortix.com/approvals/exec_55',
    });

    const hList = card.horizontal_content_list as Array<Record<string, unknown>>;
    expect(hList).toContainEqual({ keyname: 'secret', value: '已隐藏凭据' });
    expect(hList).toContainEqual({
      keyname: '网页审核',
      value: '在 Kortix 中打开',
      type: 1,
      url: 'https://app.kortix.com/approvals/exec_55',
    });

    const enCard = buildWeComApprovalCard({
      executionId: 'exec_55',
      actionPath: 'wecom.send_broadcast',
      risk: 'high',
      argsPreview: { target: '@all', secret: '[redacted]' },
      approvalContext: 'Broadcast quarterly update',
      approvalUrl: 'https://app.kortix.com/approvals/exec_55',
      locale: 'en',
    });
    expect(enCard.source).toEqual({ desc: 'RISK: HIGH', desc_color: 3 });
    expect(enCard.button_list).toEqual([
      { text: 'Allow', style: 1, key: 'ka:allow:exec_55' },
      { text: 'Deny', style: 3, key: 'ka:deny:exec_55' },
    ]);
    const enList = enCard.horizontal_content_list as Array<Record<string, unknown>>;
    expect(enList).toContainEqual({ keyname: 'secret', value: 'hidden credential' });
    expect(enList).toContainEqual({
      keyname: 'Web Review',
      value: 'Open in Kortix',
      type: 1,
      url: 'https://app.kortix.com/approvals/exec_55',
    });

    // Non-approvable + unsafe URL: omits Allow and card_action
    const denyOnly = buildWeComApprovalCard({
      executionId: 'exec_56',
      actionPath: 'shell.exec',
      approvable: false,
      approvalUrl: 'javascript:alert(1)',
    });
    expect(denyOnly.button_list).toEqual([{ text: '拒绝', style: 3, key: 'ka:deny:exec_56' }]);
    expect(denyOnly.card_action).toBeUndefined();
  });

  test('buildWeComApprovalOutcomeUpdate builds settled button replace_name payload', () => {
    const settled = buildWeComApprovalOutcomeUpdate({
      actionPath: 'wecom.send_broadcast',
      status: 'approved',
      decidedBy: 'Alice',
      note: 'Verified',
    });
    expect(settled.button).toEqual({ replace_name: '已批准 · Alice' });
    expect(settled.status).toBe('approved');
    expect(settled.summary).toContain('已批准');
    expect(settled.summary).toContain('Alice');

    const denied = buildWeComApprovalOutcomeUpdate({ status: 'denied' });
    expect(denied.button).toEqual({ replace_name: '已拒绝' });

    const settledEn = buildWeComApprovalOutcomeUpdate({
      actionPath: 'wecom.send_broadcast',
      status: 'approved',
      decidedBy: 'Alice',
      locale: 'en',
    });
    expect(settledEn.button).toEqual({ replace_name: 'Approved · Alice' });
    expect(buildWeComApprovalOutcomeUpdate({ status: 'denied', locale: 'en' }).button).toEqual({
      replace_name: 'Denied',
    });
  });

  test('buildWeComQuestionCard wires kq: buttons and enforces WeCom 6-button limit', () => {
    const card = buildWeComQuestionCard({
      taskId: 'kq_task_1',
      title: 'Region',
      question: 'Select deployment regions',
      step: { at: 2, count: 3 },
      multiple: true,
      options: [
        { label: 'CN-East', description: 'Shanghai' },
        { label: 'CN-North', description: 'Beijing' },
      ],
      buttons: [
        { label: 'CN-East', data: 'kq:r:east', ticked: true },
        { label: 'CN-North', data: 'kq:r:north' },
        { label: 'CN-South', data: 'kq:r:south' },
        { label: 'HK', data: 'kq:r:hk' },
        { label: 'SG', data: 'kq:r:sg' },
      ],
      back: 'kq:r:back',
      done: 'kq:r:done',
    });

    expect(card.card_type).toBe('button_interaction');
    expect(card.task_id).toBe('kq_task_1');
    expect((card.main_title as Record<string, unknown>).title).toBe('第 2 题（共 3 题） · Region');

    const buttons = card.button_list as Array<{ text: string; key: string; style: number }>;
    // 2 nav buttons + 4 option slots = 6 max
    expect(buttons).toHaveLength(6);
    expect(buttons[0]).toEqual({ text: '✓ CN-East', style: 1, key: 'kq:r:east' });
    expect(buttons[4]).toEqual({ text: '上一页', style: 2, key: 'kq:r:back' });
    expect(buttons[5]).toEqual({ text: '完成', style: 1, key: 'kq:r:done' });

    const enCard = buildWeComQuestionCard({
      taskId: 'kq_task_1',
      title: 'Region',
      question: 'Select deployment regions',
      step: { at: 2, count: 3 },
      back: 'kq:r:back',
      done: 'kq:r:done',
      locale: 'en',
    });
    expect((enCard.main_title as Record<string, unknown>).title).toBe('Question 2 of 3 · Region');
    expect(enCard.button_list).toEqual([
      { text: 'Back', style: 2, key: 'kq:r:back' },
      { text: 'Done', style: 1, key: 'kq:r:done' },
    ]);
  });
});
