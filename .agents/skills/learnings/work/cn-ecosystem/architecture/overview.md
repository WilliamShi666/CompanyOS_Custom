# 总体架构文档 (Overall Architecture)

## 1. 系统上下文与四层混合架构图

```mermaid
flowchart TB
  subgraph UI["Web UI & CLI (packages/ui + apps/web + apps/cli)"]
    Discover["Discover 中国生态分区<br/>双语名 中文名 (English Name)<br/>来源信任标识 & 别名搜索"]
    ImportModal["Add MCP 弹窗<br/>mcpServers JSON 一键导入<br/>http / sse 传输选择"]
    CredModal["凭据配置表单<br/>百炼/魔搭共享 vs BYO 双模式<br/>飞书/钉钉/企微 BYO 自建应用"]
  end

  subgraph Catalog["目录聚合层 (apps/api/src/connectors/)"]
    CnCatalog["cn-catalog.ts<br/>~25 精选国内目录 + aliases"]
    McpApps["mcp-apps.ts / connector-catalog.ts<br/>合并排序 + 防空键碰撞"]
    Sections["packages/shared/connector-sections.ts<br/>china-ecosystem + formatConnectorDisplayName"]
  end

  subgraph Core["现有统一连接器网关 (零新增 ActionBinding)"]
    Gateway["gateway.ts / policy.ts / normalize.ts<br/>NormalizedAction + Allow/Ask/Block + 审批"]
    Creds["credentials.ts (pg_advisory_xact_lock)<br/>secret | oauth2_* | token_exchange"]
    OAuth["token-exchange.ts + oauth2-lifecycle.ts<br/>JSON/GET 换票 + OAuth2 方言"]
    Events["projects/trigger-events/mcp-events.ts<br/>只读工具自动轮询触发器"]
  end

  subgraph Transport["出站与虚拟宿主层 (apps/api/src/connectors/)"]
    Call["call.ts + sync.ts + mcp-sse.ts<br/>Streamable HTTP + Legacy SSE (同源护栏)"]
    Egress["egress.ts (connectorEgressFetch)<br/>SSRF 公网校验 + 进程内路由分发"]
    CnHost["cn/host.ts + cn/server.ts<br/>https://cn.mcp.kortix.com/<service>"]
  end

  subgraph Upstream["中国本土外部生态"]
    DirectMcp["官方远程 MCP<br/>飞书 / 高德 / Gitee / 钉钉广场"]
    PlazaMcp["托管 MCP 广场 (HTTP & SSE)<br/>阿里云百炼 / 魔搭 ModelScope / 腾讯云"]
    RestApis["官方 REST API (经进程内薄适配)<br/>飞书 / 企业微信 / 钉钉 / 语雀"]
  end

  Discover --> McpApps
  ImportModal --> Gateway
  CredModal --> Creds
  CnCatalog --> McpApps
  Sections --> McpApps
  Sections --> Discover
  Gateway --> Creds
  Creds --> OAuth
  Gateway --> Call
  Events --> Call
  Call --> Egress
  Egress --> DirectMcp
  Egress --> PlazaMcp
  Egress --> CnHost
  CnHost --> RestApis
```

---

## 2. 五条核心代码链路

### 链路 A：MCP 工具同步与执行（含 `transport: 'http' | 'sse'` 全链路透传）
`kortix.yaml / POST /connectors` → `projects/connectors.ts` (`parseProviderFields`) → `materialize.ts` (`connectors.config.transport`) →
- **同步链路**：`sync.ts:1464` (`resolveCatalog` `case 'mcp'`) → 透传 `spec.transport` → `call.ts` (`listMcpTools`) → `mcp-sse.ts`（当 `sse`）或 `performMcpExchange`（当 `http`，遇 `405/404 + /sse` 自动回退）→ `normalize.ts` (`normalizeMcp` + 非 ASCII `seg()` 哈希保护)。
- **执行链路**：`db-deps-rows.ts` (`transportOf`) → `db-deps-gateway.ts` (`toGatewayConnector`) → `gateway.ts` (`GatewayConnector.transport`) → `call.ts` (`executeCall`) → `egress.ts` (`connectorEgressFetch` 透传 `body` 流)。

### 链路 B：非标准动态换票与 OAuth2 方言自动续期
`gateway.ts` → `db-deps-gateway.ts` → `credentials.ts` (`resolveCredentialRow`) →
- `db.transaction` + `SELECT pg_advisory_xact_lock(hashtextextended(credentialId::text, 0))`
- 分发：
  - `kind === 'token_exchange'` → `token-exchange.ts` (`resolveStoredTokenExchangeCredential`) → 剩余 `<= 60s` 时走 `safeEgressFetch`（支持 `POST json|form` 与 `GET query`）→ 点路径提取令牌与过期秒数 → 校验 `ok_field === ok_value` → 加密写回 `connection_credentials.value_enc`。
  - `kind === 'oauth2_delegated'` → `oauth2-delegated.ts` → `oauth2-lifecycle.ts`（支持 `token_request_format: 'json' | 'form'`、`use_pkce`、`request_field_map`、`response_field_map`）。
- 最终明文令牌仅在 `call.ts` 内存中注入上游 HTTP Header/Query，不落日志、不进沙盒。

### 链路 C：广场单 Key 双模式解析（工作区共享默认 + 成员自带 BYO）
1. **调用解析顺序**（`db-deps-gateway.ts` + `credentials.ts`）：
   - 显式 `connectionId` 凭据 → 当前成员个人连接（`ownerType: 'member'`, `ownerId: userId`）或成员个人广场 Key → 工作区共享连接（`ownerType: 'project'`）→ 项目共享广场密钥（`connectors.authSecret` → `project_secrets` 命名组，如 `KORTIX_PLAZA_ALIYUN_BAILIAN_API_KEY`）。
2. **管理员替换共享 Key**：更新项目级共享广场密钥后，所有绑定该 `plazaGroup` 且未设置个人 BYO 覆盖的连接器立即生效，无需逐个修改。
3. **成员 BYO 覆盖**：成员在连接弹窗选择“Use My Own API Key”后写入 `ownerType: 'member'` 独立连接凭据，仅该成员调用生效。

### 链路 D：Discover 目录发现、双语展示与信任治理
`routes/catalogues.ts` → `mcp-apps.ts` (`connectorsV2Items` 合并 `KORTIX_APPS` + `availableMcpApps()` + `CN_CATALOG_APPS` + `integrations.sh` + `Composio`) → `connector-catalog.ts`（`aliases` 中英文搜索与排序、`china-ecosystem` 分区归组）→ `packages/ui/src/customize/connectors/`（`formatConnectorDisplayName(item, locale)` 在英文模式下渲染 `中文名 (English Name)`，展示 `sourceTrust` 来源标签）。

### 链路 E：进程内虚拟 MCP 宿主（Phase 2）
`call.ts` → `egress.ts` (`cnServiceForUrl(url)` 命中 `https://cn.mcp.kortix.com/<service>`) → 进程内动态加载 `cn/server.ts` → 路由至 `cn/{feishu,wecom,dingtalk,yuque}.ts` → 读取 `Authorization` / `X-Kortix-Cn-Region` / 出口代理配置 → 经 `safeEgressFetch`（或受控出口代理）调用官方 REST API → 返回带 `readOnlyHint`/`destructiveHint` 注解的 MCP JSON-RPC 响应。

---

## 3. 数据库 Schema 核验结果（零破坏性变更）

已核验 `/mnt/d/suna-cn-ecosystem/packages/db/src/schema/kortix.ts` 与全量历史迁移：
- **`kortix.connection_credentials.kind`**：`varchar(32) default 'secret' not null`，**无 PG Enum、无 DB CHECK 约束**。写入 `'token_exchange'` 零 Migration 成本。
- **`kortix.connection_oauth_applications.config_enc`**：加密 JSON `text` 列。向 `OAuth2ApplicationInput` 增加可选方言字段完全向后兼容。
- **`kortix.connectors.config`**：`jsonb` 列（已承载 `url`、`transport`、`auth`、`headers`、`sensitive`），扩展可选 `sourceTrust`、`plazaGroup`、`egressProxyEnvKey` 零 Migration 成本。
- **`packages/shared/src/workspace-settings.ts`**：承载工作区级开关 `allowManagedPlazaConnectors`（默认 `true`），无需新增表。

---

## 4. 必须预防的 6 大架构反模式

1. **禁止在 `mcp-sse.ts` 中信任跨源 `event: endpoint`**：恶意远端可通过返回 `http://169.254.169.254/...` 诱导 SSRF 或窃取 `Authorization` Header，必须强制 `resolved.origin === initial.origin` 且经 `safeEgressFetch` 发起 `POST`。
2. **禁止在 SSE 超时或异常后遗留未关闭的 `GET` 连接**：必须使用 `try / finally` 调用 `abortController.abort()` 并 `reader.cancel()`，防止长连接句柄泄漏打垮 API 进程。
3. **禁止在错误消息或日志中拼接 `token_exchange.params` 或上游响应全文**：国内开放平台错误体有时回显请求参数或调试 token，必须白名单提取错误码与截断安全文本。
4. **禁止将 `cn.mcp.kortix.com` 写成可被用户自由指定任意上游 Base URL 的通用代理**：各服务仅允许访问写死白名单的官方 API 域名（如飞书仅 `open.feishu.cn` / `open.larksuite.com`，企微仅 `qyapi.weixin.qq.com`，钉钉仅 `api.dingtalk.com`，语雀仅 `*.yuque.com`），并经 `safeEgressFetch` 防 DNS 重绑定。
5. **禁止破坏 `@kortix/sdk` 公共表面契约**：对 `DiscoverConnector` / `AdminConnector` 仅做向后兼容的可选字段追加，同步维护 `packages/sdk` 快照与同构测试（`sdk` skill 强约束）。
6. **禁止将任何本地测试 Key 或真实账号信息写入代码、测试夹具或文档**：所有单测使用合成假凭据与本地 Fake Server；真凭据仅在手动/实机脚本中从 gitignored `output/cn-test-creds.env` 读取。
