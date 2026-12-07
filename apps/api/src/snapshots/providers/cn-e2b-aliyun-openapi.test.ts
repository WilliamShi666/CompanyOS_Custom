import { describe, expect, test } from 'bun:test';
import { createHash, createHmac } from 'node:crypto';
import {
  AliyunSandboxOpenApiClient,
  signAcs3Request,
} from './cn-e2b-aliyun-openapi';

describe('AliyunSandboxOpenApiClient & ACS3-HMAC-SHA256 signing', () => {
  test('signAcs3Request produces canonical ACS3-HMAC-SHA256 signature deterministically', () => {
    const body = JSON.stringify({ name: 'tpl-1', teamID: 'team-123' });
    const signed = signAcs3Request({
      method: 'POST',
      pathname: '/templates',
      query: { regionId: 'cn-hangzhou' },
      headers: {
        host: 'sandbox.cn-hangzhou.aliyuncs.com',
        'x-acs-action': 'CreateTemplate',
        'x-acs-version': '2026-08-20',
        'content-type': 'application/json; charset=utf-8',
      },
      body,
      accessKeyId: 'ak-id-test',
      accessKeySecret: 'ak-secret-test',
      dateIso: '2026-12-06T00:00:00Z',
      nonce: 'nonce-fixed-1',
    });

    const expectedBodyHash = createHash('sha256').update(body, 'utf8').digest('hex');
    expect(signed.headers['x-acs-content-sha256']).toBe(expectedBodyHash);
    expect(signed.canonicalRequest).toContain('POST\n/templates\nregionId=cn-hangzhou\n');
    expect(signed.canonicalRequest).toContain(
      'content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version',
    );
    const expectedSig = createHmac('sha256', 'ak-secret-test')
      .update(`ACS3-HMAC-SHA256\n${createHash('sha256').update(signed.canonicalRequest, 'utf8').digest('hex')}`, 'utf8')
      .digest('hex');
    expect(signed.signature).toBe(expectedSig);
    expect(signed.authorization).toBe(
      `ACS3-HMAC-SHA256 Credential=ak-id-test,SignedHeaders=content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature=${expectedSig}`,
    );
  });

  test('createTemplate sends Gen-2 payload, getTemplate/listTemplates/deleteTemplate work, and secrets are redacted on errors', async () => {
    const calls: Array<{ url: string; method: string; action: string; body: Record<string, unknown> | null }> = [];
    const client = new AliyunSandboxOpenApiClient({
      accessKeyId: 'ak-test-id',
      accessKeySecret: 'ak-super-secret-value',
      region: 'cn-hangzhou',
      teamId: 'team-test-1',
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const action = headers['x-acs-action'] ?? '';
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
        calls.push({ url: String(url), method: init?.method ?? 'GET', action, body });

        if (action === 'CreateTemplate') {
          if (body?.name === 'fail-secret') {
            return new Response(
              JSON.stringify({
                Code: 'AuthError',
                Message: 'failed with acr-secret-password and ak-super-secret-value',
              }),
              { status: 400 },
            );
          }
          return new Response(JSON.stringify({ templateID: 'tpl-gen2-1', status: { state: 'building' } }), {
            status: 200,
          });
        }
        if (action === 'GetTemplate') {
          if (String(url).includes('/templates/missing')) {
            return new Response('not found', { status: 404 });
          }
          return new Response(
            JSON.stringify({
              templateID: 'tpl-gen2-1',
              name: 'kortix-default-abc',
              status: { state: 'ready' },
              createdAt: '2026-12-06T00:00:00Z',
            }),
            { status: 200 },
          );
        }
        if (action === 'ListTemplates') {
          return new Response(
            JSON.stringify({
              templates: [{ templateID: 'tpl-gen2-1', name: 'kortix-default-abc', status: { state: 'ready' } }],
            }),
            { status: 200 },
          );
        }
        if (action === 'DeleteTemplate') {
          return new Response(null, { status: 204 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    expect(client.isConfigured()).toBe(true);
    const created = await client.createTemplate({
      name: 'kortix-default-abc',
      image: 'reg.cn-hangzhou.cr.aliyuncs.com/ns/kortix-default-abc:latest',
      cpu: 4,
      memoryMb: 8192,
      diskSizeMb: 20480,
      startCmd: 'sudo -n -E /usr/local/bin/kortix-entrypoint --cn-e2b-background',
      readyCmd: 'curl -fsS http://127.0.0.1:8000/kortix/health >/dev/null',
      registryCredentials: { username: 'acr-user', password: 'acr-secret-password' },
    });
    expect(created).toEqual({ templateId: 'tpl-gen2-1', status: 'building' });
    const createBody = calls[0]?.body as {
      runtimeConfig: { cpu: number; memorySize: number; diskSize: number; sandboxConfig: Record<string, unknown> };
    };
    expect(createBody.runtimeConfig.cpu).toBe(4);
    expect(createBody.runtimeConfig.memorySize).toBe(8192);
    expect(createBody.runtimeConfig.diskSize).toBe(20480);
    expect(createBody.runtimeConfig.sandboxConfig.generation).toBe(2);

    const got = await client.getTemplate('tpl-gen2-1');
    expect(got?.status).toBe('ready');
    expect(await client.getTemplate('missing')).toBeNull();
    expect(await client.listTemplates()).toHaveLength(1);
    await client.deleteTemplate('tpl-gen2-1');

    let caught: unknown;
    try {
      await client.createTemplate({
        name: 'fail-secret',
        image: 'img:latest',
        cpu: 4,
        memoryMb: 8192,
        diskSizeMb: 20480,
        startCmd: 'cmd',
        readyCmd: 'ready',
        registryCredentials: { username: 'acr-user', password: 'acr-secret-password' },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain('acr-secret-password');
    expect((caught as Error).message).not.toContain('ak-super-secret-value');
  });

  test('getTemplate resolves templateId from aliases[] when GET /templates/{name} returns 404', async () => {
    const client = new AliyunSandboxOpenApiClient({
      accessKeyId: 'ak-test-id',
      accessKeySecret: 'ak-test-secret',
      region: 'cn-hangzhou',
      teamId: 'team-test-1',
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const action = headers['x-acs-action'] ?? '';
        if (action === 'GetTemplate') {
          return new Response(JSON.stringify({ code: 404, message: 'template not found' }), { status: 404 });
        }
        if (action === 'ListTemplates') {
          return new Response(
            JSON.stringify({
              templates: [
                {
                  templateID: 'tpl-syn-alias-001',
                  aliases: ['kortix-cn-e2b-dev', 'kortix-cn-e2b-alt'],
                  buildStatus: null,
                  cpuCount: 4,
                  memoryMB: 8192,
                  diskSizeMB: null,
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    const gotPrimary = await client.getTemplate('kortix-cn-e2b-dev');
    expect(gotPrimary?.templateId).toBe('tpl-syn-alias-001');
    expect(gotPrimary?.aliases).toEqual(['kortix-cn-e2b-dev', 'kortix-cn-e2b-alt']);

    const gotSecondary = await client.getTemplate('kortix-cn-e2b-alt');
    expect(gotSecondary?.templateId).toBe('tpl-syn-alias-001');
  });

  test('getTemplate resolves templateId from names[] when aliases and name are absent (hash template lookup)', async () => {
    const hashName = 'kortix-mykortix-dev-synhash00000001';
    const secondaryName = 'kortix-mykortix-dev-synhash00000002';
    const client = new AliyunSandboxOpenApiClient({
      accessKeyId: 'ak-test-id',
      accessKeySecret: 'ak-test-secret',
      region: 'cn-hangzhou',
      teamId: 'team-test-1',
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const action = headers['x-acs-action'] ?? '';
        if (action === 'GetTemplate') {
          return new Response(JSON.stringify({ code: 404, message: 'template not found' }), { status: 404 });
        }
        if (action === 'ListTemplates') {
          return new Response(
            JSON.stringify({
              templates: [
                {
                  templateID: 'tpl-syn-mykortix-002',
                  names: [hashName, secondaryName],
                  buildStatus: null,
                  cpuCount: 4,
                  memoryMB: 8192,
                  diskSizeMB: null,
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    const gotFirst = await client.getTemplate(hashName);
    expect(gotFirst?.templateId).toBe('tpl-syn-mykortix-002');
    expect(gotFirst?.name).toBe(hashName);
    expect(gotFirst?.names).toEqual([hashName, secondaryName]);

    const gotSecond = await client.getTemplate(secondaryName);
    expect(gotSecond?.templateId).toBe('tpl-syn-mykortix-002');
  });
});
