# 架构决策记录 (Architecture Decision Records)

本文件仅记录满足三项条件的关键架构决策：**（1）反转成本高、（2）脱离上下文会令人困惑、（3）在真实备选方案间做过权衡**。

---

## ADR-1：不新增 `ActionBinding`，以四层轻量化混合架构承接中国生态

- **状态**：已锁定（2026-12-01）
- **背景**：中国本土应用覆盖阿里、腾讯、字节及上千款垂直 SaaS，团队曾讨论过三种大方向：（A）仅做目录收录零核心改动；（B）新增国产 iPaaS（集简云/HiFlow）或自建外部 MCP 网关（Higress）并引入新的 `ActionBinding`；（C）复用现有 `mcp` + `openapi` + `credentials` 原语并补齐最小协议缺口。
- **决策**：采用**四层轻量化混合架构**，**严格不新增 `ActionBinding` 类型**，不引入外部独立网关集群，不将无代码 iPaaS 作为核心多租户底座。所有国内应用均通过现有 `mcp`（含官方远程 MCP、托管广场 MCP、进程内 `cn.mcp.kortix.com`）与 `openapi` / `http` 绑定归一化为 `NormalizedAction`。
- **理由**：
  1. 现有 `NormalizedAction` 之上已沉淀策略引擎（`policy.ts`）、人工审批门禁、审计日志、CLI、SDK 与 `mcp-events.ts` 轮询触发器，新增 `ActionBinding` 会导致全栈分叉维护。
  2. 国内无代码 iPaaS 不具备多租户 OAuth SDK 与动态 Tool Schema，强桥接会丢失参数校验与风险分级。
  3. 仅补齐 MCP Legacy SSE 与声明式 `token_exchange`/OAuth2 方言两个通用底座，即可解锁 80%+ 中国平台。
- **反转条件**：未来中国出现成熟的、提供多租户可嵌入 OAuth SDK + 标准化 Tool Schema + 稳定商用 SLA 的 Composio 级聚合服务时，可评估为其新增独立 Provider。

---

## ADR-2：MCP Legacy SSE 传输复用 `connectorEgressFetch` 并强制 `event: endpoint` 同源护栏

- **状态**：已锁定（2026-12-01）
- **背景**：`projects/connectors.ts` 与 `connector-catalog.ts` 已持久化 `transport: 'http' | 'sse'`，但执行层 `call.ts` 与 `sync.ts` 未读取该字段，仅实现了 Streamable HTTP（2025-03/06）。而阿里云百炼部分服务、魔搭 ModelScope 大量托管服务、腾讯位置服务、百度千帆广泛使用旧版 MCP SSE（2024-11-05：`GET /sse` → `event: endpoint` → `POST <msgUrl>`）。
- **决策**：
  1. 扩展 `FetchResponse`（`call.ts` / `egress.ts`）增加可选流式属性 `body?: ReadableStream<Uint8Array> | null`，所有请求继续经 `safeEgressFetch` 出站。
  2. 新增独立模块 `apps/api/src/connectors/mcp-sse.ts` 实现单次调用/同步级别的 Legacy SSE 握手与帧解析，并在 `call.ts` 与 `sync.ts` 显式透传 `transport`；当 `transport === 'sse'` 时走 Legacy SSE，当 `transport === 'http'` 且上游返回 `405`/`404` 并且 URL 路径以 `/sse` 结尾时自动受控回退。
  3. **强安全护栏**：对 SSE 服务端下发的 `event: endpoint` URL，解析相对路径后**强制校验与初始 MCP URL 同源（`resolved.origin === initial.origin`）**，禁止凭据跨源泄露，且 `POST` 请求仍经 `safeEgressFetch` 进行 DNS 与公网 IP 校验，严防 SSRF 诱导。
- **理由**：隔离旧版双通道 SSE 复杂度，同时杜绝恶意远程 SSE 服务通过伪造 `event: endpoint: http://169.254.169.254/...` 攻击内网。
- **反转条件**：当中国主流 MCP 广场全面退役 2024-11-05 SSE 规范并统一收敛到 Streamable HTTP 时，可废弃 `mcp-sse.ts`。

---

## ADR-3：声明式 `token_exchange` 凭据类型与 OAuth2 方言，零厂商硬编码

- **状态**：已锁定（2026-12-01）
- **背景**：飞书（JSON POST → `tenant_access_token`/`expire`）、钉钉（JSON POST → 驼峰 `accessToken`/`expireIn`）、企业微信（`GET ?corpid=&corpsecret=` → `?access_token=`）、WPS/金蝶/用友均不遵循标准 RFC 6749 `form-urlencoded` + `access_token` 约定；飞书与钉钉用户态 OAuth2 亦要求 JSON Body 且部分不支持 PKCE。
- **决策**：
  1. 在 `connection_credentials.kind`（已核验为 `varchar(32)`，无 PG Enum 锁死）新增声明式凭据类型 **`token_exchange`**，加密载荷存储在 `value_enc`（versioned JSON），完全复用 `credentials.ts` 现有的 `pg_advisory_xact_lock` 事务锁与提前 60 秒自动续期骨架。
  2. `token_exchange` 配置完全声明式：`method`（`POST` | `GET`）、`token_url`、`request_format`（`json` | `form` | `query`）、`params`、`headers`、`response_mapping`（`access_token_path`、`expires_in_path`、`ok_field`、`ok_value`、`error_message_path`），换回的令牌由连接器既有 `auth` 规则（`bearer` / `custom` header / `custom` query）注入。
  3. 扩展 `OAuth2ApplicationInput`（存储在 `connection_oauth_applications.config_enc` 加密 JSON 中）增加可选方言字段：`token_request_format`（`'form' | 'json'`）、`use_pkce`（默认 `true`）、`request_field_map`、`response_field_map`，完全向后兼容既有标准 OAuth2 应用。
- **理由**：以 ~200 行通用声明式代码一次性解决 80%+ 中国平台 2 小时过期续期难题，避免为每个厂商写独立刷新分支，且**零破坏性数据库表结构变更**。
- **反转条件**：若某关键国内平台需要无法用单次 HTTP 请求表达的多步非对称加密换票协议，可在独立进程内适配器中局部处理，不污染通用 `token_exchange` 契约。

---

## ADR-4：广场单 Key 双模式（工作区共享默认 Key + 成员 BYO Key）并复用现有账户归属模型

- **状态**：已锁定（2026-12-01）
- **背景**：阿里云百炼（One Key Service）与魔搭 ModelScope 支持用一把 Key 解锁数十至上千个服务。用户明确要求**双模式并存**：前期团队可共用管理员配置的个人百炼 Key（后续拿到企业账号可直接替换），同时团队成员也可自带个人 Key 覆盖或独立连接，且添加同一广场下多个服务时无需重复粘贴 Key。
- **决策**：
  1. 复用现有 `connector_connections.ownerType`（`'project'` = 工作区共享默认凭据，`'member'` = 成员个人 BYO 凭据）与项目级命名密钥机制（`project_secrets` / 广场 Key 绑定组 `plaza_key_group`），不新建第二套权限表。
  2. 解析优先级明确且可预测：**显式选定连接 → 当前成员个人 BYO 凭据（若已配置）→ 工作区共享默认凭据 → 广场共享组 Key**；当管理员将工作区共享 Key 从个人账号替换为企业账号时，该工作区下所有引用该共享组的百炼服务自动生效，零逐个重配。
  3. 严禁在 API 响应、日志、前端展示或沙盒环境中回显任何 Key 明文（仅返回脱敏状态与来源：`member_byo` / `workspace_shared` / `unconfigured`）。
- **理由**：一套模型同时满足“个人 Key 团队先用起来”“成员自带 Key 互不抢配额”“企业账号平滑升级”三种演进形态。
- **反转条件**：若未来推出由 Kortix 平台统一代付并按调用次数向租户扣费的托管广场模式，可在此优先级链最末追加 `platform_managed` 档位并接入 `billing` 模块。

---

## ADR-5：进程内虚拟 MCP 宿主 `https://cn.mcp.kortix.com/<service>`，只补位不重复造轮子

- **状态**：已锁定（2026-12-01）
- **背景**：高德、Gitee、阿里云百炼精选、钉钉 MCP 广场、飞书云文档远程 MCP 已提供官方远程端点，但飞书（缺完整多维表格/IM/日历/审批远程托管）、企业微信（无官方多租户云端 MCP）、钉钉（开放平台全量办公接口）、语雀（仅有干净 REST API）存在真实能力缺口。
- **决策**：
  1. 完整复用 `apps/api/src/connectors/google/host.ts` + `egress.ts` 模式，引入进程内虚拟源 `KORTIX_CN_MCP_ORIGIN = 'https://cn.mcp.kortix.com'`，在 `egress.ts` 中拦截并分发至 `apps/api/src/connectors/cn/server.ts`。
  2. 首批仅建设 **Top 4 办公套件**：`feishu`、`wecom`、`dingtalk`、`yuque`。高德、Gitee、百炼精选、魔搭服务直接走官方/广场远程 MCP，不重复封装。
  3. 每个工具强制声明 MCP `annotations`（`readOnlyHint` / `destructiveHint` / `idempotentHint`），确保 `normalize.ts` 自动映射为准确的 `read`/`write`/`destructive` 风险等级，并使只读列表/查询工具免费接入 `mcp-events.ts` 轮询触发器。
  4. 飞书适配支持 `region: 'cn' | 'intl'`（默认 `cn`：`open.feishu.cn`，切换 `intl`：`open.larksuite.com`）；企业微信适配支持可选出口代理 URL（供管理员配置固定公网出口 IP 白名单）。
- **理由**：虚拟域名不在 DNS 中解析，从结构上防止旁路；与现有 MCP 同步、策略、审批、事件系统 100% 同构。
- **反转条件**：当飞书/钉钉/企业微信官方提供覆盖全量办公场景且支持标准 OAuth 自动续期的稳定远程 MCP 时，可将对应服务从进程内适配平滑迁移至官方远程端点。

---

## ADR-6：中国生态目录分区、`中文名 (English Name)` 双语命名规范与非 ASCII 安全

- **状态**：已锁定（2026-12-01）
- **背景**：现有目录中国应用为 `0`，且 `catalog-install.ts`、`connect-direct-twins.ts`、`mcp-apps.ts`、`normalize.ts` 存在 4 处纯中文/非 ASCII 崩溃或静默碰撞 Bug；同时当前产品界面仅开放英文模式，后续才会启用中文模式。
- **决策**：
  1. 在 `packages/shared/src/connector-sections.ts` 的 `CURATED_SECTIONS` 中新增 `key: 'china-ecosystem'` 专属分类分区（英文模式标题 `中国生态 (China Ecosystem)`，未来 `zh` 模式标题 `中国生态`）。
  2. 中国生态目录项同时维护 `displayNameZh`、`displayNameEn`（或结构化展示名字段）与 `aliases: string[]`：
     - **当前英文模式下**：默认渲染 **`中文名 (English Name)`**（中文在前、英文在后，例如 `飞书 (Feishu)`、`高德地图 (Amap)`、`阿里云百炼 (Aliyun Bailian)`）。
     - **未来 `zh` 模式下**：仅渲染 **`中文名`**（例如 `飞书`、`高德地图`）。
     - **检索**：无论输入中文、英文、拼音/简称（如 `飞书` / `Feishu` / `Lark` / `企微` / `高德` / `百炼` / `魔搭`），均可通过 `aliases` 命中。
     - **不扩展其他语种**：本次迭代专注中国生态集成，不新增其他语言翻译包。
  3. 修复 4 处非 ASCII 安全缺陷：`catalogSlug()` 优先采用目录项 ASCII `slug` 兜底；`appNameKey()` / `curatedDomain` 禁止空键插入；`normalize.ts` 的 `seg()` 遇纯非 ASCII 工具名生成确定性短哈希 `tool_<sha256_8>` 防止重名冲突。
- **理由**：确保中文用户在英文界面下也能一眼识别中国生态应用，同时彻底根除中文工具名/应用名引发的安装崩溃与键碰撞。
- **反转条件**：当产品正式启用全站多语种切换机制时，展示名选择器仅需读取同一 locale 状态，无需改写目录数据结构。

---

## ADR-7：Connector（Phase 0–2）与 IM Channel（Phase 3）严格解耦，双轨治理边界清晰

- **状态**：已锁定（2026-12-01）
- **背景**：企业客户对飞书/钉钉/企业微信通常同时有两类诉求：（1）Agent 主动调用文档/表格/日程/消息接口（Connector）；（2）员工在群里 `@Agent` 对话并点击审批卡片（Channel）。若混在同一阶段开发，易将 IM 事件订阅、卡片回调、长连接保活与连接器底座耦合。
- **决策**：
  1. Phase 0–2 严格聚焦 `apps/api/src/connectors/` 全链路（含 `mcp-events.ts` 轮询触发器），保持交付节奏收敛且每阶段独立可验收。
  2. Phase 3（国内 IM Channels）纳入独立规划文档 `specs/phase-3.md`，明确落于 `apps/api/src/channels/` 与 `packages/shared/src/channel-descriptors.ts`；且飞书（WebSocket 长连接）与钉钉（Stream 长连接）优先免公网回调部署，企业微信单列 HTTP AES-CBC 回调与固定出口 IP 契约。
  3. 明确**来源信任标识**（`official_direct` | `managed_plaza` | `builtin_adapter`）及工作区级策略开关（默认允许，企业管理员可一键禁用 `managed_plaza` 第三方中转），满足国内企业数据合规审查要求。
- **理由**：先交付高覆盖、零阻塞的工具连接底座，再按需平滑扩展双向聊天入口，两层共享相同的企业自建应用凭据与安全模型。
- **反转条件**：无（架构职责天然正交，不应合并回同一模块）。

---

## ADR-8：全 6 Harness 文件产出统一经 `toolKind` + `deriveOutputs` 驱动回合内联文件条与右侧 `FilePreview`

- **状态**：已锁定（2026-12-02）
- **背景**：外部 Harness（`claude-code` 发 PascalCase `Write`/`Edit` + `file_path`、`codex` 发 `apply_patch` + `input.changes`、`hermes` 发 `write_file`/`patch`）产出的文件被 `toolKind` 与 `applyPatchOutputs` 丢弃，导致右侧 `Outputs` 为空、`FilePreview` 不自动弹出，且对话面板底部无直观文件入口。
- **决策**：
  1. 在 `@kortix/sdk` 仅做向后兼容的内部行为增强（扩展 `toolKind` 与 `inputPath` 消费者，零公开导出变更），在 `@kortix/ui` 引入纯函数 `patchFilesFromCall` 统一解析 `metadata.files` / Codex `input.changes` / freeform patch / 单文件 `inputPath`。
  2. 在 `TurnFooter`（`!working` 时）新增紧凑的 `TurnFileOutputs` 内联文件条，直接复用 `deriveOutputs` + `ActivityFileChip` + `useFilePreviewStore((s) => s.openPreview)`，不订阅易抖动的 `SessionPanelContext`。
- **反转条件**：若未来所有外部 Harness 均收敛为统一标准工具名与 `metadata.files` 协议，可精简别名映射。

---

## ADR-9：Phase 2.5 坚持“宁缺毋滥、零死链”，以 `instance_url` 引导承接动态广场服务

- **状态**：已锁定（2026-12-02）
- **背景**：2026-12-02 对 `cn-catalog.ts` 全量 24 张非飞书卡片的 DNS/HTTP/官方文档审计暴露 3 个 NXDOMAIN 域名（`mcp.cloud.tencent.com`、`mcp.qiniu.com` 等）、多条猜测 404 URL（`docs.qq.com/mcp`、`mcp.coze.cn/mcp`、`flomoapp.com/iwh/mcp`）、1 处鉴权归组错误（`tencent_lbs` 为 `?key=` 直连非 Bearer 广场）以及魔搭/百炼/腾讯云动态实例 URL 不可静态硬编码的事实。
- **决策**：
  1. 修正所有已核实官方远程端点与鉴权（腾讯文档 `docs.qq.com/openapi/mcp`、腾讯位置服务 `?key=`、Flomo `flomoapp.com/mcp`、高德 `mcp.amap.com/mcp`、百炼真实 slug）。
  2. 引入 `cnSetup.mode = 'instance_url'` 与服务端 `HTTPS + allowedHosts + SSRF` 校验，用清晰引导卡承接阿里云百炼自定义 MCP、魔搭 ModelScope 广场、腾讯云 MCP 广场。
  3. 移除无公开可用远程 MCP 端点的死链卡（`qiniu`、`coze`、`wps` 及错误静态广场占位），保证目录里每张卡片 100% 真实可用。
- **反转条件**：当某被移除厂商上线官方公开远程 MCP 或我们为其补齐 `cn.mcp.kortix.com/<service>` 进程内适配器时，重新上架。

---

## ADR-10：Phase 3 国内 IM Channels 分波落地（Wave 1 飞书长连接优先，Wave 2 钉钉 + 企微）

- **状态**：已锁定（2026-12-02）
- **背景**：飞书已有本地真凭据（`FEISHU_APP_ID`/`FEISHU_APP_SECRET`）且 WebSocket 长连接免公网回调、免固定 IP；钉钉与企业微信强依赖固定公网出口 IP 白名单与企业管理后台配置。
- **决策**：
  1. 复用现有 `apps/api/src/channels/core/` 会话/审批/线程/访问控制骨架及 `discord/gateway.ts` 长连接保活范式。
  2. Wave 1 率先交付 CN Channel 通用注册扩展与 **飞书 Channel**（WebSocket 长连接 + 单聊/群聊 `@Bot` + 线程回复 + Interactive Card 审批按钮），并用真实飞书凭据完成真机验收。
  3. Wave 2 接着交付 **钉钉 Channel**（Stream 长连接 + 互动卡片）与 **企业微信 Channel**（HTTP `GET`/`POST` + SHA1 + AES-256-CBC + 固定出口代理）。
- **反转条件**：无（增量分波交付风险最低且完全兼容）。

---

## ADR-11：Phase 3 Wave 2 钉钉 Stream 与企业微信 HTTP AES-CBC 沿用零外部 SDK 模式

- **状态**：已锁定（2026-12-04）
- **背景**：钉钉 Stream 协议为标准 JSON-over-WebSocket（`/v1.0/gateway/connections/open` + JSON 帧），企业微信回调为标准 SHA1 + AES-256-CBC（32 字节 PKCS#7）XML 报文。引入厂商重型 SDK 会增加传递依赖并触发 `.npmrc` 冷却与审计约束。
- **决策**：复用 Node/Bun 原生 `WebSocket` 与 `node:crypto` 实现零依赖钉钉 Stream 网关（`apps/api/src/channels/dingtalk/`）与企业微信 AES-256-CBC 回调加解密（`apps/api/src/channels/wecom/`），完全复用 `channels/core/*` 与飞书 Channel 验证通过的安全边界（事务锁、写范围约束、fail-closed 审批、仅返回 `access_request_count`）。
- **反转条件**：无。

---

## ADR-12：中国企业核心业务系统（ERP/财务/CRM/合同/HR/电商）统一经 `cn.mcp.kortix.com` 内置套件 + 风险审批落地

- **状态**：已锁定（2026-12-04）
- **背景**：金蝶、用友、纷享销客、e签宝、Moka、聚水潭、有赞、云效、禅道、TAPD 均为中国企业高频核心系统，多数没有免审个人测试号但拥有成熟的开放 REST API 与特定签名/换票协议（如用友 HMAC-SHA256、聚水潭 MD5 签名、有赞 `silent` 令牌、禅道自部署实例）。
- **决策**：不新增 `ActionBinding`，在 `apps/api/src/connectors/cn/` 新增 10 个薄进程内 MCP 适配器并统一上架 `cn-catalog.ts`；所有涉及财务审核/过账、合同发起/撤销、Offer 录用、订单发货/退款的工具强制标记 `destructiveHint: true`，天然接入飞书/钉钉/企微卡片审批门禁；自部署实例（禅道/金蝶）强制复用 `validateCnInstanceUrl` SSRF 校验。
- **反转条件**：当对应厂商上线稳定公开远程 MCP 时，平滑切换至官方远程端点。
