/**
 * Install from the catalogue on the server: the connector draft for one way
 * to connect an app. The CLI (`kortix connectors catalog install`) and the
 * agent's `add_connector` both use it, so they pick the same way the app page
 * recommends. The draft is a connector PROFILE: the project's entry in
 * `kortix.yaml`, where its accounts, who may use them and its tool rules live.
 */
import { createHash } from 'node:crypto';
import { canonicalCatalogId, type ConnectorCatalogDetail, type ConnectorSurfaceVariant } from './connector-catalog';

export class CatalogInstallError extends Error {}

const BLOCKED_EXACT_HOSTS = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
]);

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa'];

function isBlockedIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p))) return false;
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return true;
  const [a, b] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIpv6(rawHost: string): boolean {
  if (!rawHost.startsWith('[') || !rawHost.endsWith(']')) return false;
  const ip = rawHost.slice(1, -1).toLowerCase();
  if (ip === '::' || ip === '::1') return true;
  // Loopback / unspecified in expanded form
  if (/^(0+:)+0*[01]$/.test(ip)) return true;
  // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
  if (/^(fc|fd|fe[89ab]|ff)[0-9a-f]{0,2}:/.test(ip)) return true;
  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or canonical WHATWG ::ffff:7f00:1)
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice('::ffff:'.length);
    if (tail.includes('.')) return isBlockedIpv4(tail);
    const hexParts = tail.split(':');
    if (hexParts.length === 2 && hexParts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
      const hi = parseInt(hexParts[0]!, 16);
      const lo = parseInt(hexParts[1]!, 16);
      return isBlockedIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
    }
    return true;
  }
  return false;
}

function isBlockedPrivateHostname(hostname: string): boolean {
  if (!hostname) return true;
  if (BLOCKED_EXACT_HOSTS.has(hostname)) return true;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) return true;
  if (isBlockedIpv4(hostname)) return true;
  if (isBlockedIpv6(hostname)) return true;
  return false;
}

export function cnHostnameMatchesAllowedHosts(
  hostname: string,
  allowedHosts: readonly string[],
): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '');
  if (!normalized) return false;
  return allowedHosts.some((raw) => {
    const allowed = raw.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
    return Boolean(allowed) && (normalized === allowed || normalized.endsWith(`.${allowed}`));
  });
}

/**
 * Validate a user-supplied instance MCP URL for `cnSetup.mode === 'instance_url'`.
 * Enforces HTTPS-only, rejects embedded credentials and loopback/private/link-local hosts,
 * and enforces exact-or-subdomain matching against `allowedHosts` when provided.
 */
export function validateCnInstanceUrl(
  rawUrl: string,
  allowedHosts?: readonly string[],
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'Instance MCP URL is required.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Enter a valid https:// MCP URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Instance MCP URL must use https://.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Instance MCP URL must not contain embedded credentials.' };
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (isBlockedPrivateHostname(hostname)) {
    return {
      ok: false,
      error: `Instance MCP URL host "${hostname}" is not allowed (private or local addresses are blocked).`,
    };
  }
  const normalizedAllowed = (allowedHosts ?? [])
    .map((h) => h.trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
    .filter(Boolean);
  if (normalizedAllowed.length > 0 && !cnHostnameMatchesAllowedHosts(hostname, normalizedAllowed)) {
    return {
      ok: false,
      error: `Instance MCP URL host "${hostname}" is not in the allowed hosts (${normalizedAllowed.join(', ')}).`,
    };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * The catalogue lists the way but not its server URL. The catalogue is an
 * index, not a list of what may be connected: the caller passes the URL, or a
 * person adds it on the page `setup_url` opens.
 */
export class CatalogInstallNeedsUrl extends CatalogInstallError {
  constructor(
    readonly way: ConnectorSurfaceVariant,
    readonly appName: string,
  ) {
    super(
      `The catalogue lists ${way.name} without its server URL. Pass the URL (kortix connectors catalog install <id> --url <url>)` +
        `${way.docs ? `; ${way.docs} says where to find it` : ''}.`,
    );
  }
}

/** How each Kortix integration is set up outside the web. Telegram has no CLI command yet. */
const KORTIX_SETUP_COMMAND: Record<string, string> = {
  slack: 'kortix channels connect',
  teams: 'kortix channels connect --platform teams',
  email: 'kortix channels email connect',
  computer: 'npx --yes @kortix/agent-tunnel@latest connect',
};

function cleanAsciiSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 63);
}

/** A connector slug from a name: lower case, letters, digits, `-` and `_`.
 *  When `name` contains only non-ASCII characters (e.g. pure CJK), falls back
 *  to `fallback` or a deterministic `cn-<sha256_8>` slug. */
export function catalogSlug(name: string, fallback?: string): string {
  const primary = cleanAsciiSlug(name);
  if (primary) return primary;
  if (fallback) {
    const fb = cleanAsciiSlug(fallback);
    if (fb) return fb;
  }
  if (/[\p{L}\p{N}]/u.test(name)) {
    const hash = createHash('sha256').update(name).digest('hex').slice(0, 8);
    return `cn-${hash}`;
  }
  return '';
}

/** An MCP way the catalogue lists without its server URL. */
const urlLessMcp = (variant: ConnectorSurfaceVariant) => variant.kind === 'mcp' && !variant.connector;

/** The way to install: `way` by id, else the recommended one. */
function catalogWay(detail: ConnectorCatalogDetail, requestedWay?: string, url?: string): ConnectorSurfaceVariant {
  const way = requestedWay ? canonicalCatalogId(requestedWay) : undefined;
  const installable = detail.variants.filter((variant) => variant.connector || variant.kind === 'composio');
  const recommended = detail.variants.find((variant) => variant.recommended);
  // A recommended Kortix integration is the answer, not a reason to install the next way.
  const picked = way
    ? detail.variants.find((variant) => variant.id === way)
    : recommended?.kind === 'kortix'
      ? recommended
      : ((url ? detail.variants.find(urlLessMcp) : undefined) ??
        installable.find((variant) => variant.recommended) ??
        installable[0] ??
        detail.variants.find(urlLessMcp));
  if (!picked) {
    throw new CatalogInstallError(
      way
        ? `"${way}" is not a way to connect ${detail.item.name}`
        : `The catalogue lists no way to connect ${detail.item.name}. Add its server by URL: kortix connectors add <slug> --provider mcp --url <url>`,
    );
  }
  if (urlLessMcp(picked)) {
    if (!url) throw new CatalogInstallNeedsUrl(picked, detail.item.name);
    return { ...picked, url, connector: { provider: 'mcp', url, transport: picked.transports.includes('sse') && !picked.transports.includes('streamable-http') ? 'sse' : 'http' } };
  }
  if (picked.kind === 'kortix') {
    const command = KORTIX_SETUP_COMMAND[picked.kortix?.app ?? ''];
    throw new CatalogInstallError(
      `${picked.name} is built into Kortix: set it up on its page${command ? ` or with \`${command}\`` : ''}, not installed as a connector`,
    );
  }
  if (!picked.connector && picked.kind !== 'composio') {
    throw new CatalogInstallError(`${picked.name} (${picked.kind}) cannot be installed by Kortix; see ${picked.docs ?? picked.url ?? 'its docs'}`);
  }
  return picked;
}

/** The `POST /connectors` body for one way, named `name` (default: the app's name). */
export function catalogInstallDraft(
  detail: ConnectorCatalogDetail,
  input: {
    way?: string;
    name?: string;
    slug?: string;
    url?: string;
    instanceUrl?: string;
    transport?: 'http' | 'sse';
  } = {},
): { draft: Record<string, unknown>; way: ConnectorSurfaceVariant } {
  const cnSetup = detail.item.cnSetup;
  const isInstanceUrlMode = cnSetup?.mode === 'instance_url';
  const rawInstanceUrl = input.instanceUrl?.trim() || input.url?.trim() || undefined;
  let way = catalogWay(detail, input.way, isInstanceUrlMode ? undefined : input.url?.trim() || undefined);
  const name = input.name?.trim() || detail.item.name;
  if (!input.slug?.trim() && !/[\p{L}\p{N}]/u.test(name)) {
    throw new CatalogInstallError('the connector needs a name with a letter or a digit');
  }
  const slug = input.slug?.trim() || catalogSlug(name, detail.item.slug || detail.item.domain);
  if (!slug) throw new CatalogInstallError('the connector needs a name with a letter or a digit');
  if (way.kind === 'composio') {
    return {
      way,
      draft: { slug, name, provider: 'composio', app: way.composio?.slug ?? detail.item.slug, account: 'default', create_only: true },
    };
  }
  let t = way.connector!;
  if (isInstanceUrlMode && t.provider === 'mcp') {
    if (!rawInstanceUrl) {
      throw new CatalogInstallError(
        `${detail.item.name} requires your instance MCP URL before installing` +
          `${cnSetup.docsUrl ? ` (see ${cnSetup.docsUrl})` : ''}.`,
      );
    }
    const checked = validateCnInstanceUrl(rawInstanceUrl, cnSetup.allowedHosts);
    if (!checked.ok) {
      throw new CatalogInstallError(checked.error);
    }
    const transport = input.transport ?? cnSetup.defaultTransport ?? t.transport ?? 'http';
    t = { ...t, url: checked.url, transport };
    way = { ...way, url: checked.url, transports: [transport], connector: t };
  }
  return {
    way,
    draft: {
      slug,
      name,
      provider: t.provider,
      ...(t.url ? { url: t.url } : {}),
      ...(t.transport ? { transport: t.transport } : {}),
      ...(t.endpoint ? { endpoint: t.endpoint } : {}),
      ...(t.spec ? { spec: t.spec } : {}),
      ...(t.headers && Object.keys(t.headers).length > 0 ? { headers: t.headers } : {}),
      ...(t.auth ? { auth: { type: t.auth.type, in: t.auth.in, ...(t.auth.name ? { name: t.auth.name } : {}), ...(t.auth.prefix ? { prefix: t.auth.prefix } : {}) } } : {}),
      create_only: true,
    },
  };
}

/**
 * What makes two profiles the same way in: the MCP server URL, the managed
 * toolkit, the API document, or the GraphQL endpoint. Install answers the
 * existing profile for a way the project already has (a second one needs
 * `as_new_profile`). Null: nothing to match on (a channel, a computer).
 */
export function connectorIdentity(c: {
  provider?: string | null;
  url?: string | null;
  app?: string | null;
  spec?: unknown;
  endpoint?: string | null;
}): string | null {
  const provider = c.provider ?? '';
  const value =
    provider === 'mcp'
      ? c.url
      : provider === 'composio' || provider === 'pipedream'
        ? c.app?.toLowerCase()
        : provider === 'graphql'
          ? c.endpoint
          : provider === 'openapi' || provider === 'postman' || provider === 'http'
            ? typeof c.spec === 'string' ? c.spec : null
            : null;
  if (!value) return null;
  return `${provider}:${normalizeEndpoint(value)}`;
}

/** Lower-case scheme and host, no fragment, no trailing slash. The query stays: it can select a different server. */
function normalizeEndpoint(value: string): string {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.toString().replace(/\/+(\?|$)/, '$1');
  } catch {
    return value.replace(/\/+$/, '');
  }
}

/** The identity of a catalogue way, as it would install. */
function wayIdentity(way: ConnectorSurfaceVariant): string | null {
  if (way.kind === 'composio') return connectorIdentity({ provider: 'composio', app: way.composio?.slug });
  return way.connector ? connectorIdentity(way.connector) : null;
}

/** The project's profiles that are this way. */
export function installedSlugs(
  way: ConnectorSurfaceVariant,
  profiles: ReadonlyArray<{ slug: string; identity: string | null }>,
): string[] {
  const identity = wayIdentity(way);
  return identity ? profiles.filter((p) => p.identity === identity).map((p) => p.slug) : [];
}

/** `base`, else `base-2`, `base-3`, …: the first slug the project does not use. */
export function freeSlug(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}
