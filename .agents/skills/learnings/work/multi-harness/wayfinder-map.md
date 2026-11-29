# Wayfinder 决策地图：Multi-Harness Agent OS

本文件采用本地 Markdown 形式追踪 `multi-harness` 专题的 Wayfinder 决策地图。遵循项目规范，所有决策记录与文档全部沉淀在本目录内，不向原上游仓库创建外部 GitHub Issue。

## Destination

为 Kortix CompanyOS 二次开发交付一套**生产级多 Harness、多模型、可跨 Harness 检索历史、具备统一多智能体/DAG 可视化与企业级高并发观测能力**的完整规划、Spec、架构与验收文档集（覆盖 Phase 0–Phase 3），使后续工程团队能够零歧义按阶段落地实施，杜绝在错误架构上实现正确功能。

## Notes

- **适用领域**：多 Harness 沙盒运行时（`kortixd`）、统一模型网关（`apps/llm-gateway` + `packages/llm-gateway`）、PostgreSQL 跨会话检索与 RBAC（`apps/api` + `packages/db`）、Web 多智能体/DAG 界面（`packages/ui` + `apps/web`）、契约与 SDK（`packages/api-contract` + `packages/sdk` + `packages/manifest-schema` + `apps/cli`）。
- **关联 Skills**：`grilling`、`domain-modeling`、`codebase-design`、`sdk`、`migration`、`kortix-design-system`、`testing`、`dotenvx-secrets`、`learnings`。
- **硬性约束**：
  - 严禁向任何文件写入真实 API Key、客户数据或 PII。
  - 严禁创建顶层 `docs/` 目录或引用其路径（受 `tests/unit/no-docs-tree.test.ts` 门禁约束）。
  - 数据库连接池默认基线按 `DB_POOL_MAX = 10` 规划，搜索信号量按比例动态计算。

## Decisions so far

- [Q1–Q7 顶层目标与边界对齐](discussions.md#round-1--顶层目标与边界对齐)：本地文档落盘、原生执行回路 + MCP 桥接 + `llm-proxy`/`llm-gateway` 代发、会话级不可变 Harness、AICodeWith 接入、PG 原生检索。
- [Q8–Q12 6 Harness 分工与检索定位](discussions.md#round-2--6-harness-分工与检索定位)：确立 `Roys Alpha`(`pi`)、`Pi`(`pi-minimal`)、`Claude Code`、`Codex`、`DeepSeek Harness`、`Hermes`；镜像预装锁版本；三层 RBAC；Phase 2 聚焦 PG 原生 FTS 并预留扩展 seam。
- [ADR-1：`Roys Alpha` (`pi`) 与纯净 `Pi` (`pi-minimal`) 共用引擎按 Profile 拆分](decisions.md#adr-1roys-alpha-pi-与纯净-pi-pi-minimal-共用引擎按-profile-拆分)：参数化 `PiRuntimeProfile`，零代码复制。
- [ADR-2：满血 `Claude Code` 独立适配器与现有 `pi/claude/` 隔离](decisions.md#adr-2满血-claude-code-独立适配器与现有-piclaude-隔离)：新建 `src/harness/claude-code/`，保留 `pi/claude/` 兼容 Roys Alpha 订阅模型模式。
- [ADR-3：`packages/llm-gateway` 同协议直通快路径](decisions.md#adr-3packagesllm-gateway-同协议直通快路径)：保留 Anthropic `cache_control`/thinking 签名与 Codex 加密 `reasoning`。
- [ADR-4：基于 `on_behalf_of` 的只读三层 RBAC 跨 Harness 检索](decisions.md#adr-4基于-on_behalf_of-的只读三层-rbac-跨-harness-检索)：兼顾同用户交互无缝接力、团队共享互通与无人值守最小权限。
- [ADR-5：独立投影表 `session_log_search_entries` + 异步队列写入](decisions.md#adr-5独立投影表-session_log_search_entries--异步队列写入)：`kortix.job_queue` + `pg-broadcast` 快速唤醒，保护写入热路径与未来卷迁移。
- [ADR-6：可靠性底盘前置 Phase 0/1、规模化加固放 Phase 3](decisions.md#adr-6可靠性底盘前置-phase-01规模化加固放-phase-3)：先筑进程组监管、心跳、超时、8 跳 Trace，后做全局配额/限流/分区/压测。
- [ADR-7：副作用工具幂等 WAL 与单 Harness 单压缩归属](decisions.md#adr-7副作用工具幂等-wal-与单-harness-单压缩归属)：防止崩溃重放双发与双压缩。
- [ADR-8：零新增依赖的分层拓扑 DAG 渲染器](decisions.md#adr-8零新增依赖的分层拓扑-dag-渲染器)：纯 TS `dag-layout.ts` + HTML/SVG 混合画布，流式零闪烁。
- [ADR-9：跨 Harness 统一支持同沙盒与独立云沙盒多智能体调度](decisions.md#adr-9跨-harness-统一支持同沙盒-same-与独立云沙盒-separate-多智能体--agent-teams-调度)：通过 `HarnessMcpBridge` + `cloud-team-bridge.ts` 与 `subagent_isolation` 让全部 6 个 Harness 均可按需将子智能体/团队成员调度到独立云沙盒运行。

## Not yet specified

以下属于明确在远期演进范围内的 **Fog of war**，当前不拆分为实现票据，待核心 Phase 0–3 落地后再按需开启新 Map：

- **团队共享 Pro / Max OAuth 套餐订阅池**：向团队统一共享第三方厂商订阅账号的轮换配额、会话亲和与风控策略（`FirstClassProviderAdapter` 已预留扩展口）。
- **可选语义检索 / Rerank 精排扩展**：当未来存在跨知识库或高模糊语义召回诉求时，在 `SessionRetriever` 与 `SearchScorer` 接口后接入 `pgvector` 或独立 Reranker。
- **会话内原地热切换 Harness**：基于 `switch-preflight` 与状态无损降级转换，允许在同一 `session_id` 内热切换 Harness（v1 采用新建/Fork 会话 + 跨会话检索替代）。
- **多层级沙盒基础镜像拆分**：若 6 个 Harness 工具链打包后单镜像体积超出沙盒提供方快照上限，则拆分为公共底层镜像 + 按 Harness 挂载层。

## Out of scope

- 向原上游 Kortix CompanyOS 仓库提交任何 Issue 或 PR。
- v1 同一会话内多 Harness 原地混跑/热切换。
- Phase 2 引入独立向量数据库（Milvus/Qdrant）、重型多路 RAG 召回管线或独立 Reranker 推理服务。
- 强依赖 Redis 作为 API/Gateway 运行的前提条件（仅保留 `RateLimiterStore` 可选适配器接口）。
