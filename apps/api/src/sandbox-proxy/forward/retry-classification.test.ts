import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as realProviders from '../../platform/providers';
import type { ProxyResponseClassification } from '../../platform/providers/contract';
import * as realBackend from '../backend';
import * as realRetryBudget from '../preview-retry-budget';
import type { ForwardRequest } from './context';

let nextClassification: ProxyResponseClassification | null = null;
const counts = {
  wakeSandbox: 0,
  markSandboxErrored: 0,
  invalidatePreviewLink: 0,
  turnAbandon: 0,
};

mock.module('../preview-retry-budget', () => ({ ...realRetryBudget, PROXY_RETRY_DELAYS_MS: [1, 1, 1] }));
mock.module('../../platform/providers', () => ({
  ...realProviders,
  classifyProviderProxyResponse: async () => nextClassification,
  isProviderNotRunningError: () => false,
  providerCapabilities: () => undefined,
}));
mock.module('../backend', () => ({
  ...realBackend,
  buildSandboxUpstreamHeaders: async () => ({}),
  invalidatePreviewLink: () => { counts.invalidatePreviewLink += 1; },
  markSandboxErrored: async () => { counts.markSandboxErrored += 1; },
  markSandboxUsed: () => {},
  resolveSandboxIngress: async () => ({ url: 'http://sandbox.local', headers: {} }),
  wakeSandbox: async () => { counts.wakeSandbox += 1; },
}));

const { forwardWithRetry } = await import('./retry');

const ORIGINAL_FETCH = globalThis.fetch;
let fetchResponses: Response[] = [];
let fetchCalls = 0;

function makeReq(): ForwardRequest {
  return {
    sandboxId: 'ext-1',
    port: 3000,
    access: {
      kind: 'principal',
      userId: 'u1',
      callerSessionId: null,
      boundCredentialSessionId: null,
      sandboxAuthored: false,
    },
    method: 'GET',
    remainingPath: '/',
    queryString: '',
    incomingHeaders: new Headers({ accept: 'application/json' }),
    origin: '',
    redirectPrefix: '/v1/p/ext-1/3000',
    publicOrigin: undefined,
    originMode: undefined,
    ptl: { mark: () => {}, log: () => ({ marks: {} }) } as never,
    record: {
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      sessionId: 'sess-1',
      projectId: 'proj-1',
      accountId: 'acct-1',
      provider: 'cn-e2b',
      status: 'active',
      serviceKey: 'svc-key',
      baseUrl: 'https://sandbox.local',
      agentName: 'default',
    } as never,
    userId: 'u1',
    ingressRequest: { port: 3000, path: '/', transport: 'http' },
    upstreamPort: 3000,
    sandboxAuthored: false,
    promptDelivery: false,
    turnStartEnvSync: false,
    serviceKey: 'svc-key',
    isSseEventStreamRequest: false,
    prefetchedIngress: null,
    promptDedupeKey: null,
    turnIdentity: null,
    turn: {
      begin: async () => 'granted' as const,
      accept: async () => {},
      abandon: async () => { counts.turnAbandon += 1; },
    },
  };
}

beforeEach(() => {
  nextClassification = null;
  counts.wakeSandbox = 0;
  counts.markSandboxErrored = 0;
  counts.invalidatePreviewLink = 0;
  counts.turnAbandon = 0;
  fetchCalls = 0;
  fetchResponses = [];
  (globalThis as { fetch: unknown }).fetch = async () => {
    fetchCalls += 1;
    const res = fetchResponses.shift();
    if (!res) throw new Error('unexpected fetch call');
    return res;
  };
});

afterAll(() => {
  (globalThis as { fetch: unknown }).fetch = ORIGINAL_FETCH;
});

describe('forwardWithRetry provider response classifications', () => {
  test('not-running on 503 wakes sandbox and retries instead of falling into generic 503 retry', async () => {
    nextClassification = { kind: 'not-running', safeToRetryWrite: true, reason: 'paused' };
    fetchResponses = [
      new Response('gateway paused error', { status: 503 }),
      new Response('ok', { status: 200 }),
    ];
    // Second fetch returns 200; classification returns null for 200.
    let call = 0;
    (globalThis as { fetch: unknown }).fetch = async () => {
      call += 1;
      fetchCalls = call;
      if (call === 1) return new Response('gateway paused error', { status: 503 });
      nextClassification = null;
      return new Response('ok', { status: 200 });
    };

    const res = await forwardWithRetry(makeReq(), undefined);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    expect(fetchCalls).toBe(2);
    expect(counts.wakeSandbox).toBe(1);
    expect(counts.invalidatePreviewLink).toBe(1);
    expect(counts.markSandboxErrored).toBe(0);
  });

  test('dead with safeToRetryWrite: false marks sandbox errored immediately without retrying', async () => {
    nextClassification = { kind: 'dead', safeToRetryWrite: false, reason: 'SandboxNotFound' };
    fetchResponses = [new Response('not found', { status: 502 })];

    const res = await forwardWithRetry(makeReq(), undefined);
    expect(res.status).toBe(502);
    expect(await res.text()).toBe('not found');
    expect(fetchCalls).toBe(1);
    expect(counts.wakeSandbox).toBe(0);
    expect(counts.markSandboxErrored).toBe(1);
    expect(counts.turnAbandon).toBe(1);
  });
});
