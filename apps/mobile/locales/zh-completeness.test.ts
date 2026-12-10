import { describe, expect, test } from 'bun:test';

import { LANGUAGE_PICKER_ENABLED, SUPPORTED_LOCALES } from '@/lib/utils/locale-config';

type NestedLocale = { [key: string]: string | string[] | NestedLocale };

function flattenLocale(obj: NestedLocale, prefix = '', out: Record<string, string | string[]> = {}): Record<string, string | string[]> {
  for (const [key, value] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      flattenLocale(value, next, out);
    } else {
      out[next] = value;
    }
  }
  return out;
}

function asText(value: string | string[]): string {
  return Array.isArray(value) ? value.join('\n') : value;
}

function extractPlaceholders(value: string | string[]): string[] {
  const text = asText(value);
  const found = new Set<string>();
  for (const match of text.matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)) {
    found.add(`{{${match[1].trim()}}}`);
  }
  for (const match of text.matchAll(/(?<!\{)\{([A-Za-z_][\w]*)\}(?!\})/g)) {
    found.add(`{${match[1]}}`);
  }
  return [...found].sort();
}

const enRaw: NestedLocale = require('./en.json');
const zhRaw: NestedLocale = require('./zh.json');
const en = flattenLocale(enRaw);
const zh = flattenLocale(zhRaw);

const EQUAL_TO_EN_ALLOWLIST = new Set([
  'onboarding.kortixComputer',
  'agents.defaultAgent',
  'languages.en',
  'languages.es',
  'languages.fr',
  'languages.de',
  'languages.pt',
  'languages.it',
  'connections.customMcp.serverUrlPlaceholder',
  'workspace.git',
  'workspace.inviteFrom',
  'artifacts.type.html',
  'members.emailPlaceholder',
  'secrets.form.namePlaceholder',
]);

const NON_TRANSLATABLE_ENGLISH_TOKENS = new Set([
  'Kortix',
  'CompanyOS',
  'My',
  'Computer',
  'Harness',
  'Platinum',
  'MCP',
  'OAuth',
  'SSO',
  'API',
  'URL',
  'URI',
  'JSON',
  'YAML',
  'HTML',
  'CSS',
  'PDF',
  'PPTX',
  'DOCX',
  'XLSX',
  'CSV',
  'Word',
  'PowerPoint',
  'Excel',
  'Markdown',
  'CLI',
  'SDK',
  'SSH',
  'HTTP',
  'HTTPS',
  'OTP',
  'MFA',
  'QR',
  'ID',
  'KB',
  'MB',
  'GB',
  'ms',
  'AI',
  'ML',
  'AI/ML',
  'IT',
  'CRM',
  'Web3',
  'KPI',
  'PRD',
  'ARR',
  'ROI',
  'FAANG',
  'SaaS',
  'B2B',
  'CMO',
  'CIO',
  'Solidity',
  'LUXY',
  'PPT',
  'LTM',
  'OK',
  'DONE',
  'VERIFIED',
  'TDD',
  'autowork',
  'BACKLOG',
  'IN',
  'PROGRESS',
  'REVIEW',
  'TESTING',
  'EXPAND',
  'BRANCH',
  'ATTACK',
  'RANK',
  'COMPRESS',
  'App',
  'Store',
  'Play',
  'Git',
  'GitHub',
  'github',
  'gmail',
  'Gmail',
  'Google',
  'Drive',
  'Apple',
  'Slack',
  'Linear',
  'Notion',
  'Stripe',
  'Supabase',
  'Suna',
  'Capture',
  'Cloud',
  'Beta',
  'ChatGPT',
  'DeepSeek',
  'GLM',
  'Claude',
  'GPT',
  'Gemini',
  'Qwen',
  'Anthropic',
  'OpenAI',
  'Hermes',
  'Codex',
  'SAML',
  'SCIM',
  'RBAC',
  'VPC',
  'BYOK',
  'SLA',
  'DPA',
  'Cron',
  'cron',
  'git',
  'yaml',
  'kortix',
  'KORTIX_',
  'STRIPE_API_KEY',
  'English',
  'Deutsch',
  'Italiano',
  'Français',
  'Español',
  'Português',
  'Fran',
  'ais',
  'Espa',
  'ol',
  'Portugu',
  'Q1',
  'Q2',
  'Q3',
  'Q4',
  'A/B',
  'Skill',
  'from',
  'to',
  'days',
  'total',
  'your-mcp-server',
  'com',
  'Pro',
  'Webhook',
  'toolCall',
  'toolResult',
  'Token',
]);

describe('mobile zh completeness and glossary compliance', () => {
  test('language picker is enabled', () => {
    expect(LANGUAGE_PICKER_ENABLED).toBe(true);
  });

  for (const locale of SUPPORTED_LOCALES) {
    test(`${locale}.json matches en.json keys, non-empty values, and placeholders`, () => {
      const catalog = flattenLocale(require(`./${locale}.json`) as NestedLocale);
      const cldrNoSingular = locale === 'zh' || locale === 'ja';
      const missing = Object.keys(en).filter((key) => {
        if (key in catalog) return false;
        if (cldrNoSingular && key.endsWith('_one')) {
          const otherKey = `${key.slice(0, -4)}_other`;
          return !(otherKey in catalog);
        }
        return true;
      });
      const extra = Object.keys(catalog).filter((key) => !(key in en));

      expect(missing).toEqual([]);
      expect(extra).toEqual([]);

      const empty: string[] = [];
      const mismatches: string[] = [];
      for (const [key, value] of Object.entries(catalog)) {
        const text = asText(value);
        if (text.trim().length === 0) empty.push(key);
        if (key in en) {
          const enPh = extractPlaceholders(en[key]);
          const locPh = extractPlaceholders(value);
          if (JSON.stringify(enPh) !== JSON.stringify(locPh)) {
            mismatches.push(`${key}: expected ${JSON.stringify(enPh)}, got ${JSON.stringify(locPh)}`);
          }
        }
      }

      expect(empty).toEqual([]);
      expect(mismatches).toEqual([]);
    });
  }

  test('zh.json includes account.logOut and has zero untranslated English product keys', () => {
    expect(zh['account.logOut']).toBe('退出登录');

    const untranslated: string[] = [];
    for (const [key, enVal] of Object.entries(en)) {
      if (EQUAL_TO_EN_ALLOWLIST.has(key)) continue;
      const enText = asText(enVal);
      const zhText = asText(zh[key]);
      if (zhText === enText && /[A-Za-z]{2,}/.test(enText)) {
        untranslated.push(`${key}=${JSON.stringify(zhText)}`);
      }
    }
    expect(untranslated).toEqual([]);

    const unexpectedEnglishTokens: string[] = [];
    for (const [key, value] of Object.entries(zh)) {
      if (EQUAL_TO_EN_ALLOWLIST.has(key)) continue;
      const stripped = asText(value).replace(/\{\{\s*[\w.]+\s*\}\}/g, ' ');
      const words = stripped.match(/[A-Za-z][A-Za-z0-9_/-]*/g) ?? [];
      for (const w of words) {
        if (w.length < 2) continue;
        if (NON_TRANSLATABLE_ENGLISH_TOKENS.has(w) || NON_TRANSLATABLE_ENGLISH_TOKENS.has(w.replace(/s$/, ''))) continue;
        unexpectedEnglishTokens.push(`${key}: ${w} in ${JSON.stringify(value)}`);
      }
    }
    expect(unexpectedEnglishTokens).toEqual([]);
  });

  test('zh.json contains zero Traditional Chinese characters', () => {
    const traditionalRegex = /[體繁語設資檔網應連顯錯誤關閉創編輯刪儲確認預覽驅動開話說讀寫傳輸載頁點術機構條個們這還沒為從與無將進過對會實時]/;
    const hits: string[] = [];
    for (const [key, value] of Object.entries(zh)) {
      if (key === 'languages.ja') continue;
      const text = asText(value);
      const match = text.match(traditionalRegex);
      if (match) hits.push(`${key}: ${match[0]} in ${JSON.stringify(text)}`);
    }
    expect(hits).toEqual([]);
  });

  test('zh.json obeys locked glossary terminology', () => {
    const forbiddenHits: string[] = [];
    const skillFormatHits: string[] = [];

    for (const [key, value] of Object.entries(zh)) {
      const text = asText(value);
      if (/沙盒|工件|点数|代理|驱动器|驱動|网盘/.test(text)) {
        forbiddenHits.push(`${key}: ${JSON.stringify(text)}`);
      }
      if (/技能(?!\s*\(Skill\))/.test(text) || (/Skill/i.test(text) && !/技能 \(Skill\)/.test(text))) {
        skillFormatHits.push(`${key}: ${JSON.stringify(text)}`);
      }
    }

    expect(forbiddenHits).toEqual([]);
    expect(skillFormatHits).toEqual([]);

    const allZhText = Object.values(zh).map(asText).join('\n');
    for (const requiredTerm of ['智能体', '沙箱', '积分', '产物', '工作区', '会话', '连接器', '定时任务', '渠道']) {
      expect(allZhText).toContain(requiredTerm);
    }
  });
});
