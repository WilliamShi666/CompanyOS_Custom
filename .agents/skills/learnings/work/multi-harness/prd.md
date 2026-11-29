# 产品需求文档 (PRD)：Multi-Harness Agent OS

**版本**：v1.0（架构定稿版）  
**状态**：Planned（Phase 0–Phase 3 规划完成）  
**更新日期**：2026-11-29  

---

## 1. 问题陈述与产品目标

### 1.1 背景与问题
1. **Roys Alpha 核心卖点缺失**：Roys Alpha（宣传视频 `01:44–02:07` 与 `01:19–01:36`）已实现在同一项目内让用户自由选择多种 Harness 与模型、多会话并行执行、并查看多智能体协同过程；而功能更先进的 Kortix CompanyOS 当前仍强绑定单一内置 `pi` 运行时，用户无法选用 Claude Code、Codex、DeepSeek Harness 或 Hermes。
2. **模型接入诉求**：需要通过 **AICodeWith**（`https://api.aicodewith.com`）统一聚合网关快速供给多模型（Anthropic Claude、OpenAI Codex/GPT、DeepSeek 等），并保持对未来多供应商与团队共享订阅池的扩展性。
3. **跨 Harness 记忆割裂**：当同一用户或同一团队在同一工作区内分别使用 Claude Code、Codex、DeepSeek Harness 完成不同任务时，后续会话无法自然检索并接力前序会话改过的文件、做过的决策与输出结论。
4. **企业级可用性要求**：多 Harness 引入外部常驻/短生命周期子进程、多智能体扇出与长程执行，若沿用 Demo 式直连或粗糙超时，极易引发连接池耗尽、僵尸进程 OOM、30 分钟以上长程 SubAgent 被误杀、以及线上故障无法定位等问题。

### 1.2 产品目标与核心 SLO 指标

| 指标维度 | 目标值 (SLO) |
|---|---|
| **网关附加延迟 (`prep_ms`)** | P50 ≤ 40 ms，P95 ≤ 150 ms（不含上游模型耗时） |
| **热沙盒首字延迟开销 (TTFT Overhead)** | P95 ≤ 350 ms（API → `kortixd` → Harness → Gateway） |
| **跨 Harness PG 全文检索延迟** | 100 万索引行 + 50 并发检索下：P50 ≤ 80 ms，P95 ≤ 300 ms，P99 ≤ 800 ms |
| **检索索引滞后** | 100 活跃会话并发写入下：P95 ≤ 5 s（正常 < 2 s） |
| **长程 SubAgent 误杀率** | 持续活跃（有进展心跳）运行 30+ 分钟的 SubAgent **0 误杀** |
| **三层 RBAC 隔离漏洞** | 跨租户、跨私有空间、无人值守越权检索 **0 泄露** |
| **线上故障定位时效** | 凭 `session_id` 或 `trace_id` 执行 3 条标准 SQL，**≤ 5 分钟**定位至具体跳点与错误码 |
| **4 小时稳态压测（Phase 3）** | 200 并发混合 Harness 会话 + 500 rpm 网关流量：0 OOM 意外杀进程、0 僵尸进程组、可用性 > 99.9% |

---

## 2. 6 个标准 Harness 产品矩阵

| 展示名 | 内部 ID | 目标人群与典型场景 | 满血原生能力与预装插件 | 默认线协议 (`supportedApis`) |
|---|---|---|---|---|
| **Roys Alpha** | `pi` | 复杂编排、长期目标、工作流自动化、企业连接器重度用户 | 全部 13 个 CompanyOS 定制扩展（`workflow`、`subagents`、`codemode`、`kortix-context-record`、`goal-mode`、`follow-through`、`agent_teams` 等） | `openai-chat`, `anthropic-messages`, `openai-responses` + `claude-agent` |
| **Pi** | `pi-minimal` | 追求极简提示词、低干扰、快速编码基准测试的用户 | 纯净 Pi 核心循环 + 基础读写/终端工具 + `llm-proxy` + 日志持久化 + 跨会话检索 | `openai-chat` |
| **Claude Code** | `claude-code` | 习惯 Anthropic 原生工作流、复杂代码库重构与 Claude Agent Teams 协作 | 原生全部工具、`Agent` 子智能体、Claude Agent Teams、`CLAUDE.md`、Skills、`cache_control` 与 thinking 签名完整透传 | `anthropic-messages` |
| **Codex** | `codex` | OpenAI Responses 推理重度编码、多轮加密思考、并行 `spawn_agent` | 原生 `codex app-server`、`wire_api = "responses"`、加密 `reasoning` 完整透传、`approval_policy` 与 `sandbox_mode` 配置 | `openai-responses` |
| **DeepSeek Harness** | `deepseek-harness` | DeepSeek 生态任务、多专家 Captain-Worker DAG 团队协作与超长会话 | 原生 4 模式（`standard`/`code`/`minimal`/`creator`）+ 镜像预装锁版本 `dsh-agent-teams`（DAG + 信箱）与 `billion-context`（超长压缩） | `openai-chat`, `anthropic-messages` |
| **Hermes** | `hermes` | 喜欢 Nous Research Hermes ACP 生态与多工具集编排的用户 | 原生 `hermes acp`、`delegate_task` 子智能体与可配 `enabled_toolsets` | `openai-chat`, `anthropic-messages`, `openai-responses` |

---

## 3. 详尽用户故事 (User Stories)

### A. Harness 与模型选择、AICodeWith 接入
1. 作为工作区成员，我希望在新建会话的输入框左下角看到 **Harness 选择器** 与 **模型选择器**，以便一键选择想用的驱动引擎与模型。
2. 作为非技术成员（运营/教研/产品），我希望平台在云端统一托管所有 6 个 Harness 的稳定版本，无需在本地安装 CLI、配环境变量或处理依赖冲突。
3. 作为用户，当我切换 Harness（例如切到 `Claude Code` 或 `Codex`）时，我希望模型选择器自动筛选出兼容该 Harness 线协议的模型并自动切换默认推荐模型，确保“选一个就能开跑、不报协议错”。
4. 作为平台管理员，我希望在模型网关接入 **AICodeWith** 作为一级供应商，让团队使用统一密钥池即可调用 Claude、Codex/GPT 与 DeepSeek 模型，且原始 API Key 永不进入用户沙盒。
5. 作为高级用户，我希望在选中 DeepSeek Harness 时可通过配置弹窗选择原生模式（`standard`/`code`/`minimal`/`creator`）及预装插件（`dsh-agent-teams`、`billion-context`），而无需手动运行 `npm install`。
6. 作为项目维护者，我希望在 `kortix.yaml` 中为不同 Agent 配置默认 `harness` 与 `harness_options`，新开会话时自动继承。
7. 作为现有用户，我希望历史 `pi` 会话继续无缝运行并展示为 `Roys Alpha`，同时当我需要零额外扩展干扰时可以选择纯净版 `Pi`。

### B. 会话生命周期与并行体验
8. 作为用户，我希望在同一个项目侧边栏下同时开启 5 个分别使用 `Roys Alpha`、`Claude Code`、`Codex`、`DeepSeek Harness`、`Hermes` 的会话并各自独立并行运行，互不干扰。
9. 作为用户，我希望在项目侧边栏的每个会话行看到清晰的 Harness 徽标，并能按 Harness 过滤会话列表。
10. 作为用户，我希望在会话右侧面板顶部清晰看到当前会话的 `<Harness> · <Model>` 以及实时工具/终端输出。
11. 作为用户，我知道在 v1 中每个会话创建后 Harness 不可中途热切换（界面清晰只读提示），并可一键基于当前需求新建另一个 Harness 会话接力。
12. 作为团队主管，我希望在 Phase 3 的工作区看板（`/workspaces/[id]/sessions?view=board`）中同时分屏盯住 2–4 个不同 Harness 会话的实时进展。

### C. 跨 Harness 记忆与三层 RBAC 检索
13. 作为用户，我在同一个项目里先用 `Claude Code` 改完后端接口，随后新开一个 `Codex` 会话，我希望直接问 Codex“上午 Claude Code 改了哪些文件、接口契约是什么”，Codex 能自动检索历史记录并准确回答。
14. 作为同工作区同事，我希望我的 `Codex` 会话也能检索同一工作区下同事公开共享（`visibility = 'project'`）的 `DeepSeek Harness` 会话结论，实现团队成果复用。
15. 作为企业安全管理员，我希望检索严格遵守三层 RBAC：绝不跨租户/跨项目；绝不暴露未加入的私有频道或他人 DM；同事的 `private` 会话绝不被他人搜到；定时任务/触发器等无人值守 Agent 绝不偷看发起人的 `private` 会话；管理员在沙盒里的 Agent 也不能借管理员特权偷看他人私有会话。
16. 作为开发者，我希望通过 CLI 命令 `kortix sessions search` 与 `kortix sessions read` 在终端检索和拉取历史多 Harness 会话片段。

### D. 多智能体、DAG 可视化与防误杀监控
17. 作为用户，当 `Roys Alpha`、`Claude Code`、`Codex`、`DeepSeek Harness` 或 `Hermes` 派生多个子智能体并行工作时，我希望在右侧面板看到统一的 **Agents 并行列表**，展示每个子智能体的实时状态与当前正在执行的动作。
18. 作为用户，我希望点击列表里的任意一个子智能体，直接钻取查看它的实时输出与改动，并在底部发送纠偏指令（Steer），再一键通过面包屑返回团队总览，而不打断左侧主对话。
19. 作为使用 `dsh-agent-teams` 或 `Claude Code` Agent Teams 的用户，我希望右侧面板自动出现 **Task Graph** 标签并默认展示从左到右流转的交互式 DAG 依赖图，且点击任务卡片上的负责 Agent 可直接跳进它的实时工作画面。
20. 作为使用团队协同模式的用户，我希望在 **Activity / Mailboxes** 标签查看成员间的消息交接与状态变更，并对需要人工批准的 `held` 消息一键点击「允许/拒绝」。
21. 作为长程任务用户，当某个 SubAgent 诚实地跑测试或编译超过 30 分钟且仍在产生进展心跳时，我希望它**绝不被误杀**，状态持续显示 `working` 及已运行时间；只有当进程崩溃（如 OOM）或长时间完全无进展（`stalled`）时才精准提醒我并通知主 Agent 决策。

### E. 企业级稳定性、高并发与可观测性
22. 作为平台运维，我希望高并发检索绝不打垮数据库连接池（`DB_POOL_MAX = 10` 起步按比例限流 + 3 秒超时），异步索引写入绝不拖慢聊天主链路。
23. 作为平台运维，我希望当某个外部 Harness 进程崩溃或被停掉时，整个子进程树（`-pgid`）被连根清理，零僵尸进程残留。
24. 作为平台运维，我希望从 Web/API → `kortixd` → 外部 Harness → `llm-proxy` → `llm-gateway` → `AICodeWith` 的 8 跳全链路打通 `traceparent` 与 `harness_id`，线上出故障时能用 3 条 SQL 在 5 分钟内精准定位哪一跳出错。

---

## 4. UI / UX 核心交互规范

严格遵循 [kortix-design-system](file:///mnt/d/CompanyOS/.agents/skills/kortix-design-system/SKILL.md) 十条法则（细线边框无嵌套盒子、色彩仅表状态、元信息使用 `text-muted-foreground`、`tabular-nums` 计时、零加载闪烁）：

1. **Composer 双选择器**：左侧工具栏放置 `HarnessSelector` + `ModelSelector`；会话创建前可切换并附带轻量 `HarnessOptionsPopover`；创建后 `HarnessSelector` 锁定为只读徽标并带一键“换 Harness 新建会话”入口。
2. **自适应右侧团队面板 (`MultiAgentDetailPanel`)**：
   - 无多智能体时保持隐藏，零界面干扰。
   - **Tab 1 — `Agents`**：有子智能体/队友时显示。按紧急度分组：**Needs attention**（`waiting_approval` / `stalled` / `crashed` / `failed`）→ **Working**（`working` / `starting`）→ **Completed**（可折叠）。
   - **Tab 2 — `Task Graph`**：仅当存在任务拆解时自动出现；有 `depends_on` 依赖边时默认 70% 宽分屏展示零闪烁分层 DAG 图（支持拖拽平移与缩放），否则默认 List 视图。
   - **Tab 3 — `Activity / Mailboxes`**：仅当存在团队消息/交接事件时自动出现；待审批消息置顶。
3. **7 状态视觉语法**：`working`（绿）、`waiting_approval` / `stalled`（橙，非破坏性提醒）、`crashed` / `failed`（红）、`starting` / `completed`（中性灰元信息色）。

---

## 5. 分阶段交付与 Out of Scope

- **交付阶段**：Phase 0（底座契约 + AICodeWith + `Roys Alpha`/`Pi` + 基础监管/Trace）→ Phase 1（满血 `Claude Code` + `Codex` + 7 状态活性 + Web 核心 3 面）→ Phase 2（跨 Harness 记忆 + 三层 RBAC 检索 + CLI）→ Phase 3（`DeepSeek Harness` + `Hermes` + DAG/信箱 UI + 分屏看板 + 规模化压测加固）。
- **明确 Out of Scope**：v1 单会话中途热切换 Harness；Phase 2 引入独立向量数据库/重型多路 RAG/Reranker 模型；强制依赖 Redis；向原上游仓库提 Issue。
