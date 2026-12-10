import { expect, test } from 'bun:test';
import {
  CURATED_SECTIONS,
  formatConnectorDisplayName,
  groupIntoSections,
  parseMcpServersJson,
  pinRank,
  sectionTitle,
  sortByPicks,
  UNPINNED_RANK,
} from './connector-sections';

test('catalogue picks preserve ordering, alternate spellings, and input arrays', () => {
  const items = [
    { slug: 'unlisted-first', name: 'Unlisted first' },
    { slug: 'google_sheets', name: 'Sheets' },
    { slug: 'opaque', name: 'Notion' },
    { slug: 'unlisted-last', name: 'Unlisted last' },
  ];
  expect(sortByPicks('productivity', items).map((item) => item.slug)).toEqual([
    'opaque', 'google_sheets', 'unlisted-first', 'unlisted-last',
  ]);
  expect(items.map((item) => item.slug)).toEqual([
    'unlisted-first', 'google_sheets', 'opaque', 'unlisted-last',
  ]);
  expect(pinRank('productivity', { slug: 'google_sheets', name: 'Sheets' })).toBe(2);
  expect(pinRank('missing', items[0])).toBe(UNPINNED_RANK);
  const unchanged = sortByPicks('missing', items);
  expect(unchanged).toEqual(items);
  expect(unchanged).not.toBe(items);
  expect(sortByPicks('productivity', [])).toEqual([]);
});

test('china-ecosystem section is registered near top and groups CN aliases', () => {
  const cnIndex = CURATED_SECTIONS.findIndex((section) => section.key === 'china-ecosystem');
  expect(cnIndex).toBe(1);
  expect(CURATED_SECTIONS[0]?.key).toBe('productivity');
  expect(CURATED_SECTIONS[CURATED_SECTIONS.length - 1]?.key).toBe('developer-tools');
  const cnSection = CURATED_SECTIONS[cnIndex];
  expect(cnSection).toEqual({
    key: 'china-ecosystem',
    title: 'China Ecosystem',
    match: ['chinaecosystem', 'china', 'cn', 'cnecosystem'],
  });
  expect(sectionTitle('china-ecosystem')).toBe('China Ecosystem');
  expect(sectionTitle('china-ecosystem', 'zh')).toBe('中国生态');
  const grouped = groupIntoSections(
    [
      { id: '1', categories: ['cn'] },
      { id: '2', categories: ['China Ecosystem'] },
    ],
    (item) => item.categories,
  );
  expect(grouped.map((g) => g.category)).toEqual(['china-ecosystem']);
  expect(grouped[0]?.items).toHaveLength(2);
});

test('formatConnectorDisplayName renders bilingual name in en and Chinese in zh', () => {
  const feishu = { name: 'Feishu', displayNameZh: '飞书', displayNameEn: 'Feishu' };
  expect(formatConnectorDisplayName(feishu)).toBe('飞书 (Feishu)');
  expect(formatConnectorDisplayName(feishu, 'en')).toBe('飞书 (Feishu)');
  expect(formatConnectorDisplayName(feishu, 'en-US')).toBe('飞书 (Feishu)');
  expect(formatConnectorDisplayName(feishu, 'zh')).toBe('飞书');
  expect(formatConnectorDisplayName(feishu, 'zh-CN')).toBe('飞书');
  expect(formatConnectorDisplayName({ name: 'Linear' }, 'en')).toBe('Linear');
  expect(formatConnectorDisplayName({ name: 'Linear', displayNameZh: '线性' }, 'en')).toBe('Linear');
});

test('parseMcpServersJson extracts Bailian bearer auth and strips secret from headers', () => {
  const res = parseMcpServersJson(
    JSON.stringify({
      mcpServers: {
        '阿里云百炼-高德': {
          url: 'https://dashscope.aliyuncs.com/api/v1/mcps/amap/mcp',
          headers: {
            Authorization: 'Bearer sk-synthetic-bailian-token',
            'X-Workspace': 'demo',
          },
        },
      },
    }),
  );
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.servers).toHaveLength(1);
  expect(res.servers[0]).toMatchObject({
    name: '阿里云百炼-高德',
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps/amap/mcp',
    transport: 'http',
    auth: {
      type: 'bearer',
      in: 'header',
      name: 'Authorization',
      prefix: 'Bearer',
      secretValue: 'sk-synthetic-bailian-token',
    },
    headers: { 'X-Workspace': 'demo' },
  });
  expect(res.servers[0]?.slug).toMatch(/^[a-z0-9_-]+$/);
  expect(JSON.stringify(res.servers[0]?.headers)).not.toContain('sk-synthetic-bailian-token');
});

test('parseMcpServersJson infers sse for /sse URLs and extracts custom headers & query keys', () => {
  const res = parseMcpServersJson(
    JSON.stringify({
      mcpServers: {
        modelscope_weather: {
          serverUrl: 'https://mcp.api-inference.modelscope.net/demo/sse',
        },
        dingtalk_plaza: {
          url: 'https://mcp.dingtalk.com/v1/sse?key=ding-synthetic-secret&env=prod',
        },
        feishu_mcp: {
          url: 'https://mcp.feishu.cn/mcp',
          type: 'http',
          headers: {
            'X-Lark-MCP-TAT': 't-synthetic-tat',
            'X-Lark-MCP-Allowed-Tools': 'get_doc',
          },
        },
      },
    }),
  );
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.servers).toHaveLength(3);

  const [ms, ding, feishu] = res.servers;
  expect(ms).toMatchObject({
    name: 'modelscope_weather',
    transport: 'sse',
    auth: { type: 'none' },
  });
  expect(ding).toMatchObject({
    name: 'dingtalk_plaza',
    url: 'https://mcp.dingtalk.com/v1/sse?env=prod',
    transport: 'sse',
    auth: {
      type: 'custom',
      in: 'query',
      name: 'key',
      secretValue: 'ding-synthetic-secret',
    },
    headers: {},
  });
  expect(ding?.url).not.toContain('ding-synthetic-secret');
  expect(feishu).toMatchObject({
    name: 'feishu_mcp',
    transport: 'http',
    auth: {
      type: 'custom',
      in: 'header',
      name: 'X-Lark-MCP-TAT',
      secretValue: 't-synthetic-tat',
    },
    headers: { 'X-Lark-MCP-Allowed-Tools': 'get_doc' },
  });
  expect(feishu?.headers['X-Lark-MCP-TAT']).toBeUndefined();
});

test('parseMcpServersJson supports single-server JSON object and rejects stdio-only configs', () => {
  const single = parseMcpServersJson(
    JSON.stringify({
      name: '高德地图',
      url: 'https://mcp.amap.com/sse',
    }),
  );
  expect(single.ok).toBe(true);
  if (single.ok) {
    expect(single.servers[0]?.name).toBe('高德地图');
    expect(single.servers[0]?.slug).toMatch(/^cn-[a-f0-9]{8}$/);
    expect(single.servers[0]?.transport).toBe('sse');
  }

  const stdio = parseMcpServersJson(
    JSON.stringify({
      mcpServers: {
        local_fs: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
        },
      },
    }),
  );
  expect(stdio.ok).toBe(false);
  if (!stdio.ok) {
    expect(stdio.error).toContain('stdio');
  }
});
