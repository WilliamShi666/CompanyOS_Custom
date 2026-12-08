// The bridge socket dials with a single-use WebSocket ticket, never the OAuth token (CASA ADA 2.1.1).
import { afterEach, expect, test } from 'bun:test';
import { authorizedBridgeUrl } from './bridge-url';

const API = 'http://localhost:8008';
const BRIDGE = '/v1/p/sbx-1/8000/kortix/chrome/bridge?ticket=chrome-ticket';
const TOKEN = 'kortix_oat_never_in_a_url';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return calls;
}

test('mints a ticket for the bridge sandbox and port, and dials with it instead of the token', async () => {
  const calls = stubFetch(200, { ticket: 'ws-ticket-1', expires_in: 60 });
  const url = new URL(await authorizedBridgeUrl(API, BRIDGE, TOKEN));
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe(`${API}/v1/p/ws-ticket`);
  expect(calls[0]!.init.method).toBe('POST');
  expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
  expect(calls[0]!.init.credentials).toBe('omit');
  expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ sandbox_id: 'sbx-1', port: 8000 });
  expect(url.protocol).toBe('ws:');
  expect(url.pathname).toBe('/v1/p/sbx-1/8000/kortix/chrome/bridge');
  // kortixd's own bridge ticket passes through; the Kortix credential is the WebSocket ticket.
  expect(url.searchParams.get('ticket')).toBe('chrome-ticket');
  expect(url.searchParams.get('ws_ticket')).toBe('ws-ticket-1');
  expect(url.searchParams.has('token')).toBe(false);
  expect(url.toString()).not.toContain(TOKEN);
});

test('a refused mint rejects and never falls back to the token', async () => {
  stubFetch(401, { error: 'Unauthorized' });
  await expect(authorizedBridgeUrl(API, BRIDGE, TOKEN)).rejects.toThrow('401');
});

test('an API older than the ticket route (404) gets the deprecated token query', async () => {
  stubFetch(404, { error: 'Not found' });
  const url = new URL(await authorizedBridgeUrl(API, BRIDGE, TOKEN));
  expect(url.searchParams.get('token')).toBe(TOKEN);
  expect(url.searchParams.has('ws_ticket')).toBe(false);
});

test('a path that names no sandbox port is dialed as it is', async () => {
  const calls = stubFetch(200, { ticket: 'unused' });
  expect(await authorizedBridgeUrl(API, '/v1/chrome/bridge?x=1', TOKEN)).toBe('ws://localhost:8008/v1/chrome/bridge?x=1');
  expect(calls).toHaveLength(0);
});
