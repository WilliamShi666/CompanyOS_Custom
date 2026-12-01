# Phase 1 验收文档 (Acceptance & TDD Plan)

## 1. 静态与契约门禁 (T0)
- `pnpm --filter @kortix/api-contract typecheck` + `pnpm --filter @kortix/api-contract test src/__tests__/schemas.test.ts` 通过。
- `pnpm --filter @kortix/shared typecheck`、`pnpm --filter @kortix/sdk typecheck`、`pnpm --filter @kortix/ui typecheck`、`pnpm --filter @kortix/api typecheck` 全部通过。
- 定向回归测试：`apps/api/src/connectors/oauth2.test.ts`、`oauth2-lifecycle.test.ts`、`oauth2-delegated.test.ts`、`connector-catalog.test.ts`、`mcp-apps.test.ts`、`connector-secret-binding.test.ts` 与新增 `token-exchange.test.ts`、`cn-catalog.test.ts` 全部通过。
- 确认**零破坏性 DB Migration**（`connection_credentials.kind` 直接存储 `'token_exchange'` 并在真实本地 PG 上验证读写）。

---

## 2. TDD 与契约测试清单

| 用例编号 | 验证对象 | 输入与动作 | 预期可观测结果 |
| :--- | :--- | :--- | :--- |
| **P1-T1** | `token_exchange` 三大国内平台协议兼容 | 分别对接 Fake 飞书（`POST json` → `tenant_access_token`/`expire`/`code:0`）、Fake 钉钉（`POST json` → `accessToken`/`expireIn`）、Fake 企业微信（`GET query` → `access_token`/`expires_in`/`errcode:0`） | 三者均成功换取令牌并按 `auth` 配置分别注入 `X-Lark-MCP-TAT` / `x-acs-dingtalk-access-token` / `?access_token=` |
| **P1-T2** | HTTP 200 业务错误拦截与脱敏 | Fake 平台返回 HTTP 200 + `{ code: 99991663, msg: "invalid app_secret", echo: "<secret>" }` | `acquireTokenExchangeToken` 拒绝该响应并抛出脱敏错误；错误消息与日志均不包含 `params` 密钥明文 |
| **P1-T3** | 事务锁并发防刷新风暴 | 将已过期的 `token_exchange` 凭据置于本地 PG，使用 `Promise.all` 并发发起 20 次 `resolveCredentialValue` | Fake Token Server 仅收到 **1 次**换票请求；20 个调用均拿到同一有效令牌且新令牌已加密回写 DB |
| **P1-T4** | OAuth2 方言（飞书 JSON / 钉钉驼峰 / 无 PKCE / 嵌套路径） | 使用 Fake OAuth2 Server 分别跑通：（1）`token_request_format: 'json'` + `use_pkce: false`；（2）钉钉驼峰 `request_field_map` + `response_field_map`；（3）嵌套 `{ code: 0, data: { access_token } }`；（4）不填方言字段的标准 RFC 6749 回归 | 全部 4 组授权 URL、换码与 refresh 均准确匹配契约；既有标准 OAuth2 行为 100% 零回归 |
| **P1-T5** | 广场单 Key 双模式（共享默认 vs 成员 BYO） | 在同一工作区配置百炼共享默认 Key `K_SHARED`，安装两个百炼 MCP 服务；成员 A 不填个人 Key，成员 B 绑定个人 BYO Key `K_B`；随后管理员将共享 Key 替换为 `K_ENT` | 成员 A 调用两个服务均使用 `K_SHARED`（替换后即时切至 `K_ENT`）；成员 B 调用始终使用 `K_B`；双方均无法读取对方明文 Key |
| **P1-T6** | `allowManagedPlazaConnectors` 策略门禁 | 将工作区 `allowManagedPlazaConnectors` 设为 `false`，尝试安装并调用 `sourceTrust: 'managed_plaza'`（百炼/魔搭）与 `sourceTrust: 'official_direct'`（高德/飞书）连接器 | `managed_plaza` 安装与调用均返回 `403 managed_plaza_blocked_by_workspace_policy`；`official_direct` 正常放行 |
| **P1-T7** | 首批 ~25 张精选国内目录完整性 | 校验 `CN_CATALOG_APPS` 与 `connectorsV2Items()` | 覆盖阿里/腾讯/字节/效率开发共 ≥20 项；每项均具备有效 `displayNameZh`、`displayNameEn`、非空 `aliases`、`sourceTrust`、`china-ecosystem` 分类；飞书支持 `cn`/`intl` 端点切换 |
| **P1-T8** | SSRF 防护（`token_exchange` 端点） | 提交 `token_url: "http://127.0.0.1:8080/token"` 或内网 IP 的 `token_exchange` 配置 | 在 Schema/路由入口与出站层双重拒绝，返回 `400` / `connector_egress_blocked` |

---

## 3. 实机端到端验证门禁（真实凭据）

使用 gitignored 本地文件 `output/cn-test-creds.env`（绝不写入代码/日志）：
1. **飞书真应用端到端闭环（必过）**：
   - 在本地栈（`api 13008` / `web 13000`）安装 `飞书 (Feishu)` 官方远程 MCP（`https://mcp.feishu.cn/mcp`），通过 BYO 自建应用表单填入 `FEISHU_APP_ID` + `FEISHU_APP_SECRET`（落库为 `token_exchange`）。
   - 验证服务端自动向 `open.feishu.cn` 换取 TAT、同步 `mcp.feishu.cn` 工具列表成功，并在真实 Agent 会话或网关调用中成功执行一次只读工具调用。
2. **百炼 / 高德 / 魔搭联调（视本机 WSL 网络分流情况记录实测结果）**：
   - 使用 `DASHSCOPE_API_KEY` 配置工作区共享默认百炼 Key，验证 Web UI 安装第二个百炼 MCP 服务时自动呈现“复用工作区共享 Key”与“使用个人 BYO Key”双选项；如 WSL 路由允许直连则顺带完成一次真实工具调用并记录证据，否则在验收报告中如实记录网络环境限制并以本地 Fake Server 全绿兜底。
3. **Web UI (`agent-browser`)**：验证 `中国生态` 分区卡片显示 `中文名 (English Name)`、来源信任标签清晰可读、飞书 BYO 表单与百炼双模式表单均可完整提交流转。
