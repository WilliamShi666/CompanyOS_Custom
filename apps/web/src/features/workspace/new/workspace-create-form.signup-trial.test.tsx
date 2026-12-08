import { afterAll, expect, mock, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UiProvider, defaultUiNavigation } from '@kortix/ui/providers/ui-provider';
import { createElement, forwardRef, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

/**
 * KRTX-5522: a person's first workspace opens the signup trial's Checkout as
 * soon as the create is accepted, while the repository is still being made,
 * not after the create ends. The real form, create hook, trial helper and SDK
 * transport run; only `fetch` answers, with synthetic values. The create's
 * stream stops after its `creating_repository` phase until the test lets it
 * end, as a slow repository create would.
 */

const requests: { method: string; path: string; body: string }[] = [];
let finishCreate = () => {};
const createEnded = new Promise<void>((resolve) => (finishCreate = resolve));

function createStream(): Response {
  const encoder = new TextEncoder();
  const frame = (data: unknown) => encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(frame({ type: 'phase', phase: 'validating' }));
        controller.enqueue(frame({ type: 'phase', phase: 'creating_repository', account_id: 'acct-new', project_id: 'proj-new' }));
        await createEnded;
        controller.enqueue(frame({ type: 'done', project: { project_id: 'proj-new', account_id: 'acct-new' } }));
        controller.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

configureKortix({
  backendUrl: 'https://create-form.example.test/v1',
  getToken: async () => 'synthetic-token',
  fetch: async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    requests.push({ method, path: url.pathname, body: String(init?.body ?? '') });
    if (url.pathname === '/v1/workspaces/git/backend') return Response.json({ configured: true, operator: false });
    if (url.pathname === '/v1/workspaces' && method === 'POST') return createStream();
    if (url.pathname === '/v1/billing/trial') {
      return Response.json({ status: 'checkout_created', checkout_url: 'https://checkout.example.test/trial' });
    }
    // The onboarding stamp before the Checkout: the workspace does not exist yet.
    return Response.json({ error: 'Workspace not found' }, { status: 404 });
  },
});

const assigned: string[] = [];
const replaced: string[] = [];
const previousWindow = (globalThis as { window?: unknown }).window;
Object.assign(globalThis, {
  window: { location: { origin: 'https://app.example.test', assign: (url: string) => void assigned.push(url) } },
});
afterAll(() => Object.assign(globalThis, { window: previousWindow }));

const router = { push: () => {}, replace: (url: string) => void replaced.push(url), back: () => {}, prefetch: () => {} };
mock.module('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  usePathname: () => '/workspaces',
}));
const realConfig = await import('@/lib/config');
mock.module('@/lib/config', () => ({ ...realConfig, isBillingEnabled: () => true, isAccountCreationRestricted: () => false }));
mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'pr-demo@example.test', user_metadata: {} }, isLoading: false }),
}));
mock.module('@kortix/ui/workspace/sidebar/use-workspace-directory', () => ({
  useWorkspaceDirectory: () => ({
    accounts: [],
    workspaces: [],
    loading: false,
    failedAccountIds: [],
    reusableAccount: null,
    githubSourceAccount: null,
    retryFailed: () => {},
  }),
}));
mock.module('@kortix/ui/internal/hooks/admin/use-admin-role', () => ({ useAdminRole: () => ({ data: null }) }));

// motion/react with no DOM: the same tag, animation-only props stripped.
const MOTION_ONLY_PROPS = new Set(['initial', 'animate', 'exit', 'transition', 'variants', 'layout']);
const motionComponents = new Proxy(
  {},
  {
    get: (_target, tag: string) =>
      forwardRef(function MotionStub(motionProps: Record<string, unknown>, ref) {
        const domProps = Object.fromEntries(Object.entries(motionProps).filter(([key]) => !MOTION_ONLY_PROPS.has(key)));
        return createElement(tag, { ...domProps, ref });
      }),
  },
);
const realMotion = await import('motion/react');
mock.module('motion/react', () => ({
  ...realMotion,
  AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
  m: motionComponents,
  useReducedMotion: () => true,
}));

const { WorkspaceCreateForm } = await import('./workspace-create-form');

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

test('the first workspace opens the trial Checkout while its repository is still being created', async () => {
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    renderer = create(
      <QueryClientProvider client={client}>
        <UiProvider useViewerId={() => 'user-1'} navigation={{ ...defaultUiNavigation, useRouter: () => router }}>
          <WorkspaceCreateForm firstWorkspace />
        </UiProvider>
      </QueryClientProvider>,
    );
  });
  await settle();

  // The create is still open: no `done` yet.
  const writes = requests.filter((request) => request.method !== 'GET').map((request) => `${request.method} ${request.path}`);
  expect(writes).toContain('POST /v1/workspaces');
  const trial = requests.find((request) => request.path === '/v1/billing/trial');
  expect(JSON.parse(trial?.body ?? '{}')).toMatchObject({
    account_id: 'acct-new',
    success_url: 'https://app.example.test/workspaces/proj-new?signup_trial=acct-new',
    cancel_url: 'https://app.example.test/workspaces/proj-new?signup_trial_canceled=acct-new',
  });
  expect(assigned).toEqual(['https://checkout.example.test/trial']);

  // The create ends while the Checkout loads: it opens nothing else and asks for no second Checkout.
  finishCreate();
  await settle();
  expect(requests.filter((request) => request.path === '/v1/billing/trial')).toHaveLength(1);
  expect(assigned).toHaveLength(1);
  expect(replaced).toEqual([]);
  await act(async () => renderer?.unmount());
});
