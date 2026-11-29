# 需求对齐与架构讨论纪要 (Discussion Log)

本纪要记录 `multi-harness` 专题从需求发起、视频分析、两轮架构追问、三路 Gemini 4 架构师专项评审到最终方案拍板的全过程，供后续开发团队追溯“为什么这么设计”。

---

## 背景输入与基准事实（2026-11-28 ~ 2026-11-29）

1. **参考视频**：`Roys-Alpha-promo-v4.mp4`
   - `01:44–02:07`：输入框左下角两级选择（Harness + 模型）、同项目多会话各用不同 Harness 并行、侧边栏 Harness 徽标、右侧电脑/终端面板显示 `<Harness> · <Model>`、多 Harness 并行总览看板、平台统一托管免本地折腾。
   - `01:19–01:36`：“影分身”多智能体并行执行面板、实时点击钻取单个专家工作区、状态汇聚报告。
2. **代码库基准摸底（含 GitNexus 图谱与源码实查）**：
   - `apps/kortix-sandbox-agent-server` 已具备四层架构与 `HarnessDefinition` / `HarnessService` 端口契约，但仅注册了 `pi`，且 `apps/api` 硬编码 `KORTIX_HARNESS: 'pi'`。
   - `kortix.session/2`（`session_logs` / `session_log_threads` / `session_log_messages` / `session_log_blobs`）已具备多 Harness 规范化结构，但缺少 PG 跨会话全文检索索引与跨会话检索工具。
   - `apps/llm-gateway` + `packages/llm-gateway` 已支持多模型路由与密钥隔离，但缺少 `AICodeWith` 一级多协议接入及同协议无损直通快路径。
   - `packages/ui` 与 `apps/api` 已具备 ~70% 多智能体底座（`EasyPanel`、`SubagentPanel`、`session_tasks`、`session_peer_messages`、`SessionsBoard`），缺少面向 6 个 Harness 的统一投影归一化、7 状态防误杀活性状态机与零闪烁 DAG 图。

---

## Round 1 — 顶层目标与边界对齐

- **Q1（文档落盘）**：全部设计文档置于 `.agents/skills/learnings/work/multi-harness/`（本地 Wayfinder 地图），不向原上游仓库建 Issue，未来在自有二次开发仓库承接。
- **Q2（目标 Harness 与 Pi 定位）**：经代码核查确认内置 `pi` 含 13 个重型定制扩展，故保留增强版并展示为 **Roys Alpha**（内部 ID `pi`），新增纯净极简版 **Pi**（`pi-minimal`）；同时规划 **Claude Code**、**Codex**、**DeepSeek Harness**（含 4 模式与 `dsh-agent-teams`、`billion-context`）、**Hermes**。
- **Q3（外部 Harness 运行哲学）**：确立「**原生执行回路 + 原生 MCP/Plugin 桥接平台工具 + `llm-proxy` / `llm-gateway` 统一代发**」，接入满血版 Harness，严禁阉割原生工具或能力。
- **Q4（会话生命周期）**：v1 实行「单会话单 Harness 不可变」，跨 Harness 接力通过「新建/Fork 会话 + 跨 Harness 检索」解决。
- **Q5（AICodeWith 接入）**：将 `https://api.aicodewith.com` 接入为 `llm-gateway` 一级 Provider（密钥走安全托管，绝不落盘明文），并在模型选择器按所选 Harness 的协议能力筛选与路由（“选一个就能开跑、不报错”）。
- **Q6（跨 Harness 记忆）**：参考 Obelisk 检索思路但不引入 SQLite，直接在统一 PostgreSQL `kortix.session/2` 之上构建检索能力，并严格保证企业多租户与工作区权限隔离。
- **Q7（端侧优先级）**：Web 核心 3 面 + SDK/API 契约 + `kortix.yaml` 纳入核心阶段，CLI 紧随其后，多 Harness 并行总览看板置于 Phase 3。

---

## Round 2 — 边界收口、企业级校准与架构师评审

- **Q8–Q10（命名、插件治理、三层 RBAC）**：锁定 6 个 Harness 标准 ID 与兼容映射；锁定“沙盒镜像预装锁版本 + 声明式 `harness_options` 开关”（禁运行时未审计 `npm install`）；锁定三层 RBAC 规则（同时明确：同工作区团队共享会话支持同事之间跨 Harness 互查，个人 `private` 会话仅本人交互会话可跨 Harness 自查）。
- **Q11（检索范围校准）**：用户明确校准——CompanyOS 是 **Agent OS 平台而非独立知识库 RAG 产品**，Phase 2 严格聚焦 PostgreSQL 原生 FTS + 结构化过滤，仅预留极简扩展接口（`SessionRetriever` / `SearchScorer`），不引入重型多路 RAG 或 Reranker 模型。
- **DB 连接池与 SubAgent 长程防误杀修正**：
  - 将数据库连接池默认基线从 6 调升至 **`DB_POOL_MAX = 10`**（且检索信号量按比例动态计算 `max(2, floor(poolMax * 0.3))`）。
  - 纠正“30 分钟硬杀 SubAgent”方案，升级为 **“双时钟活性心跳 + 7 状态明确可见”**：只要 SubAgent 持续产出（Token/工具/进程输出），绝不因耗时超过 30 分钟被误杀；仅对具体卡死工具做硬超时，并将 `stalled` / `crashed` / `working` 状态同时推送给主 Agent 与前端 UI。
- **三路 Gemini 4 架构师 Proposal 交叉审视与最终拍板**：
  - 发现并解决 5 个源码级深坑：Gateway 双向翻译丢字段（→ ADR-3 同协议直通）、`llm-proxy` 漏剥 `x-api-key`、受管 `agentSessionStanding` 误伤本人跨 Harness 自查（→ ADR-4 `on_behalf_of` 只读口子）、主表直接建 GIN 堵连接池与撞车 `stateless-sessions`、外部进程树僵尸/工具假死/流超时 90 分钟/Trace 断档。
  - **ADR-5 拍板**：选 **方案 B（异步 `kortix.job_queue` + `pg-broadcast` 快速唤醒）**，1–2 秒内入检索表，绝不阻塞聊天主链路。
  - **ADR-6 拍板**：选 **方案 A（底盘前置 Phase 0/1，规模化配额/限流/压测放 Phase 3）**。
  - **ADR-8 拍板**：统一多智能体与 DAG 前端可视化复用现有 `EasyPanel`/`SubagentPanel`/`SessionsBoard`，新增零依赖、零闪烁 `dag-layout.ts` + `TaskDagGraph.tsx`。
