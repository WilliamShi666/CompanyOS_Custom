# Phase 2 验收文档 (Acceptance & TDD Plan)

## 1. 静态与契约门禁 (T0)
- `pnpm --filter @kortix/api typecheck`、`pnpm --filter @kortix/ui typecheck`、`pnpm --filter @kortix/shared typecheck`、`pnpm --filter @kortix/sdk typecheck` 全部通过。
- 定向回归测试：`apps/api/src/connectors/egress.test.ts`、`apps/api/src/connectors/google/server.test.ts`、`apps/api/src/projects/trigger-events/mcp-events.test.ts` 与新增 `apps/api/src/connectors/cn/server.test.ts`、`feishu.test.ts`、`wecom.test.ts`、`dingtalk.test.ts`、`yuque.test.ts` 全部通过。

---

## 2. TDD 与契约测试清单

| 用例编号 | 验证对象 | 输入与动作 | 预期可观测结果 |
| :--- | :--- | :--- | :--- |
| **P2-T1** | 虚拟源路由与零公网解析 | 向 `connectorEgressFetch` 发起 `https://cn.mcp.kortix.com/{feishu,wecom,dingtalk,yuque}` 的 `initialize`、`tools/list`、`tools/call`；传入未注册路径 `https://cn.mcp.kortix.com/unknown` | 4 个合法服务全部在进程内完成分发（0 外网 DNS 请求）；未知服务不命中进程内宿主并安全拒绝 |
| **P2-T2** | Top 4 套件核心读写与风险分级 | 对 `feishu`、`wecom`、`dingtalk`、`yuque` 执行 `syncMcp` + `normalizeMcp` 并对接 Fake 官方 REST Server 执行典型读/写/删动作 | 只读工具映射为 `risk: 'read'`（默认 `always_run`），写入映射为 `write`（默认 `require_approval`），删除映射为 `destructive`；上游返回业务过期码（如飞书 `99991663`、企微 `42001`）统一转为 `HTTP 401` |
| **P2-T3** | 飞书 `cn` / `intl` 双区域端点切换 | 分别携带 `X-Kortix-Cn-Region: cn` 与 `intl` 调用飞书进程内工具 | 分别准确请求 `https://open.feishu.cn/open-apis/...` 与 `https://open.larksuite.com/open-apis/...`；传入任意非法域名头被拒绝（防 SSRF） |
| **P2-T4** | 企业微信 Query Token 脱敏与可选出口代理 | 触发企微上游网络失败/超时并注入 `KORTIX_WECOM_EGRESS_PROXY_URL` | 错误消息与日志中 `access_token` 被彻底替换为 `[redacted]`；配置代理时请求准确经由代理转发 |
| **P2-T5** | 语雀企业专属域名白名单校验 | 合法 `https://team.yuque.com/api/v2` 与恶意 `https://yuque.com.evil.example/api/v2` | 合法 `*.yuque.com` 放行；恶意伪装域名被立即拦截 |
| **P2-T6** | `mcp-events.ts` 轮询触发器兼容 | 将飞书 `bitable_list_records`、企微 `approval_list_sp_nos`、钉钉 `todo_list_tasks`、语雀 `docs_list` 接入 `mcp-events.ts` 轮询单测 | 4 个工具均被 `isListTool` 识别并生成 `new_item.<tool>` 事件，新增记录准确触发且重复记录去重 |
| **P2-T7** | `kortix_client` ISV 一键 OAuth 槽位切换 | 对比未配置 `KORTIX_OAUTH_FEISHU_*` 与配置后两种环境变量下的目录输出 | 未配置时展示 BYO 自建应用表单；配置后自动激活 One-Click OAuth 登录入口，无需改动业务代码 |

---

## 3. 实机端到端验证门禁（真实凭据）

- **飞书进程内深度套件真机闭环（必过）**：
  - 使用本地 `output/cn-test-creds.env` 中的真实 `FEISHU_APP_ID` / `FEISHU_APP_SECRET` 连接 `https://cn.mcp.kortix.com/feishu`；
  - 在真实本地栈中执行 `tools/list` 同步，并通过网关真实调用至少 1 个已授权的只读工具（如 `im_list_chats` / `drive_list_files` / `calendar_list_events`），验证返回真实飞书业务数据且沙盒侧无任何密钥泄漏。
- **策略审批闭环验证**：
  - 在本地会话中触发一次飞书/语雀 `write` 或 `destructive` 工具调用，验证 CompanyOS 自动挂起人工审批卡片，点击允许/拒绝后按预期执行或拦截。
