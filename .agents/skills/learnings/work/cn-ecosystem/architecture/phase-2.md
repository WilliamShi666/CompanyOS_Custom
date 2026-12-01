# Phase 2 架构设计：进程内虚拟 MCP 宿主 (`cn.mcp.kortix.com`) 与 Top 4 套件

## 1. 模块级改动清单

| 文件路径 | 变更性质 | 核心职责 |
| :--- | :--- | :--- |
| `apps/api/src/connectors/cn/host.ts` | **新增** | 定义 `KORTIX_CN_MCP_ORIGIN = 'https://cn.mcp.kortix.com'`、`CN_SERVICES = ['feishu', 'wecom', 'dingtalk', 'yuque']`、`cnMcpUrl()`、`cnServiceForUrl()` |
| `apps/api/src/connectors/cn/tool.ts` | **新增** | 复用/对齐 `connectors/google/tool.ts` 的工具声明结构（`CnTool`、`READ`/`WRITE`/`DESTRUCTIVE` 注解常量、参数校验与结构化错误映射） |
| `apps/api/src/connectors/cn/server.ts` | **新增** | 进程内无状态 JSON-RPC 2.0 MCP 服务器 `dispatchCnMcp(request, deps?)`，分发 `initialize` / `ping` / `tools/list` / `tools/call`，支持注入测试 `fetchImpl` |
| `apps/api/src/connectors/cn/feishu.ts` | **新增** | 飞书深度套件工具集（多维表格 Bitable、IM 消息/会话、云文档/云盘、日历、审批）+ `cn`/`intl` 双区域基址白名单 |
| `apps/api/src/connectors/cn/wecom.ts` | **新增** | 企业微信套件工具集（通讯录、应用/群消息、日程、微盘、审批）+ Query `?access_token=` 注入与脱敏 + 可选受控静态出口代理 |
| `apps/api/src/connectors/cn/dingtalk.ts` | **新增** | 钉钉深度套件工具集（文档、待办、日程、审批、工作通知/群消息）+ `x-acs-dingtalk-access-token` 注入 |
| `apps/api/src/connectors/cn/yuque.ts` | **新增** | 语雀套件工具集（个人信息、知识库、文档列表/搜索/读写删）+ `X-Auth-Token` 与可选企业域名 `*.yuque.com` 白名单 |
| `apps/api/src/connectors/egress.ts` | 修改 | 在 `createConnectorEgressFetch()` 中新增 `if (cnServiceForUrl(url))` 分支动态加载并调用 `dispatchCnMcp` |
| `apps/api/src/connectors/kortix-oauth-clients.ts` & `mcp-apps.ts` | 修改 | 为 `feishu`/`dingtalk`/`gitee` 预留可选 `KORTIX_OAUTH_*` 平台 ISV 槽位（未配置时自动降级展示 BYO 表单） |
| `apps/api/src/connectors/cn-catalog.ts` | 修改 | 在飞书/企微/钉钉/语雀目录项中挂载 `https://cn.mcp.kortix.com/<service>` 作为推荐/深度套件 surface（`sourceTrust: 'builtin_adapter'`） |

---

## 2. 进程内宿主安全与隔离设计

```mermaid
flowchart LR
  Gateway["gateway.ts / sync.ts / mcp-events.ts"] --> Call["call.ts (MCP Streamable HTTP)"]
  Call --> Egress["egress.ts: cnServiceForUrl(url)"]
  Egress -->|进程内零网络| CnServer["cn/server.ts (dispatchCnMcp)"]
  CnServer --> Adapter["feishu.ts / wecom.ts / dingtalk.ts / yuque.ts"]
  Adapter --> Allowlist["官方域名白名单校验<br/>open.feishu.cn / open.larksuite.com<br/>qyapi.weixin.qq.com / api.dingtalk.com / *.yuque.com"]
  Allowlist --> SafeFetch["safeEgressFetch (或受控企微 Egress Proxy)"]
```

关键安全不变量：
1. **认证头透传与 401 语义**：
   - `cn/server.ts` 从入站请求提取凭据（飞书/钉钉/企微：`Authorization: Bearer <token>`；语雀：`X-Auth-Token` 或 `Bearer`）。
   - 凭据缺失或上游返回 token 过期/无效业务码（飞书 `99991663`/`99991661`、企微 `40014`/`42001`、钉钉 `InvalidAuthentication`、语雀 HTTP `401`）时，统一返回 `HTTP 401` + `WWW-Authenticate: Bearer error="invalid_token"`，自动触发网关凭据失效标记与续期提醒。
2. **错误体脱敏**：
   - 特别针对企业微信（token 在 URL Query `?access_token=...` 中），任何网络异常或日志输出均先对 `access_token` 执行正则/精确替换 `[redacted]`。
3. **企业微信可选静态出口代理**：
   - 仅当管理员显式配置环境变量 `KORTIX_WECOM_EGRESS_PROXY_URL`（经 `http:`/`https:` URL 校验）时启用；绝不接受普通用户/Agent 在工具调用入参中动态传入任意代理地址。

---

## 3. 风险分级注解与 `mcp-events.ts` 轮询兼容

每个进程内工具必须显式绑定三档之一：
- `READ`：`{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }` → `normalize.ts` 映射 `risk: 'read'`（默认 `always_run`）。
- `WRITE`：`{ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }` → 映射 `risk: 'write'`（默认 `require_approval`）。
- `DESTRUCTIVE`：`{ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }` → 映射 `risk: 'destructive'`（高危审批/可被策略阻止）。

对于高频列表读取工具（飞书 `bitable_list_records`、`im_list_messages`；企微 `approval_list_sp_nos`；钉钉 `todo_list_tasks`；语雀 `docs_list`）：
- 输入 Schema 不强制要求 `ID_LIKE` 参数（或允许按连接器默认空间/最近变更查询），输出 `structuredContent.items` 数组中的每一项携带稳定 `id` 与 `updated_at`/`created_at` 字段，确保 `apps/api/src/projects/trigger-events/mcp-events.ts` 的 `isListTool`（L480–485）与 `genericEventFor`（L520–552）原生识别并支持 `new_item.<tool>` 轮询触发。
