import { afterEach, describe, expect, mock, test } from 'bun:test';
import { config } from '../../config';
import * as realTurnBody from '../../memory/turn-body';
import * as realSurface from '../../projects/surface';
import type { ForwardRequest, ForwardState } from './context';

let myMemoryCalls = 0;

mock.module('../../memory/turn-body', () => ({
  ...realTurnBody,
  memoryChannelsOn: async () => false,
  workspaceMemoryOn: async () => false,
  botMemoryOn: async () => false,
}));

mock.module('../../projects/surface', () => ({
  ...realSurface,
  chatThreadBoardTurn: async () => null,
  messageAddressesOnlyPeople: () => false,
  missingClaudeSubscription: async () => false,
  notifyMessageMentions: async () => {},
  sessionModelPin: async () => null,
  sessionSpaceAgents: async () => null,
  sessionWhereTurn: async () => ({ space: null, system: null, spaceBrief: null }),
}));

mock.module('../../memory/my-memory', () => ({
  myKortixMemoryTurn: async () => {
    myMemoryCalls += 1;
    return { system: '## Your memory of this person\n- [Pref](pref.md) — prefers Beijing time' };
  },
}));

const { addMemoryTurnLayers } = await import('./turn-start');

const mutableConfig = config as unknown as {
  KORTIX_DRIVE_STORAGE_BACKEND: 'auto' | 'platinum' | 'object';
  KORTIX_DRIVE_S3_BUCKET: string;
  PLATINUM_API_KEY: string;
};

const saved = {
  backend: mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND,
  bucket: mutableConfig.KORTIX_DRIVE_S3_BUCKET,
  platinumKey: mutableConfig.PLATINUM_API_KEY,
};

afterEach(() => {
  myMemoryCalls = 0;
  mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = saved.backend;
  mutableConfig.KORTIX_DRIVE_S3_BUCKET = saved.bucket;
  mutableConfig.PLATINUM_API_KEY = saved.platinumKey;
});

function makeTurnStart(): { req: ForwardRequest; state: ForwardState } {
  const req = {
    sandboxId: 'ext-1',
    port: 8000,
    access: { kind: 'principal', userId: 'u1', callerSessionId: null, boundCredentialSessionId: null, sandboxAuthored: false },
    method: 'POST',
    remainingPath: '/kortix/runtime/sessions/sess-1/prompt',
    queryString: '',
    incomingHeaders: new Headers(),
    origin: '',
    redirectPrefix: '/v1/p/ext-1/8000',
    ptl: { mark: () => {}, log: () => ({ marks: {} }) } as never,
    record: {
      sandboxId: 'sbx-1',
      externalId: 'ext-1',
      sessionId: 'sess-1',
      projectId: 'proj-1',
      accountId: 'acct-1',
      provider: 'cn-e2b',
      status: 'active',
      serviceKey: 'svc',
      baseUrl: 'https://sandbox.local',
      agentName: 'mykortix',
    } as never,
    userId: 'u1',
    ingressRequest: { port: 8000, path: '/prompt', transport: 'http' },
    upstreamPort: 8000,
    sandboxAuthored: false,
    promptDelivery: true,
    turnStartEnvSync: false,
    serviceKey: 'svc',
    isSseEventStreamRequest: false,
    prefetchedIngress: null,
    promptDedupeKey: null,
  } as unknown as ForwardRequest;
  const state = {
    attempt: 0,
    requestBody: new TextEncoder().encode(JSON.stringify({ prompt: 'hi' })).buffer,
    memoryLayersChecked: false,
  } as unknown as ForwardState;
  return { req, state };
}

describe('turn-start My Kortix memory decoupling (Phase 2)', () => {
  test('injects My Kortix personal memory when PLATINUM_API_KEY is empty and object drive backend is active', async () => {
    mutableConfig.PLATINUM_API_KEY = '';
    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'object';
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = 'cn-drives';

    const { req, state } = makeTurnStart();
    await addMemoryTurnLayers(req, state);

    expect(myMemoryCalls).toBe(1);
    const decoded =
      typeof state.requestBody === 'string'
        ? state.requestBody
        : new TextDecoder().decode(state.requestBody as ArrayBuffer);
    const body = JSON.parse(decoded) as { system?: string };
    expect(body.system).toContain('prefers Beijing time');
  });

  test('skips My Kortix personal memory when neither Platinum nor ObjectStore is configured', async () => {
    mutableConfig.PLATINUM_API_KEY = '';
    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'auto';
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = '';

    const { req, state } = makeTurnStart();
    await addMemoryTurnLayers(req, state);

    expect(myMemoryCalls).toBe(0);
  });
});
