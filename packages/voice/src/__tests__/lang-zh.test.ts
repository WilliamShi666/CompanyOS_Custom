import { expect, test } from 'bun:test';
import { DISCLOSURES, disclose, greeted } from '../lang';

test('DISCLOSURES.zh is defined in natural Simplified Chinese with {name} placeholder', () => {
  expect(typeof DISCLOSURES.zh).toBe('string');
  expect(DISCLOSURES.zh).toContain('{name}');
  expect(/[\u4e00-\u9fff]/.test(DISCLOSURES.zh!)).toBe(true);
  expect(DISCLOSURES.zh).toContain('AI');
});

test('disclose("zh") and regional zh tags resolve immediately without LLM fallback', () => {
  expect(disclose('zh')).toBe(DISCLOSURES.zh);
  expect(disclose('zh-CN')).toBe(DISCLOSURES.zh);
  expect(disclose('zh_Hans')).toBe(DISCLOSURES.zh);
});

test('greeted replaces the closing Chinese question while keeping the AI disclosure', () => {
  const filled = DISCLOSURES.zh!.replace('{name}', 'Ava');
  const out = greeted(filled, '感谢致电 Acme，请问有什么可以帮您？');
  expect(out).toContain('Ava');
  expect(out).toContain('AI');
  expect(out).toContain('感谢致电 Acme，请问有什么可以帮您？');
  expect(out).not.toContain('有什么可以帮你？');
});
