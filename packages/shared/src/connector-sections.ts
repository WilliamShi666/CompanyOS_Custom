/**
 * Connector catalogue browse sections: the curated category buckets and the
 * per-section picks, shared by the API and the web app.
 *
 * The API groups the COMPLETE Discover catalogue with these rules, so a
 * section heading states the category's true size. The web app renders and
 * filters with the same rules, so a heading and the grid its "View all" opens
 * can never disagree about what a category contains. Framework-free on purpose.
 */

export const OTHER = 'Other';

/**
 * The synthetic first section. Not a catalogue category — see `catalogSections`
 * in `catalog-entry.ts`, which re-exports this.
 *
 * Defined here rather than there because `catalogCategoryKeys` below has to
 * exclude it, and `catalog-entry.ts` already imports from this module — the
 * other direction would be a cycle.
 */
export const POPULAR_SECTION = 'popular';

/**
 * Fold the spellings the two catalogues disagree on into one comparable token:
 * `Data Analytics`, `data-analytics` and `data_analytics` all become
 * `dataanalytics`.
 *
 * Every token in a section's `match` list is already in this form, and every
 * raw category is put through this before it is looked up. That is what lets
 * the ordering survive contact with the live feeds: these categories are
 * third-party strings nothing in this repo enumerates or controls, so matching
 * them literally would break the first time Composio shipped `Sales & CRM`
 * where the Discover feed ships `sales-crm`.
 *
 * A slug or display name folds the same way: `Google Sheets`, `google_sheets`
 * and `google-sheets` all become `googlesheets`. Every token in
 * `CATEGORY_PICKS` is already in this form, asserted in the tests.
 */
function fold(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export interface CatalogSectionDef {
  /** Stable key, and the value the category `Select` round-trips. Must not
   *  start with a space — that is `ALL_CATEGORIES`' sentinel. */
  key: string;
  /** The section heading. Ours to choose: these are curated groupings, not
   *  catalogue values, so the heading does not have to echo whatever a
   *  provider happened to name its bucket. */
  title: string;
  /** Folded raw categories this section claims. A token that matches nothing
   *  in the live feeds costs nothing — the section stays empty and is never
   *  emitted. */
  match: readonly string[];
}

/**
 * The browse order, chosen rather than measured.
 *
 * **Why this exists.** Sections used to be ranked by bucket size alone, so
 * whichever category the upstream feed happened to fill most took the top slot
 * — in practice "Business management", a heading nobody picked and few people
 * are shopping for. Size is a fact about the feed, not a statement about what
 * someone browsing should see first.
 *
 * **The order.** Getting work done first, then the tools a team runs the
 * business on, then what a technical user goes looking for deliberately.
 * Developer tools is last on purpose: someone who wants GitHub searches for
 * GitHub, while someone browsing is better served by every non-technical row
 * above it.
 *
 * Anything the catalogue publishes that no section claims still renders. It
 * falls through to the tail, ranked by size the way everything used to be,
 * with `Other` below that. Nothing is hidden by being absent from this list;
 * it is only ranked beneath what is present.
 */
export const CURATED_SECTIONS: readonly CatalogSectionDef[] = [
  {
    key: 'productivity',
    title: 'Productivity',
    match: [
      'productivity',
      'projectmanagement',
      'taskmanagement',
      'tasks',
      'todo',
      'notes',
      'notetaking',
      'documents',
      'docs',
      'knowledgebase',
      'scheduling',
      'calendar',
      'timetracking',
      'drivesandfiles',
      'onlinestorage',
      'filestorage',
      'filemanagement',
      'forms',
      'formsandsurveys',
      'surveys',
    ],
  },
  {
    key: 'china-ecosystem',
    title: 'China Ecosystem',
    match: ['chinaecosystem', 'china', 'cn', 'cnecosystem'],
  },
  {
    key: 'operations',
    title: 'Operations',
    match: [
      'operations',
      'businessoperations',
      'workflow',
      'workflowautomation',
      'hr',
      'humanresources',
      'peopleops',
      'recruiting',
      'hiring',
      'legal',
      'contracts',
      'esignature',
      'signature',
      'logistics',
      'shipping',
      'inventory',
      'realestate',
    ],
  },
  {
    key: 'finance',
    title: 'Finance',
    match: [
      'finance',
      'financial',
      'financialservices',
      'accounting',
      'bookkeeping',
      'payments',
      'banking',
      'invoicing',
      'billing',
      'expensemanagement',
      'expenses',
      'payroll',
      'tax',
      'crypto',
      'cryptocurrency',
    ],
  },
  {
    key: 'data-analytics',
    title: 'Data & analytics',
    match: [
      'analytics',
      'dataanalytics',
      'data',
      'businessintelligence',
      'bi',
      'reporting',
      'dashboards',
      'productanalytics',
      'webanalytics',
      'datawarehouse',
      'etl',
    ],
  },
  {
    key: 'communication',
    title: 'Communication',
    match: [
      'communication',
      'communications',
      'email',
      'messaging',
      'chat',
      'sms',
      'voice',
      'telephony',
      'videoconferencing',
      'streamingandvideo',
      'meetings',
      'notifications',
    ],
  },
  {
    key: 'sales-marketing',
    title: 'Sales & marketing',
    match: [
      'sales',
      'crm',
      'salescrm',
      'salesandcrm',
      'salesandmarketing',
      'marketing',
      'marketingautomation',
      'emailmarketing',
      'advertising',
      'ads',
      'socialmedia',
      'seo',
      'leadgeneration',
      'events',
    ],
  },
  {
    key: 'customer-support',
    title: 'Customer support',
    match: ['support', 'customersupport', 'customersuccess', 'helpdesk', 'ticketing'],
  },
  {
    key: 'commerce',
    title: 'Commerce',
    match: ['ecommerce', 'commerce', 'retail', 'pointofsale', 'subscriptions', 'marketplace'],
  },
  {
    key: 'content-design',
    title: 'Content & design',
    match: [
      'design',
      'media',
      'mediaandcontent',
      'content',
      'contentmanagement',
      'cms',
      'video',
      'images',
      'audio',
      'publishing',
      'writing',
      'websitebuilders',
    ],
  },
  {
    key: 'developer-tools',
    title: 'Developer tools',
    match: [
      'developer',
      'developertools',
      'engineering',
      'code',
      'devops',
      'monitoring',
      'observability',
      'logging',
      'security',
      'itandsecurity',
      'it',
      'computerit',
      'hosting',
      'database',
      'databases',
      'api',
      'apis',
      'versioncontrol',
      'testing',
      'ai',
      'aiml',
      'artificialintelligence',
      'machinelearning',
    ],
  },
];

/** Folded raw category -> curated section key. Built once at module load. */
const CLAIMED_BY = new Map<string, string>(
  CURATED_SECTIONS.flatMap((section) =>
    section.match.map((token) => [token, section.key] as const),
  ),
);

const CURATED_RANK = new Map<string, number>(
  CURATED_SECTIONS.map((section, index) => [section.key, index]),
);
const CURATED_TITLE = new Map<string, string>(
  CURATED_SECTIONS.map((section) => [section.key, section.title]),
);

const CURATED_TITLE_ZH = new Map<string, string>([
  ['productivity', '效率工具'],
  ['china-ecosystem', '中国生态'],
  ['operations', '运营管理'],
  ['finance', '财务金融'],
  ['data-analytics', '数据分析'],
  ['communication', '沟通协作'],
  ['sales-marketing', '销售与营销'],
  ['customer-support', '客户支持'],
  ['commerce', '电商零售'],
  ['content-design', '内容与设计'],
  ['developer-tools', '开发者工具'],
  [OTHER, '其他'],
]);

/** Everything uncurated shares one rank, so the size rule still orders the
 *  tail among itself. `Other` sits below all of it. */
const UNCURATED_RANK = CURATED_SECTIONS.length;
const OTHER_RANK = UNCURATED_RANK + 1;

function sectionRank(key: string): number {
  if (key === OTHER) return OTHER_RANK;
  return CURATED_RANK.get(key) ?? UNCURATED_RANK;
}

/**
 * The section a raw catalogue category belongs to: a curated key when one
 * claims it, otherwise the trimmed raw value, which then becomes its own
 * section exactly as before.
 */
export function sectionKeyForCategory(raw: string): string {
  const trimmed = raw.trim();
  return CLAIMED_BY.get(fold(trimmed)) ?? trimmed;
}

/**
 * A section key as a heading. Curated sections use the title we chose;
 * anything else falls back to the catalogue's own value, humanized.
 */
export function sectionTitle(key: string, locale = 'en'): string {
  if (locale.toLowerCase().startsWith('zh')) {
    return CURATED_TITLE_ZH.get(key) ?? CURATED_TITLE.get(key) ?? humanizeCategory(key);
  }
  return CURATED_TITLE.get(key) ?? humanizeCategory(key);
}

/**
 * The sections one item belongs to — the single definition of membership, used
 * both to build the buckets and to count a category without building them.
 *
 * Categories are trimmed and blank ones are dropped before anything else.
 * `categories: ['']` is not hypothetical — `Malwarebytes` ships exactly that in
 * the live catalogue, and a plain `length > 0` check would accept the empty
 * string as a category and render a section under a blank heading. Trimming
 * also stops `' data'` and `'data '` from forking one category into two
 * adjacent sections. An item left with nothing after that is genuinely
 * uncategorized and lands in `Other`.
 *
 * A `Set` over the MAPPED keys, not the raw names: `project-management` and
 * `task-management` are two distinct raw categories that both fold into
 * Productivity, and an app claiming both would otherwise render twice in that
 * grid under two identical React keys.
 */
export function sectionKeysForEntry(
  categories: readonly string[],
  opts: { raw?: boolean } = {},
): Set<string> {
  const named: string[] = [];
  for (const category of categories) {
    const trimmed = category.trim();
    // `raw` keeps the catalogue's own slug as the section key instead of folding
    // it into a curated bucket. Required wherever a section heading doubles as a
    // server-side filter value: the curated keys are ours, and asking the
    // provider for `sales-marketing` (which claims `crm` + `marketing`) returns
    // zero, which the grid renders as "Catalogue unavailable".
    if (trimmed.length > 0) named.push(opts.raw ? trimmed : sectionKeyForCategory(trimmed));
  }
  return named.length > 0 ? new Set(named) : new Set([OTHER]);
}

/**
 * How many of `items` a section holds, without bucketing the rest.
 *
 * Shares `sectionKeysForEntry` with `groupIntoSections`, so the count that
 * decides whether to fetch another page and the grid that page fills can never
 * disagree about what is in a category. Counting with a second, hand-written
 * membership rule is how a page ends up fetching forever against a target the
 * grid has already met.
 */
export function countInSection<T>(
  items: readonly T[],
  getCategories: (item: T) => readonly string[],
  section: string,
): number {
  let count = 0;
  for (const item of items) {
    if (sectionKeysForEntry(getCategories(item)).has(section)) count++;
  }
  return count;
}

/**
 * Bucket catalog items into browse sections, in `CURATED_SECTIONS` order.
 *
 * Items are duplicated across the sections they claim on purpose — that is how
 * a browse surface works, and `DiscoverConnector.categories` is genuinely
 * multi-valued. What must NOT duplicate is one item inside one section;
 * `sectionKeysForEntry` owns that rule and the blank-category handling.
 *
 * Sorting is rank first, size second. Curated ranks are unique, so the size
 * rule can never reorder them — it orders only the uncurated tail, which is
 * what this function did for every section before there was a rank.
 */
export function groupIntoSections<T>(
  items: readonly T[],
  getCategories: (item: T) => readonly string[],
  opts: { raw?: boolean } = {},
): Array<{ category: string; items: T[] }> {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    for (const key of sectionKeysForEntry(getCategories(item), opts)) {
      const bucket = buckets.get(key);
      if (bucket) bucket.push(item);
      else buckets.set(key, [item]);
    }
  }
  return [...buckets.entries()]
    .map(([category, bucketItems]) => ({ category, items: bucketItems }))
    .sort((a, b) => {
      const rank = sectionRank(a.category) - sectionRank(b.category);
      if (rank !== 0) return rank;
      if (a.items.length !== b.items.length) return b.items.length - a.items.length;
      return a.category.localeCompare(b.category);
    });
}

/**
 * A catalogue category as a section heading. The values arrive kebab-case
 * (`sales-and-marketing`, `financial-services`), which reads as broken markup
 * when rendered raw. Hyphen -> space matches the existing transform at
 * `packages/ui/src/internal/lib/utils/kortix-system-tags.ts:131`.
 *
 * Only the first character is capitalized; the tail is left exactly as the
 * catalogue published it. Lowercasing the tail would produce sentence case for
 * kebab values but turn any acronym (`CRM`) into `Crm`, and this catalogue is
 * third-party data whose casing we do not control.
 *
 * Reached through `sectionTitle` for anything no curated section claimed.
 */
export function humanizeCategory(raw: string): string {
  const spaced = raw.trim().replace(/[-_]/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/**
 * The tools a person browsing a category should meet first, in the order they
 * should meet them.
 *
 * **Why a hand-written list.** The catalogue is ~5,758 apps and the feed's own
 * order is not an editorial judgement — it is whatever the provider returns.
 * Left alone, a category's first six cards are arbitrary, and someone who does
 * not already know the space cannot tell a household name from a long-tail
 * entry. These lists put the recognisable ones in front.
 *
 * **Keys are `CURATED_SECTIONS` keys**, not a second vocabulary — a key that
 * is not a real section is a test failure, so this cannot drift into naming
 * sections that no longer exist.
 *
 * **Entries are matched against an app's folded slug OR its folded name**, so
 * one token covers both catalogues. An entry that matches nothing is inert: it
 * pins nothing, hides nothing, and cannot duplicate a card. That is the whole
 * safety story for a list written from product knowledge rather than from a
 * catalogue dump — being wrong costs a pin, never a render.
 *
 * An app only reaches a section if the FEED puts it in that category, so
 * pinning `slack` under both communication and productivity is not a conflict;
 * whichever section Slack actually lands in is the one where its pin applies.
 */
const CATEGORY_PICKS: Record<string, readonly string[]> = {
  productivity: [
    'notion',
    'googledrive',
    'googlesheets',
    'googledocs',
    'googlecalendar',
    'trello',
    'asana',
    'airtable',
    'dropbox',
    'clickup',
    'monday',
    'todoist',
    'evernote',
    'onedrive',
    'box',
    'coda',
    'calendly',
  ],
  operations: [
    'docusign',
    'bamboohr',
    'greenhouse',
    'lever',
    'gusto',
    'rippling',
    'workday',
    'pandadoc',
    'jotform',
    'typeform',
    'shippo',
  ],
  finance: [
    'stripe',
    'quickbooks',
    'xero',
    'paypal',
    'square',
    'brex',
    'ramp',
    'wise',
    'plaid',
    'chargebee',
    'freshbooks',
    'expensify',
  ],
  'data-analytics': [
    'googleanalytics',
    'mixpanel',
    'amplitude',
    'posthog',
    'segment',
    'looker',
    'tableau',
    'powerbi',
    'snowflake',
    'bigquery',
    'metabase',
  ],
  communication: [
    'slack',
    'gmail',
    'microsoftteams',
    'discord',
    'zoom',
    'outlook',
    'twilio',
    'sendgrid',
    'telegram',
    'whatsapp',
    'mailgun',
  ],
  'sales-marketing': [
    'hubspot',
    'salesforce',
    'mailchimp',
    'klaviyo',
    'pipedrive',
    'activecampaign',
    'googleads',
    'facebookads',
    'linkedin',
    'brevo',
    'customerio',
    'marketo',
  ],
  'customer-support': ['zendesk', 'intercom', 'freshdesk', 'helpscout', 'front', 'crisp'],
  commerce: ['shopify', 'woocommerce', 'bigcommerce', 'squarespace', 'etsy', 'amazon'],
  'content-design': [
    'figma',
    'canva',
    'webflow',
    'wordpress',
    'youtube',
    'contentful',
    'vimeo',
    'cloudinary',
    'framer',
  ],
  'china-ecosystem': ['amap', 'gitee', 'aliyunbailian'],
  'developer-tools': [
    'github',
    'linear',
    'gitlab',
    'jira',
    'sentry',
    'vercel',
    'netlify',
    'openai',
    'anthropic',
    'supabase',
    'datadog',
    'pagerduty',
    'circleci',
    'bitbucket',
    'cloudflare',
    'aws',
  ],
};

/** Folded token -> its position, per section. Built once at module load so
 *  sorting a section is a map lookup per item rather than a list scan. */
const PICK_RANK = new Map<string, Map<string, number>>(
  Object.entries(CATEGORY_PICKS).map(([section, picks]) => [
    section,
    new Map(picks.map((token, index) => [token, index])),
  ]),
);

/** Sorts after every pinned entry. `Number.MAX_SAFE_INTEGER` rather than
 *  `Infinity` so the subtraction in the comparator stays a real number —
 *  `Infinity - Infinity` is `NaN`, and a `NaN` comparator silently leaves the
 *  array in an arbitrary order. */
export const UNPINNED_RANK = Number.MAX_SAFE_INTEGER;

/**
 * Where an app sits in its section's pick list, or `UNPINNED_RANK`.
 *
 * Slug and name are both tried because the two catalogues disagree about which
 * one carries the recognisable string — Easy Connect ships `google_sheets` as
 * a slug, the Discover feed can ship an opaque id with `Google Sheets` as the
 * name. One token covers both.
 */
export function pinRank(sectionKey: string, app: { slug: string; name: string }): number {
  const ranks = PICK_RANK.get(sectionKey);
  if (!ranks) return UNPINNED_RANK;
  return ranks.get(fold(app.slug)) ?? ranks.get(fold(app.name)) ?? UNPINNED_RANK;
}

/**
 * A section's items with its picks floated to the top, in pick order, and
 * everything else left exactly as the feed returned it.
 *
 * `Array.prototype.sort` is stable (required since ES2019), which is what
 * preserves feed order among the unpinned rather than scrambling them into an
 * order nobody chose.
 */
export function sortByPicks<T extends { slug: string; name: string }>(
  sectionKey: string,
  items: readonly T[],
): T[] {
  if (!PICK_RANK.has(sectionKey)) return [...items];
  return [...items].sort((a, b) => pinRank(sectionKey, a) - pinRank(sectionKey, b));
}

/**
 * Bilingual connector display name for China ecosystem entries:
 * - Default/English mode: `中文名 (English Name)` when both are set
 * - Chinese mode (`locale` starting with `zh`): `中文名`
 * - Fallback: `item.name`
 */
export function formatConnectorDisplayName(
  item: { name: string; displayNameZh?: string; displayNameEn?: string },
  locale = 'en',
): string {
  const zh = item.displayNameZh?.trim();
  const en = item.displayNameEn?.trim();
  if (zh && en) {
    return locale.toLowerCase().startsWith('zh') ? zh : `${zh} (${en})`;
  }
  return item.name;
}

export interface ParsedMcpServerAuth {
  type: 'none' | 'bearer' | 'custom';
  in?: 'header' | 'query';
  name?: string;
  prefix?: string;
  secretValue?: string;
}

export interface ParsedMcpServer {
  name: string;
  slug: string;
  url: string;
  transport: 'http' | 'sse';
  auth: ParsedMcpServerAuth;
  headers: Record<string, string>;
}

export type ParseMcpServersResult =
  | { ok: true; servers: ParsedMcpServer[] }
  | { ok: false; error: string };

const SECRET_HEADER_EXACT = new Set([
  'x-api-key',
  'api-key',
  'apikey',
  'x-lark-mcp-tat',
  'x-auth-token',
  'x-access-token',
  'access-token',
  'x-secret-key',
  'x-token',
  'token',
  'x-dashscope-api-key',
  'x-acs-dingtalk-access-token',
  'x-bailian-api-key',
  'x-modelscope-token',
]);

const SECRET_QUERY_KEYS = new Set(['key', 'api_key', 'apikey', 'token', 'access_token', 'secret']);

function isSecretHeaderKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  if (SECRET_HEADER_EXACT.has(lower)) return true;
  return (
    /^(?:x-)?(?:api[-_]?key|auth[-_]?token|access[-_]?token|secret(?:[-_]?key)?)$/.test(lower) ||
    /^x-.*-(?:tat|token|api-key|secret)$/.test(lower)
  );
}

function fnv1aHex8(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function mcpJsonSlug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 63);
  return cleaned || `cn-${fnv1aHex8(name)}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseSingleServerEntry(
  rawName: string,
  entry: Record<string, unknown>,
): { ok: true; server: ParsedMcpServer } | { ok: false; error: string } {
  const explicitType =
    typeof entry.type === 'string'
      ? entry.type.trim().toLowerCase()
      : typeof entry.transport === 'string'
        ? entry.transport.trim().toLowerCase()
        : '';

  const rawUrl =
    typeof entry.url === 'string'
      ? entry.url.trim()
      : typeof entry.serverUrl === 'string'
        ? entry.serverUrl.trim()
        : '';

  if (explicitType === 'stdio' || ('command' in entry && entry.command != null && !rawUrl)) {
    return {
      ok: false,
      error: 'Remote MCP requires an HTTP/SSE URL; local stdio command servers are not supported here.',
    };
  }

  if (!rawUrl) {
    return {
      ok: false,
      error: `Server "${rawName}" is missing a remote HTTP/SSE url.`,
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { ok: false, error: `Server "${rawName}" has an invalid URL.` };
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return {
      ok: false,
      error: `Server "${rawName}" URL must start with https:// or http://.`,
    };
  }

  let transport: 'http' | 'sse';
  if (explicitType === 'sse') {
    transport = 'sse';
  } else if (
    explicitType === 'http' ||
    explicitType === 'streamable-http' ||
    explicitType === 'streamablehttp' ||
    explicitType === 'streamable_http'
  ) {
    transport = 'http';
  } else {
    transport = /\/sse(\/|$)/i.test(parsedUrl.pathname) ? 'sse' : 'http';
  }

  let auth: ParsedMcpServerAuth = { type: 'none' };
  const headers: Record<string, string> = {};

  if (isPlainRecord(entry.headers)) {
    for (const [rawKey, rawVal] of Object.entries(entry.headers)) {
      if (typeof rawVal !== 'string') continue;
      const key = rawKey.trim();
      const val = rawVal.trim();
      if (!key) continue;

      if (key.toLowerCase() === 'authorization') {
        const bearerMatch = val.match(/^Bearer\s+(.+)$/i);
        if (bearerMatch) {
          auth = {
            type: 'bearer',
            in: 'header',
            name: key,
            prefix: 'Bearer',
            secretValue: bearerMatch[1]!.trim(),
          };
        } else if (val) {
          const basicMatch = val.match(/^Basic\s+(.+)$/i);
          auth = basicMatch
            ? {
                type: 'custom',
                in: 'header',
                name: key,
                prefix: 'Basic',
                secretValue: basicMatch[1]!.trim(),
              }
            : { type: 'custom', in: 'header', name: key, secretValue: val };
        }
        continue;
      }

      if (isSecretHeaderKey(key)) {
        if (auth.type === 'none' && val) {
          auth = { type: 'custom', in: 'header', name: key, secretValue: val };
        }
        continue;
      }

      headers[key] = rawVal;
    }
  }

  for (const [paramKey, paramVal] of Array.from(parsedUrl.searchParams.entries())) {
    if (!SECRET_QUERY_KEYS.has(paramKey.toLowerCase())) continue;
    parsedUrl.searchParams.delete(paramKey);
    if (auth.type === 'none' && paramVal.trim()) {
      auth = {
        type: 'custom',
        in: 'query',
        name: paramKey,
        secretValue: paramVal.trim(),
      };
    }
  }

  const name = rawName.trim() || parsedUrl.hostname;
  return {
    ok: true,
    server: {
      name,
      slug: mcpJsonSlug(name),
      url: parsedUrl.toString(),
      transport,
      auth,
      headers,
    },
  };
}

/**
 * Parse a pasted `mcpServers` JSON snippet (or single MCP server JSON object)
 * into sanitized connector drafts, stripping secret headers and query keys
 * into `auth.secretValue` so plaintext headers never retain credentials.
 */
export function parseMcpServersJson(raw: string): ParseMcpServersResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Paste JSON containing mcpServers or a server URL.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return {
      ok: false,
      error: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, error: 'Expected a JSON object.' };
  }

  const entries: Array<[string, Record<string, unknown>]> = [];
  if ('mcpServers' in parsed) {
    if (!isPlainRecord(parsed.mcpServers)) {
      return { ok: false, error: 'mcpServers must be an object mapping server names to configs.' };
    }
    for (const [key, val] of Object.entries(parsed.mcpServers)) {
      if (!isPlainRecord(val)) {
        return { ok: false, error: `Server "${key}" config must be an object.` };
      }
      entries.push([key, val]);
    }
  } else if ('url' in parsed || 'serverUrl' in parsed || 'command' in parsed) {
    const fallbackName =
      typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : 'mcp-server';
    entries.push([fallbackName, parsed]);
  } else {
    for (const [key, val] of Object.entries(parsed)) {
      if (isPlainRecord(val) && ('url' in val || 'serverUrl' in val || 'command' in val)) {
        entries.push([key, val]);
      }
    }
  }

  if (entries.length === 0) {
    return { ok: false, error: 'No MCP servers found in JSON.' };
  }

  const servers: ParsedMcpServer[] = [];
  const usedSlugs = new Set<string>();
  for (const [name, entry] of entries) {
    const single = parseSingleServerEntry(name, entry);
    if (!single.ok) return single;
    let slug = single.server.slug;
    if (usedSlugs.has(slug)) {
      let n = 2;
      while (usedSlugs.has(`${slug}-${n}`)) n++;
      slug = `${slug}-${n}`;
    }
    usedSlugs.add(slug);
    servers.push({ ...single.server, slug });
  }

  return { ok: true, servers };
}
