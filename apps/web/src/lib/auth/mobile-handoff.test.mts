import assert from 'node:assert/strict';
import test from 'node:test';

import { buildMobileSessionHandoffUrl } from './mobile-handoff.ts';

// CASA ADA 2.1.1: the session tokens ride the URL fragment, which no server,
// proxy or Referer ever receives. The state and the marker stay in the query:
// the server-rendered browser fallback needs them.
test('buildMobileSessionHandoffUrl uses the verified HTTPS callback for a Kortix web origin, tokens in the fragment', () => {
  const url = buildMobileSessionHandoffUrl({
    origin: 'https://kortix.com',
    state: 'native-state',
    accessToken: 'access token',
    refreshToken: 'refresh token',
  });
  assert.equal(
    url,
    'https://kortix.com/auth/callback?mobile_callback=1&state=native-state#access_token=access+token&refresh_token=refresh+token',
  );
  const parsed = new URL(url!);
  assert.equal(parsed.searchParams.has('access_token'), false);
  assert.equal(parsed.searchParams.has('refresh_token'), false);
});

test('buildMobileSessionHandoffUrl preserves the native scheme for non-production origins, tokens in the fragment', () => {
  assert.equal(
    buildMobileSessionHandoffUrl({
      origin: 'http://localhost:3000',
      state: 'native-state',
      accessToken: 'access',
      refreshToken: 'refresh',
    }),
    'kortix://auth/callback?mobile_callback=1&state=native-state#access_token=access&refresh_token=refresh',
  );
});

test('buildMobileSessionHandoffUrl rejects incomplete sessions', () => {
  assert.equal(
    buildMobileSessionHandoffUrl({
      origin: 'https://kortix.com',
      state: 'native-state',
      accessToken: 'access',
      refreshToken: null,
    }),
    null,
  );
});
