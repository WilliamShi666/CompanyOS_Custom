# 需求对齐与方案评估纪要 (Discussions)

本文件记录 `cn-ecosystem` 专题从独立源码与生态调研到 Round 1 需求对齐与最终拍板的完整过程。

---

## 一、调研结论与架构拍板

在正式制定方案前，独立调研 Agent 对 `/mnt/d/suna-cn-ecosystem` 源码进行了只读审计，并对中国本土 MCP 广场、开放平台与 iPaaS 生态进行了联网核实，确认了以下四条决定性事实：

1. **国内尚无 Composio / Pipedream Connect 的 1:1 替代底座**：集简云、腾讯轻联（HiFlow）、飞书集成平台（AnyCross）、钉钉连接平台均定位为无代码流程编排工具，不提供面向 AI Agent 的可嵌入多租户 OAuth SDK、动态 Tool Schema 发现与同步 API 执行接口；Coze OpenAPI 仅暴露已发布的 Bot/Workflow 而非插件底座。
2. **CompanyOS 已有成熟可复用的“进程内虚拟 MCP”架构**：`apps/api/src/connectors/google/host.ts` + `egress.ts` 通过虚拟源 `https://google.mcp.kortix.com/<service>` 在 API 进程内把 REST API 暴露为标准 MCP，零新增 `ActionBinding`，全量复用策略引擎、人工审批、加密凭据锁与 `mcp-events.ts` 轮询事件。
3. **阻碍国内生态接入的代码缺口高度收敛（仅 3 类）**：
   - MCP 执行层（`call.ts` / `sync.ts`）未实现 Legacy SSE（2024-11-05）传输，导致百炼部分服务、魔搭 ModelScope 大量托管服务、腾讯位置服务等 `/sse` 端点不可用；
   - `oauth2.ts` 与 `oauth2-lifecycle.ts` 写死 RFC 6749 `form-urlencoded` + 强制 PKCE + snake_case 字段，导致飞书（JSON + `tenant_access_token`/`expire`）、钉钉（JSON + 驼峰 `accessToken`/`expireIn`）、企业微信（`GET` Query `gettoken`）无法自动续期；
   - 目录中中国应用数量为 `0`，且 `connector-catalog.ts`、`catalog-install.ts`、`connect-direct-twins.ts`、`normalize.ts` 存在 4 处中文/非 ASCII 检索与崩溃 Bug。
4. **最终拍板方案**：采用**四层轻量化混合架构**（现有网关零改动复用 + MCP Legacy SSE & 声明式 `token_exchange`/OAuth2 方言 + 按需进程内 `cn.mcp.kortix.com` 适配 + 中文目录与百炼/魔搭广场聚合）。

---

## 二、Round 1 — 核心产品与工程决策（Q1–Q10）

| 题号 | 决策主题 | 最终锁定结论 | 备注 / 用户调整 |
| :--- | :--- | :--- | :--- |
| **Q1** | 部署形态与网络出口 | **云端 SaaS + 国内私有化自部署双兼容**；不硬编码云地域，为企业微信等强 IP 白名单平台预留可选出口代理（Egress Proxy）配置 | 按推荐锁定 |
| **Q2** | 百炼 / 魔搭广场 Key 策略 | **双模式并存**：既支持**工作区共享默认 Key**（首期可用个人百炼 Key 共享给团队，后续拿到企业账号无缝替换），也支持**成员自带 BYO Key**；两种模式均支持同一广场内单 Key 多服务复用 | **用户明确调整**：从纯 BYO 升级为“共享默认 + 成员 BYO”双支持 |
| **Q3** | 飞书 / 钉钉 / 企业微信授权模式 | **两阶段演进**：Phase 1 优先落地 BYO 企业自建应用（填 `AppID/AppSecret` 走 `token_exchange` 自动续期，零审核立即可用）；Phase 2 预留 `kortix_client` 平台级 ISV 一键 OAuth 槽位 | 按推荐锁定 |
| **Q4** | Connector vs Channel 范围边界 | **Phase 0–2 聚焦 Connector 与轮询触发器完整实施**；飞书/钉钉/企微双向群聊 Channels 划入 **Phase 3** 规划边界 | 按推荐锁定 |
| **Q5** | 首批国内应用矩阵 | 三层覆盖：Phase 0 通用底座解锁高德/Gitee/百炼/魔搭/钉钉广场；Phase 1 上架 ~25 张精选国内卡片；Phase 2 进程内深度适配 **Top 4（飞书、企业微信、钉钉、语雀）** | 按推荐锁定 |
| **Q6** | Discover 目录展示与中文体验 | 新增 **`中国生态` 专属分类分区**；当前英文模式下中国生态应用默认显示 **`中文名 (English Name)`**，搜中英文均可命中；预留未来中文模式仅显示纯中文名；**当前不扩展其他语种** | **用户明确调整**：明确双语显示格式，暂不做多语种扩展 |
| **Q7** | 安全、风险分级与托管标识 | 标明“官方直连 / 第三方广场托管 / Kortix 内置适配”及工作区策略开关；凭据绝不进入沙盒；进程内工具强制标注 `read`/`write`/`destructive` 注解 | 按推荐锁定 |
| **Q8** | 飞书国内版与国际版 Lark 双端点 | 支持 `region: 'cn' | 'intl'`（默认 `cn`：`open.feishu.cn` / `mcp.feishu.cn`，切换 `intl`：`open.larksuite.com` / `mcp.larksuite.com`） | 按推荐锁定 |
| **Q9** | 数据库 Schema 变更策略 | 优先零/最小增量 Migration（已核验 `connection_credentials.kind` 为 `varchar(32)` 且 `config_enc` 为加密 JSON 文本），避免污染共享主库 | 按推荐锁定 |
| **Q10** | 验收标准与实机联调门槛 | **TDD 自动化门禁（本地 Fake Server + `agent-browser` UI 验真）+ 真实测试凭据实机联调**双轨验收 | 按推荐锁定 |

---

## 三、前期本地实机联调准备纪要

在规划落盘前，已完成本地联调环境的只读预检与安全隔离：
- 本地测试凭据（阿里云百炼、魔搭 ModelScope、高德地图、飞书自建测试应用）已存放于 `.gitignore` 忽略的 `output/cn-test-creds.env`（权限 `600`），不进入任何版本控制文件。
- 已实测确认：飞书自建应用 `tenant_access_token` 换票（`POST /open-apis/auth/v3/tenant_access_token/internal`）返回 `code: 0, expire: 7200`，且使用该令牌经 `X-Lark-MCP-TAT` 请求飞书官方远程 MCP（`https://mcp.feishu.cn/mcp`）`initialize` 返回 `HTTP/2 200`（`protocolVersion: 2025-03-26`）。
- 已知环境注意事项：在 WSL2 FakeIP TUN 路由环境下，`open.feishu.cn` / `mcp.feishu.cn` 可直连，而部分阿里云/高德域名在默认 WSL 路由下可能出现连接超时，实机联调需注意本机代理/直连分流，不影响自动化 Fake Server 门禁与线上生产部署。
