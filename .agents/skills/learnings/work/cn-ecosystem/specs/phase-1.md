# Phase 1 Spec：动态凭据引擎、广场单 Key 双模式与精选国内目录

## 1. 阶段目标

彻底解决中国开放平台（飞书、钉钉、企业微信、WPS、金蝶、用友等）非 RFC 6749 令牌每 2 小时过期难题；落地阿里云百炼/魔搭广场**工作区共享默认 Key + 成员自带 BYO Key 双模式单 Key 复用**；上线 **~25 款精选国内应用目录卡片**与来源信任治理开关。

---

## 2. 功能与契约规格

### 2.1 声明式 `token_exchange` 凭据自动续期
- **契约定义（`packages/api-contract`）**：
  - 新增 `TokenExchangeConfigSchema`（Zod）：
    - `token_url`: `string`（合法公网 `https://` URL，禁止内网地址）
    - `method`: `'POST' | 'GET'`（默认 `'POST'`）
    - `request_format`: `'json' | 'form' | 'query'`（默认 `'json'`）
    - `params`: `Record<string, string>`（如 `{ app_id, app_secret }`、`{ appKey, appSecret }`、`{ corpid, corpsecret }`）
    - `headers`: `Record<string, string>`（可选静态请求头）
    - `response_mapping`:
      - `access_token_path`: `string`（点路径，如 `'tenant_access_token'`、`'accessToken'`、`'access_token'`、`'data.access_token'`）
      - `expires_in_path`: `string`（点路径，如 `'expire'`、`'expireIn'`、`'expires_in'`；缺失时默认 300s）
      - `ok_field?`: `string`（如 `'code'` 或 `'errcode'`）
      - `ok_value?`: `string | number`（如 `0`）
      - `error_message_path?`: `string`（如 `'msg'` 或 `'errmsg'`）
- **存储与并发刷新（`apps/api/src/connectors/token-exchange.ts` + `credentials.ts`）**：
  - `connection_credentials.kind` 支持 `'token_exchange'`（`varchar(32)` 原生兼容，无需改表）。
  - `value_enc` 存储加密 JSON：`{ kind: 'token_exchange', version: 1, config: TokenExchangeConfig, token: { access_token, expires_at } | null }`。
  - `credentials.ts` 的 `resolveCredentialRow()` 将 `'token_exchange'` 纳入 `pg_advisory_xact_lock(hashtextextended(credentialId, 0))` 事务刷新路径；当令牌缺失或剩余有效期 `<= 60s` 时，经由 `safeEgressFetch` 换票、按 `response_mapping` 校验 `ok_field === ok_value` 并提取令牌与过期时间，加密回写 `value_enc`。
  - 换票失败时仅抛出脱敏错误（含 HTTP 状态码与截断的安全错误码/消息），**严禁把请求参数 `params` 或响应原文打入日志或错误栈**。
- **令牌注入**：换得的 `access_token` 直接交由连接器既有 `auth` 规则注入（如飞书 MCP 的 `custom` Header `X-Lark-MCP-TAT`、飞书 OpenAPI 的 `bearer`、钉钉的 `custom` Header `x-acs-dingtalk-access-token`、企业微信的 `custom` Query `access_token`）。

### 2.2 OAuth2 授权码流方言扩展
- **契约扩展（`packages/api-contract` + `apps/api/src/connectors/oauth2-lifecycle.ts`）**：
  - 在 `OAuth2ApplicationInput` 增加以下全可选、向后兼容字段（默认行为与原标准 RFC 6749 100% 一致）：
    - `token_request_format?: 'form' | 'json'`（默认 `'form'`）
    - `use_pkce?: boolean`（默认 `true`；为 `false` 时授权 URL 不附带 `code_challenge`/`code_challenge_method`，换码请求不附带 `code_verifier`）
    - `request_field_map?: Record<string, string>`（映射标准参数名至平台字段名，如钉钉 `client_id → clientId`、`client_secret → clientSecret`、`grant_type → grantType`、`refresh_token → refreshToken`）
    - `response_field_map?: { access_token?: string; refresh_token?: string; expires_in?: string; token_type?: string; scope?: string; ok_field?: string; ok_value?: string | number }`（支持点路径提取，如 `data.access_token` 或驼峰 `accessToken`/`expireIn`）
- **预置国内方言模板（纯配置常量，无厂商分支代码）**：
  - 飞书 OAuth2（支持 `region: 'cn' | 'intl'`）：`token_request_format: 'json'`，`use_pkce: false`（或兼容关闭），`response_field_map` 校验 `code === 0`。
  - 钉钉 OAuth2：`token_request_format: 'json'`，`use_pkce: false`，驼峰 `request_field_map` 与 `response_field_map`。
  - Gitee / 腾讯文档 / 金山 WPS：按各自开放平台标准字段配置对应方言模板。

### 2.3 广场单 Key 双模式（工作区共享默认 Key + 成员 BYO Key）
- **广场 Key 组抽象（`plazaGroup`）**：
  - 为托管广场定义标准分组键：`'aliyun-bailian'`（阿里云百炼）、`'modelscope'`（魔搭 ModelScope）。
  - **工作区共享默认 Key**：存储在项目/工作区加密密钥空间（复用于 `project_secrets` 命名约定或共享 `connection_credentials` `ownerType = 'project'`）。管理员配置一次（前期可填个人百炼 Key，后续直接替换为企业账号 Key），工作区内所有引用该 `plazaGroup` 的连接器默认生效。
  - **成员个人 BYO Key**：复用 `connector_connections` 的 `ownerType = 'member'` 归属能力；任意团队成员均可为该广场或具体连接器绑定自己的个人 API Key。
- **凭据解析优先级（服务端 `credentials.ts` / `gateway.ts`）**：
  1. 调用显式指定的 `connectionId` 凭据；
  2. 当前成员针对该连接器或所属 `plazaGroup` 配置的个人 BYO 凭据（`member`）；
  3. 工作区共享默认凭据（`project` / `plazaGroup` 共享 Key）；
  4. 未配置则返回结构化 `credential_required`，附带可引导前端展示“使用共享 Key / 填写个人 Key”的提示信息。
- **单 Key 自动复用 UX**：当用户在 `中国生态` 安装第二个属于 `aliyun-bailian` 的服务（例如已装高德后又装天眼查）时，安装抽屉自动检测并默认勾选“复用已有工作区共享百炼 Key”或“复用我的百炼 Key”，实现 **1-click 二次安装**。

### 2.4 来源信任标识与工作区合规开关
- 每个目录项与已安装连接器携带来源元信息：`sourceTrust: 'official_direct' | 'managed_plaza' | 'builtin_adapter'`。
- 工作区配置增加布尔开关 `allowManagedPlazaConnectors`（默认 `true`）；当管理员关闭该开关时：
  - API 拒绝创建或调用 `sourceTrust === 'managed_plaza'` 的连接器，返回 `403 managed_plaza_blocked_by_workspace_policy`；
  - Discover 页面对 `managed_plaza` 卡片显示禁用提示“Disabled by workspace policy”。

### 2.5 首批 ~25 款精选国内目录（`apps/api/src/connectors/cn-catalog.ts`）
目录全部归入 `china-ecosystem` 分区（同时附带原有业务分类如 `productivity` / `developer-tools` / `data`），严格遵循 `displayNameZh` + `displayNameEn` + `aliases` + `sourceTrust` 规范：

| 生态归属 | 首批精选目录项（示例） | 接入方式与鉴权模式 |
| :--- | :--- | :--- |
| **字节跳动** | 飞书 (`Feishu / Lark`, `region: cn\|intl`)、扣子工作流 (`Coze Workflow`) | 飞书官方远程 MCP (`https://mcp.feishu.cn/mcp`) + `token_exchange` (TAT) / OAuth2 方言 (UAT)；扣子 Bearer OpenAPI/HTTP |
| **阿里巴巴** | 阿里云百炼精选组（高德地图、联网搜索、天眼查、支付宝、阿里云运维、网页抓取、通义万相等 ~8 项）、钉钉开放平台 / 钉钉 MCP 广场 (`DingTalk`)、高德地图官方直连 (`Amap`)、语雀 (`Yuque`) | 百炼组走 `plazaGroup: 'aliyun-bailian'`（Streamable HTTP / SSE + 双模式 1 Key 复用）；高德官方直连 Query Key；钉钉支持广场 MCP URL + `token_exchange`/OAuth2 方言；语雀 `X-Auth-Token` |
| **腾讯** | 企业微信 (`WeCom`)、腾讯文档 (`Tencent Docs`)、腾讯云 MCP 广场精选（位置服务、CLS/COS/CloudBase 等 ~4 项） | 企微 `token_exchange` (`GET gettoken` + Query `?access_token=`)；腾讯文档 OAuth2 方言；腾讯云 SSE/HTTP MCP |
| **魔搭与开发效率** | 魔搭 ModelScope MCP 广场入口 (`ModelScope`)、Gitee (`Gitee`)、金山办公 (`WPS`)、Flomo (`Flomo`) | 魔搭走 `plazaGroup: 'modelscope'` + JSON 导入；Gitee 官方远程 MCP Bearer PAT；WPS OAuth2 方言；Flomo Webhook HTTP |

---

## 3. 边界与非目标

- Phase 1 的飞书/钉钉/企业微信卡片均采用 **BYO 企业自建应用** 表单，不阻塞于平台级 ISV 审核。
- Phase 1 不编写 `cn.mcp.kortix.com` 进程内适配代码（归属 Phase 2）。
