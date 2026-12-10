/**
 * Verifies `/review` conflict UX for Bug #3:
 * - Conflicted CRs list the exact conflicted file path(s) (e.g. `kortix.yaml`).
 * - Viewers with merge permission get a one-click `Update branch` button
 *   alongside `Resolve with agent`, wired to `onUpdateBranch`.
 * - Viewers without merge permission do not get `Update branch` or `Resolve with agent`.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.location = win.location;
globals.history = win.history;
globals.customElements = win.customElements;
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) {
  globals[key] = Reflect.get(win, key);
}

let search = 'id=cr:conflict-1';
mock.module('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(search),
  usePathname: () => '/workspaces/p/review',
  useRouter: () => ({ push() {}, replace() {}, prefetch() {} }),
}));
const realUiProvider = { ...(await import('@kortix/ui/providers/ui-provider')) };
mock.module('@kortix/ui/providers/ui-provider', () => ({
  ...realUiProvider,
  useUiSearchParams: () => new URLSearchParams(search),
  useUiPathname: () => '/workspaces/p/review',
  useUiRouter: () => ({ push() {}, replace() {}, prefetch() {}, back() {} }),
}));

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { NextIntlClientProvider } = await import('@/i18n/use-translations');
const { PROJECT_ACTIONS, reviewVerdictAllowed } = await import('@kortix/sdk');
const messages = (await import('../../../translations/en.json')).default;
const { MOCK_ITEMS } = await import('@kortix/ui/workspace/review/mock-data');
const { ReviewCenter } = await import('@kortix/ui/workspace/review/review-center');
type ReviewItem = (typeof MOCK_ITEMS)[number];

const baseConflict = MOCK_ITEMS.find((item) => item.id === 'rv-change-conflict')!;
const CONFLICT_ITEM = {
  ...baseConflict,
  id: 'cr:conflict-1',
  detail: {
    ...(baseConflict.kind === 'change' ? baseConflict.detail : {}),
    // Keep crId absent so ReviewDetail uses item.detail.conflicts directly without network fetch
    crId: undefined,
    conflicts: ['kortix.yaml'],
  },
} as ReviewItem;

const CONFLICT_ITEM_WITH_CR = {
  ...baseConflict,
  id: 'cr:conflict-2',
  detail: {
    ...(baseConflict.kind === 'change' ? baseConflict.detail : {}),
    crId: 'cr-uuid-2',
    conflicts: ['kortix.yaml'],
  },
} as ReviewItem;

const MANAGER_LEAVES = {
  [PROJECT_ACTIONS.PROJECT_WRITE]: { allowed: true },
  [PROJECT_ACTIONS.PROJECT_GITOPS_PUSH]: { allowed: true },
  [PROJECT_ACTIONS.PROJECT_GITOPS_MERGE]: { allowed: true },
  [PROJECT_ACTIONS.PROJECT_REVIEW_ACT]: { allowed: true },
};
const MEMBER_LEAVES: Record<string, { allowed: boolean }> = {};

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  search = 'id=cr:conflict-1';
});

describe('/review conflict paths and Update branch action (Bug #3)', () => {
  test('surfaces conflicted file path and invokes onUpdateBranch for managers', async () => {
    const updated: string[] = [];
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Seed preview cache for CR with conflicting_keys so ReviewDetail renders both paths and keys
    qc.setQueryData(['project-files', 'change-requests', '', 'cr-uuid-2', 'merge-preview'], {
      base_sha: 'a'.repeat(40),
      head_sha: 'b'.repeat(40),
      merge_base: 'c'.repeat(40),
      can_fast_forward: false,
      can_merge: false,
      conflicts: ['kortix.yaml'],
      conflicting_keys: ['agents.kortix.description'],
      is_up_to_date: false,
    });

    search = 'id=cr:conflict-2';
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <QueryClientProvider client={qc}>
          <NextIntlClientProvider locale="en" messages={messages} onError={() => {}}>
            <ReviewCenter
              initialItems={[CONFLICT_ITEM_WITH_CR]}
              onAct={() => Promise.resolve()}
              verdictAllowed={(item, verdict) => reviewVerdictAllowed(item, verdict, MANAGER_LEAVES)}
              onUpdateBranch={(item) => updated.push(item.id)}
              onRecoverChange={() => {}}
            />
          </NextIntlClientProvider>
        </QueryClientProvider>,
      );
    });

    const text = host.textContent ?? '';
    expect(text).toContain('kortix.yaml');
    expect(text).toContain('agents.kortix.description');

    const updateButtons = Array.from(host.querySelectorAll('button')).filter((btn) =>
      btn.textContent?.includes('Update branch'),
    );
    expect(updateButtons.length).toBeGreaterThan(0);

    act(() => {
      updateButtons[0]!.click();
    });
    expect(updated).toEqual(['cr:conflict-2']);
  });

  test('hides Update branch and Resolve with agent from built-in members without merge permission', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    search = 'id=cr:conflict-1';
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <QueryClientProvider client={qc}>
          <NextIntlClientProvider locale="en" messages={messages} onError={() => {}}>
            <ReviewCenter
              initialItems={[CONFLICT_ITEM]}
              onAct={() => Promise.resolve()}
              verdictAllowed={(item, verdict) => reviewVerdictAllowed(item, verdict, MEMBER_LEAVES)}
              onUpdateBranch={() => {}}
              onRecoverChange={() => {}}
            />
          </NextIntlClientProvider>
        </QueryClientProvider>,
      );
    });

    const text = host.textContent ?? '';
    expect(text).toContain('kortix.yaml');
    const buttons = Array.from(host.querySelectorAll('button')).map((b) => b.textContent ?? '');
    expect(buttons.some((label) => label.includes('Update branch'))).toBe(false);
    expect(buttons.some((label) => label.includes('Resolve with agent'))).toBe(false);
  });
});
