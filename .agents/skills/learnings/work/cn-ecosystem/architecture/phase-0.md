# Phase 0 架构设计：MCP Legacy SSE、中文安全与 JSON 导入

## 1. 模块级改动清单

| 文件路径 | 变更性质 | 核心职责 |
| :--- | :--- | :--- |
| `apps/api/src/connectors/call.ts` | 修改 | 扩展 `FetchImpl` 返回值增加可选 `body?: ReadableStream<Uint8Array> \| null`；为 `McpExchange` / `listMcpTools` / `executeCall` 增加 `transport?: 'http' \| 'sse'`；接入 `mcp-sse.ts` 与 `405/404 + /sse` 自动回退 |
| `apps/api/src/connectors/mcp-sse.ts` | **新增** | 实现 MCP Legacy SSE（2024-11-05）客户端：增量 SSE 帧解析器、`event: endpoint` 同源校验、`initialize` → `notifications/initialized` → 目标请求、按 JSON-RPC `id` 匹配响应、超时与 `finally` 流关闭 |
| `apps/api/src/connectors/egress.ts` | 修改 | `createConnectorEgressFetch()` 返回对象新增 `body: res.body` 透传 |
| `apps/api/src/connectors/sync.ts` | 修改 | `resolveCatalog` `case 'mcp'`（L1464–1487）透传 `spec.transport`；`discoverConnectorAuthFromSource`（L360–400）尊重 `draft.transport` |
| `apps/api/src/connectors/db-deps-rows.ts` | 修改 | 新增 `transportOf(config): 'http' \| 'sse'` |
| `apps/api/src/connectors/db-deps-gateway.ts` | 修改 | `toGatewayConnector()`（L311–349）读取并透传 `transport: transportOf(row.config)` |
| `apps/api/src/connectors/gateway.ts` | 修改 | `GatewayConnector`（L65–114）新增 `transport?: 'http' \| 'sse'`；`executeCall` 调用处（L1590–1600）透传 `transport` |
| `apps/api/src/connectors/normalize.ts` | 修改 | `seg()`（L33–40）遇纯非 ASCII 工具名生成稳定哈希 `tool_<sha256_8>`，防止空串与 `_2` 碰撞 |
| `apps/api/src/connectors/catalog-install.ts` | 修改 | `catalogSlug(name, fallback?)`（L38–44）空串时回退 `detail.item.slug` 或 `cn-<sha256_8>` |
| `apps/api/src/connectors/mcp-apps.ts` | 修改 | `curatedDomain`（L508）过滤空键；支持接入中国生态种子项；保留 `displayNameZh`/`displayNameEn`/`aliases`/`sourceTrust`/`plazaGroup` 透传 |
| `apps/api/src/connectors/connector-catalog.ts` | 修改 | 扩展 `ConnectorCatalogItem` 可选字段；`list()` 与 `rankByName()` 纳入 `displayNameZh`/`displayNameEn`/`aliases` |
| `packages/shared/src/connector-sections.ts` | 修改 | `CURATED_SECTIONS` 新增 `china-ecosystem`；新增 `formatConnectorDisplayName()` 与 `parseMcpServersJson()`（框架无关纯函数，前后端共用） |
| `packages/sdk/src/core/rest/projects-client/connectors.ts` | 修改 | `DiscoverConnector` 追加可选元数据字段并同步 SDK 快照测试 |
| `packages/ui/src/customize/connectors/catalog/connector-browse.tsx` & `catalog-entry.ts` | 修改 | 使用 `formatConnectorDisplayName(entry, locale)` 渲染双语名；修复 `appNameKey`/`foldKey` 纯中文空键问题 |
| `packages/ui/src/customize/connectors/add-mcp/add-mcp-server-dialog.tsx` & `add-mcp-server.ts` | 修改 | 放开纯中文名提交校验（L159）；支持 `transport` 透传（取消 L136 `'http'` 硬编码）；新增 `mcpServers` JSON 一键粘贴解析面板 |
| `packages/ui/src/customize/connectors/install/install-dialog.tsx` | 修改 | 放开纯中文显示名校验（L60） |

---

## 2. `mcp-sse.ts` 核心状态机与安全设计

```mermaid
sequenceDiagram
  participant Call as call.ts / sync.ts
  participant SSE as mcp-sse.ts
  participant Egress as connectorEgressFetch (SSRF Guard)
  participant Server as Remote CN MCP SSE Server

  Call->>SSE: performMcpSseExchange(exchange)
  SSE->>Egress: GET <mcpUrl> (Accept: text/event-stream, auth, signal)
  Egress->>Server: GET /sse
  Server-->>SSE: 200 text/event-stream (ReadableStream body)
  Server-->>SSE: event: endpoint\ndata: /messages?session_id=abc
  Note over SSE: resolved = new URL(data, mcpUrl)<br/>ASSERT resolved.origin === initial.origin
  SSE->>Egress: POST <resolved.href> (id=1, initialize)
  Server-->>SSE: event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{...}}
  SSE->>Egress: POST <resolved.href> (notifications/initialized)
  SSE->>Egress: POST <resolved.href> (id=2, tools/list or tools/call)
  Server-->>SSE: event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{...}}
  Note over SSE: finally: abortController.abort() + reader.cancel()
  SSE-->>Call: ExecResult { status: 200, ok: true, data }
```

关键边界处理：
- **同步 200 JSON 兼容**：若某服务端在 `POST <messageUrl>` 直接同步返回 JSON-RPC 结果（HTTP 200 + `application/json` 且含匹配 `id`），直接采纳该结果并关闭 SSE 流；若返回 `202 Accepted` 或空响应体，则从 `GET` SSE 流等待匹配 `id` 的 `event: message`。
- **字节与时间上限**：单条 SSE 帧缓冲上限 4 MB（防止内存 DoS）；整次交换遵循 `exchange.signal` 或默认 30s 超时；任何异常路径均在 `finally` 中 `abort()` 与 `reader.cancel()`。
- **跨源 `endpoint` 拦截**：若 `resolved.origin !== initial.origin` 或协议非 `http:`/`https:`，立即中止并抛出 `connector_egress_blocked: sse_endpoint_origin_mismatch`。
- **回退规则**：当 `transport === 'http'` 时，仅在 `POST` 返回 `405` 或 `404` 且 `new URL(url).pathname` 匹配 `/\/sse(\/|$)/i` 时自动尝试一次 `performMcpSseExchange`。

---

## 3. `parseMcpServersJson()` 解析契约（纯函数）

输入：`raw: string`（用户从百炼/魔搭/钉钉 MCP 广场复制的 JSON）。  
输出：`{ ok: true; servers: ParsedMcpServer[] } | { ok: false; error: string }`，其中每个 `ParsedMcpServer` 包含：
- `name`: string（保留中文或英文原始键名）
- `slug`: string（ASCII 安全 slug）
- `url`: string（仅接受 `http://` 或 `https://`，拒绝 `stdio` 仅含 `command` 的本地配置并给出明确提示：“Remote MCP requires an HTTP/SSE URL; local stdio command servers are not supported here.”）
- `transport`: `'http' | 'sse'`（优先读取显式 `type`/`transport`，缺省时按 `/sse` 路径后缀推断）
- `auth`: `{ type: 'none' | 'bearer' | 'custom'; in?: 'header' | 'query'; name?: string; prefix?: string; secretValue?: string }`
- `headers`: `Record<string, string>`（已剥离被抽为 `auth` 的密钥 Header，防止密钥落入明文 `connectors.config.headers`！）

> **关键安全点**：`parseMcpServersJson()` 必须将 `Authorization: Bearer ...`、`X-API-Key`、`X-Lark-MCP-TAT` 等密钥头以及 URL 中的 `?key=...` 自动识别并分离至 `secretValue` 字段，写入 `connection_credentials` 加密存储，绝不作为普通明文 Header 存进 `connectors.config.headers`！
