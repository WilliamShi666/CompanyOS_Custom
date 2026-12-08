import { afterAll, afterEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { ReactNode } from 'react';

const win = new Window({ url: 'http://localhost/' });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'CustomEvent', 'MessageEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'customElements', 'IS_REACT_ACT_ENVIRONMENT']) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  const value = key === 'IS_REACT_ACT_ENVIRONMENT' ? true : Reflect.get(win, key);
  Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
}
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { ProjectScope } = await import('../../internal/project-scope');
const { ShowTool } = await import('../tool/tools/show-tool');
const { configureKortix, platformConfig, toolCallBlock } = await import('@kortix/sdk');
const { useKortixComputerStore } = await import('../../internal/stores/kortix-computer-store');

// The parent session is the active computer (`parent-box`); the embedded
// child's own row points at `child-box`.
const previousConfig = platformConfig();
const previousComputerState = useKortixComputerStore.getState();
let childSandboxUrl: string | null = 'https://api.example.test/v1/p/child-box/8000';
configureKortix({
  backendUrl: 'https://api.example.test/v1',
  sandboxId: 'parent-box',
  getToken: async () => 'synthetic',
  fetch: async (input) => {
    const url = String(input);
    if (url.includes('/sessions/ses_child')) return Response.json({ session_id: 'ses_child', sandbox_url: childSandboxUrl });
    return new Response(null, { status: 404 });
  },
});
useKortixComputerStore.setState({ _activeSessionId: 'thr_parent', _activeProjectSessionId: 'ses_parent' });

const roots: ReturnType<typeof createRoot>[] = [];
async function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlTestProvider locale="en" onError={() => {}}>
        <TooltipProvider>
          <TestUiHost params={{ id: 'proj_test', sessionId: 'ses_parent' }}>{node}</TestUiHost>
        </TooltipProvider>
      </IntlTestProvider>
    </QueryClientProvider>,
  ));
  return host;
}
async function frameSrc(host: HTMLElement, box: string) {
  // Up to 200 turns: the frame waits on two fetches (preview config, child session), and a
  // loaded CI runner needed more than 20. It returns as soon as the frame points at `box`.
  for (let i = 0; i < 200 && !host.querySelector('iframe')?.getAttribute('src')?.includes(box); i++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
  return host.querySelector('iframe')?.getAttribute('src') ?? '';
}
function show(input: Record<string, unknown>) {
  return <ShowTool call={toolCallBlock({ id: 'show_test', sessionID: 'runtime_child', messageID: 'message_test', type: 'tool', tool: 'show', callID: 'show_test', state: { status: 'completed', input, output: '', title: 'show', metadata: {}, time: { start: 1, end: 2 } } })} />;
}
const LOCALHOST = { type: 'url', url: 'http://localhost:3000/', title: 'App' };
const HTML_FILE = { type: 'file', path: '/workspace/site/index.html', title: 'Page' };

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  childSandboxUrl = 'https://api.example.test/v1/p/child-box/8000';
});
afterAll(() => {
  configureKortix(previousConfig);
  useKortixComputerStore.setState(previousComputerState);
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  win.happyDOM.abort();
});

test('an embedded child show card frames its localhost app from the child computer', async () => {
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child">{show(LOCALHOST)}</ProjectScope>);
  const src = await frameSrc(host, 'child-box');
  expect(src).toBe('https://api.example.test/v1/p/child-box/3000/');
});

test('an embedded child show card frames its /workspace HTML file from the child computer', async () => {
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child">{show(HTML_FILE)}</ProjectScope>);
  const src = await frameSrc(host, 'child-box');
  expect(src).toStartWith('https://api.example.test/v1/p/child-box/3211/');
  expect(src).toContain('site/index.html');
});

test('a child with no computer never frames the active parent computer', async () => {
  childSandboxUrl = null;
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child">{show(LOCALHOST)}</ProjectScope>);
  // The card waits (no frame) rather than show the active session's app.
  expect(await frameSrc(host, 'parent-box')).toBe('');
});

test('a main-session show card keeps the active computer', async () => {
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_parent">{show(LOCALHOST)}</ProjectScope>);
  expect(await frameSrc(host, 'parent-box')).toBe('https://api.example.test/v1/p/parent-box/3000/');
  const html = await mount(show(HTML_FILE));
  expect(await frameSrc(html, 'parent-box')).toStartWith('https://api.example.test/v1/p/parent-box/3211/');
});
