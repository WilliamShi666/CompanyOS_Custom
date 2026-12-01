# Phase 1 架构设计：`token_exchange`、OAuth2 方言、单 Key 双模式与精选目录

## 1. 模块级改动清单

| 文件路径 | 变更性质 | 核心职责 |
| :--- | :--- | :--- |
| `packages/api-contract/src/index.ts` | 修改 | 新增 `TokenExchangeConfigSchema`；扩展 `UpdateConnectionCredentialInputSchema` 联合支持 `{ token_exchange }`；扩展 `OAuth2ApplicationInputSchema` 可选方言字段；同步校验测试 |
| `apps/api/src/connectors/token-exchange.ts` | **新增** | 声明式 `token_exchange` 令牌获取、点路径读取、`ok_field` 校验、脱敏报错与加密存储编解码（`acquireTokenExchangeToken`、`createStoredTokenExchangeCredential`、`resolveStoredTokenExchangeCredential`） |
| `apps/api/src/connectors/credentials.ts` | 修改 | `resolveCredentialRow()` 将 `'token_exchange'` 纳入 `pg_advisory_xact_lock` 自动续期事务；新增 `upsertConnectionTokenExchangeCredential()` 与广场组凭据回退解析 |
| `apps/api/src/connectors/oauth2-lifecycle.ts` | 修改 | 扩展 `tokenRequest()`、`buildOAuth2AuthorizationRequest()`、`exchangeOAuth2AuthorizationCode()`、`refreshOAuth2Token()`、`tokenSet()` 支持 JSON Body、可选 PKCE、`request_field_map` 与 `response_field_map` |
| `apps/api/src/connectors/routes/admin.ts` & `projects/routes/connection-actions.ts` | 修改 | 凭据更新路由接受 `{ token_exchange }` 载荷并先做一次连通换票验真（可选/默认校验）后加密落库 |
| `apps/api/src/connectors/cn-catalog.ts` | **新增** | 收录首批 ~25 款中国生态精选目录项（含双语名、别名、`sourceTrust`、`plazaGroup`、BYO 表单字段描述、飞书 `cn`/`intl` 模板、百炼精选组） |
| `apps/api/src/connectors/mcp-apps.ts` | 修改 | 将 `CN_CATALOG_APPS` 纳入 `connectorsV2Items()` 与 `connectorsV2Surfaces()`，保留 `sourceTrust` 与 `plazaGroup` |
| `packages/shared/src/workspace-settings.ts` & `apps/api/src/connectors/gateway.ts` & `routes/admin.ts` | 修改 | 新增工作区配置项 `allowManagedPlazaConnectors`（默认 `true`），在连接器安装与调用门禁执行校验 |
| `apps/api/src/connectors/db-deps-gateway.ts` | 修改 | 扩展凭据解析链支持 `plazaGroup` 工作区共享默认 Key 与成员个人 BYO Key 双模式回退 |
| `packages/ui/src/customize/sections/connectors-view.tsx` & `packages/ui/src/customize/connectors/install/` | 修改 | 新增广场单 Key 双模式选择器（工作区共享默认 vs 我的个人 BYO）、BYO 自建应用友好表单（飞书/钉钉/企微）、以及 `sourceTrust` 徽标展示 |

---

## 2. `token-exchange.ts` 声明式契约与并发刷新

```ts
export interface TokenExchangeConfig {
  token_url: string;                          // 必须通过 assertAllowedEndpointUrl 校验
  method: 'POST' | 'GET';                     // 默认 'POST'
  request_format: 'json' | 'form' | 'query';  // 默认 'json'
  params: Record<string, string>;             // 仅加密存在 value_enc 中，不落明文
  headers?: Record<string, string>;
  response_mapping: {
    access_token_path: string;                // 如 'tenant_access_token' | 'accessToken' | 'data.access_token'
    expires_in_path?: string;                 // 如 'expire' | 'expireIn' | 'expires_in'
    ok_field?: string;                        // 如 'code' | 'errcode'
    ok_value?: string | number;               // 如 0
    error_message_path?: string;              // 如 'msg' | 'errmsg'
  };
}
```

### 常见国内平台声明式映射一览（零厂商分支代码）
| 平台 | `method` / `request_format` | `token_url` | `params` 键 | `response_mapping` | 连接器注入方式 (`auth`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **飞书 (CN)** | `POST` / `json` | `https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal` | `app_id`, `app_secret` | `access_token_path: 'tenant_access_token'`, `expires_in_path: 'expire'`, `ok_field: 'code'`, `ok_value: 0` | Remote MCP: `custom` header `X-Lark-MCP-TAT`；OpenAPI/In-Process: `bearer` |
| **Lark (Intl)** | `POST` / `json` | `https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal` | `app_id`, `app_secret` | 同上 | 同上 |
| **钉钉** | `POST` / `json` | `https://api.dingtalk.com/v1.0/oauth2/accessToken` | `appKey`, `appSecret` | `access_token_path: 'accessToken'`, `expires_in_path: 'expireIn'` | `custom` header `x-acs-dingtalk-access-token` |
| **企业微信** | `GET` / `query` | `https://qyapi.weixin.qq.com/cgi-bin/gettoken` | `corpid`, `corpsecret` | `access_token_path: 'access_token'`, `expires_in_path: 'expires_in'`, `ok_field: 'errcode'`, `ok_value: 0` | `custom` query `access_token` |

- **并发锁**：复用 `credentials.ts:76-107` 的 `pg_advisory_xact_lock(hashtextextended(credentialId::text, 0))`，同一时刻 20 个并发工具调用仅触发 1 次外部换票请求，其余 19 个在锁释放后直接读取最新加密缓存令牌。

---

## 3. OAuth2 方言扩展设计（`oauth2-lifecycle.ts`）

- **`buildOAuth2AuthorizationRequest()`**：当 `application.use_pkce === false` 时跳过 `code_challenge` 与 `code_challenge_method`；若 `request_field_map?.client_id` 存在（如特定平台要求 `app_id`），按映射键写入 Query 参数。
- **`tokenRequest()`**：
  - 将基础 `URLSearchParams` 按 `request_field_map` 重命名键；
  - 若 `application.token_request_format === 'json'`：设置 `Content-Type: application/json; charset=utf-8`，以 `JSON.stringify(Object.fromEntries(...))` 作为请求体；
  - 否则维持既有 `application/x-www-form-urlencoded` 行为不变。
- **`tokenSet()`**：
  - 若配置了 `response_field_map?.ok_field`，先按点路径校验业务成功码（防止国内平台返回 HTTP 200 + `{ code: 99991663, msg: "..." }` 被误判成功）；
  - 按 `response_field_map` 点路径提取 `access_token`、`refresh_token`、`expires_in`、`token_type`、`scope`，缺省时完全回退既有标准顶层字段。

---

## 4. 广场单 Key 双模式解析设计

- 广场命名密钥约定：
  - 阿里云百炼工作区共享默认 Key：`project_secrets` 名称 `KORTIX_PLAZA_ALIYUN_BAILIAN_API_KEY`（成员个人覆盖存为对应连接器的 `ownerType: 'member'` 凭据，或成员级广场密钥槽位）。
  - 魔搭 ModelScope 工作区共享默认 Key：`project_secrets` 名称 `KORTIX_PLAZA_MODELSCOPE_API_KEY`。
- 安装属于 `plazaGroup: 'aliyun-bailian'` 的连接器时：
  - 若用户选择**工作区共享默认 Key**：连接器自动绑定 `auth.secret = 'KORTIX_PLAZA_ALIYUN_BAILIAN_API_KEY'`，零重复复制；管理员后续将个人测试 Key 替换为企业账号 Key 时，仅更新这一处密钥，所有百炼 MCP 服务瞬时生效。
  - 若成员选择**使用我的个人 BYO Key**：在 `connector_connections` 上为当前 `userId` 创建/更新 `ownerType: 'member'` 连接及其专属加密凭据；调用时网关优先命中成员个人连接凭据，不消耗团队共享配额。
- `allowManagedPlazaConnectors` 门禁：当工作区关闭该开关时，`POST /discover/install`、`POST /connectors` 与 `gateway.ts` 调用前检查 `sourceTrust === 'managed_plaza'`，返回 `403 managed_plaza_blocked_by_workspace_policy`。
