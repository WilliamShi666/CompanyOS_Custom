import { afterEach, describe, expect, jest, test } from 'bun:test';
import {
  WS_PROACTIVE_ROTATE_CLOSE_CODE,
  WS_PROACTIVE_ROTATE_CLOSE_REASON,
  armPreviewWsAccessRecheck,
  previewWsHandlers,
  recheckOpenPreviewWs,
  stopPreviewWsAccessRecheck,
  stopPreviewWsKeepalive,
  stopPreviewWsRotation,
  stripPtyReplayOverlap,
  type PreviewWsData,
} from './ws-proxy';

afterEach(() => {
  jest.useRealTimers();
});

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

class FakeUpstreamSocket {
  readyState: number = WebSocket.CONNECTING;
  binaryType = 'arraybuffer';
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  sent: Array<unknown> = [];
  closedWith: Array<{ code?: number; reason?: string }> = [];

  constructor(
    public readonly url: string,
    public readonly headers: Record<string, string>,
  ) {}

  open(): void {
    this.readyState = WebSocket.OPEN;
    this.onopen?.();
  }

  emitMessage(data: string | ArrayBuffer): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  emitError(): void {
    this.readyState = WebSocket.CLOSED;
    this.onerror?.();
  }

  emitClose(code: number, reason = ''): void {
    this.readyState = WebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = WebSocket.CLOSED;
    this.closedWith.push({ code, reason });
  }
}

describe('preview WebSocket proactive rotation (C1 58s ACS hard-cut mitigation)', () => {
  test('Tier A PTY performs dual-socket swap at 48_000 ms, deduplicates replay overlap, and stays open past 120s', async () => {
    jest.useFakeTimers();
    const createdSockets: FakeUpstreamSocket[] = [];
    const clientSent: Array<unknown> = [];
    const clientCloses: Array<{ code?: number; reason?: string }> = [];
    let refreshCount = 0;

    const state: PreviewWsData = {
      type: 'preview-ws',
      url: 'wss://8000-sbx1.cn-hangzhou.sandbox.aliyuncs.com/kortix/pty/p1/connect?cursor=0',
      headers: { 'e2b-traffic-access-token': 'tok-1' },
      remainingPath: '/kortix/pty/p1/connect',
      proactiveRotateMs: 48_000,
      refreshUpstream: async () => {
        refreshCount += 1;
        return {
          url: `wss://8000-sbx1.cn-hangzhou.sandbox.aliyuncs.com/kortix/pty/p1/connect?cursor=${refreshCount}`,
          headers: { 'e2b-traffic-access-token': `tok-${refreshCount + 1}` },
        };
      },
      createUpstreamWebSocket: (url, headers) => {
        const sock = new FakeUpstreamSocket(url, headers);
        createdSockets.push(sock);
        return sock as unknown as WebSocket;
      },
    };

    const ws = {
      data: state,
      send: (d: unknown) => clientSent.push(d),
      close: (code?: number, reason?: string) => clientCloses.push({ code, reason }),
    };

    previewWsHandlers.open(ws as never);
    expect(createdSockets).toHaveLength(1);
    createdSockets[0]!.open();
    createdSockets[0]!.emitMessage('prompt$ echo hi\r\nhi\r\nprompt$ ');

    // Advance to 48_000 ms -> Tier A opens WS #2 in parallel without closing client WS
    jest.advanceTimersByTime(48_000);
    await flush();
    expect(refreshCount).toBe(1);
    expect(createdSockets).toHaveLength(2);
    expect(clientCloses).toEqual([]);

    // WS #2 opens and replays scrollback + new output -> overlap stripped cleanly
    createdSockets[1]!.open();
    expect(createdSockets[0]!.closedWith).toEqual([{ code: 1000, reason: 'upstream-rotate' }]);
    createdSockets[1]!.emitMessage('prompt$ echo hi\r\nhi\r\nprompt$ next\r\n');
    expect(clientSent).toEqual(['prompt$ echo hi\r\nhi\r\nprompt$ ', 'next\r\n']);

    // Second rotation cycle at +48_000 ms (t=96_000 ms total, past ACS 58s cut!)
    jest.advanceTimersByTime(48_000);
    await flush();
    expect(refreshCount).toBe(2);
    expect(createdSockets).toHaveLength(3);
    createdSockets[2]!.open();
    expect(createdSockets[1]!.closedWith).toEqual([{ code: 1000, reason: 'upstream-rotate' }]);
    expect(clientCloses).toEqual([]);

    previewWsHandlers.close(ws as never);
  });

  test('Tier A falls back to 4090 upstream-rotate close if nextUpstream fails handshake within 5s', async () => {
    jest.useFakeTimers();
    const createdSockets: FakeUpstreamSocket[] = [];
    const clientCloses: Array<{ code?: number; reason?: string }> = [];

    const state: PreviewWsData = {
      type: 'preview-ws',
      url: 'wss://8000-sbx1.cn-hangzhou.sandbox.aliyuncs.com/kortix/pty/p1/connect',
      headers: {},
      remainingPath: '/kortix/pty/p1/connect',
      proactiveRotateMs: 48_000,
      refreshUpstream: async () => ({
        url: 'wss://8000-sbx1.cn-hangzhou.sandbox.aliyuncs.com/kortix/pty/p1/connect',
        headers: {},
      }),
      createUpstreamWebSocket: (url, headers) => {
        const sock = new FakeUpstreamSocket(url, headers);
        createdSockets.push(sock);
        return sock as unknown as WebSocket;
      },
    };

    const ws = {
      data: state,
      send: () => {},
      close: (code?: number, reason?: string) => clientCloses.push({ code, reason }),
    };

    previewWsHandlers.open(ws as never);
    createdSockets[0]!.open();

    jest.advanceTimersByTime(48_000);
    await flush();
    expect(createdSockets).toHaveLength(2);

    // Next upstream stalls for 5_000 ms -> handshake timeout triggers 4090 fallback
    jest.advanceTimersByTime(5_000);
    await flush();
    expect(clientCloses).toEqual([
      { code: WS_PROACTIVE_ROTATE_CLOSE_CODE, reason: WS_PROACTIVE_ROTATE_CLOSE_REASON },
    ]);
    stopPreviewWsKeepalive(state);
    stopPreviewWsRotation(state);
  });

  test('Tier B stateful stream (voxl:6901 / Chrome bridge) closes with 4090 upstream-rotate at 48_000 ms', async () => {
    jest.useFakeTimers();
    const createdSockets: FakeUpstreamSocket[] = [];
    const clientCloses: Array<{ code?: number; reason?: string }> = [];

    const state: PreviewWsData = {
      type: 'preview-ws',
      url: 'wss://6901-sbx1.cn-hangzhou.sandbox.aliyuncs.com/ws',
      headers: { 'e2b-traffic-access-token': 'tok-1' },
      remainingPath: '/ws',
      proactiveRotateMs: 48_000,
      refreshUpstream: async () => ({ url: 'wss://unused', headers: {} }),
      createUpstreamWebSocket: (url, headers) => {
        const sock = new FakeUpstreamSocket(url, headers);
        createdSockets.push(sock);
        return sock as unknown as WebSocket;
      },
    };

    const ws = {
      data: state,
      send: () => {},
      close: (code?: number, reason?: string) => clientCloses.push({ code, reason }),
    };

    previewWsHandlers.open(ws as never);
    createdSockets[0]!.open();

    jest.advanceTimersByTime(47_999);
    expect(clientCloses).toEqual([]);
    jest.advanceTimersByTime(1);
    await flush();

    expect(createdSockets).toHaveLength(1);
    expect(createdSockets[0]!.closedWith).toEqual([{ code: 1000, reason: 'upstream-rotate' }]);
    expect(clientCloses).toEqual([{ code: 4090, reason: 'upstream-rotate' }]);
  });

  test('access revocation (4403) during pending Tier A swap closes both active and nextUpstream and clears timers', async () => {
    jest.useFakeTimers();
    const createdSockets: FakeUpstreamSocket[] = [];
    const clientCloses: Array<{ code?: number; reason?: string }> = [];
    let allowed = true;

    const state: PreviewWsData = {
      type: 'preview-ws',
      url: 'wss://8000-sbx1.cn-hangzhou.sandbox.aliyuncs.com/kortix/pty/p1/connect',
      headers: {},
      remainingPath: '/kortix/pty/p1/connect',
      proactiveRotateMs: 48_000,
      accessCheck: async () => allowed,
      refreshUpstream: async () => ({
        url: 'wss://8000-sbx1.cn-hangzhou.sandbox.aliyuncs.com/kortix/pty/p1/connect',
        headers: {},
      }),
      createUpstreamWebSocket: (url, headers) => {
        const sock = new FakeUpstreamSocket(url, headers);
        createdSockets.push(sock);
        return sock as unknown as WebSocket;
      },
    };

    const ws = {
      data: state,
      send: () => {},
      close: (code?: number, reason?: string) => clientCloses.push({ code, reason }),
    };

    previewWsHandlers.open(ws as never);
    armPreviewWsAccessRecheck(ws as never);
    createdSockets[0]!.open();

    jest.advanceTimersByTime(48_000);
    await flush();
    expect(createdSockets).toHaveLength(2);
    expect(state.nextUpstream).toBeDefined();

    allowed = false;
    await recheckOpenPreviewWs();
    await flush();

    expect(clientCloses).toEqual([{ code: 4403, reason: 'access revoked' }]);
    expect(createdSockets[0]!.closedWith).toHaveLength(1);
    expect(createdSockets[1]!.closedWith).toHaveLength(1);
    expect(state.nextUpstream).toBeUndefined();
    expect(state.rotateTimer).toBeUndefined();
    stopPreviewWsAccessRecheck(state);
  });

  test('stripPtyReplayOverlap handles exact match, prefix overlap, and completely new output', () => {
    expect(stripPtyReplayOverlap('abc\ndef\n', 'abc\ndef\n')).toBe('');
    expect(stripPtyReplayOverlap('abc\ndef\n', 'def\nghi\n')).toBe('ghi\n');
    expect(stripPtyReplayOverlap('abc\n', 'xyz\n')).toBe('xyz\n');
  });
});
