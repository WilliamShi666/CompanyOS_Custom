#!/usr/bin/env node

import { IntlMessageFormat } from 'intl-messageformat';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { technicalValueKind } from './i18n-technical-values.mjs';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const zhPluralCategories = new Set(new Intl.PluralRules('zh').resolvedOptions().pluralCategories);

// Machine-translation sentinel leak check (mirrors audit-i18n.mjs).
const SENTINEL_PATTERN = /(?:ZXQ|XZQ|ЗКСК|КСЗК)/iu;

// Common Traditional Chinese characters whose Simplified counterparts differ in GB2312.
// Verified with `iconv -f UTF-8 -t GB2312` so zero valid Simplified characters appear here.
const TRADITIONAL_ONLY_CHARS =
  /[體個們為與這說時來動經發開關進過還對給將從無點線頁書圖單鍵盤機網統環變執啟狀態結標籤題尋篩選匯複製貼傳載預覽詳細階設訂確繼續試閱帳餘額數產雲頻觸連審請務寫讀刪編儲顯擇閉碼權組織團隊員間內條項種類該讓當裡麼雖軟檔錄徑註冊號訊錯誤認輯]/;

// Namespaces exempt from untranslated-English check: English-only legal/marketing/design-system/
// presentation/debug/auto-extracted style-attribute keys, homepage platform stacks, and language autonyms.
const EXEMPT_UNTRANSLATED_NAMESPACE_RE =
  /^(?:languages\.|hardcodedUi\.(?:appLegalPage|appHomeDesignSystemPage|appHomeEnterprisePage|appHomeTechnologyPage|appHomeCareersCareersClient|appHomePartnershipsPartnershipsClient|appHomeHomeWipPage|appHomeVariant2Page|appHome2Page|appDebugErrorPage|appGlobalError|appLayout|autoAppPresentationSlides|autoAppPublicMarketing|autoAppSystemDebugErrorPage|autoAppGlobalError|autoFeaturesMarketing|autoComponentsHome|componentsHome|componentsFileRenderersSqliteRenderer|componentsThreadToolViewsPresentationTools)|hardcodedUi\.auto.*JsxAttr(?:Class|Bg|Tint|Content)|hardcodedUi\.appHomePage\.(?:storyUseCase.*Platforms|enterpriseStageAuditRow0|enterpriseStageSelfhostHost[23])$)/;

// Exact technical/brand/acronym/placeholder UI tokens allowed to stay identical to English.
const ALLOWED_IDENTICAL_VALUES = new Set([
  // Kortix & partner brands / product names
  'Kortix',
  'My Kortix',
  'Kortix Cloud',
  'Kortix Computer',
  'Kortix Capture',
  'Kortix Capture API',
  'Kortix Vault',
  'Kortix Toolbox',
  'Kortix Agent',
  'Kortix Agentic Payments',
  'Kortix AI',
  'CompanyOS',
  'The CompanyOS',
  'The Kortix CompanyOS',
  'Particle Mark — Kortix',
  'Platinum',
  'Platinum.dev',
  'Harbor',
  'Capture',
  'Anthropic SDK',
  'OpenCode',
  'OpenCode Go',
  'OpenRouter',
  'OpenAI',
  'Claude',
  'Claude Code',
  'Claude Cowork',
  'Claude, Llama, Titan',
  'Claude — Opus, Sonnet, Haiku',
  'Claude Code, Cursor, Codex',
  'ChatGPT',
  'ChatGPT Work',
  'ChatGPT · {name}',
  'Claude · {name}',
  'Codex',
  'Gemini',
  'Gemini 2.5 Pro, Flash',
  'DeepSeek V3, R1',
  'Mistral Large, Codestral',
  'Grok',
  'Command R',
  'GitHub',
  'GitHub App',
  'Git',
  'Node',
  'Python',
  'Slack',
  'Discord',
  'Telegram',
  'Teams',
  'Microsoft Teams',
  'MS Teams',
  'Webhook',
  'Webhooks',
  'Gmail',
  'Google Sheets',
  'Google Slides',
  'Linear',
  'Notion',
  'Stripe',
  'HubSpot',
  'Salesforce, HubSpot',
  'Bedrock',
  'Postgres',
  'DynamoDB',
  'Postman',
  'Remix',
  'Astro',
  'Nuxt',
  'Next.js',
  'Okta',
  'Azure AD',
  'App Store',
  'Google Play',
  'Figma Slides',
  'Windows',
  'macOS',
  'Linux',
  'Android',
  'Web, macOS, Windows, Linux',
  'iMessage',
  'WhatsApp',
  'LinkedIn',
  // Protocols, acronyms, formats & technical parameters
  'MCP',
  'API',
  'API / SDK',
  'The API',
  'URL',
  'URLs (',
  'CLI',
  'JSON',
  'HTML',
  'Markdown',
  'CSV',
  'PDF',
  'PDFs',
  'PPTX',
  'SSO',
  'SAML',
  'SAML SSO',
  'SAML 2.0 SSO',
  'SCIM 2.0',
  'OAuth 1.0',
  'OAuth 2.0',
  'RBAC',
  'GDPR',
  'SOC 2',
  'TYPE I',
  'TYPE II',
  '2FA',
  'CVC',
  'DNS',
  'DAU / WAU / MAU',
  'CPU',
  'vCPU',
  'vCPU ·',
  'Top-p',
  'Pass@1',
  'Pass@k',
  'README',
  'App ID',
  'App Key',
  'App Secret',
  'Corp ID',
  'Secret',
  'mcpServers JSON',
  'Streamable HTTP',
  'AppKey / Client ID',
  'AppSecret / Client Secret',
  'ACS URL',
  'Reply URL (Assertion Consumer Service URL)',
  'Name ID',
  'saml_subject (Name ID)',
  'IdP claim',
  'Agentic harness',
  'CUA driver',
  'HMAC-SHA256',
  'X-Tenant-Id',
  'X-API-Key',
  'X-Kortix-Signature: sha256=<hmac>',
  'sha256=<hmac>',
  'Bearer',
  'Cookie',
  'Favicon',
  'Shell',
  'Cron',
  'Logo',
  'Beta',
  'Dockerfile',
  'PowerPoint (.pptx)',
  'PDF (.pdf)',
  'Excel (.xlsx)',
  'CSV (.csv)',
  'Word (.docx)',
  'Markdown (.md)',
  'Token',
  'Tokens',
  'OpenAPI',
  'GraphQL',
  // Experimental flag identifiers & keyboard keys
  'Channels-ChatInput',
  'Channels-Router',
  'Channels-Proactive',
  'Esc',
  'Ctrl',
  'Ctrl (⌃)',
  'Cmd',
  'Shift',
  'Tab',
  'Enter',
  '+Enter',
  'Cmd+Shift+P',
  'PRD',
  'Web',
  'IT',
  'SaaS',
  '1440p',
  'LLM',
  'Promise',
  'Toast',
  'Kbd',
  'curl',
  'sha256',
  'null',
  'slack',
  'markdown',
  'oauth2',
  'http',
  'cloudflared',
  'fill={false}',
  '(my-app)',
  '~/arcadia',
  // Placeholder samples, demo nouns, internal protocol keys & pure variable templates
  'delete',
  'launch',
  'approve',
  'logout',
  'fresh',
  'pinned',
  'reuse',
  'digest',
  'event',
  'time',
  'email',
  'givenname',
  'emailaddress',
  'surname',
  'channel-name',
  'github-actions',
  'untitled.md',
  'corp.example',
  'app.example.com',
  'example.com',
  'github.com',
  'kortix.com',
  'docs.kortix.com',
  'name@company.com',
  'ABCD-1234',
  'KEY…',
  'dingxxxxxxxxxxxxxxxx',
  'wwxxxxxxxxxxxxxxxx',
  '1000002',
  'xoxb-…',
  'xoxb-...',
  'api_key',
  'Ops Visa',
  'Ava',
  'Maya',
  'Dana',
  'Priya Raman',
  'Marko Kraemer',
  'Acme Corp',
  'Acme AGI',
  'Acme Robotics',
  'Northwind Logistics',
  'Globex Health',
  'Initech Retail',
  'Turtle Shop',
  'Foo 7B',
  'Arcadia',
  'Arcadia · Drive',
  'Splunk production',
  'Okta production',
  'LinkedIn (alice@acme)',
  'Cron {expression}',
  'PR #{number}',
  'SSO · {value0}',
  'Kortix — {value0}',
  'Kortix {mode}: {step}',
  'Kortix :',
  'HTTP {value0} ·',
  'v{value0} – v{value1}',
  '{value0} vCPU · {value1} GB · {value2} GB',
  '{owner} · {access}',
  '{space} · {scope}',
  '{path} · {who}',
  '{names} +{count}',
  '{name} {state}',
  '{count} {state}',
  '{votes}/{quorum}',
  '{status}',
  '{name}',
  '{percent}%',
  '#{n}',
  '“audience”',
  '“nameIdentifierFormat”',
  'CPU {cpu} · {memory}',
  'MCP · OpenAPI · GraphQL · HTTP',
  '1 → main',
  '10:42 AM',
  '10:43 AM',
  '100 MB',
  '50 MB',
  '10 MB',
  '1 MB',
  'PNG (1000×1000, <1\u00a0MB).',
  'LTM #',
  '% conf',
  'msgs ·',
  'PPP \'at\' HH:mm',
  'engineer,qa',
  'arcadia · main',
  'arcadia / kortix.yaml',
  'edit webhook-retry.ts',
  'API https://api.kortix.arcadia.example',
  '✓ email-url smtp (smtp://***@smtp.arcadia.example:587)',
  '✓ preview-origins p.kortix.arcadia.example',
  'Screenshot 2026-10-12 at 15.04.31.png',
  'agents/kortix.md · permission.bash →',
  'stripe.charges.create · stripe.* · *',
  'permission.bash →',
  '$BODY',
  '$SECRET',
  '(Okta),',
  '(Azure AD).',
  '@kortix',
  '@Kortix',
  '@kortixmail.com.',
  '@markokraemer',
  '# launch',
  '# billing',
  '# SEO',
  '+ /saml-metadata',
  '/kortix logout',
]);

// Keys where EN mentions `skill`/`skills` in a non-Kortix-Skill sense (human job skills or code paths).
const SKILL_PROSE_EXEMPT_KEYS = new Set([
  'goals.templates.draftJobDescription.prompt',
  'goals.templates.draftJobDescription.criterion',
  'goals.templates.sourceCandidates.prompt',
  'hardcodedUi.i18nComplete.texta442c09ab113',
  'settings.featureFlags.flags.config_volume.description',
  'hardcodedUi.appProjectsIdCustomizeSkillsPage.line591JsxAttrDescriptionPickASkillMdFromTheListTo',
  'hardcodedUi.autoAppPublicMarketingDevelopersPageJsxAttrBodyOneLinee5ce45d3',
  'hardcodedUi.i18nComplete.text38e64d6a8162',
  'hardcodedUi.i18nComplete.textedac6130dac7',
  'hardcodedUi.i18nComplete.texte87266df82c3',
  'hardcodedUi.i18nComplete.text9f5c9fa004f0',
  'hardcodedUi.i18nComplete.text9df55ba340b6',
  'hardcodedUi.i18nComplete.textda973557600d',
]);

// Keys where `项目` is legitimate even when EN mentions `workspace` (physical/software projects).
const WORKSPACE_VOCAB_EXEMPT_KEYS = new Set([
  'showcase.subtitle',
  'tools.getProjectStructure',
  'tools.buildProject',
  'hardcodedUi.appHomePage.storyMemoryDescription',
  'hardcodedUi.appHomePage.storySurfaceTeamsBody',
  'goals.templates.prepareProjectHandoff.title',
  'goals.templates.prepareProjectHandoff.description',
  'goals.templates.prepareProjectHandoff.prompt',
]);

const CREDIT_CURRENCY_FORCE_KEYS = new Set([
  'settings.rail.items.credits.description',
  'hardcodedUi.componentsSettingsUserSettingsModal.line1623JsxTextNeverRunOutAgain',
  'hardcodedUi.autoFeaturesAccountsSettingsBillingTabJsxTextNeverRunOut4fdb8c3d',
  'hardcodedUi.i18nComplete.text8ee55188dd78',
]);

const LEGAL_HUMAN_AGENT_KEYS = new Set([
  'hardcodedUi.appLegalPage.line604JsxTextYouAgreeToIndemnifyDefendAndHoldHarmless',
]);

export function flattenCatalog(obj, prefix = '', out = {}) {
  if (Array.isArray(obj)) {
    obj.forEach((value, index) => flattenCatalog(value, `${prefix}[${index}]`, out));
    return out;
  }
  if (!obj || typeof obj !== 'object') {
    out[prefix] = obj;
    return out;
  }
  for (const [key, value] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${key}` : key;
    flattenCatalog(value, next, out);
  }
  return out;
}

function templateVariables(message) {
  return [...message.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)].map((match) => match[1]).sort();
}

function analyzeIcuMessage(message, locale) {
  const ast = new IntlMessageFormat(message, locale).getAst();
  const tokens = [];
  const unreachableBranches = [];

  function walk(elements) {
    for (const element of elements) {
      if ([1, 2, 3, 4, 5, 6].includes(element.type)) {
        tokens.push(`${element.type}:${element.value}`);
      } else if (element.type === 8) {
        tokens.push(`tag:${element.value}`);
      }

      if (element.type === 6 && element.options) {
        for (const [category, option] of Object.entries(element.options)) {
          if (locale === 'zh' && !category.startsWith('=') && !zhPluralCategories.has(category)) {
            unreachableBranches.push(category);
          }
          walk(option.value);
        }
      } else if (element.options) {
        for (const option of Object.values(element.options)) walk(option.value);
      }

      if (element.children) walk(element.children);
    }
  }

  walk(ast);
  return { signature: [...new Set(tokens)].sort(), unreachableBranches };
}

function isTechnicalCodeOrIdentifier(key, value) {
  if (ALLOWED_IDENTICAL_VALUES.has(value)) return true;
  if (/^[^\s]*$/.test(value) && /^[a-z][a-zA-Z0-9]+$/.test(value) && /[A-Z]/.test(value)) {
    // camelCase identifier (e.g. keyRevoked, pleaseEnterSixDigitCode)
    return true;
  }
  const trimmed = value.trim();
  // PascalCase UI/component identifier (e.g. InlineMeta, SectionCard, FileViewer)
  if (/^[A-Z][a-zA-Z0-9]*(?:[A-Z][a-z0-9]+)+$/.test(trimmed)) return true;
  // kebab-case or snake_case identifier (e.g. supabase-storage, llm-gateway, owner_approval)
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/i.test(trimmed)) return true;
  // Env var prefix or secret placeholder (e.g. OPENAI_…, GITHUB_…, github_pat_..., Iv1.xxx)
  if (/^[A-Z]+_…$|^github_pat_|^Iv1\.x+$|^am_\.\.\.$/.test(trimmed)) return true;
  // Regex literals
  if (/^\/.*\/\$?$|^\.\*@/.test(trimmed)) return true;
  // YAML/JSON/CLI/code snippets/file paths/URLs/regexes/CSS/inline JS
  if (/^(?:\$ |curl |git |bun |docker |grep |kortix |node |pnpm |\(function\(\)\s*\{)/.test(trimmed)) return true;
  if (/^\s*(?:-\s+[a-z0-9_]+:|[a-z0-9_.-]+:\s*(?:\||\[|\{|"|\S+$|$))/i.test(value)) return true;
  if (/^\s*"[a-z0-9_.-]+":\s*/i.test(value)) return true;
  if (/^(?:\{"|\[\{"|\["|<[A-Za-z]|<span |<div |\| \* )/.test(trimmed)) return true;
  if (/^(?:[~.]\/|\/)?(?:[\w.-]+\/)+[\w.<>-]*$/.test(trimmed)) return true; // path or SKILL.md path or MIME type
  if (/^[\w.-]+\.(?:md|ts|tsx|js|jsx|yaml|yml|json|toml|diff|pdf|xlsx|pptx|png|jpg|eml|graphql)$/i.test(trimmed))
    return true;
  if (/^#[a-z0-9-]+$/i.test(trimmed)) return true;
  if (/^(?:https?:\/\/|mailto:|\/guides\/|\/features\/|\/debug\/|\/design-system|\/enterprise|\/workspace|localhost:)/.test(trimmed))
    return true;
  if (/^(?:repeat\(|calc\(|max\(|conic-gradient\(|translate\(|url\(|credential_get\()/.test(trimmed)) return true;
  if (/^\d+(?:\.\d+)?(?:px|ms)\b/.test(trimmed)) return true;
  if (/^[a-z0-9_.*+-]+(?:\s+[a-z0-9_.*+-]+)*$/i.test(trimmed) && /[._*:]/.test(trimmed) && !/\s{2,}/.test(trimmed)) {
    if (!/[A-Z][a-z]+\s+[a-z]+/.test(trimmed)) return true;
  }
  if (/^\s*"[a-z0-9_.*-]+":/i.test(value)) return true;
  if (/^[a-z]+(?:\s+[a-z]+)*$/.test(trimmed) && /^(?:id|env|sse|caddy|email|url|time|fresh|reuse|pinned|approve|saml|discord|ml|px|esc|digest|idp|iam\.|main|mail|kortix|opencode|finance|acme|frontend|planner|agent|arcadia)$/.test(trimmed))
    return true;
  if (/\bskills?\b/i.test(value) && /(?:SKILL\.md|^skills\/$|^\s*skills:)/i.test(trimmed)) return true;
  if (/^\d+px \d+px$|^(?:left|center|right) (?:top|center|bottom)$/.test(trimmed)) return true;
  if (/^(?:launch-note|whiteboard|Screenshot \d+|edit webhook-retry)/.test(trimmed)) return true;
  if (key.startsWith('hardcodedUi.i18nComplete.') && /^[a-z0-9_.-]+\.[a-z0-9_.-]+/.test(trimmed)) return true;
  if (key.startsWith('hardcodedUi.i18nComplete.') && /^(?:bg-|text-|lg:)/.test(trimmed)) return true;
  return false;
}

function isLikelyUntranslatedUi(key, enVal, zhVal) {
  if (EXEMPT_UNTRANSLATED_NAMESPACE_RE.test(key)) return false;
  if (technicalValueKind(enVal)) return false;

  const isIdentical = zhVal === enVal && /[A-Za-z]/.test(enVal);
  const hasZeroHanziEnglish =
    !/[\u4e00-\u9fff]/.test(zhVal) && /[A-Za-z]{2,}/.test(zhVal) && !/^\{[\w.-]+\}$/.test(zhVal.trim());

  if (!isIdentical && !hasZeroHanziEnglish) return false;

  // Check both English and ZH against technical allowlist
  if (isTechnicalCodeOrIdentifier(key, enVal) || isTechnicalCodeOrIdentifier(key, zhVal)) return false;

  // Pure ICU / mustache placeholder expression with no English words outside braces
  const strippedBraces = zhVal
    .replace(/\{\{\s*[\w.-]+\s*\}\}/g, '')
    .replace(/\{[\w.-]+\}/g, '')
    .trim();
  if (!/[A-Za-z]{2,}/.test(strippedBraces)) return false;

  return true;
}

/**
 * Audit `zhCatalog` against `englishCatalog` for parity, ICU/CLDR plural validity,
 * untranslated UI copy, glossary regressions, and Simplified Chinese hygiene.
 */
export function auditZhCatalog(englishCatalog, zhCatalog) {
  const english = flattenCatalog(englishCatalog);
  const zh = flattenCatalog(zhCatalog);
  const issues = [];

  const add = (key, rule, message) => {
    issues.push({
      key,
      rule,
      message,
      en: english[key],
      zh: zh[key],
    });
  };

  for (const key of Object.keys(english)) {
    if (!(key in zh)) add(key, 'missing-key', 'Key missing in zh.json');
  }
  for (const key of Object.keys(zh)) {
    if (!(key in english)) add(key, 'extra-key', 'Extra key in zh.json not present in en.json');
  }

  for (const [key, enVal] of Object.entries(english)) {
    if (!(key in zh)) continue;
    const zhVal = zh[key];
    if (typeof enVal !== typeof zhVal) {
      add(key, 'type-mismatch', `Type ${typeof enVal} != ${typeof zhVal}`);
      continue;
    }
    if (typeof enVal !== 'string') continue;

    if (/[\uE000-\uF8FF]/.test(zhVal)) add(key, 'private-use', 'Contains private-use character');
    if (SENTINEL_PATTERN.test(zhVal)) add(key, 'sentinel', 'Contains translation sentinel');
    if (zhVal.includes('\uFFFD')) add(key, 'replacement-char', 'Contains U+FFFD replacement char');
    if (/&(?:[a-z][a-z0-9]+|#\d+|#x[0-9a-f]+);/iu.test(zhVal)) {
      add(key, 'html-entity', 'Contains HTML entity instead of rendered text');
    }
    if (enVal.length > 0 && zhVal.length === 0) add(key, 'blank', 'Translation is blank');

    const techKind = technicalValueKind(enVal);
    if (techKind && zhVal !== enVal) {
      add(key, 'technical-mismatch', `Technical value (${techKind}) must match English verbatim`);
    }

    if (TRADITIONAL_ONLY_CHARS.test(zhVal)) {
      const hit = zhVal.match(TRADITIONAL_ONLY_CHARS)?.[0] ?? '';
      add(key, 'traditional-chinese', `Contains Traditional Chinese character "${hit}"`);
    }

    if (JSON.stringify(templateVariables(enVal)) !== JSON.stringify(templateVariables(zhVal))) {
      add(key, 'template-vars', 'Mustache {{...}} template variables differ');
    }

    try {
      const enIcu = analyzeIcuMessage(enVal, 'en');
      try {
        const zhIcu = analyzeIcuMessage(zhVal, 'zh');
        if (JSON.stringify(enIcu.signature) !== JSON.stringify(zhIcu.signature)) {
          add(
            key,
            'icu-signature',
            `ICU arguments or rich-text tags differ: ${JSON.stringify(enIcu.signature)} vs ${JSON.stringify(zhIcu.signature)}`,
          );
        }
        if (zhIcu.unreachableBranches.length > 0) {
          add(
            key,
            'zh-plural-branch',
            `Unreachable CLDR zh plural branch(es): ${zhIcu.unreachableBranches.join(', ')}`,
          );
        }
      } catch (error) {
        add(key, 'icu-invalid', `Invalid ICU message: ${error.message}`);
      }
    } catch {
      // Non-ICU literal braces in English source
    }

    if (isLikelyUntranslatedUi(key, enVal, zhVal)) {
      add(key, 'untranslated-ui', 'Untranslated English UI string in zh.json');
    }

    // Glossary checks
    if (/沙盒/.test(zhVal)) {
      add(key, 'glossary-sandbox', 'Forbidden legacy term "沙盒"; use "沙箱"');
    }
    if (/工件/.test(zhVal)) {
      add(key, 'glossary-artifact', 'Forbidden legacy term "工件"; use "产物"');
    }
    if (/点数/.test(zhVal)) {
      add(key, 'glossary-credits-dianshu', 'Forbidden legacy term "点数"; use "积分"');
    }
    if (
      /额度/.test(zhVal) &&
      (CREDIT_CURRENCY_FORCE_KEYS.has(key) ||
        (/\bcredits?\b/i.test(enVal) && !/\b(?:limit|quota|allowance|cap)\b/i.test(enVal)))
    ) {
      add(key, 'glossary-credits-edu', 'Use "积分" instead of "额度" for Credits');
    }
    if (/驱动器/.test(zhVal)) {
      add(key, 'glossary-drive-qudong', 'Forbidden legacy term "驱动器"; use "云盘"');
    }
    if (
      /\bDrives?\b/.test(enVal) &&
      /\bDrive\b/.test(zhVal.replace(/Google Drive/g, '')) &&
      !EXEMPT_UNTRANSLATED_NAMESPACE_RE.test(key) &&
      !key.startsWith('hardcodedUi.appHomePage.storyUseCase') &&
      !ALLOWED_IDENTICAL_VALUES.has(zhVal)
    ) {
      add(key, 'glossary-drive-ascii', 'Stray English "Drive"; use "云盘"');
    }
    if (
      /代理/.test(zhVal) &&
      /\b(?:sub)?agents?\b/i.test(enVal) &&
      !/\b(?:prox(?:y|ies|ied|ying)|brokers?|brokered|agenc(?:y|ies))\b/i.test(enVal) &&
      !LEGAL_HUMAN_AGENT_KEYS.has(key)
    ) {
      add(key, 'glossary-agent-daili', 'Legacy "代理" used for Agent; use "智能体"');
    }
    if (
      /\bskills?\b/i.test(enVal) &&
      !SKILL_PROSE_EXEMPT_KEYS.has(key) &&
      !EXEMPT_UNTRANSLATED_NAMESPACE_RE.test(key)
    ) {
      if (/技能(?! \(Skill\))/.test(zhVal)) {
        add(key, 'glossary-skill-format', 'Bare "技能" without exact "技能 (Skill)"');
      } else if (!zhVal.includes('技能 (Skill)') && !isTechnicalCodeOrIdentifier(key, enVal)) {
        add(key, 'glossary-skill-missing', 'EN refers to Skill without canonical "技能 (Skill)"');
      }
    }
    if (
      /\bworkspaces?\b/i.test(enVal) &&
      !/\bprojects?\b/i.test(enVal) &&
      !WORKSPACE_VOCAB_EXEMPT_KEYS.has(key) &&
      /项目/.test(zhVal)
    ) {
      add(key, 'glossary-workspace-project', 'Used "项目" where EN says "workspace"; use "工作区"');
    }
  }

  return {
    issues,
    stats: {
      enKeys: Object.keys(english).length,
      zhKeys: Object.keys(zh).length,
      issueCount: issues.length,
    },
  };
}

function parseFlags(argv) {
  const flags = new Map();
  for (const arg of argv) {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (match) flags.set(match[1], match[2] ?? 'true');
  }
  return flags;
}

function main(argv) {
  const flags = parseFlags(argv);
  const enFile = path.resolve(flags.get('en') ?? path.join(webRoot, 'translations', 'en.json'));
  const zhFile = path.resolve(flags.get('zh') ?? path.join(webRoot, 'translations', 'zh.json'));
  const enCatalog = JSON.parse(fs.readFileSync(enFile, 'utf8'));
  const zhCatalog = JSON.parse(fs.readFileSync(zhFile, 'utf8'));
  const { issues, stats } = auditZhCatalog(enCatalog, zhCatalog);

  if (issues.length === 0) {
    console.log(
      `zh quality audit passed: ${stats.zhKeys} leaf keys checked against ${stats.enKeys} en keys, 0 issues.`,
    );
    return 0;
  }

  console.error(`zh quality audit failed with ${issues.length} issue(s):`);
  for (const issue of issues.slice(0, 60)) {
    console.error(`- [${issue.rule}] ${issue.key}: ${issue.message}`);
    console.error(`    EN: ${JSON.stringify(issue.en)}`);
    console.error(`    ZH: ${JSON.stringify(issue.zh)}`);
  }
  if (issues.length > 60) {
    console.error(`...and ${issues.length - 60} more.`);
  }
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
