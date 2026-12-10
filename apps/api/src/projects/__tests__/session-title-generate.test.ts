import { describe, expect, it } from 'bun:test';

import type { ProjectSessionRow } from '../lib/serializers';
import {
  TITLE_SYSTEM_PROMPT,
  generateSessionTitleFromFirstPrompt,
  sanitizeGeneratedTitle,
  titleCompletionBody,
} from '../session-title-generate';

function makeRow(metadata: Record<string, unknown>): ProjectSessionRow {
  return {
    sessionId: 'sess-cn-1',
    projectId: 'proj-cn-1',
    accountId: 'acct-cn-1',
    metadata,
  } as unknown as ProjectSessionRow;
}

describe('session-title-generate Chinese & multilingual prompt rules', () => {
  it('explicitly instructs matching the user message language and concise Chinese length', () => {
    expect(TITLE_SYSTEM_PROMPT).toMatch(/same language as the user's message/i);
    expect(TITLE_SYSTEM_PROMPT).toMatch(/Chinese/i);
    expect(TITLE_SYSTEM_PROMPT).toMatch(/4 to 14.*Chinese characters/i);
    expect(TITLE_SYSTEM_PROMPT).toMatch(/do not translate to English/i);
    expect(TITLE_SYSTEM_PROMPT).toMatch(/3 to 6 words.*Title Case/i);
  });

  it('titleCompletionBody carries language-matching rules in both system and user turns', () => {
    const chinesePrompt = '请帮我整理本周飞书和钉钉渠道的审批报错日志并输出修复清单';
    const body = JSON.parse(titleCompletionBody('glm-5.3-flash', chinesePrompt)) as {
      messages: Array<{ role: string; content: string }>;
    };

    expect(body.messages[0]?.role).toBe('system');
    expect(body.messages[0]?.content).toBe(TITLE_SYSTEM_PROMPT);
    expect(body.messages[1]?.role).toBe('user');
    expect(body.messages[1]?.content).toContain(chinesePrompt);
    expect(body.messages[1]?.content).toMatch(/same language as the user's message/i);
    expect(body.messages[1]?.content).toMatch(/4 to 14 Chinese characters/i);
    expect(body.messages[1]?.content).toMatch(/only the title/i);
    expect(body.messages[1]?.content).toMatch(/Do NOT answer/i);
  });

  it('sanitizeGeneratedTitle preserves concise Chinese titles and strips quotes/whitespace', () => {
    expect(sanitizeGeneratedTitle('  "分析第四季度销售数据"  ')).toBe('分析第四季度销售数据');
    expect(sanitizeGeneratedTitle('`修复登录页样式问题`\n')).toBe('修复登录页样式问题');
    expect(sanitizeGeneratedTitle('```markdown\n# 报告\n```')).toBeNull();
    expect(sanitizeGeneratedTitle('New session - 2026-07-28')).toBeNull();
    expect(sanitizeGeneratedTitle('')).toBeNull();
  });

  it('generateSessionTitleFromFirstPrompt persists Chinese titles for Chinese prompts', async () => {
    const persisted: string[] = [];
    await generateSessionTitleFromFirstPrompt(
      {
        sessionId: 'sess-cn-title-1',
        projectId: 'proj-cn-1',
        accountId: 'acct-cn-1',
        userId: 'user-cn-1',
        firstPromptText: '请帮我把产品页面的英文文案全部统一成符合术语表的简体中文',
        modelHint: 'glm-5.3-flash',
      },
      {
        loadRow: async () => makeRow({ model: 'kortix/glm-5.3-flash' }),
        generate: async () => ({ content: '统一产品页简体中文文案', transient: false }),
        mintKey: async () => ({ secret: 'sk-test', keyId: 'key-test' }),
        revokeKey: async () => {},
        persist: async (_r, title) => {
          persisted.push(title);
        },
        fallbackModel: async () => null,
      },
    );

    expect(persisted).toEqual(['统一产品页简体中文文案']);
  });
});
