import { afterAll, afterEach, beforeAll, describe, expect, mock, setDefaultTimeout, test } from 'bun:test';
import type { PreviewPortProbe } from '@kortix/sdk';
import { Window } from 'happy-dom';
import type { ReactNode } from 'react';

setDefaultTimeout(15_000);

const realSdk = await import('@kortix/sdk');
const realSdkReact = await import('@kortix/sdk/react');

let nextProbeResult: PreviewPortProbe = 'reachable';
let currentSandboxId = 'sbx-1';
const probeCalls: string[] = [];

mock.module('@kortix/sdk', () => ({
  ...realSdk,
  probePreviewPort: async (url: string) => {
    probeCalls.push(url);
    return nextProbeResult;
  },
}));

mock.module('@kortix/sdk/react', () => ({
  ...realSdkReact,
  useHasSessionDesktop: () => true,
  useActiveSandboxProxyContext: () => ({
    serverUrl: `https://api.test/v1/sandboxes/${currentSandboxId}`,
    isReady: true,
    subdomainOpts: { sandboxId: currentSandboxId, apiBaseUrl: 'https://api.test/v1' },
  }),
  useAuthenticatedPreviewUrl: (url: string) => url,
}));

const OVERRIDE = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'HTMLIFrameElement',
  'Node',
  'Element',
  'Event',
  'CustomEvent',
  'KeyboardEvent',
  'MouseEvent',
  'PointerEvent',
  'FocusEvent',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'localStorage',
  'sessionStorage',
];
const saved: Record<string, unknown> = {};

let m: {
  act: typeof import('react').act;
  createRoot: typeof import('react-dom/client').createRoot;
  QueryClient: typeof import('@tanstack/react-query').QueryClient;
  QueryClientProvider: typeof import('@tanstack/react-query').QueryClientProvider;
  UiProvider: typeof import('../../providers/ui-provider').UiProvider;
  SessionDesktop: typeof import('./session-desktop').SessionDesktop;
  INITIAL_DESKTOP_PROBE_STATE: typeof import('./session-desktop').INITIAL_DESKTOP_PROBE_STATE;
  reduceDesktopProbeState: typeof import('./session-desktop').reduceDesktopProbeState;
};

let win: Window | undefined;

beforeAll(async () => {
  win = new Window({
    url: 'http://localhost/',
    width: 1440,
    height: 900,
    settings: { disableIframePageLoading: true },
  });
  const g = globalThis as Record<string, unknown>;
  const w = win as unknown as Record<string, unknown>;
  const keys = [...OVERRIDE, ...Object.getOwnPropertyNames(w).filter((k) => !(k in g))];
  for (const key of keys) {
    saved[key] = g[key];
    g[key] = key === 'window' ? win : w[key];
  }
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const query = await import('@tanstack/react-query');
  const desktop = await import('./session-desktop');
  m = {
    act: (await import('react')).act,
    createRoot: (await import('react-dom/client')).createRoot,
    QueryClient: query.QueryClient,
    QueryClientProvider: query.QueryClientProvider,
    UiProvider: (await import('../../providers/ui-provider')).UiProvider,
    SessionDesktop: desktop.SessionDesktop,
    INITIAL_DESKTOP_PROBE_STATE: desktop.INITIAL_DESKTOP_PROBE_STATE,
    reduceDesktopProbeState: desktop.reduceDesktopProbeState,
  };
}, 30_000);

afterAll(() => {
  const g = globalThis as Record<string, unknown>;
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete g[key];
    else g[key] = value;
  }
});

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  document.body.innerHTML = '';
  probeCalls.length = 0;
  nextProbeResult = 'reachable';
  currentSandboxId = 'sbx-1';
});

describe('reduceDesktopProbeState', () => {
  test('never bumps frameEpoch on transient unknown/reachable probes; only initial load or unreachable -> reachable', () => {
    let state = m.INITIAL_DESKTOP_PROBE_STATE;
    expect(state).toEqual({ probe: 'unknown', needsFreshFrame: true, frameEpoch: 0 });

    // Initial unknown -> reachable mounts the live frame once.
    state = m.reduceDesktopProbeState(state, 'reachable');
    expect(state).toEqual({ probe: 'reachable', needsFreshFrame: false, frameEpoch: 1 });

    // Background WS rotation / transient unknown must keep probe='reachable' and same frameEpoch.
    state = m.reduceDesktopProbeState(state, 'unknown');
    expect(state).toEqual({ probe: 'reachable', needsFreshFrame: false, frameEpoch: 1 });

    state = m.reduceDesktopProbeState(state, 'reachable');
    expect(state).toEqual({ probe: 'reachable', needsFreshFrame: false, frameEpoch: 1 });

    // Explicit unreachable arms a fresh frame on recovery.
    state = m.reduceDesktopProbeState(state, 'unreachable');
    expect(state).toEqual({ probe: 'unreachable', needsFreshFrame: true, frameEpoch: 1 });

    // Recovery (even via intermediate unknown) increments frameEpoch exactly once.
    state = m.reduceDesktopProbeState(state, 'unknown');
    expect(state).toEqual({ probe: 'unknown', needsFreshFrame: true, frameEpoch: 1 });
    state = m.reduceDesktopProbeState(state, 'reachable');
    expect(state).toEqual({ probe: 'reachable', needsFreshFrame: false, frameEpoch: 2 });
  });
});

describe('SessionDesktop', () => {
  async function mountDesktop(projectSessionId: string) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = m.createRoot(container);
    const queryClient = new m.QueryClient();

    const renderSession = async (sessionId: string) => {
      const node: ReactNode = (
        <m.QueryClientProvider client={queryClient}>
          <m.UiProvider>
            <m.SessionDesktop projectId="proj-1" projectSessionId={sessionId} onClose={() => {}} />
          </m.UiProvider>
        </m.QueryClientProvider>
      );
      await m.act(async () => {
        root.render(node);
      });
      await m.act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await renderSession(projectSessionId);
    unmount = async () => {
      await m.act(async () => root.unmount());
    };
    return { container, renderSession };
  }

  test('preserves control state and iframe DOM node across transient unknown probes, remounting only on unreachable -> reachable', async () => {
    nextProbeResult = 'reachable';
    currentSandboxId = 'sbx-1';
    const { container, renderSession } = await mountDesktop('sess-1');

    const screen = () => container.querySelector('[data-slot="desktop-screen"]') as HTMLElement;
    const takeOverBtn = () => container.querySelector('[data-slot="desktop-shield"]') as HTMLButtonElement | null;

    expect(screen().getAttribute('data-control')).toBe('agent');
    const initialIframe = container.querySelector('iframe');
    expect(initialIframe).toBeTruthy();

    // User clicks Take over -> control='user'.
    expect(takeOverBtn()).toBeTruthy();
    await m.act(async () => {
      takeOverBtn()!.click();
    });
    expect(screen().getAttribute('data-control')).toBe('user');

    // Re-trigger probe effect with transient 'unknown' (e.g. during background voxl WS rotation).
    nextProbeResult = 'unknown';
    currentSandboxId = 'sbx-2';
    await renderSession('sess-1');
    expect(screen().getAttribute('data-control')).toBe('user');
    expect(container.querySelector('iframe')).toBe(initialIframe);

    // Subsequent 'reachable' probe still keeps the exact same iframe and control state.
    nextProbeResult = 'reachable';
    currentSandboxId = 'sbx-3';
    await renderSession('sess-1');
    expect(screen().getAttribute('data-control')).toBe('user');
    expect(container.querySelector('iframe')).toBe(initialIframe);

    // Explicit 'unreachable' shows offline notice (unmounts iframe) while keeping control state.
    nextProbeResult = 'unreachable';
    currentSandboxId = 'sbx-4';
    await renderSession('sess-1');
    expect(container.querySelector('iframe')).toBeNull();
    expect(screen().getAttribute('data-control')).toBe('user');

    // Recovering 'unreachable' -> 'reachable' mounts a fresh iframe and keeps control='user'.
    nextProbeResult = 'reachable';
    const retryBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.toLowerCase().includes('retry'),
    );
    expect(retryBtn).toBeTruthy();
    await m.act(async () => {
      retryBtn!.click();
    });
    await m.act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const recoveredIframe = container.querySelector('iframe');
    expect(recoveredIframe).toBeTruthy();
    expect(recoveredIframe).not.toBe(initialIframe);
    expect(screen().getAttribute('data-control')).toBe('user');
  }, 15_000);
});
