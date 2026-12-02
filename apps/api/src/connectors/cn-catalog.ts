/**
 * Curated China domestic ecosystem connectors (`china-ecosystem` section).
 *
 * 16 live-audited, zero-dead-URL entries organized into four tiers:
 * 1. Built-in Top 4 Suites: Feishu, DingTalk, WeCom, Yuque
 * 2. Official Direct Remote MCPs: Amap, Gitee, Tencent Docs, Tencent LBS, Flomo
 * 3. Aliyun Bailian Curated Fixed Plaza MCPs: WebSearch, WebFetch, Amap, Wanxiang
 * 4. Dynamic Instance Guided Plaza Cards (`instance_url`): Aliyun Bailian, ModelScope, Tencent Cloud MCP
 *
 * All entries use declarative `connectorAuth` + `cnSetup` metadata so the UI
 * and credential engine handle `token_exchange`, `api_key`, `plaza_key`, and
 * `instance_url` guided setup without per-vendor code branches.
 */
import { PLAZA_SHARED_SECRET_NAMES } from '@kortix/shared/workspace-settings';
import { cnMcpUrl } from './cn/host';
import type { McpApp } from './mcp-apps';

const NONE = { kind: 'none' } as const;

const BEARER_AUTH = {
  type: 'bearer',
  in: 'header',
  name: 'Authorization',
  prefix: 'Bearer',
} as const;

const QUERY_KEY_AUTH = {
  type: 'custom',
  in: 'query',
  name: 'key',
  prefix: null,
} as const;

const BAILIAN_SHARED_SECRET = PLAZA_SHARED_SECRET_NAMES['aliyun-bailian'];
const MODELSCOPE_SHARED_SECRET = PLAZA_SHARED_SECRET_NAMES.modelscope;
const TENCENT_CLOUD_SHARED_SECRET = PLAZA_SHARED_SECRET_NAMES['tencent-cloud'];

function bailianPlazaEntry(entry: {
  slug: string;
  name: string;
  displayNameZh: string;
  displayNameEn: string;
  aliases: string[];
  description: string;
  domain: string;
  categories: string[];
  url: string;
  transport?: 'http' | 'sse';
}): McpApp {
  return {
    slug: entry.slug,
    name: entry.name,
    displayNameZh: entry.displayNameZh,
    displayNameEn: entry.displayNameEn,
    aliases: entry.aliases,
    description: entry.description,
    domain: entry.domain,
    categories: ['china-ecosystem', ...entry.categories],
    url: entry.url,
    transport: entry.transport ?? 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'managed_plaza',
    plazaGroup: 'aliyun-bailian',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'plaza_key',
      sharedSecretName: BAILIAN_SHARED_SECRET,
      fields: [
        {
          key: 'apiKey',
          label: 'Bailian / DashScope API Key',
          placeholder: 'sk-...',
          secret: true,
          required: true,
        },
      ],
      docsUrl: 'https://bailian.console.aliyun.com/',
      authHint: 'Use the workspace shared Bailian API key or bind your own personal DashScope key.',
    },
  };
}

export const CN_CATALOG_APPS: readonly McpApp[] = [
  // ── 1. Built-in Top 4 Suites ────────────────────────────────────────────
  {
    slug: 'feishu',
    name: 'Feishu',
    displayNameZh: '飞书',
    displayNameEn: 'Feishu',
    aliases: ['飞书', 'Feishu', 'Lark', '字节', '字节跳动', 'ByteDance', 'feishu'],
    description: 'Messages, docs, spreadsheets, wiki, tasks and approvals via official Feishu/Lark MCP.',
    domain: 'feishu.cn',
    categories: ['china-ecosystem', 'communication', 'productivity'],
    url: 'https://mcp.feishu.cn/mcp',
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'official_direct',
    connectorAuth: {
      type: 'custom',
      in: 'header',
      name: 'X-Lark-MCP-TAT',
      prefix: null,
    },
    connectorHeaders: {
      'X-Lark-MCP-Allowed-Tools':
        'search-doc,fetch-doc,create-doc,update-doc,list-docs,get-comments,add-comments,search-user,get-user,fetch-file',
    },
    isvAuth: {
      kind: 'kortix_client',
      client: 'feishu',
      issuer: 'https://open.feishu.cn',
      authorizationUrl: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize',
      tokenUrl: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
      tokenEndpointAuthMethod: 'client_secret_post',
      scopes: ['docx:document', 'bitable:app', 'im:message', 'calendar:calendar'],
    },
    builtinAdapter: {
      url: cnMcpUrl('feishu'),
      name: 'Feishu Built-in Suite (cn.mcp.kortix.com)',
      description: 'Built-in Feishu Bitable, IM, Drive/Docs, Calendar and Approval tools.',
      auth: BEARER_AUTH,
    },
    cnSetup: {
      mode: 'token_exchange',
      fields: [
        { key: 'app_id', label: 'App ID', placeholder: 'cli_...', required: true },
        { key: 'app_secret', label: 'App Secret', secret: true, required: true },
      ],
      regions: [
        {
          id: 'cn',
          label: 'China (飞书 open.feishu.cn)',
          mcpUrl: 'https://mcp.feishu.cn/mcp',
          tokenUrl: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
        },
        {
          id: 'intl',
          label: 'Global (Lark open.larksuite.com)',
          mcpUrl: 'https://mcp.larksuite.com/mcp',
          tokenUrl: 'https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal',
        },
      ],
      tokenExchange: {
        token_url: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
        method: 'POST',
        request_format: 'json',
        response_mapping: {
          access_token_path: 'tenant_access_token',
          expires_in_path: 'expire',
          ok_field: 'code',
          ok_value: 0,
          error_message_path: 'msg',
        },
      },
      oauth2Dialect: {
        authorizationUrl: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize',
        tokenUrl: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
        token_request_format: 'json',
        use_pkce: false,
        response_field_map: {
          access_token: 'access_token',
          refresh_token: 'refresh_token',
          expires_in: 'expires_in',
          ok_field: 'code',
          ok_value: 0,
        },
      },
      docsUrl: 'https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/mcp_integration/mcp_introduction',
      authHint: 'Enter your Feishu/Lark custom app App ID & App Secret; tenant_access_token refreshes automatically.',
    },
  },
  {
    slug: 'dingtalk',
    name: 'DingTalk',
    displayNameZh: '钉钉',
    displayNameEn: 'DingTalk',
    aliases: ['钉钉', 'DingTalk', '钉钉MCP', '阿里钉钉', 'dingding'],
    description: 'DingTalk docs, todo tasks, calendar, approval workflows and work notices.',
    domain: 'dingtalk.com',
    categories: ['china-ecosystem', 'communication', 'operations'],
    url: cnMcpUrl('dingtalk'),
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'builtin_adapter',
    connectorAuth: BEARER_AUTH,
    isvAuth: {
      kind: 'kortix_client',
      client: 'dingtalk',
      issuer: 'https://login.dingtalk.com',
      authorizationUrl: 'https://login.dingtalk.com/oauth2/auth',
      tokenUrl: 'https://api.dingtalk.com/v1.0/oauth2/userAccessToken',
      tokenEndpointAuthMethod: 'client_secret_post',
      scopes: ['openid', 'corpid'],
    },
    cnSetup: {
      mode: 'token_exchange',
      fields: [
        { key: 'appKey', label: 'App Key', required: true },
        { key: 'appSecret', label: 'App Secret', secret: true, required: true },
      ],
      tokenExchange: {
        token_url: 'https://api.dingtalk.com/v1.0/oauth2/accessToken',
        method: 'POST',
        request_format: 'json',
        response_mapping: {
          access_token_path: 'accessToken',
          expires_in_path: 'expireIn',
        },
      },
      oauth2Dialect: {
        authorizationUrl: 'https://login.dingtalk.com/oauth2/auth',
        tokenUrl: 'https://api.dingtalk.com/v1.0/oauth2/userAccessToken',
        token_request_format: 'json',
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
      },
      docsUrl: 'https://open.dingtalk.com/document/orgapp/obtain-the-access_token-of-an-internal-app',
      authHint: 'Enter your DingTalk internal app AppKey and AppSecret; accessToken refreshes automatically.',
    },
  },
  {
    slug: 'wecom',
    name: 'WeCom',
    displayNameZh: '企业微信',
    displayNameEn: 'WeCom',
    aliases: ['企业微信', '企微', 'WeCom', 'WeWork', '微信企业号', 'qiwei'],
    description: 'WeCom contacts, messages, schedules, WeDrive and approval workflows.',
    domain: 'work.weixin.qq.com',
    categories: ['china-ecosystem', 'communication', 'operations'],
    url: cnMcpUrl('wecom'),
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'builtin_adapter',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'token_exchange',
      fields: [
        { key: 'corpid', label: 'Corp ID', placeholder: 'ww...', required: true },
        { key: 'corpsecret', label: 'Secret', secret: true, required: true },
      ],
      tokenExchange: {
        token_url: 'https://qyapi.weixin.qq.com/cgi-bin/gettoken',
        method: 'GET',
        request_format: 'query',
        response_mapping: {
          access_token_path: 'access_token',
          expires_in_path: 'expires_in',
          ok_field: 'errcode',
          ok_value: 0,
          error_message_path: 'errmsg',
        },
      },
      docsUrl: 'https://developer.work.weixin.qq.com/document/path/91039',
      authHint: 'Enter your WeCom Corp ID and App Secret; access_token refreshes automatically.',
    },
  },
  {
    slug: 'yuque',
    name: 'Yuque',
    displayNameZh: '语雀',
    displayNameEn: 'Yuque',
    aliases: ['语雀', 'Yuque', '知识库', '蚂蚁语雀', '文档'],
    description: 'Read, search and publish Yuque knowledge base docs and repos.',
    domain: 'yuque.com',
    categories: ['china-ecosystem', 'productivity'],
    url: cnMcpUrl('yuque'),
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'builtin_adapter',
    connectorAuth: {
      type: 'custom',
      in: 'header',
      name: 'X-Auth-Token',
      prefix: null,
    },
    cnSetup: {
      mode: 'api_key',
      fields: [{ key: 'apiKey', label: 'Yuque Auth Token', secret: true, required: true }],
      docsUrl: 'https://www.yuque.com/yuque/developer/api',
      authHint: 'Enter your Yuque personal or team token (sent via X-Auth-Token).',
    },
  },

  // ── 2. Official Direct Remote MCPs ──────────────────────────────────────
  {
    slug: 'amap',
    name: 'Amap',
    displayNameZh: '高德地图',
    displayNameEn: 'Amap',
    aliases: ['高德地图', '高德', 'Amap', 'AutoNavi', 'Gaode', '地图'],
    description: 'Official Amap maps, geocoding, POI search, weather and route planning via Streamable HTTP MCP.',
    domain: 'amap.com',
    categories: ['china-ecosystem', 'operations'],
    url: 'https://mcp.amap.com/mcp',
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'official_direct',
    connectorAuth: QUERY_KEY_AUTH,
    cnSetup: {
      mode: 'api_key',
      fields: [{ key: 'apiKey', label: 'Amap Web Service Key', secret: true, required: true }],
      docsUrl: 'https://lbs.amap.com/api/mcp-server/gettingstarted',
      authHint: 'Enter your Amap Web Service API key (passed as ?key=).',
    },
  },
  {
    slug: 'gitee',
    name: 'Gitee',
    displayNameZh: 'Gitee',
    displayNameEn: 'Gitee',
    aliases: ['Gitee', '码云', 'OSChina', '开源中国', 'mayun'],
    description: 'Repositories, issues, pull requests and code hosting on Gitee.',
    domain: 'gitee.com',
    categories: ['china-ecosystem', 'developer-tools'],
    url: 'https://api.gitee.com/mcp',
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'official_direct',
    connectorAuth: BEARER_AUTH,
    isvAuth: {
      kind: 'kortix_client',
      client: 'gitee',
      issuer: 'https://gitee.com',
      authorizationUrl: 'https://gitee.com/oauth/authorize',
      tokenUrl: 'https://gitee.com/oauth/token',
      tokenEndpointAuthMethod: 'client_secret_post',
      scopes: ['user_info', 'projects', 'issues', 'pull_requests'],
    },
    cnSetup: {
      mode: 'api_key',
      fields: [{ key: 'apiKey', label: 'Gitee Personal Access Token', secret: true, required: true }],
      oauth2Dialect: {
        authorizationUrl: 'https://gitee.com/oauth/authorize',
        tokenUrl: 'https://gitee.com/oauth/token',
        token_request_format: 'form',
        use_pkce: false,
      },
      docsUrl: 'https://gitee.com/api/v5/swagger',
      authHint: 'Enter your Gitee personal access token (Bearer PAT).',
    },
  },
  {
    slug: 'tencent_docs',
    name: 'Tencent Docs',
    displayNameZh: '腾讯文档',
    displayNameEn: 'Tencent Docs',
    aliases: ['腾讯文档', 'Tencent Docs', 'Docs QQ', '在线文档', 'QQ文档'],
    description: 'Read, create and collaborate on Tencent Docs documents and spreadsheets via official MCP.',
    domain: 'docs.qq.com',
    categories: ['china-ecosystem', 'productivity'],
    url: 'https://docs.qq.com/openapi/mcp',
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'official_direct',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'api_key',
      fields: [
        {
          key: 'apiKey',
          label: 'Tencent Docs Personal MCP Token',
          secret: true,
          required: true,
        },
      ],
      oauth2Dialect: {
        authorizationUrl: 'https://docs.qq.com/oauth/v2/authorize',
        tokenUrl: 'https://docs.qq.com/oauth/v2/token',
        token_request_format: 'json',
        use_pkce: false,
        response_field_map: {
          access_token: 'access_token',
          refresh_token: 'refresh_token',
          expires_in: 'expires_in',
          ok_field: 'ret',
          ok_value: 0,
        },
      },
      docsUrl: 'https://docs.qq.com/open/auth/mcp.html',
      authHint: 'Generate a personal MCP token on the Tencent Docs MCP auth page (docs.qq.com/open/auth/mcp.html) and paste it here.',
    },
  },
  {
    slug: 'tencent_lbs',
    name: 'Tencent LBS',
    displayNameZh: '腾讯位置服务',
    displayNameEn: 'Tencent LBS',
    aliases: ['腾讯位置服务', '腾讯地图', 'Tencent LBS', 'Tencent Map', 'LBS'],
    description: 'Tencent Location Service geocoding, place search and route distance via official SSE MCP.',
    domain: 'lbs.qq.com',
    categories: ['china-ecosystem', 'operations', 'data-analytics'],
    url: 'https://mcp.map.qq.com/sse',
    transport: 'sse',
    icon: false,
    auth: NONE,
    sourceTrust: 'official_direct',
    connectorAuth: QUERY_KEY_AUTH,
    cnSetup: {
      mode: 'api_key',
      fields: [
        {
          key: 'apiKey',
          label: 'Tencent LBS WebServiceAPI Key',
          secret: true,
          required: true,
        },
      ],
      docsUrl: 'https://lbs.qq.com/',
      authHint: 'Enter your Tencent Location Service WebServiceAPI key from lbs.qq.com (passed as ?key=).',
    },
  },
  {
    slug: 'flomo',
    name: 'Flomo',
    displayNameZh: 'Flomo 浮墨笔记',
    displayNameEn: 'Flomo',
    aliases: ['Flomo', '浮墨', '浮墨笔记', '笔记', 'memo'],
    description: 'Capture, search and append memos in Flomo via official remote MCP.',
    domain: 'flomoapp.com',
    categories: ['china-ecosystem', 'productivity'],
    url: 'https://flomoapp.com/mcp',
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'official_direct',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'api_key',
      fields: [{ key: 'apiKey', label: 'Flomo API Token', secret: true, required: true }],
      docsUrl: 'https://flomoapp.com/',
      authHint: 'Enter your Flomo MCP Bearer token (requires Flomo Pro/Max membership).',
    },
  },

  // ── 3. Aliyun Bailian Curated Fixed Plaza MCPs ──────────────────────────
  bailianPlazaEntry({
    slug: 'bailian_web_search',
    name: 'Bailian Web Search',
    displayNameZh: '百炼 · 联网搜索',
    displayNameEn: 'Bailian Web Search',
    aliases: ['联网搜索', '百炼搜索', 'Web Search', 'WebSearch', 'Aliyun Search', 'DashScope Search'],
    description: 'Real-time Chinese & global web search via Aliyun Bailian MCP plaza.',
    domain: 'search.bailian.aliyun.com',
    categories: ['data-analytics'],
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp',
  }),
  bailianPlazaEntry({
    slug: 'bailian_web_fetch',
    name: 'Bailian Web Fetch',
    displayNameZh: '百炼 · 网页抓取',
    displayNameEn: 'Bailian Web Fetch',
    aliases: ['bailian_fetch', 'Fetch', 'WebFetch', 'Web Fetch', '网页抓取', '百炼抓取', '爬虫'],
    description: 'Fetch and extract clean Markdown from Chinese & global web pages via Aliyun Bailian.',
    domain: 'fetch.bailian.aliyun.com',
    categories: ['developer-tools', 'data-analytics'],
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebFetch/mcp',
  }),
  bailianPlazaEntry({
    slug: 'bailian_amap',
    name: 'Bailian Amap',
    displayNameZh: '百炼 · 高德地图',
    displayNameEn: 'Bailian Amap',
    aliases: ['百炼高德', '高德地图', 'Amap', '阿里云百炼', 'Bailian Amap'],
    description: 'Hosted Amap geocoding, POI search and navigation via Aliyun Bailian MCP plaza.',
    domain: 'amap.bailian.aliyun.com',
    categories: ['operations', 'data-analytics'],
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps/amap-maps/mcp',
  }),
  bailianPlazaEntry({
    slug: 'bailian_wanxiang',
    name: 'Bailian Wanxiang',
    displayNameZh: '百炼 · 通义万相',
    displayNameEn: 'Bailian Wanxiang',
    aliases: ['通义万相', 'Wanxiang', 'TextGenerateImage', '图像生成', '文生图', 'Tongyi Wanxiang'],
    description: 'Tongyi Wanxiang AI text-to-image generation via Aliyun Bailian MCP plaza.',
    domain: 'wanxiang.bailian.aliyun.com',
    categories: ['content-design'],
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps/TextGenerateImage/mcp',
  }),

  // ── 4. Dynamic Instance Guided Plaza Cards (`instance_url`) ─────────────
  {
    slug: 'aliyun_bailian',
    name: 'Aliyun Bailian',
    displayNameZh: '阿里云百炼',
    displayNameEn: 'Aliyun Bailian',
    aliases: [
      '阿里云百炼',
      '百炼',
      'DashScope',
      'Bailian',
      'AutoMcp',
      'Aliyun Bailian',
      'Alibaba Cloud',
      '天眼查',
      '支付宝',
      '阿里云运维',
      'WebParser',
      'VideoGenerate',
      'CodeInterpreter',
    ],
    description:
      'Connect any Aliyun Bailian Model Studio plaza MCP (WebParser, VideoGenerate, CodeInterpreter, Tianyancha, Alipay, CloudOps) with your instance URL.',
    domain: 'bailian.console.aliyun.com',
    categories: ['china-ecosystem', 'developer-tools', 'operations'],
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps',
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'managed_plaza',
    plazaGroup: 'aliyun-bailian',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'instance_url',
      sharedSecretName: BAILIAN_SHARED_SECRET,
      requiresApiKey: true,
      defaultTransport: 'http',
      allowedHosts: ['dashscope.aliyuncs.com'],
      urlPlaceholder: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp',
      urlHint:
        'Enable any Bailian Plaza MCP in the console and paste its https://dashscope.aliyuncs.com/api/v1/mcps/<mcpCode>/mcp URL or mcpServers JSON.',
      fields: [
        {
          key: 'apiKey',
          label: 'Bailian / DashScope API Key',
          placeholder: 'sk-...',
          secret: true,
          required: true,
        },
      ],
      docsUrl: 'https://bailian.console.aliyun.com/',
      authHint: 'Use the workspace shared Bailian API key or bind your own personal DashScope key.',
    },
  },
  {
    slug: 'modelscope',
    name: 'ModelScope Plaza',
    displayNameZh: '魔搭 ModelScope',
    displayNameEn: 'ModelScope Plaza',
    aliases: ['魔搭', 'ModelScope', '魔搭社区', 'ModelScope MCP', '阿里魔搭', '魔搭网页解析'],
    description: 'Connect any hosted Chinese or open-source MCP server from ModelScope Plaza using your personal instance URL.',
    domain: 'modelscope.cn',
    categories: ['china-ecosystem', 'developer-tools'],
    url: 'https://mcp.api-inference.modelscope.net/sse',
    transport: 'sse',
    icon: false,
    auth: NONE,
    sourceTrust: 'managed_plaza',
    plazaGroup: 'modelscope',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'instance_url',
      sharedSecretName: MODELSCOPE_SHARED_SECRET,
      requiresApiKey: false,
      defaultTransport: 'sse',
      allowedHosts: ['mcp.api-inference.modelscope.net'],
      urlPlaceholder: 'https://mcp.api-inference.modelscope.net/<instance-id>/sse',
      urlHint:
        'Open ModelScope MCP Plaza, copy your per-user hosted SSE URL or mcpServers JSON, and paste it here.',
      fields: [
        {
          key: 'apiKey',
          label: 'ModelScope Access Token',
          placeholder: 'ms-...',
          secret: true,
          required: false,
        },
      ],
      docsUrl: 'https://www.modelscope.cn/mcp',
      authHint:
        'Per-user ModelScope SSE URLs authenticate via the URL path; optionally attach a workspace shared or personal ModelScope token.',
    },
  },
  {
    slug: 'tencent_cloud_mcp',
    name: 'Tencent Cloud MCP',
    displayNameZh: '腾讯云 MCP 广场',
    displayNameEn: 'Tencent Cloud MCP',
    aliases: [
      '腾讯云',
      '腾讯云MCP',
      'Tencent Cloud MCP',
      'COS',
      'CLS',
      'CloudBase',
      '云开发',
      '对象存储',
      '日志服务',
    ],
    description:
      'Connect hosted Tencent Cloud MCP servers (COS, CLS, CloudBase and more) from Tencent Cloud MCP Plaza.',
    domain: 'cloud.tencent.com',
    categories: ['china-ecosystem', 'developer-tools', 'data-analytics'],
    url: 'https://cloud.tencent.com/developer/mcp',
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'managed_plaza',
    plazaGroup: 'tencent-cloud',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'instance_url',
      sharedSecretName: TENCENT_CLOUD_SHARED_SECRET,
      requiresApiKey: false,
      defaultTransport: 'http',
      allowedHosts: ['cloud.tencent.com', 'tencentcloudapi.com', 'tcloudbase.com'],
      urlPlaceholder: 'https://.../mcp',
      urlHint:
        'Choose a hosted MCP server on Tencent Cloud MCP Plaza and paste its instance URL or mcpServers JSON.',
      fields: [
        {
          key: 'apiKey',
          label: 'Tencent Cloud MCP Token',
          secret: true,
          required: false,
        },
      ],
      docsUrl: 'https://cloud.tencent.com/developer/mcp',
      authHint:
        'Optionally attach the workspace shared or personal Tencent Cloud MCP token if the selected service requires Bearer auth.',
    },
  },
];
