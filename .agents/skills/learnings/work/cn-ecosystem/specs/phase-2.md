# Phase 2 Spec：Top 4 办公套件进程内一等公民 (`cn.mcp.kortix.com`) 与轮询事件

## 1. 阶段目标

复用 `apps/api/src/connectors/google/` 已验证的进程内虚拟 MCP Server 架构，为官方远程 MCP 覆盖不足或缺失云托管的 **Top 4 国内高频办公平台（飞书、企业微信、钉钉、语雀）** 提供生产级一等公民工具套件，补齐风险分级注解、`kortix_client` ISV 平台一键 OAuth 槽位、企业微信可选静态出口代理与 `mcp-events.ts` 轮询触发器。

---

## 2. 功能与契约规格

### 2.1 进程内虚拟 MCP 宿主（`apps/api/src/connectors/cn/`）
- **虚拟标识源（`cn/host.ts`）**：
  - 常量：`KORTIX_CN_MCP_ORIGIN = 'https://cn.mcp.kortix.com'`。
  - 服务枚举：`CN_SERVICES = ['feishu', 'wecom', 'dingtalk', 'yuque'] as const`。
  - 纯函数：`isCnService(value)`、`cnMcpUrl(service)`、`cnServiceForUrl(url)`（与 `google/host.ts` 保持完全一致的零依赖契约）。
- **网关拦截（`apps/api/src/connectors/egress.ts`）**：
  - 在 `createConnectorEgressFetch()` 中与 `googleServiceForUrl(url)` 并列新增 `cnServiceForUrl(url)` 分支，直接进程内调用 `dispatchCnMcp(request)`，不走公网 DNS。
  - `cn/server.ts` 实现轻量 JSON-RPC 2.0 MCP 协议处理（`initialize`、`notifications/initialized`、`tools/list`、`tools/call`），每个工具必须返回标准 JSON Schema 与 MCP `annotations`（`readOnlyHint` / `destructiveHint` / `idempotentHint`）。
  - 进程内适配器向上游官方 REST API 发起的真实出站请求**必须继续经由 `safeEgressFetch` 出站**（或经由管理员显式配置的受控静态出口代理），严禁绕开 SSRF 校验。

### 2.2 Top 4 办公套件核心工具契约与风险分级

#### A. 飞书深度套件（`https://cn.mcp.kortix.com/feishu`）
- **区域端点**：支持通过静态 Header `X-Kortix-Cn-Region: cn | intl`（默认 `cn`）切换 `https://open.feishu.cn/open-apis` 与 `https://open.larksuite.com/open-apis`。
- **凭据**：复用 Phase 1 `token_exchange`（TAT）或 OAuth2 方言（UAT），通过 `Authorization: Bearer <token>` 透传至进程内宿主。
- **核心工具集（首批 12–15 个高频动作）**：
  - **多维表格 Bitable**：`bitable_list_tables` (`read`)、`bitable_list_records` (`read`，支持 `mcp-events` 轮询)、`bitable_create_record` (`write`)、`bitable_update_record` (`write`)、`bitable_delete_record` (`destructive`)
  - **IM 与群聊**：`im_list_chats` (`read`)、`im_list_messages` (`read`，支持 `mcp-events` 轮询)、`im_send_message` (`write`)
  - **云文档与云盘**：`drive_list_files` (`read`)、`docx_read_document` (`read`)、`docx_create_document` (`write`)、`docx_append_blocks` (`write`)
  - **日历与审批**：`calendar_list_events` (`read`)、`calendar_create_event` (`write`)、`approval_get_instance` (`read`)

#### B. 企业微信套件（`https://cn.mcp.kortix.com/wecom`）
- **凭据**：复用 Phase 1 `token_exchange`（`GET https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=&corpsecret=`），由进程内适配器将令牌附加至 Query `?access_token=`，且严格拦截敏感报错中的 token 泄露。
- **可选静态出口代理（满足企微可信 IP 白名单）**：
  - 支持读取工作区/环境变量级可选出口代理（如 `KORTIX_WECOM_EGRESS_PROXY_URL` 或连接器级 `egressProxyUrl`，受管理员白名单校验），确保动态出口 IP 环境的企业可通过自有固定 NAT/Proxy 节点访问 `qyapi.weixin.qq.com`。
- **核心工具集（首批 10–12 个高频动作）**：
  - **通讯录**：`contacts_list_departments` (`read`)、`contacts_list_users` (`read`)、`contacts_get_user` (`read`)
  - **应用/群消息**：`message_send_app` (`write`)、`message_send_group` (`write`)
  - **日程**：`calendar_list_schedules` (`read`)、`calendar_create_schedule` (`write`)、`calendar_cancel_schedule` (`destructive`)
  - **微盘与审批**：`wedrive_list_files` (`read`)、`approval_list_sp_nos` (`read`，支持 `mcp-events` 轮询)、`approval_get_detail` (`read`)

#### C. 钉钉深度套件（`https://cn.mcp.kortix.com/dingtalk`）
- **凭据**：复用 Phase 1 `token_exchange`（`POST https://api.dingtalk.com/v1.0/oauth2/accessToken`）或钉钉 OAuth2 方言，以 `x-acs-dingtalk-access-token` 请求头访问 `https://api.dingtalk.com/v1.0/`。
- **核心工具集（首批 10–12 个高频动作）**：
  - **文档与知识库**：`doc_list_nodes` (`read`)、`doc_read_content` (`read`)、`doc_create_document` (`write`)
  - **待办与日程**：`todo_list_tasks` (`read`，支持 `mcp-events` 轮询)、`todo_create_task` (`write`)、`calendar_list_events` (`read`)、`calendar_create_event` (`write`)
  - **审批与消息**：`workflow_list_instances` (`read`)、`workflow_get_instance` (`read`)、`message_send_work_notice` (`write`)、`message_send_group` (`write`)

#### D. 语雀套件（`https://cn.mcp.kortix.com/yuque`）
- **凭据**：个人/团队 `X-Auth-Token`（`secret` 凭据），请求 `https://www.yuque.com/api/v2/`（并支持企业专属域名 `https://<namespace>.yuque.com/api/v2/` 覆盖）。
- **核心工具集（首批 8–10 个高频动作）**：
  - `user_get_profile` (`read`)、`repos_list` (`read`)、`docs_list` (`read`，支持 `mcp-events` 轮询)、`docs_search` (`read`)、`docs_get` (`read`)、`docs_create` (`write`)、`docs_update` (`write`)、`docs_delete` (`destructive`)

### 2.3 平台级 ISV 一键 OAuth 槽位预留（`kortix_client`）
- 在 `apps/api/src/connectors/kortix-oauth-clients.ts` 与环境变量配置中为 `feishu`、`dingtalk`、`gitee` 预留可选平台级 OAuth Client 读取逻辑（如 `KORTIX_OAUTH_FEISHU_CLIENT_ID/SECRET`、`KORTIX_OAUTH_DINGTALK_CLIENT_ID/SECRET`）：
  - 当环境变量未配置时，目录自动展示 **BYO 企业自建应用** 表单（零阻塞）；
  - 当企业完成 ISV 应用商店审核并填入环境变量后，目录自动激活 **One-Click OAuth 登录按钮**，零代码改动切换。

### 2.4 `mcp-events.ts` 轮询事件接入
- 对上述 4 大套件中标记为 `readOnlyHint: true` 且返回有序列表/时间戳的查询工具（如飞书 `bitable_list_records` / `im_list_messages`、企微 `approval_list_sp_nos`、钉钉 `todo_list_tasks`、语雀 `docs_list`），确保返回结构化数组项携带稳定 `id` 字段，使现有 `apps/api/src/projects/trigger-events/mcp-events.ts` 无需新增事件源即可直接支持 `new_item.<tool>` 轮询触发。

---

## 3. 边界与非目标

- Phase 2 不实现 IM 双向聊天机器人（Channel），不处理企微/钉钉/飞书加密推送 Webhook（归属 Phase 3）。
- Phase 2 不硬编码长尾 ERP/内容平台（金蝶、用友、小红书等），此类应用继续由 Phase 1 的 `token_exchange` + OpenAPI 与魔搭/百炼 MCP 承接。
