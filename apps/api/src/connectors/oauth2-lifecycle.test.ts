import { describe, expect, test } from 'bun:test';
import {
  buildOAuth2AuthorizationRequest,
  discoverOAuth2Metadata,
  exchangeOAuth2AuthorizationCode,
  pollOAuth2DeviceAuthorization,
  refreshOAuth2Token,
  revokeOAuth2Token,
  startOAuth2DeviceAuthorization,
} from './oauth2-lifecycle';

const PUBLIC_APP = {
  authorization_url: 'https://identity.example.com/authorize',
  token_url: 'https://identity.example.com/token',
  device_authorization_url: 'https://identity.example.com/device',
  revocation_url: 'https://identity.example.com/revoke',
  client_id: 'public-client',
  token_endpoint_auth_method: 'none' as const,
  scopes: ['read'],
};

describe('generic OAuth2 lifecycle protocol', () => {
  test('builds Authorization Code with state and mandatory PKCE S256', () => {
    const result = buildOAuth2AuthorizationRequest(PUBLIC_APP, {
      callbackUrl: 'https://api.kortix.test/v1/connectors/oauth2/callback',
      randomBytes: (length) => Buffer.alloc(length, 7),
      now: () => 1_000_000,
    });
    const url = new URL(result.authorizationUrl);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('public-client');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).not.toBe(result.pkceVerifier);
    expect(result.stateHash).toHaveLength(64);
    expect(result.expiresAt).toBe(1_600_000);
  });

  test('exchanges an authorization code with the PKCE verifier', async () => {
    let body = new URLSearchParams();
    const token = await exchangeOAuth2AuthorizationCode(
      PUBLIC_APP,
      {
        code: 'code-123',
        callbackUrl: 'https://api.kortix.test/v1/connectors/oauth2/callback',
        pkceVerifier: 'verifier-123',
      },
      {
        now: () => 1_000_000,
        fetchImpl: async (_url, init) => {
          body = new URLSearchParams(String(init?.body));
          return Response.json({
            access_token: 'access-123',
            refresh_token: 'refresh-123',
            expires_in: 3600,
            scope: 'read write',
          });
        },
      },
    );
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code_verifier')).toBe('verifier-123');
    expect(token.refresh_token).toBe('refresh-123');
    expect(token.scopes).toEqual(['read', 'write']);
  });

  test('rotates refresh tokens and preserves the old token when omitted', async () => {
    const rotated = await refreshOAuth2Token(
      PUBLIC_APP,
      'refresh-old',
      { fetchImpl: async () => Response.json({ access_token: 'new', refresh_token: 'refresh-new' }) },
    );
    expect(rotated.refresh_token).toBe('refresh-new');
    const preserved = await refreshOAuth2Token(
      PUBLIC_APP,
      'refresh-old',
      { fetchImpl: async () => Response.json({ access_token: 'new' }) },
    );
    expect(preserved.refresh_token).toBe('refresh-old');
  });

  // A server that reads a body client_id as client_secret_post answers
  // `invalid_client: Missing client_secret` to Basic + body client_id
  // (RFC 6749 §2.3: one authentication method per request).
  test('client_secret_basic sends the client only in the Authorization header', async () => {
    let body = new URLSearchParams();
    let authorization = null as string | null; // assigned inside fetchImpl; `as` keeps TS from narrowing it to null
    await exchangeOAuth2AuthorizationCode(
      {
        ...PUBLIC_APP,
        client_id: 'confidential',
        token_endpoint_auth_method: 'client_secret_basic',
        client_secret: 'secret-123',
      },
      { code: 'code-1', callbackUrl: 'https://api.kortix.test/cb', pkceVerifier: 'v' },
      {
        fetchImpl: async (_url, init) => {
          body = new URLSearchParams(String(init?.body));
          authorization = new Headers(init?.headers).get('authorization');
          return Response.json({ access_token: 'new' });
        },
      },
    );
    expect<string | null>(authorization).toBe(`Basic ${Buffer.from('confidential:secret-123').toString('base64')}`);
    expect(body.has('client_id')).toBe(false);
    expect(body.has('client_secret')).toBe(false);
  });

  test('client_secret_post and none send client_id in the form', async () => {
    for (const method of ['client_secret_post', 'none'] as const) {
      let body = new URLSearchParams();
      await refreshOAuth2Token(
        { ...PUBLIC_APP, token_endpoint_auth_method: method, client_secret: 's' },
        'refresh-old',
        {
          fetchImpl: async (_url, init) => {
            body = new URLSearchParams(String(init?.body));
            return Response.json({ access_token: 'new' });
          },
        },
      );
      expect(body.get('client_id')).toBe('public-client');
    }
  });

  test('uses client_secret_jwt without putting the secret in the form', async () => {
    let body = new URLSearchParams();
    await refreshOAuth2Token(
      {
        ...PUBLIC_APP,
        client_id: 'confidential',
        token_endpoint_auth_method: 'client_secret_jwt',
        client_secret: 'secret-123',
      },
      'refresh-old',
      {
        now: () => 1_000_000,
        randomId: () => 'jti-1',
        fetchImpl: async (_url, init) => {
          body = new URLSearchParams(String(init?.body));
          return Response.json({ access_token: 'new' });
        },
      },
    );
    expect(body.has('client_secret')).toBe(false);
    expect(body.get('client_assertion_type')).toContain('jwt-bearer');
    expect(body.get('client_assertion')?.split('.')).toHaveLength(3);
  });

  test('starts and polls Device Authorization', async () => {
    const requests: URLSearchParams[] = [];
    const start = await startOAuth2DeviceAuthorization(PUBLIC_APP, {
      fetchImpl: async (_url, init) => {
        requests.push(new URLSearchParams(String(init?.body)));
        return Response.json({
          device_code: 'device-secret',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://identity.example.com/activate',
          expires_in: 900,
          interval: 5,
        });
      },
      now: () => 1_000_000,
    });
    expect(start.deviceCode).toBe('device-secret');
    expect(start.intervalSeconds).toBe(5);

    const pending = await pollOAuth2DeviceAuthorization(PUBLIC_APP, 'device-secret', {
      fetchImpl: async (_url, init) => {
        requests.push(new URLSearchParams(String(init?.body)));
        return Response.json({ error: 'authorization_pending' }, { status: 400 });
      },
    });
    expect(pending).toEqual({ status: 'pending' });
    expect(requests[1]?.get('grant_type')).toBe(
      'urn:ietf:params:oauth:grant-type:device_code',
    );
  });

  test('discovers bounded standard metadata', async () => {
    const metadata = await discoverOAuth2Metadata(
      'https://identity.example.com/.well-known/oauth-authorization-server',
      {
        fetchImpl: async () =>
          Response.json({
            authorization_endpoint: 'https://identity.example.com/authorize',
            token_endpoint: 'https://identity.example.com/token',
            revocation_endpoint: 'https://identity.example.com/revoke',
            device_authorization_endpoint: 'https://identity.example.com/device',
            scopes_supported: ['read'],
          }),
      },
    );
    expect(metadata.token_url).toBe('https://identity.example.com/token');
    expect(metadata.scopes).toEqual(['read']);
  });

  test('revokes a token with the configured client authentication', async () => {
    let body = new URLSearchParams();
    await revokeOAuth2Token(PUBLIC_APP, 'refresh-123', 'refresh_token', {
      fetchImpl: async (_url, init) => {
        body = new URLSearchParams(String(init?.body));
        return new Response(null, { status: 200 });
      },
    });
    expect(body.get('token')).toBe('refresh-123');
    expect(body.get('token_type_hint')).toBe('refresh_token');
  });

  test('does not expose provider error descriptions', async () => {
    await expect(
      refreshOAuth2Token(PUBLIC_APP, 'refresh-secret', {
        fetchImpl: async () =>
          Response.json(
            { error: 'invalid_grant', error_description: 'refresh-secret was rejected' },
            { status: 400 },
          ),
      }),
    ).rejects.toThrow('OAuth2 token request failed (400): invalid_grant');
  });
});

describe('RFC 8707 resource indicator', () => {
  test('authorization request carries the resource when configured', () => {
    const result = buildOAuth2AuthorizationRequest(
      { ...PUBLIC_APP, resource: 'https://mcp.example.com/mcp' },
      { callbackUrl: 'https://api.kortix.test/v1/connectors/oauth2/callback' },
    );
    const url = new URL(result.authorizationUrl);
    expect(url.searchParams.get('resource')).toBe('https://mcp.example.com/mcp');
  });

  test('authorization request omits resource when not configured', () => {
    const result = buildOAuth2AuthorizationRequest(PUBLIC_APP, {
      callbackUrl: 'https://api.kortix.test/v1/connectors/oauth2/callback',
    });
    expect(new URL(result.authorizationUrl).searchParams.has('resource')).toBe(false);
  });
});

describe('P1-T4: OAuth2 dialect extensions (JSON, no PKCE, field maps, nested paths)', () => {
  test('supports token_request_format=json and use_pkce=false without sending code_challenge or code_verifier', async () => {
    const feishuApp = {
      ...PUBLIC_APP,
      authorization_url: 'https://open.feishu.cn/open-apis/authen/v1/authorize',
      token_url: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
      client_id: 'cli_feishu',
      client_secret: 'sec_feishu',
      token_endpoint_auth_method: 'client_secret_post' as const,
      token_request_format: 'json' as const,
      use_pkce: false,
      response_field_map: {
        ok_field: 'code',
        ok_value: 0,
      },
    };
    const authReq = buildOAuth2AuthorizationRequest(feishuApp, {
      callbackUrl: 'https://api.kortix.test/cb',
    });
    const authUrl = new URL(authReq.authorizationUrl);
    expect(authUrl.searchParams.has('code_challenge')).toBe(false);
    expect(authUrl.searchParams.has('code_challenge_method')).toBe(false);

    let seenContentType = '';
    let seenBody: Record<string, unknown> = {};
    const token = await exchangeOAuth2AuthorizationCode(
      feishuApp,
      { code: 'auth-code-1', callbackUrl: 'https://api.kortix.test/cb', pkceVerifier: 'ignored' },
      {
        now: () => 1_000_000,
        fetchImpl: async (_url, init) => {
          seenContentType = new Headers(init?.headers).get('content-type') ?? '';
          seenBody = JSON.parse(String(init?.body ?? '{}'));
          return Response.json({
            code: 0,
            access_token: 'feishu-uat',
            refresh_token: 'feishu-rt',
            expires_in: 7200,
          });
        },
      },
    );
    expect(seenContentType).toContain('application/json');
    expect(seenBody.code_verifier).toBeUndefined();
    expect(seenBody.grant_type).toBe('authorization_code');
    expect(seenBody.client_id).toBe('cli_feishu');
    expect(token.access_token).toBe('feishu-uat');
    expect(token.refresh_token).toBe('feishu-rt');
    expect(token.expires_at).toBe(8_200_000);
  });

  test('supports DingTalk camelCase request_field_map and response_field_map on exchange & refresh', async () => {
    const dingApp = {
      ...PUBLIC_APP,
      authorization_url: 'https://login.dingtalk.com/oauth2/auth',
      token_url: 'https://api.dingtalk.com/v1.0/oauth2/userAccessToken',
      client_id: 'ding-id',
      client_secret: 'ding-sec',
      token_endpoint_auth_method: 'client_secret_post' as const,
      token_request_format: 'json' as const,
      use_pkce: false,
      request_field_map: {
        client_id: 'clientId',
        client_secret: 'clientSecret',
        grant_type: 'grantType',
        refresh_token: 'refreshToken',
      },
      response_field_map: {
        access_token: 'accessToken',
        refresh_token: 'refreshToken',
        expires_in: 'expireIn',
      },
    };

    const authReq = buildOAuth2AuthorizationRequest(dingApp, {
      callbackUrl: 'https://api.kortix.test/cb',
    });
    expect(new URL(authReq.authorizationUrl).searchParams.get('clientId')).toBe('ding-id');

    let refreshPayload: Record<string, unknown> = {};
    const refreshed = await refreshOAuth2Token(dingApp, 'ding-rt-old', {
      now: () => 2_000_000,
      fetchImpl: async (_url, init) => {
        refreshPayload = JSON.parse(String(init?.body ?? '{}'));
        return Response.json({
          accessToken: 'ding-at-new',
          refreshToken: 'ding-rt-new',
          expireIn: 7200,
        });
      },
    });
    expect(refreshPayload).toMatchObject({
      clientId: 'ding-id',
      clientSecret: 'ding-sec',
      grantType: 'refresh_token',
      refreshToken: 'ding-rt-old',
    });
    expect(refreshed.access_token).toBe('ding-at-new');
    expect(refreshed.refresh_token).toBe('ding-rt-new');
    expect(refreshed.expires_at).toBe(9_200_000);
  });

  test('supports nested response paths and rejects HTTP 200 when ok_field mismatches', async () => {
    const nestedApp = {
      ...PUBLIC_APP,
      token_request_format: 'json' as const,
      response_field_map: {
        access_token: 'data.access_token',
        refresh_token: 'data.refresh_token',
        expires_in: 'data.expires_in',
        ok_field: 'code',
        ok_value: 0,
      },
    };
    const okToken = await exchangeOAuth2AuthorizationCode(
      nestedApp,
      { code: 'c1', callbackUrl: 'https://api.kortix.test/cb', pkceVerifier: 'v1' },
      {
        now: () => 500_000,
        fetchImpl: async () =>
          Response.json({
            code: 0,
            data: { access_token: 'nested-at', refresh_token: 'nested-rt', expires_in: 600 },
          }),
      },
    );
    expect(okToken.access_token).toBe('nested-at');
    expect(okToken.expires_at).toBe(1_100_000);

    await expect(
      exchangeOAuth2AuthorizationCode(
        nestedApp,
        { code: 'c1', callbackUrl: 'https://api.kortix.test/cb', pkceVerifier: 'v1' },
        {
          fetchImpl: async () =>
            Response.json({ code: 99991663, msg: 'invalid code' }, { status: 200 }),
        },
      ),
    ).rejects.toThrow('OAuth2 token response rejected (code=99991663)');
  });
});

describe('reserved OAuth parameters', () => {
  const CALLBACK = 'https://api.kortix.test/v1/connectors/oauth2/callback';

  test('application and caller extras never replace the state, PKCE challenge or callback', () => {
    const result = buildOAuth2AuthorizationRequest(
      {
        ...PUBLIC_APP,
        authorization_params: {
          state: 'attacker-state',
          redirect_uri: 'https://attacker.example/callback',
          code_challenge: 'attacker-challenge',
          code_challenge_method: 'plain',
          response_type: 'token',
          client_id: 'attacker-client',
          access_type: 'offline',
        },
      },
      { callbackUrl: CALLBACK, authorizationParams: { STATE: 'upper-case', prompt: 'consent' } },
    );
    const url = new URL(result.authorizationUrl);
    expect(url.searchParams.getAll('state')).toEqual([result.state]);
    expect(url.searchParams.getAll('redirect_uri')).toEqual([CALLBACK]);
    expect(url.searchParams.get('code_challenge')).not.toBe('attacker-challenge');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('public-client');
    expect(url.searchParams.has('STATE')).toBe(false);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
  });

  test('token_params never replace the code, verifier or callback of a code exchange', async () => {
    let body = new URLSearchParams();
    await exchangeOAuth2AuthorizationCode(
      {
        ...PUBLIC_APP,
        token_params: { code: 'attacker-code', code_verifier: 'attacker-verifier', redirect_uri: 'https://attacker.example', grant_type: 'password', tenant: 'common' },
      },
      { code: 'code-123', callbackUrl: CALLBACK, pkceVerifier: 'verifier-123' },
      {
        fetchImpl: async (_url, init) => {
          body = new URLSearchParams(String(init?.body));
          return Response.json({ access_token: 'access-123', expires_in: 3600 });
        },
      },
    );
    expect(body.get('code')).toBe('code-123');
    expect(body.get('code_verifier')).toBe('verifier-123');
    expect(body.get('redirect_uri')).toBe(CALLBACK);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('tenant')).toBe('common');
  });
});
