import { describe, expect, test } from 'bun:test';
import { CN_CATALOG_APPS } from './cn-catalog';
import { MCP_APPS, availableMcpApps, connectorsV2Items, connectorsV2Surfaces } from './mcp-apps';
import { createConnectorCatalog } from './connector-catalog';

describe('P1-T7: curated China domestic ecosystem catalog (CN_CATALOG_APPS)', () => {
  test('contains >= 20 apps with unique slugs/domains, https URLs, bilingual names, aliases, sourceTrust, and china-ecosystem category', () => {
    expect(CN_CATALOG_APPS.length).toBeGreaterThanOrEqual(20);

    const allApps = [...MCP_APPS, ...CN_CATALOG_APPS];
    expect(new Set(allApps.map((app) => app.slug)).size).toBe(allApps.length);
    expect(new Set(allApps.map((app) => app.domain)).size).toBe(allApps.length);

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
    }
  });

  test('covers ByteDance, Alibaba (Bailian + DingTalk + Amap + Yuque), Tencent (WeCom + Docs + Cloud), and ModelScope/Dev', () => {
    const slugs = new Set(CN_CATALOG_APPS.map((app) => app.slug));
    // ByteDance
    expect(slugs.has('feishu')).toBe(true);
    expect(slugs.has('coze')).toBe(true);
    // Alibaba
    expect(slugs.has('dingtalk')).toBe(true);
    expect(slugs.has('amap')).toBe(true);
    expect(slugs.has('yuque')).toBe(true);
    const bailianApps = CN_CATALOG_APPS.filter((app) => app.plazaGroup === 'aliyun-bailian');
    expect(bailianApps.length).toBeGreaterThanOrEqual(8);
    // Tencent
    expect(slugs.has('wecom')).toBe(true);
    expect(slugs.has('tencent_docs')).toBe(true);
    const tencentCloudApps = CN_CATALOG_APPS.filter((app) => app.plazaGroup === 'tencent-cloud');
    expect(tencentCloudApps.length).toBeGreaterThanOrEqual(4);
    // ModelScope & Dev/Productivity
    const modelscopeApps = CN_CATALOG_APPS.filter((app) => app.plazaGroup === 'modelscope');
    expect(modelscopeApps.length).toBeGreaterThanOrEqual(1);
    expect(slugs.has('gitee')).toBe(true);
    expect(slugs.has('wps')).toBe(true);
    expect(slugs.has('flomo')).toBe(true);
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
    expect(surfaces.map((s) => s.url)).toEqual([
      'https://mcp.feishu.cn/mcp',
      'https://mcp.larksuite.com/mcp',
      'https://cn.mcp.kortix.com/feishu',
    ]);
    expect(surfaces[0]?.sourceTrust).toBe('official_direct');
    expect(surfaces[2]?.sourceTrust).toBe('builtin_adapter');
    expect(surfaces[0]?.connector?.auth).toEqual({
      type: 'custom',
      in: 'header',
      name: 'X-Lark-MCP-TAT',
      prefix: null,
    });
    expect(surfaces[0]?.connector?.headers).toEqual({
      'X-Lark-MCP-Allowed-Tools':
        'search-doc,fetch-doc,create-doc,update-doc,list-docs,get-comments,add-comments,search-user,get-user,fetch-file',
    });
    expect(surfaces[1]?.connector?.headers).toEqual({
      'X-Lark-MCP-Allowed-Tools':
        'search-doc,fetch-doc,create-doc,update-doc,list-docs,get-comments,add-comments,search-user,get-user,fetch-file',
    });
    expect(surfaces[2]?.connector?.auth).toEqual({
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
    expect(wecomSurfaces[0]).toMatchObject({
      url: 'https://cn.mcp.kortix.com/wecom',
      sourceTrust: 'builtin_adapter',
      connector: { provider: 'mcp', url: 'https://cn.mcp.kortix.com/wecom', transport: 'http' },
    });

    const dingtalkSurfaces = await connectorsV2Surfaces('dingtalk.com', { items, surfaces: async () => [] });
    expect(dingtalkSurfaces[0]).toMatchObject({
      url: 'https://cn.mcp.kortix.com/dingtalk',
      sourceTrust: 'builtin_adapter',
      connector: { provider: 'mcp', url: 'https://cn.mcp.kortix.com/dingtalk', transport: 'http' },
    });

    const yuqueSurfaces = await connectorsV2Surfaces('yuque.com', { items, surfaces: async () => [] });
    expect(yuqueSurfaces[0]).toMatchObject({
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

  test('connectorsV2Items() and catalog search expose CN entries by Chinese, English, and alias queries', async () => {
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

    const sections = await catalog.sections({ perCategory: 24 });
    const cnSection = sections.sections.find((s) => s.key === 'china-ecosystem');
    expect(cnSection?.total).toBe(CN_CATALOG_APPS.length);

    expect((await catalog.list({ q: '字节' })).items[0]?.slug).toBe('feishu');
    expect((await catalog.list({ q: '企微' })).items[0]?.slug).toBe('wecom');
    expect((await catalog.list({ q: '魔搭' })).items[0]?.slug).toBe('modelscope');
    expect((await catalog.list({ q: '天眼查' })).items[0]?.slug).toBe('bailian_tianyancha');
    expect((await catalog.list({ q: '飞书' })).items[0]?.cnSetup?.mode).toBe('token_exchange');

    const oneClickSections = await catalog.sections({
      perCategory: 24,
      maxCategories: 12,
      oneClick: true,
    });
    const oneClickCnIndex = oneClickSections.sections.findIndex(
      (section) => section.key === 'china-ecosystem',
    );
    expect(oneClickCnIndex).toBeGreaterThanOrEqual(0);
    expect(oneClickCnIndex).toBeLessThanOrEqual(2);
    expect(oneClickSections.sections[oneClickCnIndex]?.total).toBe(CN_CATALOG_APPS.length);

    const oneClickCnList = await catalog.list({
      category: 'china-ecosystem',
      limit: 48,
      oneClick: true,
    });
    expect(oneClickCnList.items.length).toBe(CN_CATALOG_APPS.length);
    expect(oneClickCnList.total).toBe(CN_CATALOG_APPS.length);

    const feishuOneClick = await catalog.list({ q: '飞书', oneClick: true });
    expect(feishuOneClick.items[0]?.slug).toBe('feishu');
  });
});
