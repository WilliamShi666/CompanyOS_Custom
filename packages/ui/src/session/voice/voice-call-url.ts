/** The port of the box's voice relay (`KORTIX_VOICE_PORT` in packages/voice, beside the desktop's 6901). */
export const VOICE_PORT = 6902;

/**
 * The WebSocket URL of a call with `session` (the Kortix session id the relay binds), without a credential.
 *
 * `portUrl` is the path form of the sandbox port proxy, `getSandboxUrlForExternalId(sandbox, VOICE_PORT)`.
 * A browser WebSocket sends no header, so the dial passes this URL through `authorizeSandboxWebSocketUrl`
 * (`@kortix/sdk`), which adds a single-use `?ws_ticket=`, never the session token. A preview origin (what
 * `proxyUrl` returns where the deployment has one) refuses a WebSocket from this page's site.
 *
 * The rest is `getKortixPtyWebSocketUrl`'s conversion: http→ws, and wss on an https page (a browser blocks
 * ws:// there). A redial asks the relay not to greet again (`greet=0`): the call already said who is
 * speaking when it started.
 */
export function voiceCallSocketUrl(
  portUrl: string,
  opts: { session: string; redial: boolean; securePage: boolean },
): string {
  const url = new URL(portUrl);
  url.protocol = url.protocol === 'https:' || opts.securePage ? 'wss:' : 'ws:';
  url.pathname = url.pathname.endsWith('/') ? `${url.pathname}stream` : `${url.pathname}/stream`;
  url.searchParams.set('session', opts.session);
  if (opts.redial) url.searchParams.set('greet', '0');
  return url.toString();
}

/**
 * The relay's health route behind the same proxy: the probe that tells "no relay" from a failed dial. It carries no
 * credential: a credential in a plain URL would only reach logs and history.
 */
export function voiceRelayHealthUrl(portUrl: string): string {
  const url = new URL(portUrl);
  url.pathname = url.pathname.endsWith('/') ? `${url.pathname}health` : `${url.pathname}/health`;
  return url.toString();
}
