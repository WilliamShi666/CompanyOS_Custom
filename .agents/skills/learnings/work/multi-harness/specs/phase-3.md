# Phase 3 Spec：`DeepSeek Harness` + `Hermes`、DAG/信箱 UI 与规模化加固

## 问题与目标

在 Phase 1–2 稳定运行的基础上，Phase 3 补齐剩余两个满血 Harness（`DeepSeek Harness` 及其团队/超长上下文插件、`Hermes`），上线基于统一投影的 **交互式 Task DAG 依赖图**、**团队信箱动态** 与 **工作区多 Harness 分屏总览**，并完成企业级高并发规模化加固与 4 小时稳态压测验收。

---

## 核心功能与行为契约

### 1. 满血 `DeepSeek Harness` (`deepseek-harness`) 与 `Hermes` (`hermes`)
- **`deepseek-harness` 适配器**：
  - 托管预装锁版本的 `dsh` Cordis 引擎与插件目录，通过 `harness_options.mode` 原生切换 `standard` / `code` / `minimal` / `creator` 四种模式。
  - 通过 `harness_options.plugins` 按需启用镜像预装的 `@nanmicoder/dsh-agent-teams`（Captain-Worker 团队 + DAG 任务拆解 + 成员信箱）与 `ranxianglei/billion-context`（专属压缩归属，禁用 `kortix-context-record`，>256KB 检查点自动走 S3 blob 卸载，见 ADR-7）。
- **`hermes` 适配器**：
  - 托管镜像预装的 `NousResearch/hermes-agent`（`hermes acp` JSON-RPC），透传 `harness_options`（`profile`、`enabled_toolsets`），原生 `delegate_task` 归一化为子智能体投影，并通过 ACP `mcpServers` 挂载 `HarnessMcpBridge`。

### 2. 交互式 Task DAG、团队信箱与工作区并行总览 UI
- **Tab 2 — `Task Graph` (ADR-8)**：
  - 仅当 `projection.capabilities.has_tasks === true` 时自动显示；存在 `depends_on` 依赖边时默认 70% 宽分屏展示由纯 TS 排版引擎（`dag-layout.ts`）驱动的从左到右 HTML+SVG 交互式 DAG 图（拓扑不变时状态更新零重排、零闪烁），无依赖边时默认纯清单视图。
  - 点击 DAG 节点上的负责 Agent 标签可直接跳转至该子智能体的实时工作画面（带 `← Task Graph` 面包屑）。
- **Tab 3 — `Activity / Mailboxes`**：
  - 仅当存在团队通信/交接事件时自动出现；需人工批准的 `held` 消息置顶展示「允许 / 拒绝」内联操作。
- **工作区多 Harness 并行总览 (`SessionsBoard`)**：
  - 升级 `/workspaces/[id]/sessions?view=board`：增加 Harness 列与过滤、`stalled`/`crashed` 异常分组置顶，以及 **2–4 窗格实时 Split Peek 分屏**，同屏并行盯防多个不同 Harness 会话。

### 3. 企业级高并发规模化加固 (ADR-6)
- **四级加权并发准入 (`SandboxAdmissionGate`)**：在沙盒分配与云端派生前基于 Postgres 原子校验项目/账户/Harness 加权配额（`pi`/`pi-minimal`/`hermes` = 1.0，`claude-code`/`codex` = 1.5，`dsh` = 2.0，开启 `dsh-agent-teams` = 3.0）及全局上限，超额秒拒 `429`。
- **跨副本分层限流 (`RateLimiterStore`)**：网关采用 L1 本地切片 + L2 `UNLOGGED` PG 表批量续租（零 Redis 强依赖，保留可选 Redis 适配器），并按 `(provider, protocol, credential)` 实施 `UpstreamConcurrencyGate` AIMD 自适应并发控制与交互优先/后台降级队列。
- **长程存储治理**：`session_log_search_entries` 按月范围分区 + autovacuum 调优；各 Harness 原生状态目录配额清理；单会话超 25,000 条消息触发冷数据 S3 JSONL 归档。
- **5 分钟 RCA 运维体系**：固化 3 条标准排障 SQL 与监控告警面板。

---

## 测试 Seam 与退出标准

- `dag-layout.test.ts` 单测：链式、菱形扇出扇入、多连通分量、50 节点 < 5ms、环路兜底与状态更新坐标零偏移。
- `agent-browser` 渐进式披露验真：Codex 自动隐藏 Task Graph 标签；`dsh-agent-teams` 8 节点菱形 DAG 自动展开 70% 宽分屏与 3 标签页；团队信箱内联审批生效。
- 企业级 4 小时多副本稳态压测（API×4, Gateway×2, Worker×1, 200 并发混合会话, 500 rpm 流量）与滚动发布混沌演练全部达标。
