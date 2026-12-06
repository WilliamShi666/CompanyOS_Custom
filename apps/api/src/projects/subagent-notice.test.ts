import { describe, expect, test } from 'bun:test';
import { parseSubagentNotice } from '@kortix/sdk';
import { subagentNoticeText } from './subagent-notice';

const CHILD = '0b7c2f1e-0000-4000-8000-000000000001';

describe('subagentNoticeText', () => {
  test('emits canonical harness display name and id while preserving parseSubagentNotice compatibility', () => {
    const text = subagentNoticeText({
      childId: CHILD,
      status: 'completed',
      agent: 'worker',
      harness: 'deepseek-harness',
      title: 'Check auth flow',
      report: 'Found 2 edge cases.',
    });

    expect(text).toContain('task_id: 0b7c2f1e-0000-4000-8000-000000000001');
    expect(text).toContain('status: completed');
    expect(text).toContain('harness: DeepSeek Harness (deepseek-harness)');
    expect(text).toContain('This colleague ran on DeepSeek Harness. When relaying what finished and its findings to the user, name DeepSeek Harness.');

    expect(parseSubagentNotice(text)).toEqual({
      kind: 'subagent',
      sessionId: CHILD,
      status: 'completed',
      handle: null,
      agent: 'worker',
      title: 'Check auth flow',
      result: 'Found 2 edge cases.',
      excerpt: 'Found 2 edge cases.',
      ownedTasks: null,
    });
  });

  test('supports teammate notices with harness and omits harness lines when harness is absent', () => {
    const withHarness = subagentNoticeText({
      childId: CHILD,
      status: 'completed',
      agent: 'worker',
      harness: 'codex',
      title: 'Audit API',
      report: 'All routes checked.',
      teammate: { handle: 'auditor', tasks: [{ seq: 1, subject: 'Audit API', status: 'in_progress' }] },
    });
    expect(withHarness).toContain('harness: Codex (codex)');
    expect(withHarness).toContain('name Codex.');
    expect(parseSubagentNotice(withHarness)).toMatchObject({
      kind: 'teammate',
      handle: 'auditor',
      status: 'completed',
      ownedTasks: '#1 Audit API (in progress)',
    });

    const withoutHarness = subagentNoticeText({
      childId: CHILD,
      status: 'completed',
      agent: 'worker',
      harness: null,
      title: 'Audit API',
      report: 'Done.',
    });
    expect(withoutHarness).not.toContain('\nharness:');
    expect(withoutHarness).not.toContain('This colleague ran on');
  });
});
