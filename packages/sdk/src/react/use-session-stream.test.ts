import { afterEach, describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { createElement } from 'react';
import { act, create } from 'react-test-renderer';
import {
  __resetSandboxConnectionOwnerForTests,
  claimSandboxConnection,
  useSandboxConnectionStore,
} from '../browser/stores/sandbox-connection-store';
import { configureKortix } from '../core/http/config';
import type { RuntimeEventMessage } from '../core/runtime/runtime-rest-client';
import { __resetSessionControlStreamsForTests, openSessionStream } from '../core/session/control-stream';
import { onSessionStopped } from '../core/http/session-stopped';
import { sessionStartKey } from '../core/rest/projects-client';
import { qk } from './query-keys';
import { applySessionControlFrame, patchCachedSessionTitle, useSessionStream, useSessionStreamEnded, useSessionStreamMultiAgent } from './use-session-stream';

const P = 'p1';
const S = 's1';
const frame = (type: string, payload: unknown, cseq = 1) => ({ type, payload, cseq, cepoch: 'capi_a', at: 1 });

describe('applySessionControlFrame', () => {
  test('a turn frame writes the /turn cache entry with the server verdict, stamped at arrival', () => {
    const client = new QueryClient();
    const working = { state: 'working', since: null, turn_token: 't1', pending_delivery: false };
    applySessionControlFrame(client, P, S, frame('kortix.control.turn', { known: true, turns: [], working }), {}, 42);
    expect(client.getQueryData<unknown>(qk.project.sessionTurn(P, S))).toEqual({ turns: [], working, atMs: 42 });
  });

  // F-025: the sidebar row reads `session.working` from the list caches, which
  // refresh on a 60 s poll. The turn frame is the server's verdict for that same
  // field, so it lands on the session's cached rows the moment it arrives.
  test('a turn frame puts the server verdict on this session\'s cached list and detail rows', () => {
    const client = new QueryClient();
    const busy = { state: 'working', since: '2026-11-12T13:25:00.000Z', turn_token: 't1', pending_delivery: false };
    const idle = { state: 'idle', since: null, turn_token: null, pending_delivery: false };
    const other = { session_id: 's2', status: 'running', working: busy };
    const pagedKey = qk.project.sessionsPaged(P, 'visible', { parent: 'root', startedBy: 'me' });
    client.setQueryData(pagedKey, {
      pages: [{ items: [{ session_id: S, status: 'running', working: busy }, other], next_cursor: null }],
      pageParams: [null],
    });
    client.setQueryData(qk.project.sessions(P), [{ session_id: S, status: 'running', working: busy }]);
    client.setQueryData(qk.project.session(P, S), { session_id: S, status: 'running', working: busy });

    applySessionControlFrame(client, P, S, frame('kortix.control.turn', { known: true, turns: [], working: idle }), {}, 5);

    const paged = client.getQueryData<{ pages: Array<{ items: Array<{ session_id: string; working: unknown }> }> }>(pagedKey);
    expect(paged?.pages[0]?.items[0]?.working).toEqual(idle);
    expect(paged?.pages[0]?.items[1]).toBe(other);
    expect(client.getQueryData<Array<{ working: unknown }>>(qk.project.sessions(P))?.[0]?.working).toEqual(idle);
    expect(client.getQueryData<{ working: unknown }>(qk.project.session(P, S))?.working).toEqual(idle);

    // An unchanged verdict (the server re-sends every 20 s) keeps the cache identity.
    const before = client.getQueryData<unknown>(pagedKey);
    applySessionControlFrame(client, P, S, frame('kortix.control.turn', { known: true, turns: [], working: { ...idle } }, 2), {}, 6);
    expect(client.getQueryData<unknown>(pagedKey)).toBe(before);
  });

  test('a turn frame without a verdict leaves the cached rows alone', () => {
    const client = new QueryClient();
    const busy = { state: 'working', since: null, turn_token: 't1', pending_delivery: false };
    const row = { session_id: S, status: 'running', working: busy };
    client.setQueryData(qk.project.session(P, S), row);
    applySessionControlFrame(client, P, S, frame('kortix.control.turn', { known: true, turns: [] }), {}, 5);
    expect(client.getQueryData<unknown>(qk.project.session(P, S))).toBe(row);
  });

  test('a turn frame writes the caller\'s can_stop when the server sends one', () => {
    const client = new QueryClient();
    const turns = [{ turn_token: 't1', state: 'active', message_id: 'm1' }];
    applySessionControlFrame(client, P, S, frame('kortix.control.turn', { known: true, turns, can_stop: false }), {}, 7);
    expect(client.getQueryData<{ can_stop?: boolean }>(qk.project.sessionTurn(P, S))?.can_stop).toBe(false);
  });

  // The control stream is one broadcast per session, so a frame may carry no
  // per-caller answer. The `/turn` read's answer holds while the SAME turns stay
  // open; once they change, the old answer is about another run and is dropped.
  test('a turn frame without can_stop keeps the last answer only while the same turns are open', () => {
    const client = new QueryClient();
    const key = qk.project.sessionTurn(P, S);
    const turns = [{ turn_token: 't1', state: 'active', message_id: 'm1' }];
    client.setQueryData(key, { turns, can_stop: false, atMs: 1 });
    applySessionControlFrame(client, P, S, frame('kortix.control.turn', { known: true, turns }), {}, 2);
    expect(client.getQueryData<{ can_stop?: boolean }>(key)?.can_stop).toBe(false);

    const next = [{ turn_token: 't2', state: 'active', message_id: 'm2' }];
    applySessionControlFrame(client, P, S, frame('kortix.control.turn', { known: true, turns: next }, 2), {}, 3);
    expect(client.getQueryData<unknown>(key)).toEqual({ turns: next, atMs: 3 });
  });

  test('a session frame patches the title; a moved secrets version refreshes providers once', async () => {
    const client = new QueryClient();
    client.setQueryData(qk.project.session(P, S), { session_id: S, name: 'New session' });
    const memory: { secretsRev?: string } = {};
    applySessionControlFrame(client, P, S, frame('kortix.control.session', { known: true, title: 'Sea', secrets_rev: '1:a' }), memory);
    expect(client.getQueryData<{ name: string }>(qk.project.session(P, S))?.name).toBe('Sea');
    client.setQueryData(qk.project.secrets(P), ['old']);
    applySessionControlFrame(client, P, S, frame('kortix.control.session', { known: true, title: 'Sea', secrets_rev: '1:a' }, 2), memory);
    expect(client.getQueryState(qk.project.secrets(P))?.isInvalidated).toBe(false);
    applySessionControlFrame(client, P, S, frame('kortix.control.session', { known: true, title: 'Sea', secrets_rev: '2:b' }, 3), memory);
    expect(client.getQueryState(qk.project.secrets(P))?.isInvalidated).toBe(true);
  });

  test('a changed model pin re-reads the session row; the first frame does not', () => {
    const client = new QueryClient();
    client.setQueryData(qk.project.session(P, S), { session_id: S, name: 'Sea' });
    const memory: { modelRev?: string } = {};
    const session = (model_rev: string, n = 1) =>
      frame('kortix.control.session', { known: true, title: 'Sea', secrets_rev: '1:a', model_rev }, n);
    applySessionControlFrame(client, P, S, session('kortix/codex/gpt-6.1-sol:explicit'), memory);
    applySessionControlFrame(client, P, S, session('kortix/codex/gpt-6.1-sol:explicit', 2), memory);
    expect(client.getQueryState(qk.project.session(P, S))?.isInvalidated).toBe(false);
    applySessionControlFrame(client, P, S, session('kortix/deepseek-v4.1-flash:fallback', 3), memory);
    expect(client.getQueryState(qk.project.session(P, S))?.isInvalidated).toBe(true);
  });

  test('a runtime frame is stored; a changed box row re-reads /start, the first one does not', () => {
    const client = new QueryClient();
    client.setQueryData(sessionStartKey(P, S), { stage: 'starting' });
    const memory: { runtimeKey?: string } = {};
    const runtime = { sandbox_status: 'provisioning', external_id: 'box', waking: true, stop_reason: null, wake_ladder: { status: 'waking' } };
    applySessionControlFrame(client, P, S, frame('kortix.control.runtime', runtime), memory);
    expect(client.getQueryData<unknown>(qk.project.sessionRuntimeControl(P, S))).toEqual(runtime);
    expect(client.getQueryState(sessionStartKey(P, S))?.isInvalidated).toBe(false);
    applySessionControlFrame(client, P, S, frame('kortix.control.runtime', { ...runtime, sandbox_status: 'active', waking: false }, 2), memory);
    expect(client.getQueryState(sessionStartKey(P, S))?.isInvalidated).toBe(true);
  });

  // Finding 16: every box-row change cancelled the in-flight `/start` long-poll
  // and sent a new one: a new session sent 4 `/start` in 1.6 s.
  test('box-row changes while the /start long-poll is in flight send no second /start; a Stop still re-reads at once', async () => {
    const client = new QueryClient();
    // The prefetch's first answer is cached; the page's long-poll is in flight.
    client.setQueryData(sessionStartKey(P, 's_longpoll'), { stage: 'provisioning' });
    const signals: AbortSignal[] = [];
    const answers: ((value: unknown) => void)[] = [];
    const observer = new QueryObserver(client, {
      queryKey: sessionStartKey(P, 's_longpoll'),
      queryFn: ({ signal }) => {
        signals.push(signal);
        return new Promise((resolve) => answers.push(resolve));
      },
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      const memory: { runtimeKey?: string } = {};
      const row = { sandbox_status: 'provisioning', external_id: 'box', waking: true, stop_reason: null };
      applySessionControlFrame(client, P, 's_longpoll', frame('kortix.control.runtime', row), memory);
      applySessionControlFrame(client, P, 's_longpoll', frame('kortix.control.runtime', { ...row, external_id: 'box2' }, 2), memory);
      applySessionControlFrame(client, P, 's_longpoll', frame('kortix.control.runtime', { ...row, sandbox_status: 'active', waking: false }, 3), memory);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(false);

      answers[0]!({ stage: 'starting' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(signals).toHaveLength(1);

      // A Stop: the next poll must report it now, so an in-flight long-poll yields.
      void client.fetchQuery({ queryKey: sessionStartKey(P, 's_longpoll') }).catch(() => {});
      expect(signals).toHaveLength(2);
      applySessionControlFrame(
        client,
        P,
        's_longpoll',
        frame('kortix.control.runtime', { ...row, sandbox_status: 'stopped', waking: false, stop_reason: 'manual' }, 4),
        memory,
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(signals[1]!.aborted).toBe(true);
      expect(signals).toHaveLength(3);
    } finally {
      unsubscribe();
    }
  });

  test('a user Stop made elsewhere counts as this tab\'s own Stop; a park or a wake does not', () => {
    const client = new QueryClient();
    const stopped: string[] = [];
    const off = onSessionStopped((id) => stopped.push(id));
    const memory: { runtimeKey?: string } = {};
    const live = { sandbox_status: 'active', external_id: 'box', waking: false, stop_reason: null };
    applySessionControlFrame(client, P, S, frame('kortix.control.runtime', live), memory);
    applySessionControlFrame(client, P, S, frame('kortix.control.runtime', { ...live, sandbox_status: 'stopped', stop_reason: 'idle_grace' }, 2), memory);
    expect(stopped).toEqual([]);
    applySessionControlFrame(client, P, S, frame('kortix.control.runtime', live, 3), memory);
    applySessionControlFrame(client, P, S, frame('kortix.control.runtime', { ...live, sandbox_status: 'stopped', external_id: null, stop_reason: 'manual' }, 4), memory);
    expect(stopped).toEqual([S]);
    off();
  });

  test('an audit frame stores the watermark a host re-reads its audit list on', () => {
    const client = new QueryClient();
    const watermark = { known: true, pending: 1, latest_at: '2026-10-06T10:00:00.000Z', latest_resolved_at: null };
    applySessionControlFrame(client, P, S, frame('kortix.control.audit', watermark), {});
    expect(client.getQueryData<unknown>(qk.project.sessionAuditWatermark(P, S))).toEqual(watermark);
  });

  // A newer API may send a control type this SDK does not know (see
  // `SessionControlFrame.type`). It must stay ignored: no cache write, no
  // refetch, and the caller's memory is untouched.
  test('a control frame type this SDK does not know is ignored', () => {
    const client = new QueryClient();
    client.setQueryData(qk.project.session(P, S), { session_id: S, name: 'New session' });
    const memory: { secretsRev?: string; runtimeKey?: string; modelRev?: string } = {};
    applySessionControlFrame(
      client,
      P,
      S,
      frame('kortix.control.unknown', { known: true, title: 'Sea', turns: [], sandbox_status: 'up', pending: 1 }),
      memory,
      1,
    );
    expect(client.getQueryData(qk.project.sessionTurn(P, S))).toBeUndefined();
    expect(client.getQueryData(qk.project.sessionRuntimeControl(P, S))).toBeUndefined();
    expect(client.getQueryData(qk.project.sessionAuditWatermark(P, S))).toBeUndefined();
    expect(client.getQueryState(qk.project.session(P, S))?.isInvalidated).toBe(false);
    expect(memory).toEqual({});
  });
});

describe('applySessionControlFrame keeps board_state with working (audit finding 06)', () => {
  // `working` and `board_state` are one verdict. The frame patched only
  // `working`, so a row that read `board_state` still said "Working".
  const idle = { state: 'idle', since: null, turn_token: null, pending_delivery: false };
  const busy = { state: 'working', since: '2026-11-15T10:00:00.000Z', turn_token: 't2', pending_delivery: false };
  const row = (fields: Record<string, unknown>) => ({ session_id: S, status: 'running', ...fields });
  const boardOf = (client: QueryClient) =>
    client.getQueryData<{ board_state?: string; work_state?: string }>(qk.project.session(P, S));

  test('a turn that ended with an answer reads completed', () => {
    const client = new QueryClient();
    client.setQueryData(qk.project.session(P, S), row({ working: busy, board_state: 'working', work_state: 'running' }));
    const lastEnded = { turn_token: 't2', end_reason: 'completed', ended_at: '2026-11-15T10:01:00.000Z' };
    applySessionControlFrame(client, P, S, frame('kortix.control.turn', { known: true, turns: [], working: idle, last_ended: lastEnded }), {}, 5);
    expect(boardOf(client)?.board_state).toBe('completed');
    expect(boardOf(client)?.work_state).toBe('completed');
  });

  test('a turn that failed reads failed; an end the frame does not explain reads idle', () => {
    const client = new QueryClient();
    client.setQueryData(qk.project.session(P, S), row({ working: busy, board_state: 'working' }));
    const failed = { turn_token: 't2', end_reason: 'failed', ended_at: null };
    applySessionControlFrame(client, P, S, frame('kortix.control.turn', { known: true, turns: [], working: idle, last_ended: failed }), {}, 5);
    expect(boardOf(client)?.board_state).toBe('failed');

    const other = new QueryClient();
    other.setQueryData(qk.project.session(P, S), row({ working: busy, board_state: 'working' }));
    applySessionControlFrame(other, P, S, frame('kortix.control.turn', { known: true, turns: [], working: idle }), {}, 5);
    expect(boardOf(other)?.board_state).toBe('idle');
  });

  test('a new turn reads working; a row that waits for its person stays needs_input', () => {
    const client = new QueryClient();
    client.setQueryData(qk.project.session(P, S), row({ working: idle, board_state: 'completed' }));
    applySessionControlFrame(client, P, S, frame('kortix.control.turn', { known: true, turns: [], working: busy }), {}, 5);
    expect(boardOf(client)?.board_state).toBe('working');

    const asking = new QueryClient();
    asking.setQueryData(qk.project.session(P, S), row({ working: idle, board_state: 'needs_input', attention: 'question' }));
    applySessionControlFrame(asking, P, S, frame('kortix.control.turn', { known: true, turns: [], working: busy }), {}, 5);
    expect(boardOf(asking)?.board_state).toBe('needs_input');
  });

  test('a settled row keeps its board state when the verdict says idle again', () => {
    const client = new QueryClient();
    client.setQueryData(qk.project.session(P, S), row({ working: { ...idle, since: 'x' }, board_state: 'stopped' }));
    applySessionControlFrame(client, P, S, frame('kortix.control.turn', { known: true, turns: [], working: idle }), {}, 5);
    expect(boardOf(client)?.board_state).toBe('stopped');
  });
});

describe('patchCachedSessionTitle', () => {
  test('KRTX-5046: nested and legacy rows keep compatibility and no-op identities', () => {
    const client = new QueryClient();
    const nestedKey = [...qk.project.session(P, S), 'prompts'];
    const legacyKey = qk.project.session(P, 'legacy');
    const sparseKey = [...qk.project.session(P, S), 'messages'];
    const emptyPage = { cursor: 'synthetic' };
    client.setQueryData<unknown>(sparseKey, { pages: [emptyPage, { items: [{ sessionId: S, name: 'Old' }] }] });
    const childKey = [...qk.project.sessionsScope(P), 'list-children', 'parent', ''];
    const untouched = { session_id: 'other', name: 'Other' };
    client.setQueryData<unknown>(nestedKey, [{ session_id: S, name: 'Old' }, untouched]);
    client.setQueryData<unknown>(legacyKey, { sessionId: S, name: 'Old' });
    client.setQueryData<unknown>(childKey, [{ session_id: S, name: 'Old', custom_name: '  ' }, untouched]);
    patchCachedSessionTitle(client, P, S, 'Sea');
    expect(client.getQueryData<unknown>(nestedKey)).toEqual([{ session_id: S, name: 'Sea' }, untouched]);
    expect(client.getQueryData<unknown>(legacyKey)).toEqual({ sessionId: S, name: 'Sea' });
    expect(client.getQueryData<unknown>(childKey)).toEqual([{ session_id: S, name: 'Sea', custom_name: '  ' }, untouched]);
    expect(client.getQueryData<unknown>(sparseKey)).toEqual({ pages: [emptyPage, { items: [{ sessionId: S, name: 'Sea' }] }] });
    const nested = client.getQueryData<unknown>(nestedKey);
    const legacy = client.getQueryData<unknown>(legacyKey);
    const children = client.getQueryData<unknown>(childKey);
    patchCachedSessionTitle(client, P, S, 'Sea');
    expect(client.getQueryData<unknown>(nestedKey)).toBe(nested);
    expect(client.getQueryData<unknown>(legacyKey)).toBe(legacy);
    expect(client.getQueryData<unknown>(childKey)).toBe(children);
  });

  test('patches flat and paged lists and the detail; never a user-named row or another session', () => {
    const client = new QueryClient();
    client.setQueryData(qk.project.sessions(P), [
      { session_id: S, name: 'New session' },
      { session_id: 'other', name: 'Other' },
    ]);
    client.setQueryData(qk.project.sessionsPaged(P), { pages: [{ items: [{ session_id: S, name: 'New session' }] }], pageParams: [] });
    client.setQueryData(qk.project.session(P, S), { session_id: S, name: 'Mine', custom_name: 'Mine' });
    patchCachedSessionTitle(client, P, S, 'Sea');
    expect(client.getQueryData<unknown>(qk.project.sessions(P))).toEqual([
      { session_id: S, name: 'Sea' },
      { session_id: 'other', name: 'Other' },
    ]);
    expect(client.getQueryData<{ pages: Array<{ items: Array<{ name: string }> }> }>(qk.project.sessionsPaged(P))?.pages[0]?.items[0]?.name).toBe('Sea');
    expect(client.getQueryData<{ name: string }>(qk.project.session(P, S))?.name).toBe('Mine');
  });
});

describe('useSessionStream', () => {
  afterEach(() => __resetSessionControlStreamsForTests());

  test('a page that returns to a control-only stream is stream driven when the upgrade starts, with no new frame', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let push: (frame: Record<string, unknown>) => void = () => {};
    configureKortix({
      backendUrl: 'http://kortix.invalid/v1',
      getToken: async () => 'token',
      eventStreamTransport: async function* (request: { url: string; signal: AbortSignal }) {
        const pending: RuntimeEventMessage[] = [];
        let wake: () => void = () => {};
        push = (frame) => {
          pending.push({ data: JSON.stringify(frame) });
          wake();
        };
        let ended = false;
        request.signal.addEventListener('abort', () => {
          ended = true;
          wake();
        });
        while (!ended) {
          if (pending.length === 0) await new Promise<void>((resolve) => (wake = resolve));
          while (pending.length > 0) yield pending.shift()!;
        }
      },
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

    // The page left: only the watch holds the stream, and it reconnected control-only.
    const firstPage = openSessionStream({ projectId: 'P1', sessionId: 'S1', runtime: true, schema: 'v2' });
    const watch = openSessionStream({ projectId: 'P1', sessionId: 'S1' });
    await settle();
    push({ channel: 'control', cepoch: 'capi_t', cseq: 1, type: 'kortix.control.session', at: 1, payload: { known: true } });
    await settle();
    firstPage.close();
    await settle();

    const client = new QueryClient();
    function Page() {
      useSessionStream('P1', 'S1');
      return null;
    }
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client }, createElement(Page)));
      await settle();
    });
    expect(useSandboxConnectionStore.getState().streamDriven).toBe(true);

    await act(async () => renderer.unmount());
    expect(useSandboxConnectionStore.getState().streamDriven).toBe(false);
    watch.close();
  });
});

describe('useSessionStream with two sessions mounted', () => {
  afterEach(() => {
    __resetSessionControlStreamsForTests();
    __resetSandboxConnectionOwnerForTests();
  });

  test('the store follows the session that owns it: another session cannot change it, and its unmount does not stop the stream driving it', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const pushers = new Map<string, (frame: Record<string, unknown>) => void>();
    configureKortix({
      backendUrl: 'http://kortix.invalid/v1',
      getToken: async () => 'token',
      eventStreamTransport: async function* (request: { url: string; signal: AbortSignal }) {
        const session = new URL(request.url).pathname.split('/')[5]!;
        const pending: RuntimeEventMessage[] = [];
        let wake: () => void = () => {};
        pushers.set(session, (frame) => {
          pending.push({ data: JSON.stringify(frame) });
          wake();
        });
        let ended = false;
        request.signal.addEventListener('abort', () => {
          ended = true;
          wake();
        });
        while (!ended) {
          if (pending.length === 0) await new Promise<void>((resolve) => (wake = resolve));
          while (pending.length > 0) yield pending.shift()!;
        }
      },
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    const sessionFrame = { channel: 'control', cepoch: 'capi_t', cseq: 1, type: 'kortix.control.session', at: 1, payload: { known: true } };
    const healthy = { channel: 'stream', type: 'kortix.runtime.health', health: { status: 'ok', harness: { ready: true } } };
    const down = { channel: 'stream', type: 'kortix.runtime.status', state: 'down', reason: 'daemon_503' };

    const client = new QueryClient();
    function Session({ id }: { id: string }) {
      useSessionStream('P1', id);
      return null;
    }
    const tree = (ids: string[]) =>
      createElement(QueryClientProvider, { client }, ...ids.map((id) => createElement(Session, { id, key: id })));
    const release = claimSandboxConnection('P1/A');
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(tree(['A', 'B']));
      await settle();
    });
    await act(async () => {
      pushers.get('A')!(sessionFrame);
      pushers.get('A')!(healthy);
      pushers.get('B')!(sessionFrame);
      await settle();
    });
    expect(useSandboxConnectionStore.getState()).toMatchObject({ status: 'connected', healthy: true, streamDriven: true });

    // B's box goes down: A's runtime did not.
    await act(async () => {
      pushers.get('B')!(down);
      await settle();
    });
    expect(useSandboxConnectionStore.getState()).toMatchObject({ status: 'connected', healthy: true });

    // B leaves: A's stream still drives the store, so the probe stays off.
    await act(async () => {
      renderer.update(tree(['A']));
      await settle();
    });
    expect(useSandboxConnectionStore.getState().streamDriven).toBe(true);

    // A's own frame still applies.
    await act(async () => {
      pushers.get('A')!(down);
      await settle();
    });
    expect(useSandboxConnectionStore.getState().healthy).toBe(false);

    await act(async () => renderer.unmount());
    expect(useSandboxConnectionStore.getState().streamDriven).toBe(false);
    release();
  });
});

describe('useSessionStreamEnded', () => {
  afterEach(() => __resetSessionControlStreamsForTests());

  test('a stream the server refuses with 403 is reported to the host once, and not retried', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let attempts = 0;
    configureKortix({
      backendUrl: 'http://kortix.invalid/v1',
      getToken: async () => 'token',
      // eslint-disable-next-line require-yield
      eventStreamTransport: async function* () {
        attempts += 1;
        throw Object.assign(new Error('SSE failed: 403'), { status: 403 });
      },
    });
    const seen: Array<string | null> = [];
    function Page() {
      useSessionStream('P1', 'S1');
      seen.push(useSessionStreamEnded('P1', 'S1')?.reason ?? null);
      return null;
    }
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Page)));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(attempts).toBe(1);
    expect(seen[0]).toBeNull();
    expect(seen.at(-1)).toBe('forbidden');
    await act(async () => renderer.unmount());
  });
});

describe('applySessionControlFrame — a replayed frame keeps its age', () => {
  test('a turn frame handed to a late joiner is stamped when it ARRIVED, not when it was replayed', () => {
    const client = new QueryClient();
    const working = { state: 'working', since: null, turn_token: 't1', pending_delivery: false };
    const replayed = { ...frame('kortix.control.turn', { known: true, turns: [], working }), receivedAtMs: 10 };
    applySessionControlFrame(client, P, S, replayed, {}, 70_000);
    expect(client.getQueryData<{ atMs: number }>(qk.project.sessionTurn(P, S))?.atMs).toBe(10);
  });
});

describe('applySessionControlFrame — multi_agent and runtime_state projection plumbing', () => {
  test('ingests kortix.control.multi_agent with direct payload fields and { data } envelope', () => {
    const client = new QueryClient();
    const direct = { agents: [{ id: 'a1', name: 'scout', liveness: 'working' }] };
    applySessionControlFrame(client, P, S, frame('kortix.control.multi_agent', direct, 1), {});
    expect(client.getQueryData<unknown>(qk.project.sessionMultiAgent(P, S))).toEqual(direct);

    const wrappedPayload = { data: { agents: [{ id: 'a2', name: 'coder', liveness: 'completed' }] } };
    applySessionControlFrame(client, P, S, frame('kortix.control.multi_agent', wrappedPayload, 2), {});
    expect(client.getQueryData<unknown>(qk.project.sessionMultiAgent(P, S))).toEqual(wrappedPayload.data);

    const directDataFrame = {
      type: 'kortix.control.multi_agent',
      cseq: 3,
      cepoch: 'capi_a',
      at: 3,
      data: { agents: [{ id: 'a3', name: 'tester', liveness: 'stalled' }] },
    } as unknown as Parameters<typeof applySessionControlFrame>[3];
    applySessionControlFrame(client, P, S, directDataFrame, {});
    expect(client.getQueryData<unknown>(qk.project.sessionMultiAgent(P, S))).toEqual({
      agents: [{ id: 'a3', name: 'tester', liveness: 'stalled' }],
    });
  });

  test('extracts multi_agent from kortix.control.runtime_state without clobbering when absent', () => {
    const client = new QueryClient();
    const fromLeg = {
      known: true,
      fresh: true,
      source: 'daemon_push',
      state: {
        multi_agent: { agents: [{ id: 'rt_1', name: 'worker', liveness: 'working', current_tool: 'bash' }] },
      },
    };
    applySessionControlFrame(client, P, S, frame('kortix.control.runtime_state', fromLeg, 1), {});
    expect(client.getQueryData<unknown>(qk.project.sessionMultiAgent(P, S))).toEqual({
      agents: [{ id: 'rt_1', name: 'worker', liveness: 'working', current_tool: 'bash' }],
    });

    // A runtime_state frame without multi_agent must not overwrite the existing projection.
    applySessionControlFrame(
      client,
      P,
      S,
      frame('kortix.control.runtime_state', { known: true, state: { agents: [] } }, 2),
      {},
    );
    expect(client.getQueryData<unknown>(qk.project.sessionMultiAgent(P, S))).toEqual({
      agents: [{ id: 'rt_1', name: 'worker', liveness: 'working', current_tool: 'bash' }],
    });
  });

  test('live SSE kortix.control.multi_agent (with data envelope) and kortix.control.runtime_state update useSessionStreamMultiAgent', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let push: (frame: Record<string, unknown>) => void = () => {};
    configureKortix({
      backendUrl: 'http://kortix.invalid/v1',
      getToken: async () => 'token',
      eventStreamTransport: async function* (request: { url: string; signal: AbortSignal }) {
        const pending: RuntimeEventMessage[] = [];
        let wake: () => void = () => {};
        push = (f) => {
          pending.push({ data: JSON.stringify(f) });
          wake();
        };
        let ended = false;
        request.signal.addEventListener('abort', () => {
          ended = true;
          wake();
        });
        while (!ended) {
          if (pending.length === 0) await new Promise<void>((resolve) => (wake = resolve));
          while (pending.length > 0) yield pending.shift()!;
        }
      },
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
    const client = new QueryClient();
    const seen: Array<unknown> = [];
    function Page() {
      useSessionStream('P1', 'S1');
      seen.push(useSessionStreamMultiAgent('P1', 'S1'));
      return null;
    }
    let renderer!: ReturnType<typeof create>;
    try {
      await act(async () => {
        renderer = create(createElement(QueryClientProvider, { client }, createElement(Page)));
        await settle();
      });
      await act(async () => {
        push({
          channel: 'control',
          cepoch: 'capi_t',
          cseq: 1,
          type: 'kortix.control.multi_agent',
          at: 1,
          data: { agents: [{ id: 'sub_1', name: 'scout', liveness: 'working' }] },
        });
        await settle();
      });
      expect(seen.at(-1)).toEqual({ agents: [{ id: 'sub_1', name: 'scout', liveness: 'working' }] });

      await act(async () => {
        push({
          channel: 'control',
          cepoch: 'capi_t',
          cseq: 2,
          type: 'kortix.control.runtime_state',
          at: 2,
          payload: {
            known: true,
            state: {
              multi_agent: { agents: [{ id: 'sub_1', name: 'scout', liveness: 'completed' }] },
            },
          },
        });
        await settle();
      });
      expect(seen.at(-1)).toEqual({ agents: [{ id: 'sub_1', name: 'scout', liveness: 'completed' }] });
    } finally {
      if (renderer) await act(async () => renderer.unmount());
      __resetSessionControlStreamsForTests();
    }
  });
});
