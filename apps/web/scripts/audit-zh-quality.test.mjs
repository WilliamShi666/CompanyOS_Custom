import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { auditZhCatalog } from './audit-zh-quality.mjs';

test('real apps/web/translations/en.json and zh.json pass the zh quality audit with 0 issues', () => {
  const en = JSON.parse(readFileSync(new URL('../translations/en.json', import.meta.url), 'utf8'));
  const zh = JSON.parse(readFileSync(new URL('../translations/zh.json', import.meta.url), 'utf8'));
  const result = auditZhCatalog(en, zh);
  assert.deepEqual(result.issues, []);
  assert.equal(result.stats.zhKeys, result.stats.enKeys);
});

test('catches broken ICU plurals and unreachable CLDR zh branches', () => {
  const en = {
    multiAgent: {
      board: { splitPeekCount: 'Split Peek · {count, plural, one {# Pane} other {# Panes}}' },
      dag: { taskCount: '{count, plural, one {# task} other {# tasks}}' },
    },
  };
  const zhBroken = {
    multiAgent: {
      board: { splitPeekCount: '分屏预览 · {count} 个窗格' },
      dag: { taskCount: '{count, plural, one {# 个任务} other {# 个任务}}' },
    },
  };
  const result = auditZhCatalog(en, zhBroken);
  const rules = result.issues.map((i) => i.rule).sort();
  assert.deepEqual(rules, ['icu-signature', 'zh-plural-branch']);
});

test('catches short (<4 word) and placeholder-bearing untranslated English UI strings', () => {
  const en = {
    agentEditor: {
      page: { selected: '{count} selected' },
      tabs: { summaryAll: { tools: 'every tool' } },
    },
    agentCapabilities: { skillsSearch: 'Search skills' },
    spaces: { view: { tabEdit: { noArtifacts: 'No artifacts yet' } } },
    pooledSecrets: { selectedMembersCount: '{count, plural, one {# member} other {# members}}' },
  };
  const zhBroken = {
    agentEditor: {
      page: { selected: '{count} selected' },
      tabs: { summaryAll: { tools: 'every tool' } },
    },
    agentCapabilities: { skillsSearch: 'Search skills' },
    spaces: { view: { tabEdit: { noArtifacts: 'No artifacts yet' } } },
    pooledSecrets: { selectedMembersCount: '{count, plural, other {# members}}' },
  };
  const result = auditZhCatalog(en, zhBroken);
  assert.equal(
    result.issues.filter((i) => i.rule === 'untranslated-ui').length,
    5,
  );
});

test('allows explicit brand, acronym, and technical tokens without false positives', () => {
  const en = {
    settings: { rail: { items: { mcp: { label: 'MCP' } } } },
    sidebar: { metaCoordinator: 'My Kortix' },
    multiAgent: { strip: { stateCount: '{count} {state}' } },
    hardcodedUi: { i18nComplete: { skillPath: 'skills/agent-browser/SKILL.md' } },
  };
  const zh = structuredClone(en);
  const result = auditZhCatalog(en, zh);
  assert.deepEqual(result.issues, []);
});

test('enforces glossary convergence and allows legitimate proxy/human-skill exceptions', () => {
  const en = {
    badSandbox: 'Sandbox ready',
    badArtifact: 'No artifacts',
    badCreditsDianshu: '400 credits',
    badCreditsEdu: 'Out of credits',
    badDrive: 'Open Drive',
    badAgent: 'Run agent',
    badSkill: 'New skill',
    badWorkspace: 'Switch workspace',
    badTrad: 'Save changes',
    goodProxy: 'Custom proxy',
    goodQuota: 'Credit limit reached',
    goals: { templates: { draftJobDescription: { prompt: 'Must-haves: [skills]' } } },
  };
  const zh = {
    badSandbox: '沙盒已就绪',
    badArtifact: '没有工件',
    badCreditsDianshu: '400 点数',
    badCreditsEdu: '额度不足',
    badDrive: '打开驱动器',
    badAgent: '运行代理',
    badSkill: '新建技能',
    badWorkspace: '切换项目',
    badTrad: '儲存變更',
    goodProxy: '自定义代理',
    goodQuota: '已达到信用额度上限',
    goals: { templates: { draftJobDescription: { prompt: '必备条件：[技能]' } } },
  };
  const result = auditZhCatalog(en, zh);
  const byKey = Object.fromEntries(result.issues.map((i) => [i.key, i.rule]));
  assert.equal(byKey.badSandbox, 'glossary-sandbox');
  assert.equal(byKey.badArtifact, 'glossary-artifact');
  assert.equal(byKey.badCreditsDianshu, 'glossary-credits-dianshu');
  assert.equal(byKey.badCreditsEdu, 'glossary-credits-edu');
  assert.equal(byKey.badDrive, 'glossary-drive-qudong');
  assert.equal(byKey.badAgent, 'glossary-agent-daili');
  assert.equal(byKey.badSkill, 'glossary-skill-format');
  assert.equal(byKey.badWorkspace, 'glossary-workspace-project');
  assert.equal(byKey.badTrad, 'traditional-chinese');
  assert.equal(byKey.goodProxy, undefined);
  assert.equal(byKey.goodQuota, undefined);
  assert.equal(byKey['goals.templates.draftJobDescription.prompt'], undefined);
});

test('catches missing/extra keys and ICU tag mismatches', () => {
  const en = { a: 'Read <link>docs</link>', b: 'Only EN' };
  const zh = { a: '阅读文档', c: '多余键' };
  const result = auditZhCatalog(en, zh);
  const rules = new Set(result.issues.map((i) => i.rule));
  assert.ok(rules.has('missing-key'));
  assert.ok(rules.has('extra-key'));
  assert.ok(rules.has('icu-signature'));
});
