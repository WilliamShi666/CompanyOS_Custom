/**
 * In-process Yuque MCP tool suite (`https://cn.mcp.kortix.com/yuque`).
 *
 * Uses `X-Auth-Token` (or Bearer token) against `https://www.yuque.com/api/v2`
 * or an enterprise namespace strictly allowlisted to `*.yuque.com`.
 */
import { UnsafeEgressError } from '@kortix/shared/ssrf-guard';
import {
  CnApiError,
  CnUpstreamAuthError,
  type CnTool,
  type CnToolContext,
  DESTRUCTIVE,
  LIST_OUTPUT_SCHEMA,
  READ,
  WRITE,
  cnFetchJson,
  i,
  optInt,
  optStr,
  reqStr,
  s,
  sanitizeErrorText,
  schema,
} from './tool';

const DEFAULT_YUQUE_HOST = 'www.yuque.com';
const YUQUE_HOST_RE = /^(?:[a-z0-9-]+\.)*yuque\.com$/i;
const YUQUE_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function parseYuqueUrl(raw: string): { host: string; baseUrl: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new UnsafeEgressError(`Invalid Yuque base URL`, raw);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    !YUQUE_HOST_RE.test(host)
  ) {
    throw new UnsafeEgressError(`Yuque host must match *.yuque.com over HTTPS: ${host}`, parsed.origin);
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  if (path !== '' && path !== '/api/v2') {
    throw new UnsafeEgressError(`Unexpected Yuque base path: ${parsed.pathname}`, parsed.origin);
  }
  return { host, baseUrl: `https://${host}/api/v2` };
}

/**
 * Resolve and validate the Yuque API v2 base URL from optional incoming headers.
 * Rejects any host outside `*.yuque.com` (e.g. `yuque.com.evil.example`) to prevent SSRF.
 */
export function resolveYuqueBase(headers: Headers): { host: string; baseUrl: string } {
  const rawBaseUrl = headers.get('x-kortix-yuque-base-url')?.trim();
  if (rawBaseUrl) {
    return parseYuqueUrl(rawBaseUrl);
  }
  const rawNamespace = headers.get('x-kortix-yuque-namespace')?.trim();
  if (!rawNamespace) {
    return { host: DEFAULT_YUQUE_HOST, baseUrl: `https://${DEFAULT_YUQUE_HOST}/api/v2` };
  }
  if (/^https?:\/\//i.test(rawNamespace)) {
    return parseYuqueUrl(rawNamespace);
  }
  if (rawNamespace.includes('.')) {
    if (/[/@:\s]/.test(rawNamespace) || !YUQUE_HOST_RE.test(rawNamespace)) {
      throw new UnsafeEgressError(
        `Yuque enterprise host must match *.yuque.com: ${rawNamespace}`,
        `https://${rawNamespace}`,
      );
    }
    const host = rawNamespace.toLowerCase();
    return { host, baseUrl: `https://${host}/api/v2` };
  }
  if (!YUQUE_SLUG_RE.test(rawNamespace)) {
    throw new UnsafeEgressError(
      `Invalid Yuque enterprise namespace: ${rawNamespace}`,
      `https://${DEFAULT_YUQUE_HOST}`,
    );
  }
  const host = `${rawNamespace.toLowerCase()}.yuque.com`;
  return { host, baseUrl: `https://${host}/api/v2` };
}

function encodeNamespace(namespace: string): string {
  return namespace
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

async function yuqueRequest<T = unknown>(
  ctx: CnToolContext,
  path: string,
  opts: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown; query?: Record<string, string | number | undefined> } = {},
): Promise<T> {
  const { host, baseUrl } = resolveYuqueBase(ctx.headers);
  const url = new URL(`${baseUrl}${path}`);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
  }
  const token = ctx.headers.get('x-auth-token')?.trim() || ctx.token;
  let status: number;
  let data: { data?: T; message?: string; status?: number };
  try {
    ({ status, data } = await cnFetchJson<{ data?: T; message?: string; status?: number }>({
      url: url.href,
      method: opts.method ?? 'GET',
      headers: {
        'X-Auth-Token': token,
        'User-Agent': 'Kortix-Yuque-MCP/1.0',
      },
      body: opts.body,
      allowedHosts: [host],
      ctx,
      redactTokens: [token],
    }));
  } catch (err) {
    if (err instanceof CnApiError && err.status === 401) {
      throw new CnUpstreamAuthError('Yuque rejected X-Auth-Token', 401);
    }
    throw err;
  }

  if (status === 401) {
    throw new CnUpstreamAuthError('Yuque rejected X-Auth-Token', 401);
  }
  if (status >= 400) {
    throw new CnApiError(
      status,
      sanitizeErrorText(data?.message || `Yuque HTTP ${status}`, [token, ctx.token]),
      data?.status ?? status,
    );
  }
  return (data && typeof data === 'object' && 'data' in data ? data.data : data) as T;
}

function normalizeYuqueItems(raw: unknown[]): Array<Record<string, unknown>> {
  return raw.map((entry, idx) => {
    const rec = entry && typeof entry === 'object' && !Array.isArray(entry)
      ? (entry as Record<string, unknown>)
      : { value: entry };
    return {
      ...rec,
      id: String(rec.id ?? rec.slug ?? idx),
      ...(typeof rec.created_at === 'string' ? { created_at: rec.created_at } : {}),
      ...(typeof rec.updated_at === 'string' ? { updated_at: rec.updated_at } : {}),
    };
  });
}

async function resolveDefaultNamespace(ctx: CnToolContext): Promise<string> {
  const profile = await yuqueRequest<{ login?: string; id?: number }>(ctx, '/user');
  const login = profile?.login ?? String(profile?.id ?? '');
  if (!login) throw new CnApiError(404, 'Could not resolve current Yuque user login');
  const repos = await yuqueRequest<Array<{ namespace?: string; slug?: string }>>(
    ctx,
    `/users/${encodeURIComponent(login)}/repos`,
  );
  const first = Array.isArray(repos) ? repos[0] : undefined;
  const ns = first?.namespace || (first?.slug ? `${login}/${first.slug}` : '');
  if (!ns) throw new CnApiError(404, 'No accessible Yuque knowledge base found');
  return ns;
}

export const YUQUE_TOOLS: readonly CnTool[] = [
  {
    name: 'user_get_profile',
    title: 'Get Yuque User Profile',
    description: 'Get the authenticated Yuque user profile.',
    inputSchema: schema({}),
    annotations: READ,
    async run(_args, ctx) {
      return yuqueRequest(ctx, '/user');
    },
  },
  {
    name: 'repos_list',
    title: 'List Yuque Repositories',
    description: 'List knowledge base repositories for a user or the authenticated account.',
    inputSchema: schema({
      login: s('User login or ID. Omit to list the authenticated user repositories.'),
      type: s('Repository type filter: Book, Design, or all.'),
      offset: i('Pagination offset.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    annotations: READ,
    async run(args, ctx) {
      let login = optStr(args, 'login');
      if (!login) {
        const profile = await yuqueRequest<{ login?: string; id?: number }>(ctx, '/user');
        login = profile?.login ?? String(profile?.id ?? '');
      }
      const repos = await yuqueRequest<unknown[]>(ctx, `/users/${encodeURIComponent(login)}/repos`, {
        query: {
          type: optStr(args, 'type'),
          offset: optInt(args, 'offset'),
        },
      });
      return {
        items: normalizeYuqueItems(Array.isArray(repos) ? repos : []),
      };
    },
  },
  {
    name: 'docs_list',
    title: 'List Yuque Documents',
    description: 'List documents in a Yuque knowledge base repository. Supports polling for new docs.',
    inputSchema: schema({
      namespace: s('Repository namespace (e.g. "team/handbook"). Omit to use your first accessible repository.'),
      offset: i('Pagination offset.'),
      limit: i('Maximum documents to return (default 50).'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    annotations: READ,
    async run(args, ctx) {
      const namespace = optStr(args, 'namespace') ?? (await resolveDefaultNamespace(ctx));
      const docs = await yuqueRequest<unknown[]>(ctx, `/repos/${encodeNamespace(namespace)}/docs`, {
        query: {
          offset: optInt(args, 'offset'),
          limit: optInt(args, 'limit') ?? 50,
        },
      });
      return {
        namespace,
        items: normalizeYuqueItems(Array.isArray(docs) ? docs : []),
      };
    },
  },
  {
    name: 'docs_search',
    title: 'Search Yuque Documents',
    description: 'Search Yuque documents by keyword.',
    inputSchema: schema(
      {
        q: s('Search query string.'),
        scope: s('Optional namespace scope (e.g. "team" or "team/repo").'),
        page: i('Page number (default 1).'),
      },
      ['q'],
    ),
    outputSchema: LIST_OUTPUT_SCHEMA,
    annotations: READ,
    async run(args, ctx) {
      const q = reqStr(args, 'q');
      const results = await yuqueRequest<unknown[]>(ctx, '/search', {
        query: {
          type: 'doc',
          q,
          scope: optStr(args, 'scope'),
          page: optInt(args, 'page'),
        },
      });
      return {
        items: normalizeYuqueItems(Array.isArray(results) ? results : []),
      };
    },
  },
  {
    name: 'docs_get',
    title: 'Get Yuque Document',
    description: 'Read a single Yuque document including its Markdown/Lake body.',
    inputSchema: schema(
      {
        namespace: s('Repository namespace (e.g. "team/handbook").'),
        slug: s('Document slug or numeric ID.'),
      },
      ['namespace', 'slug'],
    ),
    annotations: READ,
    async run(args, ctx) {
      const namespace = reqStr(args, 'namespace');
      const slug = reqStr(args, 'slug');
      return yuqueRequest(ctx, `/repos/${encodeNamespace(namespace)}/docs/${encodeURIComponent(slug)}`);
    },
  },
  {
    name: 'docs_create',
    title: 'Create Yuque Document',
    description: 'Create a new document in a Yuque knowledge base.',
    inputSchema: schema(
      {
        namespace: s('Repository namespace (e.g. "team/handbook").'),
        title: s('Document title.'),
        body: s('Document content body.'),
        slug: s('Optional URL slug.'),
        format: s('Body format: markdown, html, or lake (default "markdown").'),
        public: i('Visibility: 0 private, 1 public (default 0).'),
      },
      ['namespace', 'title', 'body'],
    ),
    annotations: WRITE,
    async run(args, ctx) {
      const namespace = reqStr(args, 'namespace');
      const title = reqStr(args, 'title');
      const body = reqStr(args, 'body');
      const slug = optStr(args, 'slug');
      const format = optStr(args, 'format') ?? 'markdown';
      const pub = optInt(args, 'public');
      return yuqueRequest(ctx, `/repos/${encodeNamespace(namespace)}/docs`, {
        method: 'POST',
        body: {
          title,
          body,
          format,
          ...(slug ? { slug } : {}),
          ...(pub !== undefined ? { public: pub } : {}),
        },
      });
    },
  },
  {
    name: 'docs_update',
    title: 'Update Yuque Document',
    description: 'Update an existing Yuque document.',
    inputSchema: schema(
      {
        namespace: s('Repository namespace (e.g. "team/handbook").'),
        docId: s('Document numeric ID.'),
        title: s('Updated document title.'),
        body: s('Updated document body.'),
        slug: s('Updated slug.'),
        format: s('Body format: markdown, html, or lake.'),
        public: i('Visibility: 0 private, 1 public.'),
      },
      ['namespace', 'docId'],
    ),
    annotations: WRITE,
    async run(args, ctx) {
      const namespace = reqStr(args, 'namespace');
      const docId = reqStr(args, 'docId');
      const title = optStr(args, 'title');
      const body = optStr(args, 'body');
      const slug = optStr(args, 'slug');
      const format = optStr(args, 'format');
      const pub = optInt(args, 'public');
      return yuqueRequest(ctx, `/repos/${encodeNamespace(namespace)}/docs/${encodeURIComponent(docId)}`, {
        method: 'PUT',
        body: {
          ...(title !== undefined ? { title } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(slug !== undefined ? { slug } : {}),
          ...(format !== undefined ? { format } : {}),
          ...(pub !== undefined ? { public: pub } : {}),
        },
      });
    },
  },
  {
    name: 'docs_delete',
    title: 'Delete Yuque Document',
    description: 'Permanently delete a document from a Yuque knowledge base.',
    inputSchema: schema(
      {
        namespace: s('Repository namespace (e.g. "team/handbook").'),
        docId: s('Document numeric ID.'),
      },
      ['namespace', 'docId'],
    ),
    annotations: DESTRUCTIVE,
    async run(args, ctx) {
      const namespace = reqStr(args, 'namespace');
      const docId = reqStr(args, 'docId');
      return yuqueRequest(ctx, `/repos/${encodeNamespace(namespace)}/docs/${encodeURIComponent(docId)}`, {
        method: 'DELETE',
      });
    },
  },
];
