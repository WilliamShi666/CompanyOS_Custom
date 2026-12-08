import { beforeEach, describe, expect, mock, test } from 'bun:test';

/**
 * The signup trial's web side (KRTX-5516): the Checkout start, the return that
 * starts the onboarding chat once, and the return that finds no trial. The SDK
 * is the boundary: its calls are recorded, nothing reaches a network.
 */
const calls = {
  trial: [] as Array<{ accountId: string; successUrl: string; cancelUrl: string }>,
  sessions: [] as Array<{ projectId: string; input: { session_id?: string; initial_prompt?: string } }>,
  onboarded: [] as string[],
  assigned: [] as string[],
};
let trialResult: { status: 'checkout_created'; checkout_url: string } | { status: 'unavailable' } = { status: 'unavailable' };
let subscriptionStatus = 'no_subscription';
let sessionCreateError: { code?: string } | null = null;
/** What each `listWorkspaces` call answers, in order; the last one repeats. */
let workspaceLists: Array<Array<{ account_id: string; project_id: string; metadata?: Record<string, unknown> }>> = [[]];
let listCalls = 0;

const sdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...sdk,
  startSignupTrial: async (params: (typeof calls.trial)[number]) => {
    calls.trial.push(params);
    return trialResult;
  },
  syncSubscription: async () => ({ success: true }),
  getAccountState: async () => ({ subscription: { status: subscriptionStatus } }),
  createWorkspaceSession: async (projectId: string, input: (typeof calls.sessions)[number]['input']) => {
    calls.sessions.push({ projectId, input });
    if (sessionCreateError) throw sessionCreateError;
    return { session_id: input.session_id };
  },
  setWorkspaceOnboardingComplete: async (projectId: string) => {
    calls.onboarded.push(projectId);
  },
  listWorkspaces: async () => workspaceLists[Math.min(listCalls++, workspaceLists.length - 1)],
}));

const storage = new Map<string, string>();
Object.assign(globalThis, {
  window: {
    location: { origin: 'https://app.example.test', assign: (url: string) => calls.assigned.push(url) },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
    },
  },
});

const { finishSignupTrialReturn, onboardingSessionId, openSignupTrialCheckout, settleSignupTrialWorkspace } = await import('./signup-trial');

const FAST = { attempts: 2, intervalMs: 0 };

beforeEach(() => {
  for (const list of Object.values(calls)) list.length = 0;
  storage.clear();
  trialResult = { status: 'unavailable' };
  subscriptionStatus = 'no_subscription';
  sessionCreateError = null;
  workspaceLists = [[]];
  listCalls = 0;
});

describe('openSignupTrialCheckout', () => {
  test('sends the person to the trial Checkout, returning to the workspace with the account named', async () => {
    trialResult = { status: 'checkout_created', checkout_url: 'https://checkout.example.test/t' };
    expect(await openSignupTrialCheckout('p1', 'acc-1')).toBe(true);

    expect(calls.trial).toEqual([{
      accountId: 'acc-1',
      successUrl: 'https://app.example.test/workspaces/p1?signup_trial=acc-1',
      cancelUrl: 'https://app.example.test/workspaces/p1?signup_trial_canceled=acc-1',
    }]);
    // Onboarded in its chat, so the home never shows the setup wizard, back from Checkout or not.
    expect(calls.onboarded).toEqual(['p1']);
    expect(calls.assigned).toEqual(['https://checkout.example.test/t']);
  });

  test('no trial for this workspace: false, no navigation, nothing marked', async () => {
    expect(await openSignupTrialCheckout('p1', 'acc-1')).toBe(false);
    expect(calls.assigned).toEqual([]);
    expect(calls.onboarded).toEqual([]);
  });
});

describe('settleSignupTrialWorkspace', () => {
  test('back from Checkout before the workspace exists: waits for it, then stamps it onboarded (KRTX-5522)', async () => {
    workspaceLists = [[], [{ account_id: 'other', project_id: 'p0' }], [{ account_id: 'acc-1', project_id: 'p1' }]];
    expect(await settleSignupTrialWorkspace('acc-1', { attempts: 3, intervalMs: 0 })).toBe('p1');
    expect(listCalls).toBe(3);
    expect(calls.onboarded).toEqual(['p1']);
  });

  test("by account: a reload's second create can hold the account's one workspace under another id", async () => {
    workspaceLists = [[{ account_id: 'acc-1', project_id: 'p-reload' }]];
    expect(await settleSignupTrialWorkspace('acc-1', FAST)).toBe('p-reload');
  });

  test('an onboarded workspace is not stamped again', async () => {
    workspaceLists = [[{ account_id: 'acc-1', project_id: 'p1', metadata: { onboarding_completed_at: '2026-12-08T00:00:00Z' } }]];
    expect(await settleSignupTrialWorkspace('acc-1', FAST)).toBe('p1');
    expect(calls.onboarded).toEqual([]);
  });

  const PENDING = { git: { seed: { seeded: false, expected: true, reason: 'pending' } } };
  const SEEDED = { git: { seed: { seeded: true, expected: true, reason: 'seeded' } } };

  test('a workspace still seeding (row inserted, no manifest yet) is waited for, then stamped once seeded', async () => {
    workspaceLists = [
      [{ account_id: 'acc-1', project_id: 'p1', metadata: PENDING }],
      [{ account_id: 'acc-1', project_id: 'p1', metadata: SEEDED }],
    ];
    expect(await settleSignupTrialWorkspace('acc-1', { attempts: 3, intervalMs: 0 })).toBe('p1');
    expect(listCalls).toBe(2);
    expect(calls.onboarded).toEqual(['p1']);
  });

  test('a seed that fails deletes the row: never returned or stamped, null when nothing replaces it', async () => {
    workspaceLists = [[{ account_id: 'acc-1', project_id: 'p1', metadata: PENDING }], []];
    expect(await settleSignupTrialWorkspace('acc-1', { attempts: 3, intervalMs: 0 })).toBeNull();
    expect(calls.onboarded).toEqual([]);
  });

  test('a workspace never leaving its seed in time: null, nothing stamped', async () => {
    workspaceLists = [[{ account_id: 'acc-1', project_id: 'p1', metadata: PENDING }]];
    expect(await settleSignupTrialWorkspace('acc-1', FAST)).toBeNull();
    expect(calls.onboarded).toEqual([]);
  });

  test('no workspace in time (the provision failed): null, nothing stamped', async () => {
    expect(await settleSignupTrialWorkspace('acc-1', FAST)).toBeNull();
    expect(listCalls).toBe(2);
    expect(calls.onboarded).toEqual([]);
  });
});

describe('finishSignupTrialReturn', () => {
  test('the trial is live: one onboarding chat with the kickoff sent', async () => {
    subscriptionStatus = 'trialing';
    const result = await finishSignupTrialReturn('p1', 'acc-1', 'Onboard me', FAST);

    const sessionId = await onboardingSessionId('p1');
    expect(result).toEqual({ status: 'started', sessionId });
    expect(calls.sessions).toEqual([{ projectId: 'p1', input: { session_id: sessionId, initial_prompt: 'Onboard me' } }]);
  });

  test('a replay of the return (refresh, second tab) opens the same chat and sends the kickoff once', async () => {
    subscriptionStatus = 'trialing';
    const first = await finishSignupTrialReturn('p1', 'acc-1', 'Onboard me', FAST);
    const second = await finishSignupTrialReturn('p1', 'acc-1', 'Onboard me', FAST);

    expect(second).toEqual(first);
    expect(calls.sessions).toHaveLength(1);
  });

  test('another browser: the API already has the chat (409 session_already_exists), so it opens that one', async () => {
    subscriptionStatus = 'trialing';
    sessionCreateError = { code: 'session_already_exists' };
    const result = await finishSignupTrialReturn('p1', 'acc-1', 'Onboard me', FAST);

    expect(result).toEqual({ status: 'started', sessionId: await onboardingSessionId('p1') });
  });

  test('any other create failure is an error, and the next return tries again', async () => {
    subscriptionStatus = 'trialing';
    sessionCreateError = { code: 'deploy_in_progress' };
    await expect(finishSignupTrialReturn('p1', 'acc-1', 'Onboard me', FAST)).rejects.toEqual({ code: 'deploy_in_progress' });

    sessionCreateError = null;
    expect((await finishSignupTrialReturn('p1', 'acc-1', 'Onboard me', FAST)).status).toBe('started');
    expect(calls.sessions).toHaveLength(2);
  });

  test('no trial on the server (failed or abandoned Checkout): pending, and no onboarding chat starts', async () => {
    expect(await finishSignupTrialReturn('p1', 'acc-1', 'Onboard me', FAST)).toEqual({ status: 'pending' });
    expect(calls.sessions).toEqual([]);
  });

  test('the chat id is a stable v4 UUID per workspace', async () => {
    const id = await onboardingSessionId('p1');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await onboardingSessionId('p1')).toBe(id);
    expect(await onboardingSessionId('p2')).not.toBe(id);
  });
});
