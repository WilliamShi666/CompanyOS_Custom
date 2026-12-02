# Wayfinder 决策地图：中国本土生态连接器 (CN Ecosystem Connectors)

本文件采用本地 Markdown 形式追踪 `cn-ecosystem` 专题的 Wayfinder 决策地图。所有规划、决策与验收文档均沉淀于本目录，不创建顶层 `docs/` 目录，不向原上游仓库提交外部 Issue。

## Destination

为 Kortix CompanyOS 在 `/mnt/d/suna-cn-ecosystem`（分支 `cn-ecosystem`）交付一套**代码最简洁、安全边界完整、覆盖中国主流第三方生态（阿里/腾讯/字节及广泛企业 SaaS）**的连接器架构、完整规划文档集（PRD、Spec、Architecture、Acceptance）以及 Phase 0–Phase 2 的生产级实现与端到端验证。

## Notes

- **适用领域**：连接器网关与执行引擎（`apps/api/src/connectors`）、凭据与 OAuth2 生命周期（`credentials.ts`、`oauth2.ts`、`oauth2-lifecycle.ts`）、共享契约与目录分类（`packages/api-contract`、`packages/shared`、`packages/manifest-schema`）、Web 发现页与安装配置弹窗（`apps/web`）、CLI（`apps/cli`）。
- **关联 Skills**：`wayfinder`、`grill-with-docs`（`grilling` + `domain-modeling`）、`codebase-design`、`kortix-design-system`、`testing`、`migration`、`dotenvx-secrets`、`agent-browser`、`learnings`、`gitnexus-*`。
- **硬性约束**：
  - 严禁向任何受版本控制的文件、日志、测试夹具或文档写入真实 API Key、App Secret、真实账号/企业/人员 PII。本地联调凭据仅存放于 `.gitignore` 忽略的 `output/cn-test-creds.env`。
  - 严禁创建顶层 `docs/` 目录或引用其路径（受 `tests/unit/no-docs-tree.test.ts` 门禁约束）。
  - 严禁新增多余的 `ActionBinding` 类型或引入重型外部网关组件（如独立 Higress 集群）。
  - 当前项目界面以英文模式为主，不额外扩充其他语种翻译；中国生态应用在英文模式下默认展示 `中文名 (English Name)`，中英文均可搜，并预留未来 `zh` 模式仅显示中文名。

## Decisions so far

- [架构选型：四层轻量化混合架构](discussions.md#一调研结论与架构拍板)：拒绝国产 iPaaS 强桥接与重型外部网关，零新增 `ActionBinding`，以 MCP Legacy SSE + 声明式 `token_exchange` / OAuth2 方言 + `cn.mcp.kortix.com` 进程内适配 + 中文目录/广场聚合四层组合落地。
- [Q1 部署形态与网络出口](discussions.md#round-1--核心产品与工程决策q1q10)：云端 SaaS 与国内私有化自部署双兼容，不硬编码云地域，为企业微信等 IP 白名单平台预留可选静态出口代理配置。
- [Q2 广场 Key 双模式（工作区共享默认 Key + 成员 BYO Key）](discussions.md#round-1--核心产品与工程决策q1q10)：同时支持管理员配置工作区共享默认 Key（首期可用个人百炼 Key 共享给团队，后续无缝替换企业账号 Key）与成员自带 BYO Key，且同一广场内一 Key 多服务自动复用。
- [Q3 飞书/钉钉/企微两阶段授权演进](discussions.md#round-1--核心产品与工程决策q1q10)：Phase 1 优先落地 BYO 企业自建应用（零 ISV 审核即用）；Phase 2 预留 `kortix_client` 平台级 ISV 一键 OAuth 槽位。
- [Q4 Connector 与 Channel 范围边界](discussions.md#round-1--核心产品与工程决策q1q10)：Phase 0–2 聚焦 Connector 与轮询触发器完整实施验收；飞书/钉钉/企微双向群聊 Channels 划为 Phase 3 规划边界。
- [Q5 首批三层国内应用矩阵](discussions.md#round-1--核心产品与工程决策q1q10)：Phase 0 通用底座解锁高德/Gitee/百炼/魔搭/钉钉广场；Phase 1 上架 ~25 张精选国内卡片；Phase 2 精装 Top 4 办公套件（飞书、企微、钉钉、语雀）。
- [Q6 中国生态目录分区与展示命名规范](discussions.md#round-1--核心产品与工程决策q1q10)：新增 `中国生态` 分类分区；当前英文模式下展示 `中文名 (English Name)`，中英文均可检索，预留 `zh` 模式仅展示中文名，不拓展其他语种。
- [Q7 来源信任标识与安全风控边界](discussions.md#round-1--核心产品与工程决策q1q10)：标明“官方直连 / 第三方广场托管 / Kortix 内置适配”及工作区开关；凭据绝不进入沙盒；进程内工具强制标注风险等级。
- [Q8 飞书国内版与国际版 Lark 双端点](discussions.md#round-1--核心产品与工程决策q1q10)：支持 `region: 'cn' | 'intl'`（默认 `cn`：`open.feishu.cn` / `mcp.feishu.cn`，切换 `intl`：`open.larksuite.com` / `mcp.larksuite.com`）。
- [Q9 数据库零/最小增量变更原则](discussions.md#round-1--核心产品与工程决策q1q10)：已核验 `connection_credentials.kind` 为 `varchar(32)` 且无 PG Enum 锁死，`connection_oauth_applications.config_enc` 为加密 JSON 文本，Phase 0–2 优先零破坏性 Migration。
- [Q10 双轨验收标准](discussions.md#round-1--核心产品与工程决策q1q10)：每个 Phase 必须先过本地 Fake Server TDD 自动化门禁与 `agent-browser` UI 验真，再使用本地 `output/cn-test-creds.env` 真凭据完成真实端到端联调。
- [ADR-1 ~ ADR-7 架构决策记录](decisions.md)：锁定 7 项核心不可逆设计决策与反转条件。
- [2026-12-02 后续推进拍板（Q1–Q5）](decisions.md#adr-8全-6-harness-文件产出统一经-toolkind--deriveoutputs-驱动回合内联文件条与右侧-filepreview)：
  - **Q1**：高并发 Platinum 沙箱配置（`KORTIX_SANDBOX_DEFAULT_MEMORY_GB`）与 `429 pool_exceeded` 文案优化已先提交至 `dev`（`2bdd7d3070`），后续全部开发在独立 worktree `/mnt/d/suna-cn-phase25` 推进。
  - **Q2**：采用选项 A，统一修复 6 Harness 文件工具识别并复用 `deriveOutputs` + `ActivityFileChip` 在助手回合末尾展示紧凑可点击文件条。
  - **Q3**：采用选项 A（宁缺毋滥、零死链），Phase 2.5 对 24 张非飞书卡片实测审计后修正真实端点/鉴权、将动态实例广场升级为 `instance_url` 引导、移除 NXDOMAIN/无公开远程 MCP 死链卡。
  - **Q4**：向用户提供分层凭据办理清单，个人自助平台优先配合浏览器协同获取真凭据联调；暂缺或需企业认证/固定 IP 的平台先走公开握手 + 本地 Fake Server 全链路集成测试。
  - **Q5**：采用选项 A，Phase 3 按 Wave 1（通用 CN Channel 骨架 + 飞书 WebSocket 长连接与交互卡片审批真机闭环）→ Wave 2（钉钉 Stream + 企业微信 HTTP AES-CBC）分波交付。

## Not yet specified

以下属于明确在远期演进范围内的 **Fog of war**，待 Phase 0–2 稳定后再按需展开：

- **Phase 3 国内 IM 双向 Channels 实施细节**：飞书 WebSocket、钉钉 Stream、企业微信 HTTP AES-CBC 事件订阅与交互审批卡片（仅在 `specs/phase-3.md` 定义边界契约，不进入 Phase 0–2 编码）。
- **平台统一计费代付的托管广场 Key 池**：当未来需要向外部客户按用量计费转售百炼/高德/天眼查等商用调用额度时的计量、限流与账单对接。
- **阿里云 ACS3-HMAC-SHA256 与腾讯云 TC3-HMAC-SHA256 原生签名器**：首期云服务运维优先通过官方百炼/腾讯云 MCP Server 绕开复杂专有签名；若后续需直接导入裸云 API OpenAPI 规范，再考虑在 `call.ts` 新增签名策略。
- **企微/钉钉/飞书 Webhook 推送式 Trigger 解密适配器**：Phase 2 先复用 `mcp-events.ts` 轮询触发器满足事件驱动需求，推送式加密 Webhook 留待 Phase 3 与 Channel 统一建设。

## Out of scope

- 接入集简云、腾讯轻联（HiFlow）、飞书集成平台（AnyCross）等无代码 iPaaS 作为核心多租户连接器底座。
- 额外部署或维护独立外部 MCP 网关服务（如 Higress / Nacos 独立集群）。
- 在本次迭代中为非中文语种新增界面翻译。
- 在 Phase 2 为长尾垂直 ERP/内容平台（金蝶、用友、小红书、微信公众号等）逐一编写专用进程内适配器（由 `token_exchange` + OpenAPI 与魔搭/百炼 MCP 通用承接）。
- 向原上游仓库提交外部 Issue 或将本地测试凭据写入受追踪文件。
