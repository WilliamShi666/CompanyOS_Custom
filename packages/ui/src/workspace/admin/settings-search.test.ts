import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Window } from 'happy-dom';

import { parseProjectAdminSection } from '../../customize/project-settings/project-admin-sections';

import {
  SETTINGS_SEARCH_ENTRIES,
  localizeSettingsSearchEntries,
  searchSettings,
  settingsSearchHref,
  type SettingsSearchSection,
} from './settings-search';
import { findSettingsSearchTarget } from './settings-search-landing';

const base = '/workspaces/p1/admin';
const section = (key: string, label: string): SettingsSearchSection => ({ key, label, href: `${base}/${key}` });
const ALL: SettingsSearchSection[] = [
  section('general', 'General'),
  section('api-keys', 'API keys'),
  section('models', 'Models'),
  section('connectors', 'Connectors'),
  section('triggers', 'Triggers'),
  section('members', 'Members'),
];

const labels = (query: string, sections = ALL) => searchSettings(query, sections).map((r) => r.label);

describe('searchSettings', () => {
  test('an entry inside a section is found by its own label', () => {
    expect(labels('oauth')[0]).toBe('OAuth apps');
  });

  test('a section row outranks a same-named entry inside it', () => {
    expect(labels('models').slice(0, 2)).toEqual(['Models', 'Models']);
    expect(searchSettings('models', ALL)[0]?.entry).toBeUndefined();
  });

  test('a keyword finds an entry whose label does not contain it', () => {
    expect(labels('custom gateway')).toContain('Custom');
    expect(labels('2fa')).toEqual(['Require two-factor authentication']);
  });

  test('a query that only names a section does not list every entry inside it', () => {
    const shown = searchSettings('model', ALL).map((r) => r.label);
    // Only entries whose own label or keywords say "model" (the Models tab, Routing, …).
    for (const unrelated of ['Budget', 'Logs', 'Costs', 'Providers', 'Custom', 'ChatGPT subscription usage']) {
      expect(shown).not.toContain(unrelated);
    }
  });

  test('a word may name the section while another names the entry', () => {
    expect(labels('models routing')).toEqual(['Routing']);
  });

  test('every word must match', () => {
    expect(labels('oauth routing')).toEqual([]);
  });

  test('a section the caller cannot open hides its entries', () => {
    const withoutApiKeys = ALL.filter((s) => s.key !== 'api-keys');
    expect(labels('oauth', withoutApiKeys)).toEqual([]);
  });

  test('a tab entry carries its query onto the section link', () => {
    const routing = searchSettings('routing', ALL).find((r) => r.entry?.id === 'models-routing');
    expect(routing && settingsSearchHref(routing)).toBe(`${base}/models?tab=routing`);
    const chatgpt = searchSettings('chatgpt', ALL).find((r) => r.entry?.id === 'models-chatgpt-usage');
    expect(chatgpt && settingsSearchHref(chatgpt)).toBe(`${base}/models?tab=providers&provider=openai`);
  });

  test('every entry names a real section and has a unique id', () => {
    const ids = new Set<string>();
    for (const entry of SETTINGS_SEARCH_ENTRIES) {
      expect(parseProjectAdminSection(entry.section)).toBe(entry.section);
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);
    }
  });
});

describe('localized settings search and DOM landing', () => {
  const translationsDir = join(import.meta.dir, '../../../../../apps/web/translations');
  const enCatalog = JSON.parse(readFileSync(join(translationsDir, 'en.json'), 'utf8')) as {
    settingsSearch: Record<string, { label: string; keywords: string }>;
  };
  const zhCatalog = JSON.parse(readFileSync(join(translationsDir, 'zh.json'), 'utf8')) as {
    settingsSearch: Record<string, { label: string; keywords: string }>;
  };

  function makeTranslator(locale: 'en' | 'zh') {
    const section = locale === 'zh' ? zhCatalog.settingsSearch : enCatalog.settingsSearch;
    const map = new Map<string, string>();
    for (const [entryId, fields] of Object.entries(section)) {
      map.set(`${entryId}.label`, fields.label);
      map.set(`${entryId}.keywords`, fields.keywords);
    }
    const t = (key: string) => map.get(key) ?? key;
    t.raw = (key: string) => map.get(key) ?? key;
    t.has = (key: string) => map.has(key);
    return t;
  }

  test('provides complete Simplified Chinese translations for all entries', () => {
    expect(SETTINGS_SEARCH_ENTRIES).toHaveLength(59);
    const t = makeTranslator('zh');
    const zhEntries = localizeSettingsSearchEntries(t);
    expect(zhEntries).toHaveLength(SETTINGS_SEARCH_ENTRIES.length);
    for (const entry of zhEntries) {
      expect(t.has(`${entry.id}.label`)).toBe(true);
      expect(t.has(`${entry.id}.keywords`)).toBe(true);
      expect(entry.label.length).toBeGreaterThan(0);
      expect(entry.keywords).toBeDefined();
    }
  });

  test('matches both Chinese and English queries when localized to Chinese', () => {
    const zhSections: SettingsSearchSection[] = [
      section('general', '常规'),
      section('models', '模型'),
      section('sandbox', '沙箱'),
      section('versions', '版本'),
      section('identity', '身份认证'),
    ];
    const zhEntries = localizeSettingsSearchEntries(makeTranslator('zh'));
    expect(searchSettings('双因素', zhSections, zhEntries).map((r) => r.id)).toContain(
      'security-mfa',
    );
    expect(searchSettings('2fa', zhSections, zhEntries).map((r) => r.id)).toContain(
      'security-mfa',
    );
    expect(searchSettings('网关密钥', zhSections, zhEntries).map((r) => r.id)).toContain(
      'models-gateway-keys',
    );
    expect(searchSettings('沙箱模板', zhSections, zhEntries).map((r) => r.id)).toContain(
      'sandbox-templates',
    );
    expect(searchSettings('目录同步', zhSections, zhEntries).map((r) => r.id)).toContain(
      'identity-scim',
    );
  });

  test('findSettingsSearchTarget locates target card via data-settings-search-id regardless of UI locale text', () => {
    const win = new Window();
    const doc = win.document;
    const root = doc.createElement('div');
    const hiddenRow = doc.createElement('div');
    hiddenRow.setAttribute('hidden', '');
    const hiddenCard = doc.createElement('div');
    hiddenCard.setAttribute('data-settings-search-id', 'security-mfa');
    hiddenCard.textContent = '强制双因素认证';
    hiddenRow.appendChild(hiddenCard);

    const visibleCard = doc.createElement('div');
    visibleCard.setAttribute('data-settings-search-id', 'security-mfa');
    visibleCard.textContent = '强制双因素认证';
    (visibleCard as unknown as { getClientRects: () => unknown[] }).getClientRects = () => [
      { width: 200, height: 48 },
    ];

    root.appendChild(hiddenRow);
    root.appendChild(visibleCard);

    // Search text is English ("Require two-factor authentication") or Chinese,
    // yet id lookup resolves the visible localized DOM element directly.
    const found = findSettingsSearchTarget(root as unknown as HTMLElement, {
      id: 'security-mfa',
      text: 'Require two-factor authentication',
    });
    expect(found?.matchedById).toBe(true);
    expect(found?.element).toBe(visibleCard as unknown as HTMLElement);
  });
});
