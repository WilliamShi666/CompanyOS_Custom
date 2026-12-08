import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { ReactNode } from 'react';

const win = new Window({ url: 'http://localhost/' });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'CustomEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'customElements', 'IS_REACT_ACT_ENVIRONMENT']) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  const value = key === 'IS_REACT_ACT_ENVIRONMENT' ? true : Reflect.get(win, key);
  Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
}
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { ProjectScope } = await import('../../internal/project-scope');
const { ReadTool } = await import('../tool/tools/read-tool');
const { configureKortix, platformConfig, toolCallBlock } = await import('@kortix/sdk');
const { useFilePreviewStore } = await import('../../internal/stores/file-preview-store');
const { useSessionBrowserStore } = await import('../../internal/stores/session-browser-store');
const { useKortixComputerStore } = await import('../../internal/stores/kortix-computer-store');

const { useSessionFileSource } = await import('../../files/runtime/session-file-source');
const previousConfig = platformConfig();
const previousBrowserState = useSessionBrowserStore.getState();
const previousComputerState = useKortixComputerStore.getState();
const requests: string[] = [];
let childAvailable = true;
configureKortix({ backendUrl: 'https://api.example.test/v1', getToken: async () => 'synthetic', fetch: async (input) => {
  const url = String(input);
  requests.push(url);
  if (url.includes('/sessions/')) return Response.json({ session_id: 'ses_child', sandbox_url: childAvailable ? 'https://stale-origin.example.test/v1/p/child-box/8000' : null });
  if (url.includes('/p/child-box/8000/file/content')) return Response.json({ type: 'text', content: 'CHILD CONTENT' });
  if (url.includes('/p/child-box/8000/file/raw')) return new Response('CHILD BYTES');
  throw new Error(`Unexpected request: ${url}`);
} });
function Content() {
  const owner = useFilePreviewStore((s) => s.owner);
  return owner ? <OwnedContent owner={owner} /> : null;
}
function OwnedContent({ owner }: { owner: { projectId: string; sessionId: string } }) {
  const source = useSessionFileSource(owner);
  const text = source.useFileContent(PATH);
  const binary = source.useBinaryBlob(PATH);
  return <div data-content>{text.error instanceof Error ? text.error.message : text.data?.content}{binary.error ?? ''}<span data-binary>{binary.blob?.size}</span></div>;
}
const PATH = '/workspace/report.txt';
const roots: ReturnType<typeof createRoot>[] = [];
async function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}><IntlTestProvider locale="en" onError={() => {}}><TestUiHost params={{ id: 'proj_test', sessionId: 'ses_parent' }}>{node}</TestUiHost></IntlTestProvider></QueryClientProvider>));
  return host;
}
function read() {
  return <ReadTool call={toolCallBlock({ id: 'read_test', sessionID: 'runtime_child', messageID: 'message_test', type: 'tool', tool: 'read', callID: 'read_test', state: { status: 'completed', input: { filePath: PATH }, output: 'child contents', title: 'read', metadata: {}, time: { start: 1, end: 2 } } })} />;
}
beforeAll(() => {
  useSessionBrowserStore.getState().setActiveSessionId('thr_parent');
  useKortixComputerStore.setState({ _activeSessionId: 'thr_parent', _activeProjectSessionId: 'ses_parent' });
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  requests.length = 0;
  childAvailable = true;
  useSessionBrowserStore.setState({ fileOpenBySession: {} });
  useFilePreviewStore.getState().closePreview();
});
afterAll(() => {
  configureKortix(previousConfig);
  useSessionBrowserStore.setState(previousBrowserState);
  useKortixComputerStore.setState(previousComputerState);
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  win.happyDOM.abort();
});
test('a child read opens a child-owned preview, never the active parent panel', async () => {
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child">{read()}<Content /></ProjectScope>);
  const button = [...host.querySelectorAll<HTMLElement>('[role=button]')].find((node) => node.textContent?.includes('report.txt'));
  expect(button).toBeDefined();
  if (!button) throw new Error('File control missing.');
  await act(async () => button.click());
  expect(useSessionBrowserStore.getState().fileOpenBySession.thr_parent).toBeUndefined();
  expect(useFilePreviewStore.getState()).toMatchObject({ isOpen: true, filePath: PATH, owner: { projectId: 'proj_test', sessionId: 'ses_child' } });
  for (let i = 0; i < 10 && !host.querySelector('[data-content]')?.textContent?.includes('CHILD CONTENT'); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(host.querySelector('[data-content]')?.textContent).toContain('CHILD CONTENT');
  expect(requests.some((url) => url.includes('/p/child-box/8000/file/content'))).toBe(true);
  expect(requests.some((url) => url.includes('/p/child-box/8000/file/raw'))).toBe(true);
  expect(requests.some((url) => url.includes('parent-box'))).toBe(false);
  expect(useKortixComputerStore.getState()._activeProjectSessionId).toBe('ses_parent');
});
test('the same main-session read still opens the ordinary active panel', async () => {
  const host = await mount(read());
  const button = [...host.querySelectorAll<HTMLElement>('[role=button]')].find((node) => node.textContent?.includes('report.txt'));
  expect(button).toBeDefined();
  if (!button) throw new Error('File control missing.');
  await act(async () => button.click());
  expect(useSessionBrowserStore.getState().fileOpenBySession.thr_parent?.path).toBe(PATH);
  expect(useFilePreviewStore.getState().isOpen).toBe(false);
});

test('an unavailable child never falls back to parent bytes', async () => {
  childAvailable = false;
  const host = await mount(<ProjectScope projectId="proj_test" sessionId="ses_child">{read()}<Content /></ProjectScope>);
  const button = [...host.querySelectorAll<HTMLElement>('[role=button]')].find((node) => node.textContent?.includes('report.txt'));
  if (!button) throw new Error('File control missing.');
  await act(async () => button.click());
  for (let i = 0; i < 10 && !host.querySelector('[data-content]')?.textContent?.includes('no available computer'); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(host.querySelector('[data-content]')?.textContent).toContain('no available computer');
  expect(requests.every((url) => !url.includes('/file/'))).toBe(true);
  expect(useSessionBrowserStore.getState().fileOpenBySession.thr_parent).toBeUndefined();
});
