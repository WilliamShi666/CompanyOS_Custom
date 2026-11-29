# 架构决策记录 (ADRs)

本文件记录 `multi-harness` 专题中所有高反转成本或存在真实架构权衡的核心决策。日期：**2026-11-29**。

---

## ADR-1：`Roys Alpha` (`pi`) 与纯净 `Pi` (`pi-minimal`) 共用引擎按 Profile 拆分

- **背景**：核查 [runtime.ts](file:///mnt/d/CompanyOS/apps/kortix-sandbox-agent-server/src/harness/pi/runtime.ts)（3,331 行）与 [host.ts](file:///mnt/d/CompanyOS/apps/kortix-sandbox-agent-server/src/harness/pi/extensions/host.ts) 确认，CompanyOS 内置 `pi` 叠加了 13 个定制扩展，并非纯净 Pi。用户要求保留完整增强版并展示为 **Roys Alpha**，同时提供纯净极简 **Pi** 作为独立可选 Harness。
- **备选方案**：
  - **方案 A**：将 `src/harness/pi/` 整目录复制为 `src/harness/pi-minimal/` 并删减扩展。
  - **方案 B（选定）**：在 `src/harness/pi/` 内引入 `PiRuntimeProfile: 'full' | 'minimal'` 参数，由 `src/harness/pi/service.ts` 导出 `piDefinition`（`id: 'pi'`）与 `piMinimalDefinition`（`id: 'pi-minimal'`），并在 `src/harness/harness.ts` 注册。
- **决策依据**：`pi/runtime.ts` 包含经过充分验证的 `SessionLogPort`、restore、turn relay、瞬态重试与 `llm-proxy` 集成逻辑。复制 3,331 行代码会导致双倍维护成本和静默漂移；而 `minimal` 档位只需门控跳过 13 个重型扩展与项目包拉取，即可零代码重复地获得 100% 一致的持久化与稳定性。
- **影响与约束**：`pi-minimal` 仅暴露原生工作区工具、`kortix_session_search`/`kortix_session_read` 与基础压缩；历史 `'pi'` 会话 100% 向后兼容。
- **反转条件**：未来若 `Roys Alpha` 与纯净 `Pi` 的核心循环分叉到无法共用 `PiRuntime` 状态机时，可将公共底座下沉至 `src/harness/shared/` 后再拆分。

---

## ADR-2：满血 `Claude Code` 独立适配器与现有 `pi/claude/` 隔离

- **背景**：现有 [src/harness/pi/claude/](file:///mnt/d/CompanyOS/apps/kortix-sandbox-agent-server/src/harness/pi/claude/provider.ts) 仅将 `@anthropic-ai/claude-agent-sdk` 用作 `pi` 内部的单步模型执行器，显式禁用了 Claude 原生工具、Skills、Hooks、Memory、`CLAUDE.md` 与原生压缩。用户明确要求接入的 `Claude Code` 必须是**满血原生版**。
- **备选方案**：
  - **方案 A**：修改 `src/harness/pi/claude/`，通过开关开启原生工具与子智能体。
  - **方案 B（选定）**：保持 `src/harness/pi/claude/` 原封不动（继续服务 `Roys Alpha` 的 `claude-agent/<id>` 订阅模型模式），新建独立适配器目录 `apps/kortix-sandbox-agent-server/src/harness/claude-code/`。
- **决策依据**：`pi/claude/` 的架构前提是“Pi 掌管主循环、Claude 只做单步推理并把工具调用阻塞回传给 Pi 代理执行”（见 `pending.ts`）。若强行改造，既极易破坏现有 `Roys Alpha` 订阅模式，又无法自然承载 Claude Code 原生并发工具、原生 SubAgent 与 Agent Teams。
- **影响与约束**：需在 `apps/kortix-sandbox-agent-server/eslint.config.mjs` 的 `ADAPTERS` 中新增 `claude-code` 并更新 `scripts/check-architecture.mjs` 与 `ARCHITECTURE.md`。

---

## ADR-3：`packages/llm-gateway` 同协议直通快路径

- **背景**：核查 [anthropic-messages.ts](file:///mnt/d/CompanyOS/packages/llm-gateway/src/ingress/anthropic-messages.ts) 与 [openai-responses.ts](file:///mnt/d/CompanyOS/packages/llm-gateway/src/ingress/openai-responses.ts#L125-L130) 发现，现有网关会把 `/v1/messages` 与 `/v1/responses` 先降级翻译成 OpenAI `chat/completions` 再经 AI SDK 转回上游，直接丢弃 Anthropic `cache_control` / thinking 签名以及 Codex 加密 `reasoning` 块。
- **备选方案**：
  - **方案 A**：扩展现有 AI SDK 双向翻译器以尝试无损透传所有供应商私有扩展字段。
  - **方案 B（选定）**：在 `packages/llm-gateway/src/pipeline/` 增加 **Direct Same-Protocol Fast-Path**（借鉴现有 [passthrough.ts](file:///mnt/d/CompanyOS/packages/llm-gateway/src/claude-code/passthrough.ts) 模式）：当入口线协议与上游目标协议匹配时（`/v1/messages` → Anthropic；`/v1/responses` → OpenAI Responses），完成鉴权、计费预占、限流、熔断与流式 Token 观测后原样转发 Body 与 SSE 流；仅当跨协议调用时走现有翻译层。
- **决策依据**：AI SDK 抽象层天然是最大公约数，强行靠翻译保留上游最新私有字段会持续滞后且脆弱；直通快路径能 100% 保证满血 Claude Code 的 Prompt Cache 命中率与满血 Codex 的推理链路完整性。

---

## ADR-4：基于 `on_behalf_of` 的只读三层 RBAC 跨 Harness 检索

- **背景**：按 [session-visibility.ts](file:///mnt/d/CompanyOS/apps/api/src/projects/lib/session-visibility.ts#L496-L502)，受管 Agent 的沙盒 `KORTIX_TOKEN` 会触发 `agentSessionStanding`，导致同一用户在同项目下新开的 Codex `private` 会话无法检索自己之前开的 Claude Code `private` 会话；而团队共享会话（`visibility = 'project'`）则应当支持同工作区同事跨人、跨 Harness 互查。
- **备选方案**：
  - **方案 A**：往每个沙盒额外注入一枚人类全局 PAT。
  - **方案 B**：对所有 `agent_session` 凭证全局放开 `private` 会话可见性。
  - **方案 C（选定）**：在只读检索与只读日志路由上新增 `interactiveSameUserRead: true`，严格复用 [on-behalf-of.ts](file:///mnt/d/CompanyOS/apps/api/src/projects/lib/on-behalf-of.ts) 机制：仅当满足 5 项实时核验条件（沙盒绑定的 `agent_session`/session-`pat`、`token.sessionId === boundCredentialSessionId`、非缓存的最新 `account_tokens.on_behalf_of_user_id === loaded.userId`、`callerSession.origin === 'user'`、以及强制 `canManageProject: false, accountSessionOversight: false`）时，允许只读本人 `private` / `restricted` 会话；团队 `project` 会话对同工作区可见成员始终开放；无人值守/触发器/多人介入会话因 `on_behalf_of` 为 `NULL` 自动回落至最小权限。
- **决策依据**：方案 A 违反沙盒最小权限原则（一旦泄露可越权写操作）；方案 B 会导致定时任务偷看个人私有会话；方案 C 复用了平台既有且一经他人/定时任务介入即自动清空的加密级身份标记，实现了“同工作区共享互查 + 本人多 Harness 接力 + 无人值守隔离 + 禁止管理员越权”。

---

## ADR-5：独立投影表 `session_log_search_entries` + 异步队列写入

- **背景**：`apps/api` 数据库连接池基线调为 `DB_POOL_MAX = 10`（仍属稀缺资源），且平台远期规划（[stateless-sessions](../stateless-sessions/README.md)）拟将原始聊天记录迁出 PG 移入 Platinum 卷。核心架构师曾提议在 `session-log-ingest` 事务内同步写投影表，而可靠性架构师担忧 6 个 Harness 高频写入时 `GIN` pending-list flush 会拖慢主链路。
- **备选方案**：
  - **方案 A**：在 `session_log_messages` 上直接建 `tsvector` GIN 索引，或在同一写入事务内同步 upsert 投影表。
  - **方案 B（选定）**：建独立投影表 `kortix.session_log_search_entries`，在 `session-log-ingest.ts` 提交主记录后，向现有持久化队列 `kortix.job_queue` 入队并通过 `pg-broadcast` 快速唤醒后台消费者异步建索引（正常延迟 <1–2 秒），仅索引已落定（`status !== 'streaming'`）、非系统上下文、经过 `RUNTIME_AUDIT_SECRET_VALUE_RE` 脱敏的 `≤16KB` 文本与 `file_paths text[]`，并设置 `gin_pending_list_limit = 4MB`。
- **决策依据**：用户明确选择方案 B。异步投影将主链路写入与 GIN 维护彻底隔离，高并发下不阻塞聊天与 `turn_end`；独立投影表也使未来的卷存储迁移完全不破坏跨 Harness 检索能力。
- **反转条件**：若某特殊部署需要 0ms 强一致检索，可通过环境变量开关将单个低并发租户切换为同路径同步投影（复用同一 `extractSearchEntry` 纯函数）。

---

## ADR-6：可靠性底盘前置 Phase 0/1、规模化加固放 Phase 3

- **背景**：针对企业级高并发与高可用目标，核心功能与可靠性演进需要合理分期，防止后期重构 6 套适配器。
- **备选方案**：
  - **方案 A（选定）**：“底盘前置、规模化后置”——在 **Phase 0/1** 顺手落地下沉底盘（`HarnessSupervisor` `-pgid` 进程组清理、7 状态防误杀 SubAgent 活性心跳、工具硬超时与幂等 WAL、`breakerKey` 按 `protocol` 分片、`stream_idle_timeout` 收紧至 120s/300s、8 跳 W3C `traceparent` + Prometheus `/metrics`、`DB_POOL_MAX = 10` + 比例信号量）；将高并发规模化能力（`SandboxAdmissionGate` 四级加权配额、L1+L2 `RateLimiterStore`、`UpstreamConcurrencyGate`、月分区/冷归档、200 会话 4 小时压测与混沌演练）放在 **Phase 3**。
  - **方案 B**：Phase 0–2 只管功能跑通，所有可靠性工程统留 Phase 3。
- **决策依据**：用户明确选择方案 A。进程组、超时、Trace 与协议隔离属于“结构性预埋管线”，在写第一个外部适配器时就按标准契约落位成本最低；而全局配额、跨副本限流与分区归档属于可正交叠加的规模化层，适合在 Phase 3 集中压测验收。

---

## ADR-7：副作用工具幂等 WAL 与单 Harness 单压缩归属

- **背景**：外部 Harness 子进程可能因 OOM 或超时崩溃重启并重放最近一轮工具调用；同时 `Roys Alpha` 自带 `kortix-context-record`，`DeepSeek Harness` 可开启 `billion-context`，`Claude Code`/`Codex`/`Hermes` 各有原生压缩。
- **选定方案**：
  1. **副作用工具幂等 WAL**：所有带外部副作用的 MCP/平台工具（连接器调用、发信、Webhook、`git push`、云端 SubAgent 派生）以 `sha256(sessionId + ":" + turnMessageId + ":" + toolCallId)` 作为幂等键，在 `kortixd` 本地写入 `tool-results-wal.json` 并透传 `Idempotency-Key` 至 `apps/api`，崩溃重放直接返回缓存结果。
  2. **单 Harness 单压缩归属**：
     - `pi` / `pi-minimal` → `kortix-context-record`（零模型调用重置）；
     - `deepseek-harness`（开启 `billion-context`）→ `billion-context` 独占压缩，禁用 `kortix-context-record`，且 >256KB 检查点自动走 S3 blob 卸载；
     - `claude-code` / `codex` / `hermes` → 各自原生压缩并将摘要块规范写入 `kortix.session/2`（`kind: 'compaction'`）。

---

## ADR-8：零新增依赖的分层拓扑 DAG 渲染器

- **背景**：`DeepSeek Harness`（`dsh-agent-teams`）、`Claude Code` Agent Teams 与 `Roys Alpha` 团队模式均会产生带 `depends_on` 依赖边的任务 DAG，需要向非技术用户提供直观、实时不闪烁的交互图。
- **备选方案**：
  - **方案 A**：引入 `@xyflow/react` + `dagre` / `elkjs`。
  - **方案 B**：复用仓库内现有的 `mermaid` SVG 渲染。
  - **方案 C（选定）**：编写约 200 行纯 TypeScript 分层拓扑排版引擎（Kahn 拓扑排序 + 最长路径分层 + Barycenter 跨层交叉最小化，含环路安全兜底，`dag-layout.ts`）+ HTML/SVG 混合画布（`TaskDagGraph.tsx`），缩放平移直接复用 `packages/ui/src/primitives/mermaid-render.ts` 中的 `zoomAtPoint`。
- **决策依据**：Mermaid 在流式状态更新时会整棵重建 SVG DOM，导致画面闪烁、缩放位置丢失与点击事件失效；`@xyflow/react` 增加 ~200KB+ 体积且样式难以贴合 `kortix-design-system` 极简细线规范。方案 C 零新依赖，且只要任务拓扑不变，状态流式更新时节点 `(x, y)` 坐标 100% 恒定、零闪烁。

---

## ADR-9：跨 Harness 统一支持同沙盒 (`same`) 与独立云沙盒 (`separate`) 多智能体 / Agent Teams 调度

- **背景**：企业场景下多名员工同时开启 Agent Teams（如 5–10 个并行 Teammate），若全部挤在同一个沙盒/云电脑内运行，极易触发 cgroup 内存 OOM 或 CPU 争抢。现有 `Roys Alpha`（`pi`）通过 `subagents.ts` / `cloud-subagent.ts` 实现了单次调用可选 `session: 'same'`（同沙盒进程内）与 `session: 'separate'`（默认，独立云端沙盒 `project_session` + 共享 `session_tasks` DAG + `send_message` 跨沙盒通信）。
- **备选方案**：
  - **方案 A**：只保留各外部 Harness 自己的本地子进程 SubAgent（全部挤在同一沙盒）。
  - **方案 B（选定）**：保留各 Harness 原生本地同沙盒能力（`session: 'same'`），同时将 CompanyOS 的云端独立沙盒团队工具组（`kortix_agent` [支持 `session: 'separate'`, `team: true`, `harness?`, `model?`, `name?`, `run_in_background?`, `fork?`]、`kortix_task_stop`、`kortix_send_message`、`kortix_list_agents`、`kortix_task_create/list/get/update`）沉淀至 `src/harness/shared/cloud-team-bridge.ts` 并通过 `HarnessMcpBridge` 暴露给**全部 6 个 Harness**；同时在 `harness_options` 中新增声明式选项 `subagent_isolation?: 'separate' | 'same' | 'auto'`（默认 `'auto'`，企业团队可锁定 `'separate'`）。
- **决策依据**：每个独立沙盒 Teammate 都是标准 `project_session`（自带独立 VM/cgroup、独立 `parent_session_id`/`team_lead` 与 `harness` 字段），天然接入 `SandboxAdmissionGate` 加权配额、`MultiAgentProjection` 7 状态活性与 `TaskDagGraph`，且支持跨 Harness 协作（例如 `Claude Code` 主控派生独立沙盒的 `Codex` 或 `Claude Code` 队友）。
- **影响与约束**：`cloud-team-bridge.ts` 严格置于 `src/harness/shared/`，复用 `POST /v1/workspaces/:id/sessions` 与既有 peer-messages / team-tasks API，绝不绕过服务端配额与权限隔离。
