import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createMockCreditAccount,
  createMockStripeCheckoutSession,
  createMockStripeClient,
  createMockStripeEvent,
  createMockStripeInvoice,
  createMockStripeSubscription,
  fakeWallet,
  mockRegistry,
  registerGlobalMocks,
  registerWalletMock,
  resetMockRegistry,
} from './mocks';

registerGlobalMocks();
registerWalletMock();

// The person's free-credit claim and the account default model writes.
let claimAccount: string | null = null;
const modelPreferences: Array<{ accountId: string; scope: string; model: string; onlyIfAbsent?: boolean }> = [];
const claims = await import('../../billing/services/free-credit-claims');
mock.module('../../billing/services/free-credit-claims', () => ({
  ...claims,
  freeCreditClaimAccount: async () => claimAccount,
}));
const preferences = await import('../../repositories/model-preferences');
mock.module('../../repositories/model-preferences', () => ({
  ...preferences,
  upsertAccountModelPreference: async (input: (typeof modelPreferences)[number]) => {
    modelPreferences.push(input);
  },
}));
const managedModels = await import('../../llm-gateway/models/managed-models');
mock.module('../../llm-gateway/models/managed-models', () => ({
  ...managedModels,
  getRuntimeManagedModel: (id: string) => (id === 'ergo-1.0' ? { id } : undefined),
}));

// The account lock: a pass-through, or (serializeLocks) one holder per account
// at a time like the real advisory lock, for the concurrent-request test.
let serializeLocks = false;
const lockTails = new Map<string, Promise<unknown>>();
const concurrency = await import('../../billing/services/webhook-concurrency');
mock.module('../../billing/services/webhook-concurrency', () => ({
  ...concurrency,
  withAccountLock: <T>(accountId: string, fn: () => Promise<T>): Promise<T> => {
    if (!serializeLocks) return fn();
    const run = (lockTails.get(accountId) ?? Promise.resolve()).then(fn);
    lockTails.set(accountId, run.catch(() => undefined));
    return run;
  },
}));

const { processStripeWebhook } = await import('../../billing/services/webhooks');
const { startSignupTrial } = await import('../../billing/services/subscriptions');
const { config } = await import('../../config');
const mutableConfig = config as { KORTIX_SIGNUP_TRIAL_ENABLED?: boolean };

const NOW = Math.floor(Date.now() / 1000);
const TRIAL_END = NOW + 7 * 86400;
const ACCOUNT = 'acc_test_123';

/** The subscription a signup-trial Checkout creates: $50 plan, 7 days of trial. */
function trialSubscription(overrides: Record<string, unknown> = {}) {
  return createMockStripeSubscription({
    id: 'sub_trial_1',
    status: 'trialing',
    current_period_start: NOW,
    current_period_end: TRIAL_END,
    trial_end: TRIAL_END,
    items: { data: [{ id: 'si_trial_1', quantity: 5000, price: { id: 'price_test_123', unit_amount: 1, currency: 'usd' } }] },
    metadata: { account_id: ACCOUNT, tier_key: 'credits', plan_key: 'credits', signup_trial: 'true' },
    ...overrides,
  });
}

/** A brand-new first workspace: Free, never subscribed. */
const freshFreeAccount = () =>
  createMockCreditAccount({ tier: 'free', planMonthlyUsd: null, stripeSubscriptionId: null, stripeSubscriptionStatus: null });

async function deliver(type: string, object: unknown) {
  const event = createMockStripeEvent(type, object);
  mockRegistry.stripeClient.webhooks.constructEvent = () => event;
  await processStripeWebhook(JSON.stringify(event), 'sig');
}

beforeEach(() => {
  fakeWallet.calls.grant.length = 0;
  fakeWallet.calls.reset.length = 0;
  modelPreferences.length = 0;
  resetMockRegistry();
  mockRegistry.stripeClient = createMockStripeClient();
  mockRegistry.getCreditAccount = async () => freshFreeAccount();
  mockRegistry.updateCreditAccount = async () => {};
  mockRegistry.upsertCreditAccount = async () => {};
  mockRegistry.upsertCustomer = async () => {};
  mockRegistry.getCustomerByStripeId = async () => ({ id: 'cus_test_123', accountId: ACCOUNT, provider: 'stripe', active: true });
  mockRegistry.getCustomerByAccountId = async () => ({ id: 'cus_test_123', accountId: ACCOUNT, provider: 'stripe', active: true });
  claimAccount = ACCOUNT;
  mutableConfig.KORTIX_SIGNUP_TRIAL_ENABLED = true;
  serializeLocks = false;
  lockTails.clear();
});

describe('signup trial webhooks', () => {
  test('the trial checkout (no payment) activates with 500 trial credits, not the $50 plan grant', async () => {
    mockRegistry.stripeClient.subscriptions.retrieve = async () => trialSubscription();
    await deliver('checkout.session.completed', createMockStripeCheckoutSession({
      subscription: 'sub_trial_1',
      payment_status: 'no_payment_required',
      amount_total: 0,
      metadata: { account_id: ACCOUNT, tier_key: 'credits', plan_key: 'credits', signup_trial: 'true' },
    }));

    expect(fakeWallet.calls.grant).toHaveLength(0);
    expect(fakeWallet.calls.reset).toHaveLength(1);
    expect(fakeWallet.calls.reset[0]).toMatchObject({
      accountId: ACCOUNT,
      amount: 5,
      key: { event: 'subscription_activation:sub_trial_1' },
    });
    expect(modelPreferences).toEqual([{ accountId: ACCOUNT, scope: 'account', model: 'ergo-1.0', onlyIfAbsent: true }]);
  });

  test('subscription.created for the trial grants the same keyed 500 credits, never the plan allowance', async () => {
    await deliver('customer.subscription.created', trialSubscription());

    expect(fakeWallet.calls.reset).toHaveLength(1);
    expect(fakeWallet.calls.reset[0]).toMatchObject({ amount: 5, key: { event: 'subscription_activation:sub_trial_1' } });
    expect(modelPreferences.map((row) => row.model)).toEqual(['ergo-1.0']);
  });

  test('the $0 first invoice of the trial grants the same keyed 500 credits', async () => {
    mockRegistry.stripeClient.subscriptions.retrieve = async () => trialSubscription();
    await deliver('invoice.paid', createMockStripeInvoice({
      id: 'in_trial_0',
      subscription: 'sub_trial_1',
      billing_reason: 'subscription_create',
      amount_total: 0,
      amount_paid: 0,
    }));

    expect(fakeWallet.calls.grant).toHaveLength(0);
    expect(fakeWallet.calls.reset.map((row) => [row.amount, row.key.event])).toEqual([[5, 'subscription_activation:sub_trial_1']]);
  });

  test('the first paid renewal after the trial grants the plan: 5,000 credits', async () => {
    mockRegistry.getCreditAccount = async () => createMockCreditAccount({
      tier: 'credits',
      planMonthlyUsd: '50',
      stripeSubscriptionId: 'sub_trial_1',
      lastRenewalPeriodStart: NOW,
    });
    mockRegistry.stripeClient.subscriptions.retrieve = async () =>
      trialSubscription({ status: 'active', current_period_start: TRIAL_END, current_period_end: TRIAL_END + 30 * 86400 });
    await deliver('invoice.paid', createMockStripeInvoice({
      id: 'in_trial_end',
      subscription: 'sub_trial_1',
      billing_reason: 'subscription_cycle',
      period_start: NOW,
      period_end: TRIAL_END,
    }));

    expect(fakeWallet.calls.reset).toHaveLength(1);
    expect(fakeWallet.calls.reset[0].key).toEqual({ event: 'in_trial_end' });
    // 5,000 plan credits plus at most the trial's leftover (the mock wallet's 80-credit expiring bucket is capped at $50).
    expect(fakeWallet.calls.reset[0].amount).toBeGreaterThanOrEqual(50);
    expect(modelPreferences).toHaveLength(0);
  });

  test('every activation path keeps the account trialing with auto top-up off, so Billing shows the first charge', async () => {
    const statuses: unknown[] = [];
    const autoTopup: unknown[] = [];
    const record = async (_id: string, data: { stripeSubscriptionStatus?: unknown; autoTopupEnabled?: unknown }) => {
      if ('stripeSubscriptionStatus' in data) statuses.push(data.stripeSubscriptionStatus);
      if ('autoTopupEnabled' in data) autoTopup.push(data.autoTopupEnabled);
    };
    mockRegistry.updateCreditAccount = record;
    mockRegistry.upsertCreditAccount = record;
    mockRegistry.stripeClient.subscriptions.retrieve = async () => trialSubscription();

    await deliver('customer.subscription.created', trialSubscription());
    await deliver('checkout.session.completed', createMockStripeCheckoutSession({
      subscription: 'sub_trial_1',
      payment_status: 'no_payment_required',
      amount_total: 0,
      metadata: { account_id: ACCOUNT, tier_key: 'credits', plan_key: 'credits', signup_trial: 'true' },
    }));
    await deliver('invoice.paid', createMockStripeInvoice({
      id: 'in_trial_0',
      subscription: 'sub_trial_1',
      billing_reason: 'subscription_create',
      amount_total: 0,
      amount_paid: 0,
    }));

    expect(statuses.length).toBeGreaterThanOrEqual(3);
    expect(new Set(statuses)).toEqual(new Set(['trialing']));
    // "No charge today": the trial never turns on auto top-up.
    expect(autoTopup).not.toContain(true);
  });

  test('a subscription without the trial marker keeps the plan grant', async () => {
    mockRegistry.stripeClient.subscriptions.retrieve = async () =>
      trialSubscription({ metadata: { account_id: ACCOUNT, tier_key: 'credits' } });
    await deliver('customer.subscription.created', trialSubscription({ metadata: { account_id: ACCOUNT, tier_key: 'credits' } }));

    expect(fakeWallet.calls.reset[0]?.amount).toBe(50);
    expect(modelPreferences).toHaveLength(0);
  });
});

describe('startSignupTrial', () => {
  const input = {
    accountId: ACCOUNT,
    userId: 'user_test_1',
    email: 'agent+trial@example.com',
    successUrl: 'https://app.example.test/workspaces/p1?signup_trial=acc_test_123',
    cancelUrl: 'https://app.example.test/workspaces/p1?signup_trial_canceled=acc_test_123',
  };

  /** A fake Checkout that keeps its sessions, so a list sees what a create made. */
  function recordCheckouts() {
    const calls: Array<{ params: any; options: any }> = [];
    const open: Array<{ id: string; url: string; customer: string; status: string; metadata: Record<string, string> }> = [];
    mockRegistry.stripeClient.checkout = {
      sessions: {
        create: async (params: any, options: unknown) => {
          calls.push({ params, options });
          const session = { id: `cs_${calls.length}`, url: `https://checkout.example.test/trial/${calls.length}`, customer: params.customer, status: 'open', metadata: params.metadata };
          open.push(session);
          return session;
        },
        list: async (query: { customer: string; status: string }) => ({
          data: open.filter((s) => s.customer === query.customer && s.status === query.status),
        }),
      },
    };
    return calls;
  }

  test('opens a card-backed 7-day trial Checkout of the $50 plan', async () => {
    const calls = recordCheckouts();
    const result = await startSignupTrial(input);

    expect(result).toEqual({ status: 'checkout_created', checkout_url: 'https://checkout.example.test/trial/1' });
    const { params, options } = calls[0];
    expect(params.mode).toBe('subscription');
    expect(params.payment_method_collection).toBe('always');
    expect(params.line_items).toEqual([{ price: expect.any(String), quantity: 5000 }]);
    expect(params.subscription_data.trial_period_days).toBe(7);
    expect(params.subscription_data.metadata).toMatchObject({ account_id: ACCOUNT, signup_trial: 'true' });
    expect(params.custom_text.submit.message).toContain('No charge today');
    // Not a Billing return: the success URL is the caller's own, unchanged.
    expect(params.success_url).toBe(input.successUrl);
    expect(options.idempotencyKey).toStartWith(`signup-trial:${ACCOUNT}:`);
  });

  test('a retry, from any page or locale, reuses the open trial Checkout: one pending trial per account', async () => {
    const calls = recordCheckouts();
    const first = await startSignupTrial(input);
    const again = await startSignupTrial(input);
    const otherLocale = await startSignupTrial({ ...input, locale: 'de', cancelUrl: 'https://app.example.test/other' });

    expect(calls).toHaveLength(1);
    expect(again).toEqual(first);
    expect(otherLocale).toEqual(first);
  });

  test('concurrent first requests in different locales open one trial Checkout', async () => {
    serializeLocks = true;
    const calls = recordCheckouts();
    const [en, de] = await Promise.all([
      startSignupTrial({ ...input, locale: 'en' }),
      startSignupTrial({ ...input, locale: 'de' }),
    ]);

    expect(calls).toHaveLength(1);
    expect(de).toEqual(en);
  });

  test.each([
    ['the trial is off', () => { mutableConfig.KORTIX_SIGNUP_TRIAL_ENABLED = false; }],
    ['the person has no free-credit claim', () => { claimAccount = null; }],
    ['the claim is another workspace', () => { claimAccount = 'acc_other'; }],
    ['the workspace already pays', () => { mockRegistry.getCreditAccount = async () => createMockCreditAccount(); }],
    ['Stripe already holds a subscription the webhook has not written yet', () => {
      mockRegistry.stripeClient.subscriptions.list = async () => ({ data: [trialSubscription()] });
    }],
    ['the workspace had a subscription (a cancelled trial)', () => {
      mockRegistry.getCreditAccount = async () => createMockCreditAccount({ tier: 'free', stripeSubscriptionId: 'sub_old', stripeSubscriptionStatus: 'canceled' });
    }],
  ])('unavailable when %s, and no Checkout opens', async (_reason, arrange) => {
    const calls = recordCheckouts();
    arrange();
    expect(await startSignupTrial(input)).toEqual({ status: 'unavailable' });
    expect(calls).toHaveLength(0);
  });
});
