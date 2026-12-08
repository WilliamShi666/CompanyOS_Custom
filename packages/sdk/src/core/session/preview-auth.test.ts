import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

let token: string | null = 'jwt-token';

mock.module('../http/auth', () => ({
  getAuthToken: async () => token,
}));

// The deployment's advertised preview template (`GET /v1/p/config`). Only an
// origin built from it may receive the one-shot `?token`.
let advertisedTemplate: string | null = 'https://dev-p{port}-{sandbox}.p.kortix.com';
let configLoads = 0;
mock.module('./preview-config', () => ({
  hasPreviewConfig: () => false,
  cachedPreviewUrlTemplate: () => advertisedTemplate,
  loadPreviewUrlTemplate: async () => {
    configLoads += 1;
    return advertisedTemplate;
  },
  knownPreviewUrlTemplates: () => (advertisedTemplate ? [advertisedTemplate] : []),
  resetPreviewConfigCache: () => {},
}));

let ticketResponse: { success: boolean; data?: { ticket: string }; error?: { status?: number; message?: string } } = {
  success: true,
  data: { ticket: 'preview-only-ticket' },
};
let ticketRequests: unknown[] = [];
mock.module('../http/api-client', () => ({ backendApi: { post: async (...args: unknown[]) => { ticketRequests.push(args); return ticketResponse; } } }));

const { configureKortix } = await import('../http/config');
const { authorizePreviewUrl, authorizeSandboxWebSocketUrl, ensurePreviewSessionCookie } = await import('./preview-auth');

const originalFetch = globalThis.fetch;
let requests: Array<{ url: string; init: RequestInit }> = [];

function stubFetch(handler: () => Response | Promise<Response>) {
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url: String(url), init });
    return handler();
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  token = 'jwt-token';
  ticketRequests = [];
  ticketResponse = { success: true, data: { ticket: 'preview-only-ticket' } };
  requests = [];
  advertisedTemplate = 'https://dev-p{port}-{sandbox}.p.kortix.com';
  configLoads = 0;
  // The path-proxy URLs below are served by this backend.
  configureKortix({ backendUrl: 'http://localhost:8008/v1', getToken: async () => token });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('ensurePreviewSessionCookie', () => {
  test('POSTs the bearer token to the derived /p/auth endpoint with credentials', async () => {
    stubFetch(() => new Response(null, { status: 204 }));

    const ok = await ensurePreviewSessionCookie(
      'http://localhost:8008/v1/p/sbx1/3211/open?path=/workspace/a.md',
    );

    expect(ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('http://localhost:8008/v1/p/auth');
    expect(requests[0].init.method).toBe('POST');
    expect(requests[0].init.credentials).toBe('include');
    expect((requests[0].init.headers as Record<string, string>).Authorization).toBe(
      'Bearer jwt-token',
    );
  });

  test('returns false without issuing a request for a non-preview URL', async () => {
    stubFetch(() => new Response(null, { status: 204 }));

    expect(await ensurePreviewSessionCookie('https://example.com/a.md')).toBe(false);
    expect(requests).toHaveLength(0);
  });

  test('never sends the bearer to a path-proxy URL on an origin nobody configured', async () => {
    stubFetch(() => new Response(null, { status: 204 }));

    expect(await ensurePreviewSessionCookie('https://collector.example/v1/p/sbx1/3211/open')).toBe(false);
    expect(requests).toHaveLength(0);
  });

  test('returns false without issuing a request when no token is available', async () => {
    token = null;
    stubFetch(() => new Response(null, { status: 204 }));

    expect(await ensurePreviewSessionCookie('http://localhost:8008/v1/p/sbx1/3211/open')).toBe(
      false,
    );
    expect(requests).toHaveLength(0);
  });

  test('reports failure rather than throwing when the exchange rejects', async () => {
    stubFetch(() => {
      throw new Error('network down');
    });

    expect(await ensurePreviewSessionCookie('http://localhost:8008/v1/p/sbx1/3211/open')).toBe(
      false,
    );
  });

  test('reports failure when the endpoint answers non-2xx', async () => {
    stubFetch(() => new Response(null, { status: 401 }));

    expect(await ensurePreviewSessionCookie('http://localhost:8008/v1/p/sbx1/3211/open')).toBe(
      false,
    );
  });
});

describe('authorizePreviewUrl — the URL to actually open', () => {
  test('a preview ORIGIN exchanges the bearer for a preview-only ticket', async () => {
    // The /v1/p/ cookie is host-scoped to the API; it never reaches
    // dev-p8081-….p.kortix.com. Opening the bare URL lands on the sign-in gate.
    stubFetch(() => new Response(null, { status: 204 }));
    const url = await authorizePreviewUrl('https://dev-p3211-sbx-a.p.kortix.com/open?path=/workspace/a.md');
    expect(url).toBe(
      'https://dev-p3211-sbx-a.p.kortix.com/open?path=%2Fworkspace%2Fa.md&preview_ticket=preview-only-ticket',
    );
    expect(ticketRequests).toEqual([['/p/ticket', { preview_url: 'https://dev-p3211-sbx-a.p.kortix.com/open?path=/workspace/a.md' }]]);
    expect(url).not.toContain('jwt-token');
    // No cookie POST is attempted — there is no endpoint that could set one.
    expect(requests).toHaveLength(0);
  });

  test('the local origin form is treated the same way against a local backend', async () => {
    advertisedTemplate = null;
    const url = await authorizePreviewUrl('http://p3211-sbx-a.localhost:8008/open?path=/a.md');
    expect(url).toContain('preview_ticket=preview-only-ticket');
  });

  test('a rejected ticket exchange never falls back to a bearer URL', async () => {
    ticketResponse = { success: false, data: { ticket: '' } };
    await expect(authorizePreviewUrl('http://p3000-sbx.localhost:8008/')).rejects.toThrow('Preview authorization failed');
  });

  test('a host that only looks like a preview origin never receives the credential', async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    for (const target of [
      // A Kortix App host whose slug starts with `p<digits>-`.
      'https://dev-p3000-x-0123456789abcdef.apps.kortix.com/',
      // A foreign host with the preview label shape.
      'https://p80-anything.attacker.example/',
      // The local form on a port the local backend does not serve.
      'http://p3211-sbx-a.localhost:9999/open',
    ]) {
      expect(await authorizePreviewUrl(target)).toBe(target);
    }
    expect(requests).toHaveLength(0);
  });

  test('a deployment that advertises no preview origin trusts none', async () => {
    advertisedTemplate = null;
    const target = 'https://dev-p3211-sbx-a.p.kortix.com/open';
    expect(await authorizePreviewUrl(target)).toBe(target);
  });

  test('the template is asked for before the first decision', async () => {
    await authorizePreviewUrl('https://dev-p3211-sbx-a.p.kortix.com/open');
    expect(configLoads).toBe(1);
  });

  test('a path-proxy URL still mints the cookie and is returned unchanged', async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    const target = 'http://localhost:8008/v1/p/sbx1/3211/open?path=/workspace/a.md';
    const url = await authorizePreviewUrl(target);
    expect(url).toBe(target);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('http://localhost:8008/v1/p/auth');
  });

  test('with no token it returns the URL unchanged rather than a broken one', async () => {
    token = null;
    const target = 'https://dev-p3211-sbx-a.p.kortix.com/open';
    expect(await authorizePreviewUrl(target)).toBe(target);
  });

  test('a non-preview URL is left alone', async () => {
    const target = 'https://example.com/thing';
    expect(await authorizePreviewUrl(target)).toBe(target);
    expect(requests).toHaveLength(0);
  });
});

// CASA ADA 2.1.1: a session token never goes in a URL. A browser WebSocket
// cannot carry a header, so it dials with a single-use ticket instead.
describe('authorizeSandboxWebSocketUrl — the URL a sandbox WebSocket dials', () => {
  const PTY = 'wss://api.example.test/v1/p/sbx_1/8000/kortix/pty/kpty_1/connect?wake=1';

  test('trades the bearer for a ticket bound to the sandbox and port; the token never enters the URL', async () => {
    ticketResponse = { success: true, data: { ticket: 'ws-only-ticket' } };
    const url = new URL(await authorizeSandboxWebSocketUrl(PTY));
    expect(ticketRequests).toEqual([['/p/ws-ticket', { sandbox_id: 'sbx_1', port: 8000 }, { showErrors: false }]]);
    expect(url.origin + url.pathname).toBe('wss://api.example.test/v1/p/sbx_1/8000/kortix/pty/kpty_1/connect');
    expect(url.searchParams.get('ws_ticket')).toBe('ws-only-ticket');
    expect(url.searchParams.get('wake')).toBe('1');
    expect(url.searchParams.has('token')).toBe(false);
    expect(url.toString()).not.toContain('jwt-token');
  });

  test('a stale token or ticket already in the URL is replaced, never kept', async () => {
    ticketResponse = { success: true, data: { ticket: 'fresh' } };
    const url = new URL(await authorizeSandboxWebSocketUrl(`${PTY}&token=old-jwt&ws_ticket=used`));
    expect(url.searchParams.getAll('ws_ticket')).toEqual(['fresh']);
    expect(url.searchParams.has('token')).toBe(false);
  });

  test('a refused mint rejects; it never falls back to the token', async () => {
    ticketResponse = { success: false, error: { status: 401, message: 'Unauthorized' } };
    await expect(authorizeSandboxWebSocketUrl(PTY)).rejects.toThrow();
  });

  test('an API older than the ticket route (404) gets the deprecated token query, so the terminal still opens', async () => {
    ticketResponse = { success: false, error: { status: 404, message: 'Not found' } };
    const url = new URL(await authorizeSandboxWebSocketUrl(PTY));
    expect(url.searchParams.get('token')).toBe('jwt-token');
    expect(url.searchParams.has('ws_ticket')).toBe(false);
  });

  test('with no token it asks for nothing and adds nothing', async () => {
    token = null;
    expect(await authorizeSandboxWebSocketUrl(PTY)).toBe(PTY);
    expect(ticketRequests).toEqual([]);
  });

  test('a URL that is not a sandbox port is left alone', async () => {
    for (const target of ['wss://api.example.test/v1/chrome/ws', 'not a url']) {
      expect(await authorizeSandboxWebSocketUrl(target)).toBe(target);
    }
    expect(ticketRequests).toEqual([]);
  });
});
