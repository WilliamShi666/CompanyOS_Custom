// The bridge socket's URL, with a Kortix credential the API accepts on the upgrade.
import { send } from './auth';
import { wsUrl } from './state';
import { t } from '../lib/i18n';

/**
 * A WebSocket cannot carry an Authorization header, and a token in its URL
 * reaches proxy logs and history (CASA ADA 2.1.1). So the bearer goes to
 * `POST /v1/p/ws-ticket` in a header, and the socket dials with the answer:
 * `?ws_ticket=`, valid 60 seconds, for this sandbox and port, one socket.
 * Mint once per dial. kortixd's own `?ticket=` in the bridge path stays as it is.
 *
 * An API that predates the ticket route answers 404: that one gets the old
 * `?token=`, so a newer extension still bridges to an older self-hosted API.
 */
export async function authorizedBridgeUrl(apiUrl: string, bridgePath: string, token: string): Promise<string> {
  const url = new URL(wsUrl(apiUrl, bridgePath));
  const target = url.pathname.match(/\/v1\/p\/([^/]+)\/(\d+)(?:\/|$)/);
  if (!target) return url.toString();
  const res = await send(`${apiUrl.replace(/\/+$/, '')}/v1/p/ws-ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sandbox_id: decodeURIComponent(target[1]!), port: Number(target[2]) }),
  });
  if (res.status === 404) {
    url.searchParams.set('token', token);
    return url.toString();
  }
  if (!res.ok) throw new Error(t('errBridgeRefused', [String(res.status)]));
  const { ticket } = (await res.json()) as { ticket?: unknown };
  if (typeof ticket !== 'string' || !ticket) throw new Error(t('errBridgeEmpty'));
  url.searchParams.set('ws_ticket', ticket);
  return url.toString();
}
