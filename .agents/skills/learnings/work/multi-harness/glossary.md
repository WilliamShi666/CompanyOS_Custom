# 领域统一词汇表 (Domain Glossary)

本词汇表定义 `multi-harness` 专题在 PRD、Spec、架构文档与代码命名中的标准领域术语。严禁混用近义词（例如不要交替使用“会话/任务/线程”或“适配器/引擎/壳”）。

| 标准术语 | 英文/代码对应名 | 严格定义 |
|---|---|---|
| **Harness（运行框架）** | `Harness` / `HarnessId` | 负责驱动 LLM 循环、管理上下文、调度工具与子智能体的完整 Agent 运行时形态。本平台共定义 6 个标准 Harness：`Roys Alpha`（`pi`）、`Pi`（`pi-minimal`）、`Claude Code`（`claude-code`）、`Codex`（`codex`）、`DeepSeek Harness`（`deepseek-harness`）、`Hermes`（`hermes`）。 |
| **Roys Alpha** | `pi`（展示名 `Roys Alpha`） | CompanyOS 默认内置的增强型 Harness，基于 `@earendil-works/pi-*` 并加载全部 13 个定制扩展（`workflow`、`subagents`、`codemode`、`kortix-context-record` 等）。 |
| **Pi** | `pi-minimal`（展示名 `Pi`） | 纯净极简版 Pi Harness，仅保留原生 Pi 核心对话循环、基础工作区工具、`llm-proxy` 接入、日志落库与跨会话检索桥接，不加载重型定制扩展。 |
| **Harness Adapter（适配器）** | `HarnessDefinition` / `HarnessService` | `kortixd` 内部满足统一宿主端口契约的具体实现模块，负责将某个 Harness 的原生进程/SDK 适配到 CompanyOS 的会话、日志、代理与监管接口上。 |
| **Harness Profile（运行配置档）** | `PiRuntimeProfile` (`'full' \| 'minimal'`) | 同一内核引擎上的能力开关档位，用于在零代码复制的前提下区分 `Roys Alpha` 与纯净 `Pi`。 |
| **Harness Options（框架选项）** | `harness_options` | 创建会话或配置 Agent 时声明式传入的强类型配置对象，用于控制 Harness 原生模式（如 `dsh` 的 `standard`/`code`/`minimal`/`creator`）及预装锁定插件开关（如 `dsh-agent-teams`、`billion-context`）。 |
| **Wire Dialect（线协议方言）** | `supportedApis` (`openai-chat` \| `anthropic-messages` \| `openai-responses`) | Harness 或上游模型接口所遵循的 HTTP 报文格式族，决定模型与 Harness 是否原生兼容。 |
| **Direct Same-Protocol Fast-Path（同协议直通快路径）** | `DirectDispatch` | `packages/llm-gateway` 在入口线协议与上游线协议一致时采用的零翻译转发通道，在保留鉴权、计费、熔断与 SSE 计量的同时，原样保留高级协议字段（如 `cache_control`、加密 `reasoning`）。 |
| **First-Class Gateway Provider（一级网关供应商）** | `FirstClassProviderAdapter` | 在 `apps/api` 与 `apps/llm-gateway` 中原生注册、支持跨多线协议端点调度与统一密钥池轮换的模型供应商（如 `AICodeWith`）。 |
| **AICodeWith** | `aicodewith` | 本次集成的统一模型聚合上游（`https://api.aicodewith.com`），按模型族分别路由至 Anthropic Messages、OpenAI Responses（`/chatgpt/v1`）与 OpenAI Chat 端点。 |
| **Session Log（标准会话日志）** | `kortix.session/2` | CompanyOS 跨 Harness 统一的会话持久化模型（`session_logs`、`session_log_threads`、`session_log_messages`、`session_log_blobs`），记录规范化消息、工具调用与 `producer.harness` 来源。 |
| **Search Projection（检索投影表）** | `kortix.session_log_search_entries` | 从已落定（非流式）会话日志异步提取、脱敏并截断生成的 PostgreSQL 全文检索专用表，与原始日志存储解耦。 |
| **3-Tier RBAC（三层权限隔离）** | `SessionVisibility` + `interactiveSameUserRead` | 控制跨 Harness 检索范围的三层铁律：Tier 1 租户/项目/空间/DM 硬隔离；Tier 2 同工作区共享会话 + 本人交互私有会话互通；Tier 3 无人值守/受管 Agent 仅限项目共享及自身派生链。 |
| **Interactive Same-User Read（同用户交互只读）** | `interactiveSameUserRead` | 仅在只读检索与读日志路由上生效的鉴权选项，基于实时核验的 `account_tokens.on_behalf_of_user_id` 与 `origin = 'user'`，禁止写操作与管理员越权。 |
| **Agent Liveness State（智能体活性状态）** | `AgentLivenessState` | 描述主/子智能体当前真实生命体征的 7 种标准状态：`starting`、`working`、`waiting_approval`、`stalled`、`completed`、`failed`、`crashed`。 |
| **Activity Heartbeat（活性心跳）** | `last_activity_at` | 记录智能体最近一次可观测进展（Token 增量、工具起止、子进程 stdout/IO 变化、任务更新）的时间戳，独立于 `working_since`，用于防止长耗时但活跃的 SubAgent 被误杀。 |
| **Multi-Agent Projection（统一多智能体投影）** | `MultiAgentProjection` (`kortix.multi_agent.v1`) | 聚合云端派生会话、进程内线程、守护进程汇报的本地团队与任务/信箱事件的标准前端消费视图，屏蔽不同 Harness 内部结构差异。 |
| **Task DAG（任务依赖有向无环图）** | `TaskNode[]` (`depends_on`) | 描述多智能体协同中任务间前置依赖关系（`blocked_by` / `depends_on`）的有向无环图。 |
| **Peer Mailbox（成员信箱）** | `PeerHandoffEvent` | 多智能体团队成员之间点对点消息、任务交接与受控人工审批投递事件。 |
| **Harness Supervisor（框架进程监管器）** | `HarnessSupervisor` | `kortixd` 内统一管理外部 Harness 子进程组（`-pgid`）启动、健康探针、三级 cgroup 内存水位清理与分级终止的守护模块。 |
