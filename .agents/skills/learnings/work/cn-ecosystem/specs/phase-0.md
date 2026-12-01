# Phase 0 Spec：通用协议止血、中文安全修复与一键导入

## 1. 阶段目标

打通中国生态接入的通用底层阻塞点，使高德地图、Gitee、阿里云百炼全量 HTTP/SSE、魔搭 ModelScope（~1,500+ 托管服务）及钉钉 MCP 广场在 Day 1 立即可用，并奠定 Discover `中国生态` 分区与双语命名底座。

---

## 2. 功能与契约规格

### 2.1 MCP Legacy SSE 传输支持（2024-11-05 规范）
- **接口扩展**：
  - `apps/api/src/connectors/call.ts` 中的 `FetchImpl` 返回类型增加可选字段 `body?: ReadableStream<Uint8Array> | null`。
  - `apps/api/src/connectors/egress.ts` 的 `createConnectorEgressFetch()` 返回对象透传 `body: res.body`（继续经由 `safeEgressFetch` 校验）。
  - `McpExchange`、`callMcp`、`executeCall`（`call.ts`）与 `syncMcp`（`sync.ts`）及 `gateway.ts` 完整透传连接器的 `transport?: 'http' | 'sse'`（默认 `'http'`）。
- **Legacy SSE 执行协议（`apps/api/src/connectors/mcp-sse.ts`）**：
  1. 向 MCP URL 发起 `GET`（带 `Accept: text/event-stream` 及连接器静态 Header + 凭据），保留 `AbortController` 受调用超时约束。
  2. 增量解析 SSE 帧，等待 `event: endpoint`（兼容部分服务端省略 `event:` 行但首条 `data:` 为路径/URL 的变体）获取投递端点 `messageUrl`。
  3. **同源与 SSRF 校验**：`const resolved = new URL(endpointRaw, mcpUrl)`；若 `resolved.origin !== new URL(mcpUrl).origin`，立即中止 SSE 流并抛出 `connector_egress_blocked: sse_endpoint_origin_mismatch`（绝不向跨源地址发送凭据）。
  4. 依次向 `resolved.href` 经 `fetchImpl` 发起 JSON-RPC `initialize` → `notifications/initialized` → 目标请求（`tools/list` 或 `tools/call`），从保持打开的 `GET` SSE 流中匹配相同 `id` 的 JSON-RPC `message` 响应帧。
  5. 读取到目标响应、超时或错误时，**必须立即 `abort()` 并关闭 `GET` SSE 连接**，防止连接泄漏。
- **自动回退策略**：当 `transport === 'http'` 时，若 Streamable HTTP `POST` 返回 `405 Method Not Allowed` 或 `404 Not Found` 且 URL 路径以 `/sse` 结尾（如魔搭或百炼旧端点），自动回退执行 Legacy SSE 一次。

### 2.2 非 ASCII / 中文安全修复（后端 4 处 + 前端 3 处）
1. **`catalogSlug()`（`apps/api/src/connectors/catalog-install.ts:38-44, 93-94`）**：
   - 签名兼容扩展：`catalogSlug(name: string, fallback?: string): string`。
   - 当 `name` 经 ASCII 清洗为空字符串（如纯中文 `"飞书"`）时，优先清洗 `fallback`（例如目录项 `detail.item.slug` 或域名主标签）；若仍为空，生成确定性哈希 `cn-<sha256_8>`，彻底消除纯中文名安装崩溃。
2. **目录去重防空键碰撞（`apps/api/src/connectors/connect-direct-twins.ts:9-14`、`mcp-apps.ts:508`、`packages/ui/src/customize/connectors/catalog/catalog-entry.ts:96-101, 123-125`）**：
   - `mcp-apps.ts` 构造 `curatedDomain` Map 时过滤空键（`if (key)`），防止多个纯中文应用名都映射到 `""` 而错误合并到同一域名下。
   - 前后端 `appNameKey()` / `foldKey()` 遇纯非 ASCII 名称保持不误匹配，且对已连接卡片匹配优先按 `domain` / `slug` 匹配。
3. **`normalize.ts` 的 `seg()` 工具名保护（`apps/api/src/connectors/normalize.ts:33-40`）**：
   - 当 `seg(raw)` 经 ASCII 清洗为空字符串（如国内 MCP Server 暴露纯中文工具名 `"查询天气"`）时，返回确定性 ASCII 段 `tool_<sha256_8(raw)>`，并在 `NormalizedAction.name` / `description` 保留原始中文名供展示与 LLM 理解。
4. **中文别名搜索（`apps/api/src/connectors/connector-catalog.ts:97-125, 602-616`）**：
   - `ConnectorCatalogItem` 与 `packages/sdk/src/core/rest/projects-client/connectors.ts` 的 `DiscoverConnector` 新增可选字段：`displayNameZh?: string`、`displayNameEn?: string`、`aliases?: string[]`、`sourceTrust?: 'official_direct' | 'managed_plaza' | 'builtin_adapter'`、`plazaGroup?: string`。
   - `list()` 过滤与 `rankByName()` 检索范围纳入 `displayNameZh`、`displayNameEn` 与 `aliases`；完全匹配任意 alias 获得与精确名称匹配同等高分。
5. **前端纯中文名称提交阻塞修复（`packages/ui/src/customize/connectors/add-mcp/add-mcp-server-dialog.tsx:159`、`install/install-dialog.tsx:60`、`add-mcp/add-mcp-server.ts:136`）**：
   - 放开 `canSubmit` / `valid` 校验：允许含非空白 Unicode 字符（包括纯中文名），由 `mcpAppIdentity` / `catalogSlug` 安全生成 ASCII slug。
   - `addMcpServer()` 移除 `transport: 'http'` 硬编码，支持透传用户选择或 JSON 导入解析出的 `'http' | 'sse'`。

### 2.3 Discover `中国生态` 分区与双语命名规范
- **共享分类定义（`packages/shared/src/connector-sections.ts`）**：
  - 在 `CURATED_SECTIONS` 中新增：
    ```ts
    {
      key: 'china-ecosystem',
      title: '中国生态 (China Ecosystem)',
      match: ['chinaecosystem', 'china', 'cn', 'cnecosystem'],
    }
    ```
  - 导出纯函数 `formatConnectorDisplayName(item: { name: string; displayNameZh?: string; displayNameEn?: string }, locale = 'en'): string`：
    - 当 `displayNameZh` 与 `displayNameEn` 均存在时：若 `locale.startsWith('zh')` 返回 `displayNameZh`；否则（当前默认英文模式）返回 `${displayNameZh} (${displayNameEn})`。
    - 否则回退返回 `item.name`。
- **不扩展其他语种**：不新增或修改非中/英的翻译文件。

### 2.4 `mcpServers` JSON 一键粘贴导入（Web UI + 解析器）
- 在 `packages/shared`（或 `apps/web` 共用纯函数模块）新增 `parseMcpServersJson(raw: string)`，支持解析百炼、魔搭、钉钉 MCP 广场、Cursor/Claude Desktop 通用的 JSON 片段：
  - 支持 `{ "mcpServers": { "<name>": { "url" | "serverUrl", "type" | "transport", "headers" } } }` 及单对象 `{ "url": ... }`。
  - 自动推断 `transport`：显式 `"sse"` 或 URL 路径含 `/sse` → `'sse'`，否则 `'http'`。
  - 自动提取 `headers.Authorization`（`Bearer <token>` → `auth.type = 'bearer'`）或自定义密钥 Header（如 `X-API-Key` / `X-Lark-MCP-TAT` → `auth.type = 'custom'`）与 URL Query 参数 `?key=`，保留其余非密钥静态 Header。
  - 若粘贴 JSON 包含多个 server，在 UI 中以列表让用户勾选 1 个或多个一键填充/导入。
- 在 Web 端现有 Add MCP Server 弹窗顶部增加轻量“Paste `mcpServers` JSON”切换区，自动回填表单字段供用户确认提交。

---

## 3. 边界与非目标

- Phase 0 不修改数据库 Schema，不涉及 `token_exchange` 或 OAuth2 方言（归属 Phase 1）。
- Phase 0 可先在目录放入 3–5 个零换票即可直连的中国官方 MCP 种子项（如 `高德地图 (Amap)`、`Gitee (Gitee)`、`阿里云百炼 (Aliyun Bailian)` 入口说明卡片）以验证 `中国生态` 分区与双语渲染，完整 ~25 张精选目录在 Phase 1 补齐。
