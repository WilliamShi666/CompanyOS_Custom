# Phase 0 验收文档 (Acceptance & TDD Plan)

## 1. 静态与契约门禁 (T0)
- `pnpm --filter @kortix/shared typecheck`、`pnpm --filter @kortix/sdk typecheck`、`pnpm --filter @kortix/ui typecheck`、`pnpm --filter @kortix/api typecheck` 全部通过。
- `packages/sdk` 契约门禁：`pnpm --filter @kortix/sdk test src/contract-drift.test.ts src/index.isomorphic.test.ts` 通过。
- 定向回归测试：`apps/api/src/connectors/mcp-session.test.ts`、`egress.test.ts`、`catalog-install.test.ts`、`connect-direct-twins.test.ts`、`connector-catalog.test.ts`、`mcp-apps.test.ts`、`apps/api/src/__tests__/unit-connector-normalize.test.ts`、`packages/shared/src/connector-sections.test.ts`、`packages/ui/src/customize/connectors/add-mcp/add-mcp-server.test.ts` 全部通过。
- `tests/unit/no-docs-tree.test.ts` 通过。

---

## 2. TDD 与契约测试清单

| 用例编号 | 验证对象 | 输入与动作 | 预期可观测结果 |
| :--- | :--- | :--- | :--- |
| **P0-T1** | MCP Legacy SSE 完整握手与工具调用 | 启动本地 Fake SSE Server（`GET /sse` 返回 `event: endpoint\ndata: /messages?sid=1`，`POST /messages?sid=1` 经 SSE 推回 `initialize` 与 `tools/list` / `tools/call` 响应），以 `transport: 'sse'` 执行 `syncMcp` 与 `executeCall` | 成功同步工具列表并完成一次 `tools/call`；调用结束后 Fake Server 观测到客户端 `GET /sse` 连接已主动关闭（0 句柄泄漏） |
| **P0-T2** | Streamable HTTP 遇 `/sse` 自动回退 | 连接器配置 `transport: 'http'` + URL `.../sse`，Fake Server 对 `POST /sse` 返回 `405`，但支持 Legacy SSE | 自动回退 Legacy SSE 握手并成功返回工具结果；非 `/sse` 路径返回 `405` 时不误触发回退 |
| **P0-T3** | Legacy SSE 跨源 `event: endpoint` SSRF 阻断 | 恶意 Fake SSE Server 下发 `event: endpoint\ndata: http://169.254.169.254/latest/meta-data` 或 `https://evil.example/steal` | 客户端立即中止 SSE 流并抛出 `connector_egress_blocked: sse_endpoint_origin_mismatch`，目标恶意地址收到 `0` 次请求、无凭据泄露 |
| **P0-T4** | 4 处非 ASCII / 中文安全修复 | 1) 以纯中文名 `"飞书"` 调用 `catalogInstallDraft`<br>2) 在 `connectorsV2Items()` 放入两个不同域的纯中文名应用<br>3) `normalizeMcp` 传入纯中文工具名 `"查询天气"` 与 `"创建日程"` | 1) 生成有效 ASCII slug 不抛错<br>2) 两个中文应用独立保留、无空键覆盖合并<br>3) 生成两个不同且确定的 `tool_<hash8>` 路径并保留原始中文 `name` |
| **P0-T5** | `china-ecosystem` 分区与双语显示名 | 对包含 `displayNameZh: '飞书'`, `displayNameEn: 'Feishu'`, `aliases: ['Lark', '字节']` 的目录项调用 `formatConnectorDisplayName` 与 `catalog.list` | 英文模式下展示 `飞书 (Feishu)`；`zh` 模式下展示 `飞书`；搜索 `"飞书"`、`"Feishu"`、`"Lark"`、`"字节"` 均精准命中；`sections()` 包含 `china-ecosystem` |
| **P0-T6** | `mcpServers` JSON 一键解析与密钥剥离 | 向 `parseMcpServersJson` 分别输入百炼（`Authorization: Bearer sk-xxx`）、魔搭（`/sse` URL）、钉钉广场（`?key=xxx`）、以及本地 `stdio` (`command: "npx"`) JSON | HTTP/SSE 项准确提取 `name`/`url`/`transport`/`auth`/`secretValue`，明文 `headers` 中不含任何密钥；`stdio` 项返回明确友好错误提示 |
| **P0-T7** | 前端纯中文名称提交与 `transport` 透传 | 在 `add-mcp-server-dialog` 与 `install-dialog` 输入纯中文名 `"高德地图"` 并选择 `sse` | 提交按钮可用，发出的 `POST /connectors` 载荷携带 `transport: 'sse'` 与安全 ASCII `slug` |

---

## 3. UI 验真与实机联调门禁

- **Web UI (`agent-browser` 驱动 `http://localhost:13000`)**：
  1. 打开 Connectors Discover 页面，确认出现 `中国生态 (China Ecosystem)` 分区且种子卡片显示 `中文名 (English Name)`；
  2. 搜索中文与英文关键词均返回预期结果；
  3. 打开 Add MCP Server 弹窗，粘贴合成 `mcpServers` JSON，确认表单自动填充 URL、SSE 传输与 Auth 字段。
- **安全核查**：`mcp-sse.ts` 超时取消测试（注入挂起的 SSE 流 + 200ms deadline）必须在 `≤ 500ms` 内中止并返回超时错误，且日志中无任何 `Authorization` 或 Query `?key=` 明文。
