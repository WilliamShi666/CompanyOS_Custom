import { afterEach, describe, expect, test } from 'bun:test';
import {
  DingTalkGatewayManager,
  DingTalkStreamClient,
  isTrustedDingTalkStreamUrl,
  type DingTalkStreamClientState,
} from './gateway';
import {
  DINGTALK_TOPIC_BOT_MESSAGE,
  DINGTALK_TOPIC_CARD_CALLBACK,
  type DingTalkBotMessagePayload,
  type DingTalkCardCallbackPayload,
  type DingTalkStreamAck,
  type DingTalkStreamFrame,
} from './types';

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('isTrustedDingTalkStreamUrl', () => {
  test('enforces wss: and *.dingtalk.com allowlist', () => {
    expect(isTrustedDingTalkStreamUrl('wss://wss-open-connection.dingtalk.com:443/connect')).toBe(true);
    expect(isTrustedDingTalkStreamUrl('wss://dingtalk.com/connect')).toBe(true);

    // Rejects ws://, userinfo, trailing dot, spoofed hosts
    expect(isTrustedDingTalkStreamUrl('ws://wss-open-connection.dingtalk.com/connect')).toBe(false);
    expect(isTrustedDingTalkStreamUrl('wss://user:pass@wss-open-connection.dingtalk.com/connect')).toBe(false);
    expect(isTrustedDingTalkStreamUrl('wss://wss-open-connection.dingtalk.com./connect')).toBe(false);
    expect(isTrustedDingTalkStreamUrl('wss://dingtalk.com.evil.com/connect')).toBe(false);
    expect(isTrustedDingTalkStreamUrl('wss://evildingtalk.com/connect')).toBe(false);

    // Loopback allowed ONLY with allowUnsafeTestUrl: true
    expect(isTrustedDingTalkStreamUrl('ws://127.0.0.1:9999/connect')).toBe(false);
    expect(isTrustedDingTalkStreamUrl('ws://localhost:9999/connect')).toBe(false);
    expect(isTrustedDingTalkStreamUrl('ws://127.0.0.1:9999/connect', true)).toBe(true);
    expect(isTrustedDingTalkStreamUrl('ws://localhost:9999/connect', true)).toBe(true);
    expect(isTrustedDingTalkStreamUrl('wss://dingtalk.com.evil.com/connect', true)).toBe(false);
  });
});

describe('DingTalkStreamClient & DingTalkGatewayManager local Bun.serve WS integration', () => {
  const activeServers: Array<ReturnType<typeof Bun.serve>> = [];
  const activeClients: DingTalkStreamClient[] = [];
  const activeManagers: DingTalkGatewayManager[] = [];

  afterEach(async () => {
    await Promise.allSettled(activeManagers.splice(0).map((m) => m.stopAll()));
    await Promise.allSettled(activeClients.splice(0).map((c) => c.stop()));
    for (const server of activeServers.splice(0)) {
      server.stop(true);
    }
  });

  test('open connection, ping/pong preserving opaque, message & card callbacks, and messageId LRU dedup', async () => {
    const openRequests: unknown[] = [];
    const dialTickets: string[] = [];
    const serverSockets: Array<Bun.ServerWebSocket<undefined>> = [];
    const receivedAcks: DingTalkStreamAck[] = [];

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/v1.0/gateway/connections/open' && req.method === 'POST') {
          openRequests.push(await req.json());
          return Response.json({
            endpoint: `ws://127.0.0.1:${srv.port}/connect`,
            ticket: 'tkt_live_12345',
          });
        }
        if (url.pathname === '/connect') {
          dialTickets.push(url.searchParams.get('ticket') ?? '');
          if (srv.upgrade(req)) return undefined;
          return new Response('upgrade failed', { status: 500 });
        }
        return new Response('not found', { status: 404 });
      },
      websocket: {
        open(ws) {
          serverSockets.push(ws);
        },
        message(_ws, message) {
          const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
          receivedAcks.push(JSON.parse(text) as DingTalkStreamAck);
        },
      },
    });
    activeServers.push(server);

    const messages: DingTalkBotMessagePayload[] = [];
    const cardActions: DingTalkCardCallbackPayload[] = [];

    const client = new DingTalkStreamClient({
      appKey: 'ding_app_1',
      appSecret: 'ding_secret_abc123',
      openEndpointUrl: `http://127.0.0.1:${server.port}/v1.0/gateway/connections/open`,
      allowUnsafeTestUrl: true,
      onMessage(payload) {
        messages.push(payload);
      },
      onCardAction(payload) {
        cardActions.push(payload);
        return { cardData: { cardParamMap: { status: 'approved' } } };
      },
    });
    activeClients.push(client);
    client.start();

    await waitFor(() => client.connected && serverSockets.length === 1);

    // 1. Open request + dialed ticket verified
    expect(openRequests).toHaveLength(1);
    expect((openRequests[0] as Record<string, unknown>).clientId).toBe('ding_app_1');
    expect(dialTickets).toEqual(['tkt_live_12345']);

    const ws = serverSockets[0]!;

    // 2. SYSTEM ping -> immediate 200 OK pong preserving opaque data
    const pingFrame: DingTalkStreamFrame = {
      specVersion: '1.0',
      type: 'SYSTEM',
      headers: { messageId: 'sys_ping_1', topic: 'ping', contentType: 'application/json' },
      data: JSON.stringify({ opaque: 'opaque-token-777' }),
    };
    ws.send(JSON.stringify(pingFrame));

    await waitFor(() => receivedAcks.some((a) => a.headers.messageId === 'sys_ping_1'));
    const pongAck = receivedAcks.find((a) => a.headers.messageId === 'sys_ping_1')!;
    expect(pongAck).toEqual({
      code: 200,
      headers: { contentType: 'application/json', messageId: 'sys_ping_1' },
      message: 'OK',
      data: JSON.stringify({ opaque: 'opaque-token-777' }),
    });
    expect(client.lastPingAt).toBeGreaterThan(0);

    // 3. CALLBACK bot message + duplicate messageId dedup
    const msgPayload: DingTalkBotMessagePayload = {
      msgId: 'dt_msg_1',
      msgtype: 'text',
      text: { content: 'hello dingtalk 钉钉测试' },
      conversationId: 'cid_1',
      conversationType: '1',
      senderStaffId: 'staff_alice',
    };
    const msgFrame: DingTalkStreamFrame = {
      specVersion: '1.0',
      type: 'CALLBACK',
      headers: { messageId: 'cb_msg_1', topic: DINGTALK_TOPIC_BOT_MESSAGE },
      data: JSON.stringify(msgPayload),
    };
    ws.send(JSON.stringify(msgFrame));
    ws.send(JSON.stringify(msgFrame)); // duplicate messageId

    await waitFor(() => receivedAcks.filter((a) => a.headers.messageId === 'cb_msg_1').length === 2);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text?.content).toBe('hello dingtalk 钉钉测试');

    // 4. CALLBACK interactive card action returning custom data
    const cardPayload: DingTalkCardCallbackPayload = {
      outTrackId: 'track_99',
      userId: 'staff_alice',
      content: JSON.stringify({ cardPrivateData: { actionIds: ['ka:allow:exec_99'] } }),
    };
    const cardFrame: DingTalkStreamFrame = {
      specVersion: '1.0',
      type: 'CALLBACK',
      headers: { messageId: 'cb_card_1', topic: DINGTALK_TOPIC_CARD_CALLBACK },
      data: JSON.stringify(cardPayload),
    };
    ws.send(JSON.stringify(cardFrame));

    await waitFor(() => receivedAcks.some((a) => a.headers.messageId === 'cb_card_1'));
    const cardAck = receivedAcks.find((a) => a.headers.messageId === 'cb_card_1')!;
    expect(cardActions).toHaveLength(1);
    expect(cardAck.code).toBe(200);
    expect(JSON.parse(cardAck.data)).toEqual({ cardData: { cardParamMap: { status: 'approved' } } });
  });

  test('refuses spoofed Stream WebSocket URL and marks client fatal without dialing', async () => {
    const errors: Error[] = [];
    const states: DingTalkStreamClientState[] = [];

    const client = new DingTalkStreamClient({
      appKey: 'ding_spoof',
      appSecret: 'ding_secret_hidden',
      fetchFn: async () =>
        Response.json({
          endpoint: 'wss://dingtalk.com.evil.com/connect',
          ticket: 'tkt_spoof',
        }),
      onError(err) {
        errors.push(err);
      },
      onStateChange(s) {
        states.push(s);
      },
    });
    activeClients.push(client);
    client.start();

    await waitFor(() => client.fatal);
    expect(client.state).toBe('fatal');
    expect(states).toContain('fatal');
    expect(errors[0]?.message).toContain('untrusted');
    expect(errors[0]?.message).not.toContain('ding_secret_hidden');
  });

  test('reconnects cleanly on SYSTEM disconnect and stops fatally on auth error', async () => {
    let connections = 0;
    const serverSockets: Array<Bun.ServerWebSocket<undefined>> = [];

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/v1.0/gateway/connections/open') {
          return Response.json({
            endpoint: `ws://127.0.0.1:${srv.port}/connect`,
            ticket: `tkt_${connections + 1}`,
          });
        }
        if (url.pathname === '/connect') {
          if (srv.upgrade(req)) return undefined;
          return new Response('upgrade failed', { status: 500 });
        }
        return new Response('not found', { status: 404 });
      },
      websocket: {
        open(ws) {
          connections += 1;
          serverSockets.push(ws);
        },
        message() {},
      },
    });
    activeServers.push(server);

    const client = new DingTalkStreamClient({
      appKey: 'ding_reconn',
      appSecret: 'ding_sec_reconn',
      openEndpointUrl: `http://127.0.0.1:${server.port}/v1.0/gateway/connections/open`,
      allowUnsafeTestUrl: true,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 60,
    });
    activeClients.push(client);
    client.start();

    await waitFor(() => connections === 1 && client.connected);

    // Send SYSTEM disconnect -> client must reconnect cleanly
    const disconnectFrame: DingTalkStreamFrame = {
      specVersion: '1.0',
      type: 'SYSTEM',
      headers: { messageId: 'sys_disc_1', topic: 'disconnect' },
      data: '{}',
    };
    serverSockets[0]!.send(JSON.stringify(disconnectFrame));

    await waitFor(() => connections === 2 && client.connected);

    // Auth error test
    const authErrors: Error[] = [];
    const badClient = new DingTalkStreamClient({
      appKey: 'ding_bad',
      appSecret: 'secret_never_leak_999',
      fetchFn: async () =>
        new Response(
          JSON.stringify({ code: 'InvalidClientIdOrSecret', message: 'secret_never_leak_999 invalid' }),
          { status: 401 },
        ),
      onError(err) {
        authErrors.push(err);
      },
    });
    activeClients.push(badClient);
    badClient.start();
    await waitFor(() => badClient.fatal);
    expect(badClient.state).toBe('fatal');
    expect(authErrors[0]?.message).not.toContain('secret_never_leak_999');
  });

  test('DingTalkGatewayManager syncInstalls reconciles additions, rotations, removals, and stopAll()', async () => {
    let openCount = 0;
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/v1.0/gateway/connections/open') {
          openCount += 1;
          return Response.json({
            endpoint: `ws://127.0.0.1:${srv.port}/connect`,
            ticket: `tkt_mgr_${openCount}`,
          });
        }
        if (url.pathname === '/connect') {
          if (srv.upgrade(req)) return undefined;
          return new Response('upgrade failed', { status: 500 });
        }
        return new Response('not found', { status: 404 });
      },
      websocket: {
        message() {},
      },
    });
    activeServers.push(server);

    const openUrl = `http://127.0.0.1:${server.port}/v1.0/gateway/connections/open`;
    const manager = new DingTalkGatewayManager({
      clientDefaults: { allowUnsafeTestUrl: true, reconnectBaseDelayMs: 20 },
    });
    activeManagers.push(manager);

    await manager.syncInstalls([
      { appKey: 'app_a', appSecret: 'sec_a1', openEndpointUrl: openUrl },
      { appKey: 'app_b', appSecret: 'sec_b1', openEndpointUrl: openUrl },
    ]);
    await waitFor(
      () => Boolean(manager.getClient('app_a')?.connected && manager.getClient('app_b')?.connected),
    );
    expect(manager.activeAppKeys().sort()).toEqual(['app_a', 'app_b']);

    // Rotate secret on app_a and remove app_b
    const oldAppA = manager.getClient('app_a')!;
    const oldAppB = manager.getClient('app_b')!;
    await manager.syncInstalls([{ appKey: 'app_a', appSecret: 'sec_a2', openEndpointUrl: openUrl }]);
    await waitFor(() => Boolean(manager.getClient('app_a')?.connected));
    expect(oldAppA.state).toBe('stopped');
    expect(oldAppB.state).toBe('stopped');
    expect(manager.getClient('app_a')).not.toBe(oldAppA);
    expect(manager.activeAppKeys()).toEqual(['app_a']);

    const newAppA = manager.getClient('app_a')!;
    await manager.stopAll();
    expect(newAppA.state).toBe('stopped');
    expect(manager.activeAppKeys()).toEqual([]);
  });
});
