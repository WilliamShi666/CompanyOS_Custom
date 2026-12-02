import { describe, expect, test } from 'bun:test';
import {
  CatalogInstallError,
  CatalogInstallNeedsUrl,
  catalogInstallDraft,
  catalogSlug,
  connectorIdentity,
  freeSlug,
  installedSlugs,
  validateCnInstanceUrl,
} from './catalog-install';
import type { ConnectorCatalogDetail } from './connector-catalog';
import { specOperations } from './catalog-tools';

const detail: ConnectorCatalogDetail = {
  item: { id: 'kortix:stripe', kind: 'mcp', slug: 'stripe', name: 'Stripe', description: null, url: null, icon: null, domain: 'stripe.com', categories: [], feeds: ['kortix'], popularity: null },
  variants: [
    { id: 'kortix:stripe:mcp', kind: 'mcp', name: 'Stripe', url: 'https://mcp.stripe.com', docs: null, description: null, transports: ['http'], requiresAuth: true, command: null, connector: { provider: 'mcp', url: 'https://mcp.stripe.com', transport: 'http' }, oneClick: true, recommended: true },
    { id: 'composio:stripe', kind: 'composio', name: 'Stripe', url: null, docs: null, description: null, transports: [], requiresAuth: true, command: null, connector: null, oneClick: true, composio: { slug: 'stripe', name: 'Stripe', logo: null, description: null, categories: [], isNoAuth: false, connected: false } },
    { id: 'stripe-api', kind: 'openapi', name: 'Stripe API', url: null, docs: null, description: null, transports: [], requiresAuth: true, command: null, connector: { provider: 'openapi', spec: 'https://example.test/spec.json', auth: { type: 'bearer', in: 'header', name: 'Authorization', prefix: 'Bearer' } } },
    { id: 'stripe-http', kind: 'http', name: 'Stripe HTTP', url: null, docs: 'https://docs.example.test/http', description: null, transports: [], requiresAuth: false, command: null, connector: null },
  ],
};

describe('install from the catalogue', () => {
  test('the recommended way by default, named after the app', () => {
    expect(catalogInstallDraft(detail).draft).toEqual({ slug: 'stripe', name: 'Stripe', provider: 'mcp', url: 'https://mcp.stripe.com', transport: 'http', create_only: true });
  });

  test('a chosen way and name: the managed toolkit, the API with its auth', () => {
    expect(catalogInstallDraft(detail, { way: 'composio:stripe', name: 'Billing (Stripe)' }).draft).toEqual({ slug: 'billing-stripe', name: 'Billing (Stripe)', provider: 'composio', app: 'stripe', account: 'default', create_only: true });
    expect(catalogInstallDraft(detail, { way: 'stripe-api', slug: 'stripe_api' }).draft).toMatchObject({ slug: 'stripe_api', provider: 'openapi', spec: 'https://example.test/spec.json', auth: { type: 'bearer', in: 'header' } });
  });

  test('a way Kortix cannot install, or no such way, is refused with the reason', () => {
    expect(() => catalogInstallDraft(detail, { way: 'stripe-http' })).toThrow(CatalogInstallError);
    expect(() => catalogInstallDraft(detail, { way: 'nope' })).toThrow('"nope" is not a way to connect Stripe');
    expect(() => catalogInstallDraft(detail, { name: '!!!' })).toThrow('a letter or a digit');
    expect(catalogSlug('  Gmail — Support Inbox ')).toBe('gmail-support-inbox');
  });

  test('pure-CJK names fall back cleanly without crashing', () => {
    expect(catalogSlug('飞书')).toMatch(/^cn-[a-f0-9]{8}$/);
    expect(catalogSlug('飞书')).toBe(catalogSlug('飞书'));
    expect(catalogSlug('飞书')).not.toBe(catalogSlug('高德地图'));
    expect(catalogSlug('飞书', 'feishu')).toBe('feishu');
    expect(catalogSlug('飞书', '飞书')).toMatch(/^cn-[a-f0-9]{8}$/);

    const feishuDetail: ConnectorCatalogDetail = {
      ...detail,
      item: { ...detail.item, id: 'cn:feishu', slug: 'feishu', name: '飞书', domain: 'feishu.cn' },
    };
    expect(catalogInstallDraft(feishuDetail, { name: '飞书' }).draft).toMatchObject({
      slug: 'feishu',
      name: '飞书',
      provider: 'mcp',
    });

    const cjkOnlySlugDetail: ConnectorCatalogDetail = {
      ...detail,
      item: { ...detail.item, id: 'cn:feishu', slug: '飞书', name: '飞书', domain: '飞书.cn' },
    };
    const draft = catalogInstallDraft(cjkOnlySlugDetail, { name: '飞书' }).draft;
    expect(draft.name).toBe('飞书');
    expect(draft.slug).toMatch(/^cn-[a-f0-9]{8}$/);
  });

  test('forwards static connector template headers (e.g. Feishu X-Lark-MCP-Allowed-Tools) into install draft', () => {
    const feishuWithHeaders: ConnectorCatalogDetail = {
      ...detail,
      item: { ...detail.item, id: 'kortix:feishu', slug: 'feishu', name: 'Feishu', domain: 'feishu.cn' },
      variants: [
        {
          id: 'kortix:feishu:mcp',
          kind: 'mcp',
          name: 'Feishu',
          url: 'https://mcp.feishu.cn/mcp',
          docs: null,
          description: null,
          transports: ['http'],
          requiresAuth: true,
          command: null,
          connector: {
            provider: 'mcp',
            url: 'https://mcp.feishu.cn/mcp',
            transport: 'http',
            headers: {
              'X-Lark-MCP-Allowed-Tools': 'search-doc,fetch-doc',
            },
            auth: { type: 'custom', in: 'header', name: 'X-Lark-MCP-TAT', prefix: null },
          },
          recommended: true,
        },
      ],
    };
    expect(catalogInstallDraft(feishuWithHeaders).draft).toMatchObject({
      slug: 'feishu',
      provider: 'mcp',
      url: 'https://mcp.feishu.cn/mcp',
      headers: { 'X-Lark-MCP-Allowed-Tools': 'search-doc,fetch-doc' },
      auth: { type: 'custom', in: 'header', name: 'X-Lark-MCP-TAT' },
    });
  });

  test('an OpenAPI document lists its operations as tools', () => {
    expect(
      specOperations({
        paths: {
          '/v1/customers': { get: { operationId: 'listCustomers', summary: 'List  customers' }, post: { summary: 'Create a customer' } },
          '/v1/charges/{id}': { delete: {}, parameters: [] },
        },
      }),
    ).toEqual([
      { name: 'listCustomers', description: 'List customers' },
      { name: 'POST /v1/customers', description: 'Create a customer' },
      { name: 'DELETE /v1/charges/{id}', description: '' },
    ]);
    expect(specOperations(null)).toEqual([]);
  });

  test('a Kortix integration is set up on its page: install says how, even when another way exists', () => {
    const slack: ConnectorCatalogDetail = {
      item: { ...detail.item, id: 'native:slack', kind: 'kortix', slug: 'slack', name: 'Slack', domain: 'slack.com' },
      variants: [
        { id: 'native:slack', kind: 'kortix', name: 'Kortix Slack', url: null, docs: null, description: null, transports: [], requiresAuth: true, command: null, connector: null, oneClick: true, recommended: true, kortix: { app: 'slack' } },
        { id: 'slack-mcp', kind: 'mcp', name: 'Slack MCP', url: 'https://mcp.slack.com/mcp', docs: null, description: null, transports: [], requiresAuth: true, command: null, connector: { provider: 'mcp', url: 'https://mcp.slack.com/mcp' } },
      ],
    };
    expect(() => catalogInstallDraft(slack)).toThrow('kortix channels connect');
    expect(catalogInstallDraft(slack, { way: 'slack-mcp' }).draft).toMatchObject({ provider: 'mcp', url: 'https://mcp.slack.com/mcp' });
  });

  test('Computer names the pairing command', () => {
    const computer: ConnectorCatalogDetail = {
      item: { ...detail.item, id: 'native:computer', kind: 'kortix', slug: 'computer', name: 'Computer', domain: 'computer.kortix' },
      variants: [
        { id: 'native:computer', kind: 'kortix', name: 'Kortix Computer', url: null, docs: null, description: null, transports: [], requiresAuth: true, command: null, connector: null, oneClick: true, recommended: true, kortix: { app: 'computer' } },
      ],
    };
    expect(() => catalogInstallDraft(computer)).toThrow('npx --yes @kortix/agent-tunnel@latest connect');
    // A way saved before the rename (`channel:<platform>`) is the same way.
    expect(() => catalogInstallDraft(computer, { way: 'channel:computer' })).toThrow('npx --yes @kortix/agent-tunnel@latest connect');
  });
});

describe('one profile per way: the identity an install matches on', () => {
  test('MCP by URL (case of host, trailing slash and fragment ignored), toolkit by app, API by spec, GraphQL by endpoint', () => {
    expect(connectorIdentity({ provider: 'mcp', url: 'https://MCP.stripe.com/mcp/#x' })).toBe('mcp:https://mcp.stripe.com/mcp');
    expect(connectorIdentity({ provider: 'mcp', url: 'https://mcp.stripe.com/mcp?key=a' })).toBe('mcp:https://mcp.stripe.com/mcp?key=a');
    expect(connectorIdentity({ provider: 'composio', app: 'Gmail' })).toBe('composio:gmail');
    expect(connectorIdentity({ provider: 'openapi', spec: 'https://example.test/spec.json' })).toBe('openapi:https://example.test/spec.json');
    expect(connectorIdentity({ provider: 'graphql', endpoint: 'https://api.linear.app/graphql/' })).toBe('graphql:https://api.linear.app/graphql');
    expect(connectorIdentity({ provider: 'mcp' })).toBeNull();
    expect(connectorIdentity({ provider: 'computer' })).toBeNull();
  });

  test('a catalogue way and an installed profile with the same identity match', () => {
    const profiles = [
      { slug: 'stripe', identity: 'mcp:https://mcp.stripe.com' },
      { slug: 'billing', identity: 'composio:stripe' },
      { slug: 'other', identity: 'mcp:https://mcp.linear.app/mcp' },
    ];
    expect(installedSlugs(detail.variants[0]!, profiles)).toEqual(['stripe']);
    expect(installedSlugs(detail.variants[1]!, profiles)).toEqual(['billing']);
    expect(installedSlugs(detail.variants[2]!, profiles)).toEqual([]);
  });

  test('a new profile of an installed way takes the next free numbered slug', () => {
    expect(freeSlug('stripe', ['linear'])).toBe('stripe');
    expect(freeSlug('stripe', ['stripe', 'stripe-2'])).toBe('stripe-3');
  });

  test('an MCP way listed without its URL never refuses: it asks for the URL, and installs with one', () => {
    const wispr: ConnectorCatalogDetail = {
      item: { ...detail.item, id: 'discovered/wisprflow-ai-mcp', slug: 'wisprflow-ai', name: 'wisprflow.ai', domain: 'wisprflow.ai' },
      variants: [
        { id: 'wispr-flow-mcp-server', kind: 'mcp', name: 'Wispr Flow MCP server', url: null, docs: 'https://docs.wisprflow.ai/mcp', description: null, transports: ['streamable-http'], requiresAuth: true, command: null, connector: null },
      ],
    };
    expect(() => catalogInstallDraft(wispr)).toThrow(CatalogInstallNeedsUrl);
    expect(() => catalogInstallDraft(wispr)).toThrow('https://docs.wisprflow.ai/mcp');
    expect(catalogInstallDraft(wispr, { url: 'https://api.wisprflow.ai/connect/mcp' }).draft).toEqual({
      slug: 'wisprflow-ai',
      name: 'wisprflow.ai',
      provider: 'mcp',
      url: 'https://api.wisprflow.ai/connect/mcp',
      transport: 'http',
      create_only: true,
    });
    // A URL for an app whose ways all have one is ignored: the recommended way installs.
    expect(catalogInstallDraft(detail, { url: 'https://elsewhere.example.test/mcp' }).draft).toMatchObject({ url: 'https://mcp.stripe.com' });
  });
});

describe('CN instance_url guided validation and install', () => {
  test('validateCnInstanceUrl accepts valid https URLs and enforces exact/subdomain allowedHosts', () => {
    expect(
      validateCnInstanceUrl('https://dashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp', [
        'dashscope.aliyuncs.com',
      ]),
    ).toEqual({
      ok: true,
      url: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp',
    });

    expect(
      validateCnInstanceUrl('https://sub.cloud.tencent.com/mcp', [
        'cloud.tencent.com',
        'tencentcloudapi.com',
        'tcloudbase.com',
      ]),
    ).toEqual({
      ok: true,
      url: 'https://sub.cloud.tencent.com/mcp',
    });

    expect(
      validateCnInstanceUrl('https://MCP.API-INFERENCE.MODELSCOPE.NET/inst-abc/sse', [
        'mcp.api-inference.modelscope.net',
      ]),
    ).toEqual({
      ok: true,
      url: 'https://mcp.api-inference.modelscope.net/inst-abc/sse',
    });
  });

  test('validateCnInstanceUrl rejects non-https schemes, credentials, private/loopback hosts, and host spoofing', () => {
    const rejected = [
      '',
      'not-a-url',
      'http://dashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@dashscope.aliyuncs.com/mcp',
      'https://localhost/mcp',
      'https://127.0.0.1/mcp',
      'https://10.0.0.5/mcp',
      'https://172.16.0.1/mcp',
      'https://172.31.255.1/mcp',
      'https://192.168.1.10/mcp',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/mcp',
      'https://192.0.2.1/mcp',
      'https://[::1]/mcp',
      'https://[::ffff:127.0.0.1]/mcp',
      'https://[2002:7f00:1::]/mcp',
      'https://[64:ff9b::127.0.0.1]/mcp',
      'https://[2001:0::1]/mcp',
      'https://[fc00::1]/mcp',
      'https://[fe80::1]/mcp',
      'https://printer.local/mcp',
      'https://service.internal/mcp',
    ];
    for (const candidate of rejected) {
      expect(validateCnInstanceUrl(candidate).ok, candidate).toBe(false);
    }

    // Host spoofing prevention
    for (const spoof of [
      'https://evil-modelscope.net/inst/sse',
      'https://mcp.api-inference.modelscope.net.evil.com/inst/sse',
      'https://notdashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp',
    ]) {
      expect(
        validateCnInstanceUrl(spoof, ['mcp.api-inference.modelscope.net', 'dashscope.aliyuncs.com'])
          .ok,
        spoof,
      ).toBe(false);
    }
  });

  test('catalogInstallDraft for instance_url cards requires a valid instanceUrl and never falls back to placeholder URL', () => {
    const modelscopeDetail: ConnectorCatalogDetail = {
      item: {
        ...detail.item,
        id: 'kortix:modelscope',
        slug: 'modelscope',
        name: 'ModelScope Plaza',
        domain: 'modelscope.cn',
        sourceTrust: 'managed_plaza',
        plazaGroup: 'modelscope',
        cnSetup: {
          mode: 'instance_url',
          sharedSecretName: 'PLAZA_MODELSCOPE_API_KEY',
          requiresApiKey: false,
          defaultTransport: 'sse',
          allowedHosts: ['mcp.api-inference.modelscope.net'],
          urlPlaceholder: 'https://mcp.api-inference.modelscope.net/<instance-id>/sse',
          urlHint: 'Paste your per-user SSE URL.',
          docsUrl: 'https://www.modelscope.cn/mcp',
        },
      },
      variants: [
        {
          id: 'kortix:modelscope:mcp',
          kind: 'mcp',
          name: 'ModelScope Plaza',
          url: 'https://mcp.api-inference.modelscope.net/sse',
          docs: 'https://www.modelscope.cn/mcp',
          description: null,
          transports: ['sse'],
          requiresAuth: true,
          command: null,
          connector: {
            provider: 'mcp',
            url: 'https://mcp.api-inference.modelscope.net/sse',
            transport: 'sse',
            auth: { type: 'bearer', in: 'header', name: 'Authorization', prefix: 'Bearer' },
          },
          oneClick: false,
          recommended: true,
        },
      ],
    };

    // Missing URL must fail with CatalogInstallError (never install placeholder URL)
    expect(() => catalogInstallDraft(modelscopeDetail)).toThrow(CatalogInstallError);
    // Disallowed host must fail
    expect(() =>
      catalogInstallDraft(modelscopeDetail, { instanceUrl: 'https://evil-modelscope.net/1/sse' }),
    ).toThrow(CatalogInstallError);
    // Non-HTTPS must fail
    expect(() =>
      catalogInstallDraft(modelscopeDetail, {
        instanceUrl: 'http://mcp.api-inference.modelscope.net/1/sse',
      }),
    ).toThrow(CatalogInstallError);

    // Valid instanceUrl uses defaultTransport ('sse') and replaces placeholder URL
    const built = catalogInstallDraft(modelscopeDetail, {
      instanceUrl: 'https://mcp.api-inference.modelscope.net/my-inst-1/sse',
    });
    expect(built.draft).toMatchObject({
      slug: 'modelscope-plaza',
      provider: 'mcp',
      url: 'https://mcp.api-inference.modelscope.net/my-inst-1/sse',
      transport: 'sse',
      auth: { type: 'bearer', in: 'header', name: 'Authorization', prefix: 'Bearer' },
    });
    expect(built.way.url).toBe('https://mcp.api-inference.modelscope.net/my-inst-1/sse');

    // Explicit transport override works
    const httpOverride = catalogInstallDraft(modelscopeDetail, {
      instanceUrl: 'https://mcp.api-inference.modelscope.net/my-inst-2/mcp',
      transport: 'http',
    });
    expect(httpOverride.draft.transport).toBe('http');
    expect(httpOverride.way.transports).toEqual(['http']);
  });
});

