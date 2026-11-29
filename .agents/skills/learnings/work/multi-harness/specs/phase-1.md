# Phase 1 Spec：满血 `Claude Code` + `Codex`、7 状态活性与 Web 核心体验

## 问题与目标

在 Phase 0 底座之上，正式交付首批两个高频外部满血 Harness（`Claude Code` 与 `Codex`），验证进程外适配器、`HarnessMcpBridge`、工具超时与幂等 WAL、7 状态防误杀 SubAgent 活性状态机，并上线用户可见的 Web 核心三大交互界面及 `kortix.yaml` 配置支持。

---

## 核心功能与行为契约

### 1. 满血原生 `Claude Code` 与 `Codex` 适配器
- **`claude-code` 适配器 (ADR-2)**：独立于 `pi/claude/`，运行满血 `@anthropic-ai/claude-agent-sdk` / `claude` CLI；保留全部原生工具、原生 `Agent` 子智能体、Claude Agent Teams、Skills 与 `CLAUDE.md`；权限与交互提问通过 `canUseTool` 桥接至平台统一审批流。
- **`codex` 适配器**：托管 `codex app-server` JSON-RPC 长连接，启动时在隔离状态目录生成 `config.toml`（`wire_api = "responses"` 指向本机 `llm-proxy`），透传 `KORTIX_HARNESS_OPTIONS`（`approval_policy`、`sandbox_mode`、`reasoning_effort`）。
- **统一隔离与规范落库**：
  - 外部子进程统一使用白名单环境变量启动（彻底清除真实密钥与控制面 `KORTIX_TOKEN`），状态目录锁定在 `KORTIX_RUNTIME_STATE_DIR/<harness>/`。
  - 通过 `HarnessMcpBridge`（本机 Streamable HTTP MCP）注入受控平台工具及**跨 Harness 云端独立沙盒团队工具组（ADR-9）**：`kortix_agent`（支持 `session: 'separate' | 'same'`、`team: true`、`harness?`、`name?`、`run_in_background?`、`fork?`）、`kortix_task_stop`、`kortix_send_message`、`kortix_list_agents`、`kortix_task_create/list/get/update`；同时在 `harness_options` 支持 `subagent_isolation?: 'separate' | 'same' | 'auto'`，让外部 Harness 既能使用原生同沙盒 SubAgent，也能按企业级需要把团队成员分散到独立云沙盒运行。
  - 通过 `ExternalSessionLogAdapter` 将原生事件流实时规范写入 `kortix.session/2`（标注 `producer.harness`）。
  - 发生进程崩溃重启时，自动关闭遗留的 `status: 'streaming'` 悬挂工具调用块（补写合成中断结果），防止后续轮次触发上游 `tool_use` 无对应 `tool_result` 的 `400` 报错。

### 2. 工具硬超时、幂等 WAL 与 7 状态防误杀 SubAgent 活性
- **通用工具硬超时**：修复现有未设限或暂停倒计时漏洞，为所有工具强制施加硬超时（标准工具 `2 min`、`bash`/构建 `10 min`、人工审批 `15 min`、编排子步骤 `30 min`），超时后仅中断该工具并返回结构化超时报错给模型恢复。
- **副作用工具幂等 WAL (ADR-7)**：连接器、发信、Webhook、`git push` 等工具按 `sha256(sessionId:turnMessageId:toolCallId)` 记录本地结果 WAL 并透传 `Idempotency-Key`，崩溃重放不重复执行。
- **7 状态防误杀活性状态机**：
  - 标准状态：`starting` | `working` | `waiting_approval` | `stalled` | `completed` | `failed` | `crashed`。
  - **双时钟隔离铁律**：`working_since` 仅用于 UI 展示已运行时长；`last_activity_at` 由 Token 增量、工具起止、子进程 stdout/IO 变化或任务更新实时刷新。只要存在可观测进展，运行 30+ 分钟的 SubAgent **始终保持 `working`，绝不误杀**。
  - 若进程存活但超过 `stall_threshold_ms`（默认 3 分钟，Shell 类 5 分钟）无任何进展，状态转为非破坏性的 `stalled`，同步向主 Agent（`GET /reachable`）与前端 UI 发出告警，由主 Agent 或用户决定继续等待、发送纠偏消息（Steer）还是手动终止；若进程异常退出或 OOM（`exitCode=137`），秒级转为 `crashed`（`error_code: 'oom_killed'`）。

### 3. `MultiAgentProjection` 与 Web 核心三大界面
- **统一投影契约**：在契约层与 SDK 中定义 `MultiAgentProjection`（`kortix.multi_agent.v1`）及 `useMultiAgentProjection` Hook，统一归一化云端派生会话、进程内子线程与守护进程汇报的本地智能体。
- **Web 核心 3 个界面**：
  1. **Composer 双选择器**：左侧工具栏新增 `HarnessSelector` + 联动过滤的 `ModelSelector`（切换 Harness 时自动切至兼容模型）及轻量 `HarnessOptionsPopover`；会话创建后锁定为只读展示。
  2. **侧边栏会话徽标与过滤**：每个会话行展示清晰 Harness 标识并支持按 Harness 筛选。
  3. **右侧面板与 Tab 1 `Agents`**：顶部展示 `<Harness> · <Model>`；升级 `BackgroundTasksCard` 与 `MultiAgentDetailPanel`（Tab 1 `Agents` 按紧急度分组展示 7 状态活性与当前动作，点击任意子智能体钻取实时画面与底部 Steer 输入框，左上角 `← Team` 一键返回主协调视图）。
- **`kortix.yaml` 扩展**：`AgentBlockV3` 新增可选 `harness` 与 `harness_options` 字段。

---

## 测试 Seam 与退出标准

- 参数化 Harness 一致性套件：覆盖 `pi`、`pi-minimal`、`claude-code`、`codex` 的启动、轮次、MCP 桥接、中断、崩溃恢复与日志 fencing。
- SDK 活性单测：验证 45 分钟持续活跃 SubAgent 保持 `working`；静默超时转 `stalled` 不误杀；OOM 秒级转 `crashed`。
- `agent-browser` UI 验真：验证双选择器联动、设计系统色彩与细线规则、4 并发子智能体零闪烁流式渲染与钻取返回。
