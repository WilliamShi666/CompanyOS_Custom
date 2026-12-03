import { describe, expect, test } from 'bun:test';
import { CN_CATALOG_APPS } from './cn-catalog';
import {
  MCP_APPS,
  availableMcpApps,
  connectorsV2Items,
  connectorsV2Surfaces,
  mcpAppCatalogItem,
  mcpAppSurface,
} from './mcp-apps';
import { createConnectorCatalog } from './connector-catalog';

const REMOVED_DEAD_SLUGS = [
  'qiniu',
  'coze',
  'wps',
  'modelscope_fetch',
  'bailian_tianyancha',
  'bailian_alipay',
  'bailian_aliyun_ops',
  'tencent_cos',
  'tencent_cls',
  'tencent_cloudbase',
] as const;

describe('Phase 2.5 + Phase 3.5: hardened China domestic ecosystem catalog (CN_CATALOG_APPS)', () => {
  test('contains exactly 26 verified apps with unique slugs/domains, https URLs, bilingual names, aliases, sourceTrust, and china-ecosystem category', () => {
    expect(CN_CATALOG_APPS).toHaveLength(26);

    const allApps = [...MCP_APPS, ...CN_CATALOG_APPS];
    expect(new Set(allApps.map((app) => app.slug)).size).toBe(allApps.length);
    expect(new Set(allApps.map((app) => app.domain)).size).toBe(allApps.length);

    const slugs = new Set(CN_CATALOG_APPS.map((app) => app.slug));
    for (const removed of REMOVED_DEAD_SLUGS) {
      expect(slugs.has(removed)).toBe(false);
    }

    for (const app of CN_CATALOG_APPS) {
      expect(new URL(app.url).protocol).toBe('https:');
      expect(app.categories).toContain('china-ecosystem');
      expect(app.categories.length).toBeGreaterThanOrEqual(2);
      expect(app.displayNameZh?.trim().length).toBeGreaterThan(0);
      expect(app.displayNameEn?.trim().length).toBeGreaterThan(0);
      expect(app.aliases && app.aliases.length > 0).toBe(true);
      expect(['official_direct', 'managed_plaza', 'builtin_adapter']).toContain(app.sourceTrust!);
      expect(app.cnSetup).toBeDefined();
      if (app.sourceTrust === 'managed_plaza') {
        expect(app.plazaGroup?.trim().length).toBeGreaterThan(0);
      }
      if (app.cnSetup?.mode === 'instance_url') {
        expect(app.cnSetup.urlPlaceholder?.trim().length).toBeGreaterThan(0);
        expect(app.cnSetup.urlHint?.trim().length).toBeGreaterThan(0);
        expect(app.cnSetup.allowedHosts?.length).toBeGreaterThan(0);
        expect(['http', 'sse']).toContain(app.cnSetup.defaultTransport!);
        expect(typeof app.cnSetup.requiresApiKey).toBe('boolean');
        expect(mcpAppCatalogItem(app).oneClick).toBe(false);
        expect(mcpAppSurface(app).oneClick).toBe(false);
      }
    }
  });

  test('organizes all 26 apps into Built-in Top 4, Official Direct (5), Bailian Curated Plaza (4), Guided Instance Plaza (3), and Enterprise Core Systems (10)', () => {
    const bySlug = new Map(CN_CATALOG_APPS.map((app) => [app.slug, app]));

    // 1. Built-in Top 4 Suites
    for (const slug of ['feishu', 'dingtalk', 'wecom', 'yuque']) {
      expect(bySlug.has(slug)).toBe(true);
    }

    // 2. Official Direct Remote MCPs (5)
    expect(bySlug.get('amap')).toMatchObject({
      url: 'https://mcp.amap.com/mcp',
      transport: 'http',
      sourceTrust: 'official_direct',
      connectorAuth: { type: 'custom', in: 'query', name: 'key', prefix: null },
      cnSetup: { mode: 'api_key', docsUrl: 'https://lbs.amap.com/api/mcp-server/gettingstarted' },
    });
    expect(bySlug.get('gitee')).toMatchObject({
      url: 'https://api.gitee.com/mcp',
      transport: 'http',
      sourceTrust: 'official_direct',
      connectorAuth: { type: 'bearer', in: 'header', name: 'Authorization', prefix: 'Bearer' },
    });
    expect(bySlug.get('tencent_docs')).toMatchObject({
      url: 'https://docs.qq.com/openapi/mcp',
      transport: 'http',
      sourceTrust: 'official_direct',
      connectorAuth: { type: 'bearer', in: 'header', name: 'Authorization', prefix: 'Bearer' },
      cnSetup: {
        mode: 'api_key',
        docsUrl: 'https://docs.qq.com/open/auth/mcp.html',
      },
    });
    expect(bySlug.get('tencent_docs')?.cnSetup?.fields?.[0]).toMatchObject({
      key: 'apiKey',
      label: 'Tencent Docs Personal MCP Token',
    });

    const tencentLbs = bySlug.get('tencent_lbs');
    expect(tencentLbs).toMatchObject({
      url: 'https://mcp.map.qq.com/sse',
      transport: 'sse',
      sourceTrust: 'official_direct',
      connectorAuth: { type: 'custom', in: 'query', name: 'key', prefix: null },
      cnSetup: { mode: 'api_key', docsUrl: 'https://lbs.qq.com/' },
    });
    expect(tencentLbs?.plazaGroup).toBeUndefined();
    expect(tencentLbs?.cnSetup?.fields?.[0]).toMatchObject({
      key: 'apiKey',
      label: 'Tencent LBS WebServiceAPI Key',
    });

    expect(bySlug.get('flomo')).toMatchObject({
      url: 'https://flomoapp.com/mcp',
      transport: 'http',
      sourceTrust: 'official_direct',
      connectorAuth: { type: 'bearer', in: 'header', name: 'Authorization', prefix: 'Bearer' },
      cnSetup: { mode: 'api_key', docsUrl: 'https://flomoapp.com/' },
    });

    // 3. Aliyun Bailian Curated Fixed Plaza MCPs (4)
    expect(bySlug.get('bailian_web_search')?.url).toBe('https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp');
    expect(bySlug.get('bailian_web_fetch')?.url).toBe('https://dashscope.aliyuncs.com/api/v1/mcps/WebFetch/mcp');
    expect(bySlug.get('bailian_amap')?.url).toBe('https://dashscope.aliyuncs.com/api/v1/mcps/amap-maps/mcp');
    expect(bySlug.get('bailian_wanxiang')?.url).toBe('https://dashscope.aliyuncs.com/api/v1/mcps/TextGenerateImage/mcp');
    for (const slug of ['bailian_web_search', 'bailian_web_fetch', 'bailian_amap', 'bailian_wanxiang']) {
      expect(bySlug.get(slug)).toMatchObject({
        sourceTrust: 'managed_plaza',
        plazaGroup: 'aliyun-bailian',
        cnSetup: { mode: 'plaza_key', sharedSecretName: 'PLAZA_ALIYUN_BAILIAN_API_KEY' },
      });
    }

    // 4. Dynamic Instance Guided Plaza Cards (3)
    expect(bySlug.get('aliyun_bailian')).toMatchObject({
      sourceTrust: 'managed_plaza',
      plazaGroup: 'aliyun-bailian',
      cnSetup: {
        mode: 'instance_url',
        sharedSecretName: 'PLAZA_ALIYUN_BAILIAN_API_KEY',
        requiresApiKey: true,
        defaultTransport: 'http',
        allowedHosts: ['dashscope.aliyuncs.com'],
        docsUrl: 'https://bailian.console.aliyun.com/',
      },
    });
    expect(bySlug.get('modelscope')).toMatchObject({
      sourceTrust: 'managed_plaza',
      plazaGroup: 'modelscope',
      cnSetup: {
        mode: 'instance_url',
        sharedSecretName: 'PLAZA_MODELSCOPE_API_KEY',
        requiresApiKey: false,
        defaultTransport: 'sse',
        allowedHosts: ['mcp.api-inference.modelscope.net'],
        docsUrl: 'https://www.modelscope.cn/mcp',
      },
    });
    expect(bySlug.get('tencent_cloud_mcp')).toMatchObject({
      sourceTrust: 'managed_plaza',
      plazaGroup: 'tencent-cloud',
      cnSetup: {
        mode: 'instance_url',
        sharedSecretName: 'PLAZA_TENCENT_CLOUD_API_KEY',
        requiresApiKey: false,
        defaultTransport: 'http',
        allowedHosts: ['cloud.tencent.com', 'tencentcloudapi.com', 'tcloudbase.com'],
        docsUrl: 'https://cloud.tencent.com/developer/mcp',
      },
    });

    // 5. Built-in China Enterprise Core Systems (10)
    const enterpriseSlugs = [
      'yunxiao',
      'zentao',
      'tapd',
      'kingdee',
      'yonyou',
      'fxiaoke',
      'esign',
      'moka',
      'jushuitan',
      'youzan',
    ] as const;
    for (const slug of enterpriseSlugs) {
      expect(bySlug.get(slug)).toMatchObject({
        url: `https://cn.mcp.kortix.com/${slug}`,
        transport: 'http',
        sourceTrust: 'builtin_adapter',
      });
      expect(bySlug.get(slug)?.cnSetup?.docsUrl).toMatch(/^https:\/\//);
    }
    expect(bySlug.get('youzan')?.cnSetup).toMatchObject({
      mode: 'token_exchange',
      tokenExchange: {
        token_url: 'https://open.youzanyun.com/auth/token',
        method: 'POST',
        request_format: 'json',
      },
    });
    expect(bySlug.get('fxiaoke')?.cnSetup).toMatchObject({
      mode: 'token_exchange',
      tokenExchange: {
        token_url: 'https://open.fxiaoke.com/cgi/corpAccessToken/get/V2',
        method: 'POST',
        request_format: 'json',
      },
    });
  });

  test('Feishu supports cn & intl region switching and token_exchange / OAuth2 dialect presets', async () => {
    const feishu = CN_CATALOG_APPS.find((app) => app.slug === 'feishu');
    expect(feishu?.cnSetup?.mode).toBe('token_exchange');
    expect(feishu?.cnSetup?.regions?.map((r) => r.id)).toEqual(['cn', 'intl']);
    expect(feishu?.cnSetup?.regions?.[0]?.mcpUrl).toBe('https://mcp.feishu.cn/mcp');
    expect(feishu?.cnSetup?.regions?.[1]?.mcpUrl).toBe('https://mcp.larksuite.com/mcp');
    expect(feishu?.cnSetup?.tokenExchange).toMatchObject({
      method: 'POST',
      request_format: 'json',
      response_mapping: {
        access_token_path: 'tenant_access_token',
        expires_in_path: 'expire',
        ok_field: 'code',
        ok_value: 0,
      },
    });
    expect(feishu?.cnSetup?.oauth2Dialect).toMatchObject({
      token_request_format: 'json',
      use_pkce: false,
    });

    const surfaces = await connectorsV2Surfaces('feishu.cn', {
      items: () => connectorsV2Items({ apps: () => availableMcpApps(new Map()), index: async () => [], toolkits: async () => [] }),
      surfaces: async () => [],
    });
    expect(surfaces[0]).toMatchObject({ id: 'native:feishu', kind: 'kortix', recommended: true, url: null });
    const mcpSurfaces = surfaces.filter((s) => s.kind === 'mcp');
    expect(mcpSurfaces.map((s) => s.url)).toEqual([
      'https://mcp.feishu.cn/mcp',
      'https://mcp.larksuite.com/mcp',
      'https://cn.mcp.kortix.com/feishu',
    ]);
    expect(mcpSurfaces[0]?.sourceTrust).toBe('official_direct');
    expect(mcpSurfaces[2]?.sourceTrust).toBe('builtin_adapter');
    expect(mcpSurfaces[0]?.connector?.auth).toEqual({
      type: 'custom',
      in: 'header',
      name: 'X-Lark-MCP-TAT',
      prefix: null,
    });
    expect(mcpSurfaces[0]?.connector?.headers).toEqual({
      'X-Lark-MCP-Allowed-Tools':
        'search-doc,fetch-doc,create-doc,update-doc,list-docs,get-comments,add-comments,search-user,get-user,fetch-file',
    });
    expect(mcpSurfaces[1]?.connector?.headers).toEqual({
      'X-Lark-MCP-Allowed-Tools':
        'search-doc,fetch-doc,create-doc,update-doc,list-docs,get-comments,add-comments,search-user,get-user,fetch-file',
    });
    expect(mcpSurfaces[2]?.connector?.auth).toEqual({
      type: 'bearer',
      in: 'header',
      name: 'Authorization',
      prefix: 'Bearer',
    });
  });

  test('WeCom, DingTalk, and Yuque mount https://cn.mcp.kortix.com/* builtin_adapter surfaces', async () => {
    const items = () =>
      connectorsV2Items({ apps: () => availableMcpApps(new Map()), index: async () => [], toolkits: async () => [] });

    const wecomSurfaces = await connectorsV2Surfaces('work.weixin.qq.com', { items, surfaces: async () => [] });
    const wecomMcp = wecomSurfaces.find((s) => s.kind === 'mcp');
    expect(wecomMcp).toMatchObject({
      url: 'https://cn.mcp.kortix.com/wecom',
      sourceTrust: 'builtin_adapter',
      connector: { provider: 'mcp', url: 'https://cn.mcp.kortix.com/wecom', transport: 'http' },
    });

    const dingtalkSurfaces = await connectorsV2Surfaces('dingtalk.com', { items, surfaces: async () => [] });
    const dingtalkMcp = dingtalkSurfaces.find((s) => s.kind === 'mcp');
    expect(dingtalkMcp).toMatchObject({
      url: 'https://cn.mcp.kortix.com/dingtalk',
      sourceTrust: 'builtin_adapter',
      connector: { provider: 'mcp', url: 'https://cn.mcp.kortix.com/dingtalk', transport: 'http' },
    });

    const yuqueSurfaces = await connectorsV2Surfaces('yuque.com', { items, surfaces: async () => [] });
    const yuqueMcp = yuqueSurfaces.find((s) => s.kind === 'mcp');
    expect(yuqueMcp).toMatchObject({
      url: 'https://cn.mcp.kortix.com/yuque',
      sourceTrust: 'builtin_adapter',
      connector: {
        provider: 'mcp',
        url: 'https://cn.mcp.kortix.com/yuque',
        transport: 'http',
        auth: { type: 'custom', in: 'header', name: 'X-Auth-Token', prefix: null },
      },
    });
  });

  test('DingTalk and WeCom expose declarative token_exchange presets without hardcoded secrets', () => {
    const dingtalk = CN_CATALOG_APPS.find((app) => app.slug === 'dingtalk');
    expect(dingtalk?.cnSetup?.mode).toBe('token_exchange');
    expect(dingtalk?.cnSetup?.tokenExchange).toMatchObject({
      token_url: 'https://api.dingtalk.com/v1.0/oauth2/accessToken',
      method: 'POST',
      request_format: 'json',
      response_mapping: {
        access_token_path: 'accessToken',
        expires_in_path: 'expireIn',
      },
    });
    expect(dingtalk?.cnSetup?.oauth2Dialect?.request_field_map).toEqual({
      client_id: 'clientId',
      client_secret: 'clientSecret',
      grant_type: 'grantType',
      refresh_token: 'refreshToken',
    });

    const wecom = CN_CATALOG_APPS.find((app) => app.slug === 'wecom');
    expect(wecom?.cnSetup?.mode).toBe('token_exchange');
    expect(wecom?.cnSetup?.tokenExchange).toMatchObject({
      token_url: 'https://qyapi.weixin.qq.com/cgi-bin/gettoken',
      method: 'GET',
      request_format: 'query',
      response_mapping: {
        access_token_path: 'access_token',
        expires_in_path: 'expires_in',
        ok_field: 'errcode',
        ok_value: 0,
      },
    });
    expect(wecom?.connectorAuth).toEqual({
      type: 'bearer',
      in: 'header',
      name: 'Authorization',
      prefix: 'Bearer',
    });
  });

  test('connectorsV2Items() and catalog search expose 26 CN entries by Chinese, English, and alias queries', async () => {
    const catalog = createConnectorCatalog({
      source: {
        items: () =>
          connectorsV2Items({
            apps: () => availableMcpApps(new Map()),
            index: async () => [],
            toolkits: async () => [],
          }),
        surfaces: async () => [],
      },
    });

    const sections = await catalog.sections({ perCategory: 32 });
    const cnSection = sections.sections.find((s) => s.key === 'china-ecosystem');
    expect(cnSection?.total).toBe(26);

    expect((await catalog.list({ q: '字节' })).items[0]?.slug).toBe('feishu');
    expect((await catalog.list({ q: '企微' })).items[0]?.slug).toBe('wecom');
    expect((await catalog.list({ q: '魔搭' })).items[0]?.slug).toBe('modelscope');
    expect((await catalog.list({ q: '天眼查' })).items[0]?.slug).toBe('aliyun_bailian');
    expect((await catalog.list({ q: 'WebFetch' })).items[0]?.slug).toBe('bailian_web_fetch');
    expect((await catalog.list({ q: '网页抓取' })).items[0]?.slug).toBe('bailian_web_fetch');
    expect((await catalog.list({ q: 'CloudBase' })).items[0]?.slug).toBe('tencent_cloud_mcp');
    expect((await catalog.list({ q: '飞书' })).items[0]?.cnSetup?.mode).toBe('token_exchange');
    expect((await catalog.list({ q: '云效' })).items[0]?.slug).toBe('yunxiao');
    expect((await catalog.list({ q: '禅道' })).items[0]?.slug).toBe('zentao');
    expect((await catalog.list({ q: 'TAPD' })).items[0]?.slug).toBe('tapd');
    expect((await catalog.list({ q: '金蝶云' })).items[0]?.slug).toBe('kingdee');
    expect((await catalog.list({ q: '用友' })).items[0]?.slug).toBe('yonyou');
    expect((await catalog.list({ q: '纷享销客' })).items[0]?.slug).toBe('fxiaoke');
    expect((await catalog.list({ q: 'e签宝' })).items[0]?.slug).toBe('esign');
    expect((await catalog.list({ q: 'Moka' })).items[0]?.slug).toBe('moka');
    expect((await catalog.list({ q: '聚水潭' })).items[0]?.slug).toBe('jushuitan');
    expect((await catalog.list({ q: '有赞' })).items[0]?.slug).toBe('youzan');

    const oneClickSections = await catalog.sections({
      perCategory: 32,
      maxCategories: 12,
      oneClick: true,
    });
    const oneClickCnIndex = oneClickSections.sections.findIndex(
      (section) => section.key === 'china-ecosystem',
    );
    expect(oneClickCnIndex).toBeGreaterThanOrEqual(0);
    expect(oneClickCnIndex).toBeLessThanOrEqual(2);
    expect(oneClickSections.sections[oneClickCnIndex]?.total).toBe(26);

    const oneClickCnList = await catalog.list({
      category: 'china-ecosystem',
      limit: 48,
      oneClick: true,
    });
    expect(oneClickCnList.items.length).toBe(26);
    expect(oneClickCnList.total).toBe(26);

    const feishuOneClick = await catalog.list({ q: '飞书', oneClick: true });
    expect(feishuOneClick.items[0]?.slug).toBe('feishu');
  });
});
