import { afterEach, describe, expect, test } from 'bun:test';
import {
  FeishuGatewayManager,
  FeishuWsClient,
  isTrustedFeishuWsUrl,
  type FeishuWsClientState,
} from './gateway';
import {
  buildControlFrame,
  decodePbbp2Frame,
  encodePbbp2Frame,
  getHeader,
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  PBBP2_TYPE_CARD,
  PBBP2_TYPE_EVENT,
  PBBP2_TYPE_PING,
  PBBP2_TYPE_PONG,
  type Pbbp2Frame,
} from './pbbp2';
import type { FeishuCardActionPayload, FeishuMessageEventPayload } from './types';

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('isTrustedFeishuWsUrl', () => {
  test('enforces wss: and regional *.feishu.cn / *.larksuite.com host allowlist', () => {
    expect(isTrustedFeishuWsUrl('wss://msg-frontier.feishu.cn/ws/v2?service_id=123', 'cn')).toBe(true);
    expect(isTrustedFeishuWsUrl('wss://feishu.cn/ws/v2', 'cn')).toBe(true);
    expect(isTrustedFeishuWsUrl('wss://msg-frontier.larksuite.com/ws/v2?service_id=123', 'intl')).toBe(true);

    // Cross-region & spoofed hosts rejected
    expect(isTrustedFeishuWsUrl('wss://msg-frontier.larksuite.com/ws/v2', 'cn')).toBe(false);
    expect(isTrustedFeishuWsUrl('wss://msg-frontier.feishu.cn/ws/v2', 'intl')).toBe(false);
    expect(isTrustedFeishuWsUrl('wss://feishu.cn.evil.com/ws/v2', 'cn')).toBe(false);
    expect(isTrustedFeishuWsUrl('wss://evilfeishu.cn/ws/v2', 'cn')).toBe(false);
    expect(isTrustedFeishuWsUrl('wss://larksuite.com.evil.com/ws/v2', 'intl')).toBe(false);

    // Non-TLS & embedded credentials rejected
    expect(isTrustedFeishuWsUrl('ws://msg-frontier.feishu.cn/ws/v2', 'cn')).toBe(false);
    expect(isTrustedFeishuWsUrl('wss://user:pass@msg-frontier.feishu.cn/ws/v2', 'cn')).toBe(false);
    expect(isTrustedFeishuWsUrl('wss://msg-frontier.feishu.cn./ws/v2', 'cn')).toBe(false);

    // Loopback ws:// allowed ONLY when explicit test override is true
    expect(isTrustedFeishuWsUrl('ws://127.0.0.1:9999/ws', 'cn')).toBe(false);
    expect(isTrustedFeishuWsUrl('ws://localhost:9999/ws', 'cn')).toBe(false);
    expect(isTrustedFeishuWsUrl('ws://127.0.0.1:9999/ws', 'cn', true)).toBe(true);
    expect(isTrustedFeishuWsUrl('ws://localhost:9999/ws', 'intl', true)).toBe(true);
    // Even with test flag, remote spoofed hosts remain rejected
    expect(isTrustedFeishuWsUrl('wss://feishu.cn.evil.com/ws', 'cn', true)).toBe(false);
  });
});

describe('FeishuWsClient & FeishuGatewayManager local Bun.serve WS integration', () => {
  const activeServers: Array<ReturnType<typeof Bun.serve>> = [];
  const activeClients: FeishuWsClient[] = [];
  const activeManagers: FeishuGatewayManager[] = [];

  afterEach(async () => {
    await Promise.allSettled(activeManagers.splice(0).map((m) => m.stopAll()));
    await Promise.allSettled(activeClients.splice(0).map((c) => c.stop()));
    for (const server of activeServers.splice(0)) {
      server.stop(true);
    }
  });

  test('endpoint discovery, ping/pong dynamic config update, 3-chunk reassembly, card ACK with biz_rt, and event_id dedup', async () => {
    const endpointRequests: Array<{ locale: string | null; body: unknown }> = [];
    const serverSockets: Array<Bun.ServerWebSocket<undefined>> = [];
    const receivedFrames: Pbbp2Frame[] = [];

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/callback/ws/endpoint' && req.method === 'POST') {
          endpointRequests.push({
            locale: req.headers.get('locale'),
            body: await req.json(),
          });
          return Response.json({
            code: 0,
            msg: 'ok',
            data: {
              URL: `ws://127.0.0.1:${srv.port}/ws/v2?service_id=4242`,
              ClientConfig: {
                PingInterval: 0.04, // 40ms in fast test mode
                ReconnectCount: -1,
                ReconnectInterval: 1,
                ReconnectNonce: 1,
              },
            },
          });
        }
        if (url.pathname === '/ws/v2') {
          if (srv.upgrade(req)) return undefined;
          return new Response('upgrade failed', { status: 500 });
        }
        return new Response('not found', { status: 404 });
      },
      websocket: {
        open(ws) {
          serverSockets.push(ws);
        },
        message(ws, message) {
          const bytes = message instanceof Uint8Array ? message : new Uint8Array(message as unknown as ArrayBuffer);
          const frame = decodePbbp2Frame(bytes);
          receivedFrames.push(frame);
          if (frame.method === PBBP2_METHOD_CONTROL && getHeader(frame.headers, 'type') === PBBP2_TYPE_PING) {
            // Reply with pong updating PingInterval to 0.08s (80ms)
            const pong = buildControlFrame({
              service: frame.service,
              type: PBBP2_TYPE_PONG,
              payload: new TextEncoder().encode(JSON.stringify({ PingInterval: 0.08 })),
            });
            ws.send(encodePbbp2Frame(pong));
          }
        },
      },
    });
    activeServers.push(server);

    const events: FeishuMessageEventPayload[] = [];
    const cardActions: FeishuCardActionPayload[] = [];

    const client = new FeishuWsClient({
      appId: 'cli_test_app',
      appSecret: 'sec_test_secret_abc',
      region: 'cn',
      endpointUrl: `http://127.0.0.1:${server.port}/callback/ws/endpoint`,
      allowUnsafeTestUrl: true,
      minPingIntervalMs: 20,
      maxPingIntervalMs: 500,
      onEvent(payload) {
        events.push(payload as FeishuMessageEventPayload);
      },
      onCardAction(payload) {
        cardActions.push(payload as FeishuCardActionPayload);
        return {
          toast: { type: 'success', content: 'Allowed' },
          card: { type: 'raw', data: { header: { template: 'green' } } },
        };
      },
    });
    activeClients.push(client);
    client.start();

    await waitFor(() => client.connected && serverSockets.length === 1);

    // 1. Endpoint discovery request assertions
    expect(endpointRequests).toEqual([
      {
        locale: 'zh',
        body: { AppID: 'cli_test_app', AppSecret: 'sec_test_secret_abc' },
      },
    ]);

    // 2. Wait for ping -> pong dynamic PingInterval update (40ms -> 80ms)
    await waitFor(() => client.lastPongAt > 0 && client.currentPingIntervalMs === 80);
    const pingFrame = receivedFrames.find(
      (f) => f.method === PBBP2_METHOD_CONTROL && getHeader(f.headers, 'type') === PBBP2_TYPE_PING,
    );
    expect(pingFrame?.service).toBe(4242);

    const ws = serverSockets[0]!;

    // 3. Send a 3-chunk message event OUT OF ORDER (seq 2, 0, 1)
    const msgPayload: FeishuMessageEventPayload = {
      schema: '2.0',
      header: { event_id: 'ev_chunked_1', event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_id: { open_id: 'ou_sender_1' } },
        message: {
          message_id: 'om_100',
          chat_id: 'oc_200',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: 'hello from 3-chunk frame 飞书测试' }),
        },
      },
    };
    const fullBytes = new TextEncoder().encode(JSON.stringify(msgPayload));
    const cut1 = Math.floor(fullBytes.byteLength / 3);
    const cut2 = Math.floor((fullBytes.byteLength * 2) / 3);
    const chunks = [fullBytes.slice(0, cut1), fullBytes.slice(cut1, cut2), fullBytes.slice(cut2)];

    for (const seq of [2, 0, 1]) {
      ws.send(
        encodePbbp2Frame({
          seqId: BigInt(10 + seq),
          logId: 500n,
          service: 4242,
          method: PBBP2_METHOD_DATA,
          headers: [
            { key: 'type', value: PBBP2_TYPE_EVENT },
            { key: 'message_id', value: 'mid_chunked' },
            { key: 'sum', value: '3' },
            { key: 'seq', value: String(seq) },
          ],
          payload: chunks[seq],
        }),
      );
    }

    await waitFor(() => events.length === 1);
    expect(events[0]?.header.event_id).toBe('ev_chunked_1');
    expect(events[0]?.event.message.message_id).toBe('om_100');

    // Verify ACK for the reassembled event
    await waitFor(() =>
      receivedFrames.some(
        (f) => f.method === PBBP2_METHOD_DATA && getHeader(f.headers, 'message_id') === 'mid_chunked',
      ),
    );
    const eventAck = receivedFrames.find(
      (f) => f.method === PBBP2_METHOD_DATA && getHeader(f.headers, 'message_id') === 'mid_chunked',
    )!;
    expect(getHeader(eventAck.headers, 'biz_rt')).toMatch(/^\d+$/);
    const eventAckBody = JSON.parse(new TextDecoder().decode(eventAck.payload)) as { code: number };
    expect(eventAckBody.code).toBe(200);

    // 4. Send duplicate event_id -> handler must NOT run a second time, but ACK IS still sent
    ws.send(
      encodePbbp2Frame({
        seqId: 20n,
        logId: 501n,
        service: 4242,
        method: PBBP2_METHOD_DATA,
        headers: [
          { key: 'type', value: PBBP2_TYPE_EVENT },
          { key: 'message_id', value: 'mid_dup' },
          { key: 'sum', value: '1' },
          { key: 'seq', value: '0' },
        ],
        payload: fullBytes,
      }),
    );

    await waitFor(() =>
      receivedFrames.some(
        (f) => f.method === PBBP2_METHOD_DATA && getHeader(f.headers, 'message_id') === 'mid_dup',
      ),
    );
    expect(events.length).toBe(1);

    // 5. Send card.action.trigger -> ACK carries base64-encoded toast & card update
    const cardPayload: FeishuCardActionPayload = {
      schema: '2.0',
      header: { event_id: 'ev_card_1', event_type: 'card.action.trigger' },
      event: {
        operator: { open_id: 'ou_approver_1' },
        action: { value: { k: 'ka', call_id: 'exec_1', decision: 'allow' } },
        context: { open_message_id: 'om_card_1', open_chat_id: 'oc_200' },
      },
    };
    ws.send(
      encodePbbp2Frame({
        seqId: 30n,
        logId: 600n,
        service: 4242,
        method: PBBP2_METHOD_DATA,
        headers: [
          { key: 'type', value: PBBP2_TYPE_CARD },
          { key: 'message_id', value: 'mid_card_1' },
        ],
        payload: new TextEncoder().encode(JSON.stringify(cardPayload)),
      }),
    );

    await waitFor(() =>
      receivedFrames.some(
        (f) => f.method === PBBP2_METHOD_DATA && getHeader(f.headers, 'message_id') === 'mid_card_1',
      ),
    );
    expect(cardActions).toHaveLength(1);
    const cardAck = receivedFrames.find(
      (f) => f.method === PBBP2_METHOD_DATA && getHeader(f.headers, 'message_id') === 'mid_card_1',
    )!;
    expect(getHeader(cardAck.headers, 'biz_rt')).toMatch(/^\d+$/);
    const cardAckBody = JSON.parse(new TextDecoder().decode(cardAck.payload)) as {
      code: number;
      headers: Record<string, string>;
      data: string;
    };
    expect(cardAckBody.code).toBe(200);
    expect(JSON.parse(Buffer.from(cardAckBody.data, 'base64').toString('utf8'))).toEqual({
      toast: { type: 'success', content: 'Allowed' },
      card: { type: 'raw', data: { header: { template: 'green' } } },
    });
  });

  test('refuses spoofed WSS URL and stops permanently on fatal auth error with redacted secret', async () => {
    const errors: string[] = [];
    const states: FeishuWsClientState[] = [];

    const spoofClient = new FeishuWsClient({
      appId: 'cli_spoof',
      appSecret: 'sec_spoof_secret_xyz',
      region: 'cn',
      fetchFn: async () =>
        Response.json({
          code: 0,
          msg: 'ok',
          data: { URL: 'wss://feishu.cn.evil.com/ws/v2?service_id=1' },
        }),
      onError: (e) => errors.push(e.message),
      onStateChange: (s) => states.push(s),
    });
    activeClients.push(spoofClient);
    spoofClient.start();

    await waitFor(() => spoofClient.fatal);
    expect(spoofClient.state).toBe('fatal');
    expect(spoofClient.connected).toBe(false);
    expect(errors.some((m) => m.includes('untrusted'))).toBe(true);

    // Fatal auth code from endpoint stops permanently and redacts appSecret
    const authErrors: string[] = [];
    let endpointCalls = 0;
    const authClient = new FeishuWsClient({
      appId: 'cli_bad_auth',
      appSecret: 'sec_never_leak_this_secret',
      region: 'cn',
      reconnectBaseDelayMs: 20,
      fetchFn: async () => {
        endpointCalls += 1;
        return Response.json({
          code: 1000040343,
          msg: 'invalid secret sec_never_leak_this_secret',
        });
      },
      onError: (e) => authErrors.push(e.message),
    });
    activeClients.push(authClient);
    authClient.start();

    await waitFor(() => authClient.fatal);
    await Bun.sleep(60);
    expect(endpointCalls).toBe(1);
    expect(authErrors[0]).not.toContain('sec_never_leak_this_secret');
    expect(authErrors[0]).toContain('[redacted]');
  });

  test('reconnects automatically on socket drop and FeishuGatewayManager reconciles installs + stopAll()', async () => {
    const socketsByApp = new Map<string, Array<Bun.ServerWebSocket<{ appId: string }>>>();

    const server = Bun.serve<{ appId: string }>({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/callback/ws/endpoint') {
          const body = (await req.json()) as { AppID?: string };
          const appId = body.AppID ?? 'unknown';
          return Response.json({
            code: 0,
            msg: 'ok',
            data: {
              URL: `ws://127.0.0.1:${srv.port}/ws/v2?service_id=7&app_id=${encodeURIComponent(appId)}`,
              ClientConfig: { PingInterval: 60 },
            },
          });
        }
        if (url.pathname === '/ws/v2') {
          const appId = url.searchParams.get('app_id') ?? 'unknown';
          if (srv.upgrade(req, { data: { appId } })) return undefined;
          return new Response('upgrade failed', { status: 500 });
        }
        return new Response('not found', { status: 404 });
      },
      websocket: {
        open(ws) {
          const list = socketsByApp.get(ws.data.appId) ?? [];
          list.push(ws);
          socketsByApp.set(ws.data.appId, list);
        },
        message() {},
      },
    });
    activeServers.push(server);

    let inFlightFinished = false;
    let releaseHandler!: () => void;
    const handlerStarted = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });

    let blockOnce = true;
    const manager = new FeishuGatewayManager({
      clientDefaults: {
        allowUnsafeTestUrl: true,
        reconnectBaseDelayMs: 25,
        reconnectMaxDelayMs: 100,
      },
      async onEvent() {
        if (blockOnce) {
          blockOnce = false;
          releaseHandler();
          await Bun.sleep(40);
          inFlightFinished = true;
        }
      },
    });
    activeManagers.push(manager);

    const endpointUrl = `http://127.0.0.1:${server.port}/callback/ws/endpoint`;

    await manager.syncInstalls([
      { appId: 'cli_a', appSecret: 'sec_a_1234', region: 'cn', endpointUrl },
      { appId: 'cli_b', appSecret: 'sec_b_1234', region: 'cn', endpointUrl },
    ]);
    await waitFor(
      () => (socketsByApp.get('cli_a')?.length ?? 0) === 1 && (socketsByApp.get('cli_b')?.length ?? 0) === 1,
    );
    expect(manager.activeAppIds().sort()).toEqual(['cli_a', 'cli_b']);

    // Force-drop cli_a's connection -> cli_a reconnects automatically
    socketsByApp.get('cli_a')![0]!.close(1011, 'simulated server drop');
    await waitFor(() => (socketsByApp.get('cli_a')?.length ?? 0) >= 2 && manager.getClient('cli_a')?.connected === true);

    // Reconcile removes cli_b and keeps cli_a untouched
    const clientABefore = manager.getClient('cli_a');
    await manager.syncInstalls([{ appId: 'cli_a', appSecret: 'sec_a_1234', region: 'cn', endpointUrl }]);
    expect(manager.activeAppIds()).toEqual(['cli_a']);
    expect(manager.getClient('cli_a')).toBe(clientABefore);

    // Send an event to cli_a's active socket and call stopAll() while handler is in-flight
    const cliASockets = socketsByApp.get('cli_a')!;
    const latestCliASocket = cliASockets[cliASockets.length - 1]!;
    latestCliASocket.send(
      encodePbbp2Frame({
        seqId: 1n,
        logId: 1n,
        service: 7,
        method: PBBP2_METHOD_DATA,
        headers: [
          { key: 'type', value: PBBP2_TYPE_EVENT },
          { key: 'message_id', value: 'mid_stop_wait' },
        ],
        payload: new TextEncoder().encode(
          JSON.stringify({
            header: { event_id: 'ev_stop_wait', event_type: 'im.message.receive_v1' },
            event: {},
          }),
        ),
      }),
    );

    await handlerStarted;
    await manager.stopAll();
    expect(inFlightFinished).toBe(true);
    expect(manager.activeAppIds()).toEqual([]);
  });
});
