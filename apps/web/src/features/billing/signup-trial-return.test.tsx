import { beforeEach, expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

/**
 * The signup trial's Checkout return (KRTX-5516), driven through the mounted
 * watcher: the URL marker stays until the onboarding chat starts, so a trial
 * still pending or a failed chat create can be retried, by the toast's action
 * or by a reload. First the workspace settles (KRTX-5522): the Checkout opened
 * while it still provisioned. The trial helpers, toasts and router are the
 * boundary.
 */
type Result = { status: 'pending' } | { status: 'started'; sessionId: string };
type Toast = { title: string; options?: { actions?: Array<{ label: string; onClick: () => void }> } };

let search = new URLSearchParams();
let outcomes: Array<Result | Error> = [];
/** What `settleSignupTrialWorkspace` answers: the account's workspace id, null, or a failure. */
let settled: string | null | Error = 'p1';
const calls = {
  settle: [] as string[],
  finish: [] as Array<[string, string, string]>,
  stripped: [] as string[],
  replaced: [] as string[],
  confetti: 0,
  toasts: [] as Array<Toast & { kind: string }>,
};
const toast = (kind: string) => (title: string, options?: Toast['options']) => void calls.toasts.push({ kind, title, options });

mock.module('next/navigation', () => ({
  useSearchParams: () => search,
  useParams: () => ({ id: 'p1' }),
  useRouter: () => ({ replace: (url: string) => void calls.replaced.push(url) }),
}));
mock.module('@/i18n/use-translations', () => ({ useTranslations: (ns: string) => (key: string) => `${ns}.${key}` }));
mock.module('@/lib/confetti', () => ({ fireConfetti: () => void (calls.confetti += 1) }));
mock.module('@kortix/ui/toast', () => ({ infoToast: toast('info'), errorToast: toast('error'), successToast: toast('success') }));
mock.module('@kortix/ui/internal/billing/index', () => ({ invalidateAccountState: () => undefined }));
mock.module('@/features/billing/billing-return', () => ({
  refreshModelAvailability: async () => undefined,
  stripParam: (param: string) => {
    calls.stripped.push(param);
    search.delete(param);
  },
}));
mock.module('./signup-trial', () => ({
  SIGNUP_TRIAL_PARAM: 'signup_trial',
  SIGNUP_TRIAL_CANCELED_PARAM: 'signup_trial_canceled',
  openSignupTrialCheckout: async () => true,
  settleSignupTrialWorkspace: async (accountId: string) => {
    calls.settle.push(accountId);
    if (settled instanceof Error) throw settled;
    return settled;
  },
  finishSignupTrialReturn: async (projectId: string, accountId: string, kickoff: string) => {
    calls.finish.push([projectId, accountId, kickoff]);
    const next = outcomes.shift() ?? { status: 'pending' };
    if (next instanceof Error) throw next;
    return next;
  },
}));

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { SignupTrialReturnWatcher } = await import('./signup-trial-return');
const { qk } = await import('@kortix/sdk/react');

let invalidated: unknown[] = [];

async function mount() {
  let view: ReactTestRenderer | undefined;
  const client = new QueryClient();
  client.invalidateQueries = async (filters) => void invalidated.push(filters?.queryKey);
  await act(async () => {
    view = create(
      <QueryClientProvider client={client}>
        <SignupTrialReturnWatcher />
      </QueryClientProvider>,
    );
  });
  if (!view) throw new Error('watcher did not mount');
  return view;
}

const lastToast = () => calls.toasts.at(-1);

beforeEach(() => {
  search = new URLSearchParams({ signup_trial: 'acc-1' });
  outcomes = [];
  settled = 'p1';
  invalidated = [];
  calls.settle.length = 0;
  calls.finish.length = 0;
  calls.stripped.length = 0;
  calls.replaced.length = 0;
  calls.toasts.length = 0;
  calls.confetti = 0;
});

test('trial still pending: the marker stays, and the toast action waits again and opens the chat', async () => {
  outcomes = [{ status: 'pending' }, { status: 'started', sessionId: 's-1' }];
  const view = await mount();

  expect(calls.finish).toEqual([['p1', 'acc-1', 'firstChat.kickoff']]);
  expect(calls.stripped).toEqual([]);
  expect(lastToast()?.title).toBe('signupTrial.pendingTitle');
  const retry = lastToast()?.options?.actions?.[0];
  expect(retry?.label).toBe('signupTrial.retryAction');

  await act(async () => retry?.onClick());
  expect(calls.finish).toHaveLength(2);
  expect(calls.replaced).toHaveLength(1);
  expect(calls.replaced[0]).toContain('s-1');
  expect(calls.confetti).toBe(1);
  await act(async () => view.unmount());
});

test('a reload after a pending return tries again, because the marker is still in the URL', async () => {
  outcomes = [{ status: 'pending' }, { status: 'started', sessionId: 's-1' }];
  const first = await mount();
  await act(async () => first.unmount());

  const reloaded = await mount();
  expect(calls.finish).toHaveLength(2);
  expect(calls.replaced).toHaveLength(1);
  await act(async () => reloaded.unmount());
});

test('a failed chat create keeps the marker and offers a retry that recovers', async () => {
  outcomes = [new Error('deploy_in_progress'), { status: 'started', sessionId: 's-1' }];
  const view = await mount();

  expect(calls.stripped).toEqual([]);
  expect(lastToast()).toMatchObject({ kind: 'error', title: 'signupTrial.onboardingFailed' });
  await act(async () => lastToast()?.options?.actions?.[0]?.onClick());
  expect(calls.replaced).toHaveLength(1);
  await act(async () => view.unmount());
});

test('a left Checkout strips its marker, starts nothing and offers the trial again', async () => {
  search = new URLSearchParams({ signup_trial_canceled: 'acc-1' });
  const view = await mount();

  expect(calls.stripped).toEqual(['signup_trial_canceled']);
  expect(calls.finish).toEqual([]);
  expect(calls.confetti).toBe(0);
  expect(lastToast()?.options?.actions?.[0]?.label).toBe('signupTrial.startAction');
  await act(async () => view.unmount());
});

test('back before the workspace finished: the settled workspace is re-read before the chat starts (KRTX-5522)', async () => {
  outcomes = [{ status: 'started', sessionId: 's-1' }];
  const view = await mount();

  expect(calls.settle).toEqual(['acc-1']);
  // The access boundary's read: it holds the pending frame until this refetch.
  expect(invalidated).toEqual([qk.project.summary('p1')]);
  expect(calls.finish).toEqual([['p1', 'acc-1', 'firstChat.kickoff']]);
  expect(calls.replaced).toEqual(['/workspaces/p1/sessions/s-1']);
  await act(async () => view.unmount());
});

test("a reload's second create holds the workspace under another id: that one opens, marker kept", async () => {
  settled = 'p2';
  outcomes = [{ status: 'pending' }];
  const view = await mount();

  expect(calls.replaced).toEqual(['/workspaces/p2?signup_trial=acc-1']);
  expect(calls.finish).toEqual([['p2', 'acc-1', 'firstChat.kickoff']]);
  expect(calls.stripped).toEqual([]);
  await act(async () => view.unmount());
});

test('no workspace in time (the create failed): the landing door, nothing starts', async () => {
  settled = null;
  const view = await mount();

  expect(calls.replaced).toEqual(['/workspaces/start']);
  expect(calls.finish).toEqual([]);
  await act(async () => view.unmount());
});

test('a failed onboarding stamp keeps the markers and offers a retry', async () => {
  settled = new Error('network');
  const view = await mount();

  expect(calls.stripped).toEqual([]);
  expect(lastToast()).toMatchObject({ kind: 'error', title: 'signupTrial.onboardingFailed' });
  settled = 'p1';
  outcomes = [{ status: 'started', sessionId: 's-1' }];
  await act(async () => lastToast()?.options?.actions?.[0]?.onClick());
  expect(calls.settle).toHaveLength(2);
  expect(calls.replaced).toEqual(['/workspaces/p1/sessions/s-1']);
  await act(async () => view.unmount());
});

test('a left Checkout whose workspace holds another id opens it without the marker', async () => {
  search = new URLSearchParams({ signup_trial_canceled: 'acc-1' });
  settled = 'p2';
  const view = await mount();

  expect(calls.replaced).toEqual(['/workspaces/p2']);
  expect(lastToast()?.options?.actions?.[0]?.label).toBe('signupTrial.startAction');
  await act(async () => view.unmount());
});
