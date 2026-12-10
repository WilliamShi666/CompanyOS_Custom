import { describe, expect, test } from 'bun:test';
import {
  buildDingTalkApprovalCard,
  buildDingTalkApprovalOutcomeCard,
  buildDingTalkQuestionCard,
  parseDingTalkCardActionValue,
} from '../dingtalk/render';
import { dingtalkQuestionFooter } from '../dingtalk/session';
import {
  buildFeishuApprovalCard,
  buildFeishuApprovalOutcomeCard,
  buildFeishuQuestionCard,
  parseFeishuCardActionValue,
} from '../feishu/render';
import { feishuQuestionFooter } from '../feishu/session';
import {
  buildWeComApprovalCard,
  buildWeComApprovalOutcomeUpdate,
  buildWeComQuestionCard,
  parseWeComEventKey,
} from '../wecom/render';
import { wecomQuestionFooter } from '../wecom/session';

describe('CN IM localization — Feishu', () => {
  test('buildFeishuApprovalCard defaults to Simplified Chinese and preserves allow/deny payloads', () => {
    const card = buildFeishuApprovalCard({
      executionId: 'exec_zh_1',
      actionPath: 'feishu.bitable_delete_record',
      risk: 'destructive',
      approvalContext: '删除过期记录',
      argsPreview: { app_token: 'app_1', token: '[redacted]' },
      approvalUrl: 'https://app.kortix.com/approvals/exec_zh_1',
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
    expect(markdownContent).toContain('**操作**');
    expect(markdownContent).toContain('**级别**');
    expect(markdownContent).toContain('风险等级：破坏性');
    expect(markdownContent).toContain('**智能体说明**');
    expect(markdownContent).toContain('**参数**');
    expect(markdownContent).toContain('_已隐藏凭据_');

    const actionBlock = elements.find((e) => e.tag === 'action') as {
      actions: Array<{ text: { content: string }; type: string; value?: unknown; url?: string }>;
    };
    expect(actionBlock.actions).toHaveLength(3);
    expect(actionBlock.actions[0]?.text.content).toBe('允许');
    expect(parseFeishuCardActionValue(actionBlock.actions[0]?.value)).toEqual({
      k: 'ka',
      call_id: 'exec_zh_1',
      decision: 'allow',
    });
    expect(actionBlock.actions[1]?.text.content).toBe('拒绝');
    expect(parseFeishuCardActionValue(actionBlock.actions[1]?.value)).toEqual({
      k: 'ka',
      call_id: 'exec_zh_1',
      decision: 'deny',
    });
    expect(actionBlock.actions[2]?.text.content).toBe('在 Kortix 中打开');
    expect(actionBlock.actions[2]?.url).toBe('https://app.kortix.com/approvals/exec_zh_1');

    const note = elements.find((e) => e.tag === 'note') as {
      elements: Array<{ content: string }>;
    };
    expect(note.elements[0]?.content).toBe('您的决定仅对本次调用生效。');
  });

  test('buildFeishuApprovalCard supports locale: en cleanly', () => {
    const card = buildFeishuApprovalCard({
      executionId: 'exec_en_1',
      actionPath: 'feishu.bitable_delete_record',
      risk: 'destructive',
      argsPreview: { token: '[redacted]' },
      approvalUrl: 'https://app.kortix.com/approvals/exec_en_1',
      locale: 'en',
    });

    const header = card.header as { title: { content: string } };
    expect(header.title.content).toBe('Approval Required');

    const elements = card.elements as Array<Record<string, unknown>>;
    const actionBlock = elements.find((e) => e.tag === 'action') as {
      actions: Array<{ text: { content: string }; value?: unknown }>;
    };
    expect(actionBlock.actions.map((a) => a.text.content)).toEqual([
      'Allow',
      'Deny',
      'Open in Kortix',
    ]);
    expect(parseFeishuCardActionValue(actionBlock.actions[0]?.value)).toEqual({
      k: 'ka',
      call_id: 'exec_en_1',
      decision: 'allow',
    });
  });

  test('buildFeishuApprovalOutcomeCard renders Chinese statuses by default and English when requested', () => {
    const expectedZh: Record<string, { title: string; label: string }> = {
      approved: { title: '已批准', label: '已批准' },
      running: { title: '已批准 · 运行中', label: '运行中…' },
      succeeded: { title: '已批准 · 执行成功', label: '执行成功。' },
      failed: { title: '已批准 · 执行失败', label: '执行失败。' },
      denied: { title: '已拒绝', label: '已拒绝' },
      expired: { title: '已过期', label: '审批已过期，未作出决定。' },
    };

    for (const [status, expected] of Object.entries(expectedZh)) {
      const card = buildFeishuApprovalOutcomeCard({
        actionPath: 'feishu.send_message',
        status: status as Parameters<typeof buildFeishuApprovalOutcomeCard>[0]['status'],
        decidedBy: '张三',
      });
      const header = card.header as { title: { content: string } };
      expect(header.title.content).toBe(expected.title);
      const elements = card.elements as Array<Record<string, unknown>>;
      const md = String(elements[0]?.content);
      expect(md).toContain(expected.label);
      expect(md).toContain('**决定人**：张三');
    }

    const enFailed = buildFeishuApprovalOutcomeCard({
      actionPath: 'feishu.send_message',
      status: 'failed',
      locale: 'en',
    });
    expect((enFailed.header as { title: { content: string } }).title.content).toBe(
      'Approved · Failed',
    );
    expect(String((enFailed.elements as Array<Record<string, unknown>>)[0]?.content)).toContain(
      'Execution failed.',
    );
  });

  test('buildFeishuQuestionCard and feishuQuestionFooter default to Chinese and support en', () => {
    const qCard = buildFeishuQuestionCard({
      title: '部署环境',
      question: '请选择目标环境',
      step: { at: 1, count: 2 },
      multiple: true,
      buttons: [{ label: '生产环境', data: 'kq:q1:0', ticked: true }],
      back: 'kq:q1:b',
      more: 'kq:q1:p1',
      done: 'kq:q1:d',
      footer: feishuQuestionFooter({ kind: 'ask', buttons: true, numbered: false }),
    });

    expect((qCard.header as { title: { content: string } }).title.content).toBe(
      '第 1 题（共 2 题） · 部署环境',
    );
    const elements = qCard.elements as Array<Record<string, unknown>>;
    expect(String(elements[0]?.content)).toContain('可多选');
    const navBlock = elements.filter((e) => e.tag === 'action')[1] as {
      actions: Array<{ text: { content: string }; value: unknown }>;
    };
    expect(navBlock.actions.map((a) => a.text.content)).toEqual([
      '‹ 上一页',
      '更多 ›',
      '完成 ›',
    ]);
    expect(parseFeishuCardActionValue(navBlock.actions[2]?.value)).toEqual({
      k: 'kq',
      data: 'kq:q1:d',
    });

    const note = elements.find((e) => e.tag === 'note') as {
      elements: Array<{ content: string }>;
    };
    expect(note.elements[0]?.content).toBe('请选择一个选项，或直接在此对话中回复您的答案。');

    expect(feishuQuestionFooter({ kind: 'ask', buttons: true, numbered: false }, 'en')).toBe(
      'Tap an option, or reply in this chat with your own answer.',
    );
    expect(feishuQuestionFooter({ kind: 'already_answered' })).toBe('此问题已回答。');
    expect(feishuQuestionFooter({ kind: 'none_ticked' })).toBe('请先至少选择一个选项。');
    expect(feishuQuestionFooter({ kind: 'answered', label: '生产环境' })).toBe('已回答：生产环境');
    expect(feishuQuestionFooter({ kind: 'answered_in_chat' })).toBe('已在对话中回答。');
    expect(feishuQuestionFooter({ kind: 'new_conversation' })).toBe('已开始新对话。');
    expect(feishuQuestionFooter({ kind: 'earlier' })).toBe(
      '此问题来自更早的对话，请直接发送消息回复您的答案。',
    );
  });
});

describe('CN IM localization — DingTalk', () => {
  test('buildDingTalkApprovalCard defaults to Chinese, keeps ka: IDs/params, and supports en', () => {
    const zhCard = buildDingTalkApprovalCard({
      executionId: 'exec_dt_1',
      actionPath: 'github.delete_repo',
      risk: 'destructive',
      argsPreview: { token: '[redacted]' },
      approvalUrl: 'https://app.kortix.com/approvals/exec_dt_1',
    });

    expect((zhCard.header as { title: { text: string } }).title.text).toBe('需要审批');
    const contents = zhCard.contents as Array<Record<string, unknown>>;
    const mdText = contents
      .filter((c) => c.type === 'markdown')
      .map((c) => String(c.text))
      .join('\n');
    expect(mdText).toContain('风险等级：破坏性');
    expect(mdText).toContain('_已隐藏凭据_');

    const actionBlock = contents.find((c) => c.type === 'action');
    const actions = (actionBlock?.actions as Array<{ id?: string; label: { text: string }; params?: unknown }>) ?? [];
    expect(actions.map((a) => a.label.text)).toEqual(['允许', '拒绝', '在 Kortix 中打开']);
    expect(actions[0]?.id).toBe('ka:allow:exec_dt_1');
    expect(parseDingTalkCardActionValue(actions[0]?.params)).toEqual({
      k: 'ka',
      call_id: 'exec_dt_1',
      decision: 'allow',
    });
    expect(actions[1]?.id).toBe('ka:deny:exec_dt_1');
    expect(parseDingTalkCardActionValue(actions[1]?.params)).toEqual({
      k: 'ka',
      call_id: 'exec_dt_1',
      decision: 'deny',
    });

    const enCard = buildDingTalkApprovalCard({
      executionId: 'exec_dt_1',
      actionPath: 'github.delete_repo',
      locale: 'en',
    });
    expect((enCard.header as { title: { text: string } }).title.text).toBe('Approval Required');
    const enActions = ((enCard.contents as Array<Record<string, unknown>>).find((c) => c.type === 'action')
      ?.actions as Array<{ label: { text: string } }>) ?? [];
    expect(enActions.map((a) => a.label.text)).toEqual(['Allow', 'Deny']);
  });

  test('buildDingTalkApprovalOutcomeCard and dingtalkQuestionFooter default to Chinese and support en', () => {
    const running = buildDingTalkApprovalOutcomeCard({
      actionPath: 'slack.post_message',
      status: 'running',
      decidedBy: '李四',
    });
    expect((running.header as { title: { text: string } }).title.text).toBe('已批准 · 运行中');
    expect(String((running.contents as Array<Record<string, unknown>>)[0]?.text)).toContain('运行中…');

    const failed = buildDingTalkApprovalOutcomeCard({
      actionPath: 'slack.post_message',
      status: 'failed',
    });
    expect(String((failed.contents as Array<Record<string, unknown>>)[0]?.text)).toContain('执行失败。');

    const qCard = buildDingTalkQuestionCard({
      title: '区域',
      question: '选择区域',
      step: { at: 1, count: 2 },
      back: 'kq:1:b',
      more: 'kq:1:m',
      done: 'kq:1:d',
    });
    expect((qCard.header as { title: { text: string } }).title.text).toBe('第 1 题（共 2 题） · 区域');
    const navActions = ((qCard.contents as Array<Record<string, unknown>>).find((c) => c.type === 'action')
      ?.actions as Array<{ label: { text: string } }>) ?? [];
    expect(navActions.map((a) => a.label.text)).toEqual(['‹ 上一页', '更多 ›', '完成 ›']);

    expect(dingtalkQuestionFooter({ kind: 'ask', buttons: true, numbered: false })).toBe(
      '请选择一个选项，或直接在此对话中回复您的答案。',
    );
    expect(dingtalkQuestionFooter({ kind: 'ask', buttons: true, numbered: false }, 'en')).toBe(
      'Tap an option, or reply in this chat with your own answer.',
    );
  });
});

describe('CN IM localization — WeCom', () => {
  test('buildWeComApprovalCard defaults to Chinese, keeps ka: keys, and supports en', () => {
    const zhCard = buildWeComApprovalCard({
      executionId: 'exec_wc_1',
      actionPath: 'wecom.send_broadcast',
      risk: 'high',
      argsPreview: { secret: '[redacted]' },
      approvalUrl: 'https://app.kortix.com/approvals/exec_wc_1',
    });

    expect((zhCard.main_title as { title: string }).title).toBe('需要审批');
    expect(zhCard.source).toEqual({ desc: '风险等级：高', desc_color: 3 });
    expect(zhCard.button_list).toEqual([
      { text: '允许', style: 1, key: 'ka:allow:exec_wc_1' },
      { text: '拒绝', style: 3, key: 'ka:deny:exec_wc_1' },
    ]);
    expect(parseWeComEventKey('ka:allow:exec_wc_1')).toEqual({
      k: 'ka',
      call_id: 'exec_wc_1',
      decision: 'allow',
    });

    const hList = zhCard.horizontal_content_list as Array<Record<string, unknown>>;
    expect(hList).toContainEqual({ keyname: 'secret', value: '已隐藏凭据' });
    expect(hList).toContainEqual({
      keyname: '网页审核',
      value: '在 Kortix 中打开',
      type: 1,
      url: 'https://app.kortix.com/approvals/exec_wc_1',
    });

    const enCard = buildWeComApprovalCard({
      executionId: 'exec_wc_1',
      actionPath: 'wecom.send_broadcast',
      risk: 'high',
      locale: 'en',
    });
    expect((enCard.main_title as { title: string }).title).toBe('Approval Required');
    expect(enCard.source).toEqual({ desc: 'RISK: HIGH', desc_color: 3 });
    expect(enCard.button_list).toEqual([
      { text: 'Allow', style: 1, key: 'ka:allow:exec_wc_1' },
      { text: 'Deny', style: 3, key: 'ka:deny:exec_wc_1' },
    ]);
  });

  test('buildWeComApprovalOutcomeUpdate, buildWeComQuestionCard, and wecomQuestionFooter default to Chinese and support en', () => {
    const approved = buildWeComApprovalOutcomeUpdate({
      status: 'approved',
      decidedBy: '王五',
    });
    expect(approved.button).toEqual({ replace_name: '已批准 · 王五' });

    const denied = buildWeComApprovalOutcomeUpdate({ status: 'denied' });
    expect(denied.button).toEqual({ replace_name: '已拒绝' });

    const enDenied = buildWeComApprovalOutcomeUpdate({ status: 'denied', locale: 'en' });
    expect(enDenied.button).toEqual({ replace_name: 'Denied' });

    const qCard = buildWeComQuestionCard({
      taskId: 'kq_wc_1',
      title: '地域',
      question: '选择部署地域',
      step: { at: 2, count: 3 },
      multiple: true,
      buttons: [{ label: '华东', data: 'kq:r:east', ticked: true }],
      back: 'kq:r:back',
      done: 'kq:r:done',
    });
    expect((qCard.main_title as { title: string }).title).toBe('第 2 题（共 3 题） · 地域');
    expect(qCard.sub_title_text).toContain('（可多选）');
    const buttons = qCard.button_list as Array<{ text: string; key: string }>;
    expect(buttons.map((b) => b.text)).toEqual(['✓ 华东', '上一页', '完成']);
    expect(parseWeComEventKey(buttons[2]?.key)).toEqual({ k: 'kq', data: 'kq:r:done' });

    expect(wecomQuestionFooter({ kind: 'ask', buttons: true, numbered: false })).toBe(
      '请选择一个选项，或直接在此对话中回复您的答案。',
    );
    expect(wecomQuestionFooter({ kind: 'ask', buttons: true, numbered: false }, 'en')).toBe(
      'Tap an option, or reply in this chat with your own answer.',
    );
  });
});
