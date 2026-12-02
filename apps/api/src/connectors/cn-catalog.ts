/**
 * Curated China domestic ecosystem connectors (`china-ecosystem` section).
 *
 * Covers ByteDance (Feishu/Lark, Coze), Alibaba (Aliyun Bailian curated plaza,
 * DingTalk, Amap, Yuque), Tencent (WeCom, Tencent Docs, Tencent Cloud MCP),
 * and ModelScope / Dev / Productivity (ModelScope, Gitee, WPS, Flomo, Qiniu).
 *
 * All entries use declarative `connectorAuth` + `cnSetup` metadata so the UI
 * and credential engine handle `token_exchange`, OAuth2 dialects, and dual-mode
 * plaza keys without per-vendor code branches.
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

function modelscopePlazaEntry(entry: {
  slug: string;
  name: string;
  displayNameZh: string;
  displayNameEn: string;
  aliases: string[];
  description: string;
  domain: string;
  categories: string[];
  url: string;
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
    transport: 'sse',
    icon: false,
    auth: NONE,
    sourceTrust: 'managed_plaza',
    plazaGroup: 'modelscope',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'plaza_key',
      sharedSecretName: MODELSCOPE_SHARED_SECRET,
      fields: [
        {
          key: 'apiKey',
          label: 'ModelScope Access Token',
          placeholder: 'ms-...',
          secret: true,
          required: true,
        },
      ],
      docsUrl: 'https://www.modelscope.cn/mcp',
      authHint: 'Use the workspace shared ModelScope token or bind your personal ModelScope token.',
    },
  };
}

function tencentCloudPlazaEntry(entry: {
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
    plazaGroup: 'tencent-cloud',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'plaza_key',
      sharedSecretName: TENCENT_CLOUD_SHARED_SECRET,
      fields: [
        {
          key: 'apiKey',
          label: 'Tencent Cloud MCP Token',
          secret: true,
          required: true,
        },
      ],
      docsUrl: 'https://cloud.tencent.com/product/mcp',
      authHint: 'Use the workspace shared Tencent Cloud MCP token or bind your personal token.',
    },
  };
}

export const CN_CATALOG_APPS: readonly McpApp[] = [
  // ── ByteDance ───────────────────────────────────────────────────────────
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
    slug: 'coze',
    name: 'Coze',
    displayNameZh: '扣子',
    displayNameEn: 'Coze',
    aliases: ['扣子', 'Coze', 'Coze Workflow', '字节扣子', 'ByteDance Coze', 'kouzi'],
    description: 'Run Coze bots, workflows and knowledge bases from ByteDance.',
    domain: 'coze.cn',
    categories: ['china-ecosystem', 'developer-tools', 'operations'],
    url: 'https://mcp.coze.cn/mcp',
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'official_direct',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'api_key',
      fields: [
        { key: 'apiKey', label: 'Personal Access Token', placeholder: 'pat_...', secret: true, required: true },
      ],
      docsUrl: 'https://www.coze.cn/open/docs/developer_guides/pat',
      authHint: 'Create a Personal Access Token (PAT) in Coze Open Platform.',
    },
  },

  // ── Alibaba (Bailian Curated Plaza + Direct) ────────────────────────────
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
    slug: 'bailian_web_search',
    name: 'Bailian Web Search',
    displayNameZh: '百炼 · 联网搜索',
    displayNameEn: 'Bailian Web Search',
    aliases: ['联网搜索', '百炼搜索', 'Web Search', 'Aliyun Search', 'DashScope Search'],
    description: 'Real-time Chinese & global web search via Aliyun Bailian MCP plaza.',
    domain: 'search.bailian.aliyun.com',
    categories: ['data-analytics'],
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp',
  }),
  bailianPlazaEntry({
    slug: 'bailian_tianyancha',
    name: 'Bailian Tianyancha',
    displayNameZh: '百炼 · 天眼查',
    displayNameEn: 'Bailian Tianyancha',
    aliases: ['天眼查', '企业工商', 'Tianyancha', '百炼天眼查', '企业信用'],
    description: 'Chinese corporate registry, ownership and risk lookup via Aliyun Bailian.',
    domain: 'tianyancha.bailian.aliyun.com',
    categories: ['finance', 'operations'],
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps/tianyancha/mcp',
  }),
  bailianPlazaEntry({
    slug: 'bailian_alipay',
    name: 'Bailian Alipay',
    displayNameZh: '百炼 · 支付宝',
    displayNameEn: 'Bailian Alipay',
    aliases: ['支付宝', 'Alipay', '百炼支付宝', '支付', 'zhifubao'],
    description: 'Alipay merchant order, bill query and payment workflows via Aliyun Bailian.',
    domain: 'alipay.bailian.aliyun.com',
    categories: ['finance', 'commerce'],
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps/alipay/mcp',
  }),
  bailianPlazaEntry({
    slug: 'bailian_aliyun_ops',
    name: 'Bailian Aliyun Ops',
    displayNameZh: '百炼 · 阿里云运维',
    displayNameEn: 'Bailian Aliyun Ops',
    aliases: ['阿里云运维', 'ECS', 'CloudOps', 'Aliyun Ops', '阿里云'],
    description: 'Manage Alibaba Cloud ECS, SLB and OOS diagnostics via Aliyun Bailian.',
    domain: 'ops.bailian.aliyun.com',
    categories: ['developer-tools'],
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps/aliyun-ops/mcp',
  }),
  bailianPlazaEntry({
    slug: 'bailian_fetch',
    name: 'Bailian Web Fetch',
    displayNameZh: '百炼 · 网页抓取',
    displayNameEn: 'Bailian Web Fetch',
    aliases: ['网页抓取', 'Fetch', 'Web Fetch', '爬虫', '百炼抓取'],
    description: 'Fetch and extract clean Markdown from Chinese & global web pages.',
    domain: 'fetch.bailian.aliyun.com',
    categories: ['developer-tools', 'data-analytics'],
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps/Fetch/mcp',
  }),
  bailianPlazaEntry({
    slug: 'bailian_wanxiang',
    name: 'Bailian Wanxiang',
    displayNameZh: '百炼 · 通义万相',
    displayNameEn: 'Bailian Wanxiang',
    aliases: ['通义万相', 'Wanxiang', '图像生成', '文生图', 'Tongyi Wanxiang'],
    description: 'Tongyi Wanxiang AI image and video generation via Aliyun Bailian.',
    domain: 'wanxiang.bailian.aliyun.com',
    categories: ['content-design'],
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps/wanxiang/mcp',
  }),
  bailianPlazaEntry({
    slug: 'aliyun_bailian',
    name: 'Aliyun Bailian',
    displayNameZh: '阿里云百炼',
    displayNameEn: 'Aliyun Bailian',
    aliases: ['阿里云百炼', '百炼', 'DashScope', 'Bailian', 'AutoMcp', 'Aliyun Bailian', 'Alibaba Cloud'],
    description: 'Alibaba Cloud Model Studio managed MCP plaza and AI services.',
    domain: 'bailian.console.aliyun.com',
    categories: ['developer-tools'],
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps',
  }),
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
    slug: 'amap',
    name: 'Amap',
    displayNameZh: '高德地图',
    displayNameEn: 'Amap',
    aliases: ['高德地图', '高德', 'Amap', 'AutoNavi', 'Gaode', '地图'],
    description: 'Official Amap maps, geocoding, POI search, weather and route planning.',
    domain: 'amap.com',
    categories: ['china-ecosystem', 'operations'],
    url: 'https://mcp.amap.com/sse',
    transport: 'sse',
    icon: false,
    auth: NONE,
    sourceTrust: 'official_direct',
    connectorAuth: {
      type: 'custom',
      in: 'query',
      name: 'key',
      prefix: null,
    },
    cnSetup: {
      mode: 'api_key',
      fields: [{ key: 'apiKey', label: 'Amap Web Service Key', secret: true, required: true }],
      docsUrl: 'https://lbs.amap.com/api/mcp-server/gettingstarted',
      authHint: 'Enter your Amap Web Service API key (passed as ?key=).',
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

  // ── Tencent (WeCom + Tencent Docs + Tencent Cloud MCP) ──────────────────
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
    slug: 'tencent_docs',
    name: 'Tencent Docs',
    displayNameZh: '腾讯文档',
    displayNameEn: 'Tencent Docs',
    aliases: ['腾讯文档', 'Tencent Docs', 'Docs QQ', '在线文档', 'QQ文档'],
    description: 'Read, create and collaborate on Tencent Docs documents and spreadsheets.',
    domain: 'docs.qq.com',
    categories: ['china-ecosystem', 'productivity'],
    url: 'https://docs.qq.com/mcp',
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'official_direct',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'oauth2_dialect',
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
      docsUrl: 'https://docs.qq.com/open/document/app/oauth2/',
      authHint: 'Configure Tencent Docs OAuth2 app credentials or paste an access token.',
    },
  },
  tencentCloudPlazaEntry({
    slug: 'tencent_lbs',
    name: 'Tencent Cloud LBS',
    displayNameZh: '腾讯云 · 位置服务',
    displayNameEn: 'Tencent Cloud LBS',
    aliases: ['腾讯位置服务', '腾讯地图', 'Tencent LBS', 'Tencent Map', '腾讯云'],
    description: 'Tencent Location Service geocoding, place search and route distance via SSE MCP.',
    domain: 'lbs.qq.com',
    categories: ['operations', 'data-analytics'],
    url: 'https://mcp.map.qq.com/sse',
    transport: 'sse',
  }),
  tencentCloudPlazaEntry({
    slug: 'tencent_cos',
    name: 'Tencent Cloud COS',
    displayNameZh: '腾讯云 · 对象存储 COS',
    displayNameEn: 'Tencent Cloud COS',
    aliases: ['腾讯云COS', '对象存储', 'Tencent COS', 'COS'],
    description: 'Upload, list and manage Tencent Cloud Object Storage (COS) buckets and objects.',
    domain: 'cos.cloud.tencent.com',
    categories: ['developer-tools'],
    url: 'https://mcp.cloud.tencent.com/cos/mcp',
  }),
  tencentCloudPlazaEntry({
    slug: 'tencent_cls',
    name: 'Tencent Cloud CLS',
    displayNameZh: '腾讯云 · 日志服务 CLS',
    displayNameEn: 'Tencent Cloud CLS',
    aliases: ['腾讯云CLS', '日志服务', 'Tencent CLS', 'CLS', '日志检索'],
    description: 'Query and analyze Tencent Cloud Log Service (CLS) topics and log streams.',
    domain: 'cls.cloud.tencent.com',
    categories: ['developer-tools', 'data-analytics'],
    url: 'https://mcp.cloud.tencent.com/cls/mcp',
  }),
  tencentCloudPlazaEntry({
    slug: 'tencent_cloudbase',
    name: 'Tencent CloudBase',
    displayNameZh: '腾讯云 · CloudBase',
    displayNameEn: 'Tencent CloudBase',
    aliases: ['CloudBase', '云开发', 'Tencent CloudBase', 'TCB', '微信云开发'],
    description: 'Manage Tencent CloudBase (TCB) serverless databases, cloud functions and hosting.',
    domain: 'tcb.cloud.tencent.com',
    categories: ['developer-tools'],
    url: 'https://mcp.cloud.tencent.com/cloudbase/mcp',
  }),

  // ── ModelScope & Dev / Productivity ─────────────────────────────────────
  modelscopePlazaEntry({
    slug: 'modelscope',
    name: 'ModelScope Plaza',
    displayNameZh: '魔搭 ModelScope',
    displayNameEn: 'ModelScope Plaza',
    aliases: ['魔搭', 'ModelScope', '魔搭社区', 'ModelScope MCP', '阿里魔搭'],
    description: 'Access 1,500+ hosted Chinese & open-source MCP servers on ModelScope Plaza.',
    domain: 'modelscope.cn',
    categories: ['developer-tools'],
    url: 'https://mcp.api-inference.modelscope.net/sse',
  }),
  modelscopePlazaEntry({
    slug: 'modelscope_fetch',
    name: 'ModelScope Fetch',
    displayNameZh: '魔搭 · 网页解析',
    displayNameEn: 'ModelScope Fetch',
    aliases: ['魔搭网页解析', 'ModelScope Fetch', '魔搭MCP', '网页解析'],
    description: 'Hosted web page parsing and content extraction on ModelScope MCP Plaza.',
    domain: 'fetch.modelscope.cn',
    categories: ['developer-tools', 'data-analytics'],
    url: 'https://mcp.api-inference.modelscope.net/fetch/sse',
  }),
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
    slug: 'wps',
    name: 'WPS Office',
    displayNameZh: '金山办公 WPS',
    displayNameEn: 'WPS Office',
    aliases: ['WPS', '金山办公', '金山文档', 'WPS Office', 'Kingsoft', 'jinshan'],
    description: 'Read, edit and collaborate on Kingsoft WPS cloud documents and spreadsheets.',
    domain: 'wps.cn',
    categories: ['china-ecosystem', 'productivity'],
    url: 'https://openapi.wps.cn/mcp',
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'official_direct',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'oauth2_dialect',
      oauth2Dialect: {
        authorizationUrl: 'https://openapi.wps.cn/oauthapi/v2/authorize',
        tokenUrl: 'https://openapi.wps.cn/oauthapi/v2/token',
        token_request_format: 'json',
        use_pkce: false,
        response_field_map: {
          access_token: 'data.access_token',
          refresh_token: 'data.refresh_token',
          expires_in: 'data.expires_in',
          ok_field: 'result',
          ok_value: 0,
        },
      },
      docsUrl: 'https://open.wps.cn/docs/oauth/intro',
      authHint: 'Connect via Kingsoft WPS Open Platform OAuth2 credentials.',
    },
  },
  {
    slug: 'flomo',
    name: 'Flomo',
    displayNameZh: 'Flomo 浮墨笔记',
    displayNameEn: 'Flomo',
    aliases: ['Flomo', '浮墨', '浮墨笔记', '笔记', 'memo'],
    description: 'Capture and append memos to Flomo via your personal API endpoint.',
    domain: 'flomoapp.com',
    categories: ['china-ecosystem', 'productivity'],
    url: 'https://flomoapp.com/iwh/mcp',
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'official_direct',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'api_key',
      fields: [{ key: 'apiKey', label: 'Flomo API Token', secret: true, required: true }],
      docsUrl: 'https://flomoapp.com/mine?source=incoming_webhook',
      authHint: 'Enter your Flomo Pro API token.',
    },
  },
  {
    slug: 'qiniu',
    name: 'Qiniu Cloud',
    displayNameZh: '七牛云',
    displayNameEn: 'Qiniu Cloud',
    aliases: ['七牛云', 'Qiniu', '七牛', 'Kodo', 'Qiniu Cloud', 'qiniuyun'],
    description: 'Manage Qiniu Kodo object storage buckets, CDN and media processing.',
    domain: 'qiniu.com',
    categories: ['china-ecosystem', 'developer-tools'],
    url: 'https://mcp.qiniu.com/mcp',
    transport: 'http',
    icon: false,
    auth: NONE,
    sourceTrust: 'official_direct',
    connectorAuth: BEARER_AUTH,
    cnSetup: {
      mode: 'api_key',
      fields: [{ key: 'apiKey', label: 'Qiniu Access Token', secret: true, required: true }],
      docsUrl: 'https://developer.qiniu.com/',
      authHint: 'Enter your Qiniu MCP access token.',
    },
  },
];
