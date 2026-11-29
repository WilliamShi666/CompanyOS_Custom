# Phase 1 架构设计：满血 `Claude Code` + `Codex`、7 状态活性与 Web 核心面

Phase 1 交付首批两个外部满血 Harness（`claude-code`、`codex`）、共享沙盒基础设施、7 状态防误杀 SubAgent 活性状态机与 Web 核心三大界面。

---

## 1. Phase 1 `[NEW]` / `[MOD]` 目录文件树

```text
packages/
├── api-contract/src/
│   ├── [NEW] multi-agent-projection.ts        # kortix.multi_agent.v1 规范投影契约
│   └── [MOD] multi-agent.ts                   # ReachableAgent 增 liveness, current_action, last_activity_at
├── manifest-schema/src/
│   └── [MOD] {constants.ts, index.v3.ts}      # AgentBlockV3 增 harness, harness_options
└── sdk/src/
    ├── [NEW] core/multi-agent/projection.ts & projection.test.ts
    ├── [NEW] react/use-multi-agent-projection.ts
    └── [MOD] {index.ts, react/index.ts, package.json, core/wire-values.ts}

apps/
├── api/src/projects/lib/
│   ├── [MOD] compile-agent-config.ts          # 透传 kortix.yaml harness 配置
│   └── [MOD] session-board.ts                 # 派生 7 状态 liveness & current_action
└── kortix-sandbox-agent-server/src/
    ├── harness/
    │   ├── [MOD] harness.ts & eslint.config.mjs (ADAPTERS += 'claude-code', 'codex')
    │   ├── shared/
    │   │   ├── [NEW] mcp-bridge.ts            # 本机 Streamable HTTP MCP (127.0.0.1/mcp)
    │   │   ├── [NEW] external-env.ts          # buildExternalHarnessEnv() 严格白名单
    │   │   ├── [NEW] external-boot.ts         # 复用通用 git / egress / audit / proxy 启动
    │   │   ├── [NEW] external-session-log.ts  # 归约至 kortix.session/2 + 崩溃补写中断块
    │   │   ├── [NEW] tool-timeout.ts          # 工具级硬超时包装器
    │   │   └── [NEW] tool-idempotency-wal.ts  # tool_call_id 幂等结果 WAL
    │   ├── [NEW] claude-code/{service,runtime,mapper}.ts
    │   └── [NEW] codex/{service,runtime,config-gen,mapper}.ts
    └── [MOD] ARCHITECTURE.md & scripts/check-architecture.mjs

packages/ui/src/
├── session/
│   ├── composer/
│   │   ├── [NEW] harness-selector.tsx         # HarnessSelector + HarnessOptionsPopover
│   │   └── [MOD] composer-toolbar.tsx
│   ├── models/[MOD] model-selector.tsx        # 兼容模型过滤 + 切换 Harness 自动择优
│   ├── agents/
│   │   ├── [NEW] liveness-badge.tsx           # 7 状态合规视觉徽标
│   │   ├── [NEW] multi-agent-detail-panel.tsx # 自适应面板 (Phase 1 开放 Tab 1 Agents)
│   │   └── [MOD] {agent-model,agent-strip,subagent-dialog-content}.ts(x)
│   └── panel/
│       └── [MOD] {session-panel-provider.tsx, easy/background-tasks-card.tsx}
└── workspace/sessions/[MOD] {session-row.tsx, session-filter-menu.tsx}
```

---

## 2. 架构可视化图 (ASCII)

### 2.1 外部满血适配器与 `HarnessMcpBridge` 组装图

```text
┌───────────────────────────────────────────────────────────────────────────────────┐
│                         kortixd External Harness Adapter                          │
│  ┌───────────────────────────────────────┐  ┌──────────────────────────────────┐  │
│  │ src/harness/claude-code/              │  │ src/harness/codex/               │  │
│  │  - @anthropic-ai/claude-agent-sdk     │  │  - codex app-server (JSON-RPC)   │  │
│  │  - 原生工具/SubAgent/AgentTeams全保留 │  │  - config-gen.ts (responses)     │  │
│  │  - canUseTool -> TurnRelay 审批卡片   │  │  - spawn_agent/wait -> 归一化    │  │
│  └───────────────┬───────────────────────┘  └──────────────┬───────────────────┘  │
└──────────────────┼─────────────────────────────────────────┼──────────────────────┘
                   │ (均经 buildExternalHarnessEnv() 剥离真密钥与 KORTIX_TOKEN)
                   ▼
┌───────────────────────────────────────────────────────────────────────────────────┐
│ src/harness/shared/ 共享深度模块                                                  │
│                                                                                   │
│  [HarnessSupervisor] ◄── -pgid + 3级内存水位 + 进程存活探针                        │
│  [HarnessMcpBridge]  ◄── 127.0.0.1:<port>/mcp (Bearer Nonce)                      │
│       ├─► cloud-team-bridge.ts (ADR-9: kortix_agent session=separate/same,        │
│       │     team:true 跨沙盒派生 + send_message/list_agents + task_* 共享 DAG)    │
│       ├─► withToolHardTimeout() (2m/10m/15m/30m, 超时返回 isError:true 不杀子Agent)│
│       └─► ToolIdempotencyWal    (sha256(session:turn:toolCallId) 本地防重放)       │
│  [ExternalSessionLogAdapter] ──► kortix.session/2 + 崩溃重启自动关闭悬挂 streaming 块│
└───────────────────────────────────────────────────────────────────────────────────┘
```

### 2.2 7 状态防误杀 SubAgent 双时钟活性模型

```text
信号来源 (任意一项触发即刷新 last_activity_at):
  ├─► log.block.delta (Token 流)
  ├─► log.message (tool_use 起止)
  ├─► 子进程 stdout/IO 字节或 CPU tick (每 15s 采样)
  └─► session_tasks / peer_messages 更新
          │
          ▼
┌─────────────────────────────────────────────────────────────────────────────────┐
│ 双时钟隔离判定:                                                                 │
│   Clock 1: working_since     ──► 仅用于 UI 展示 "Working · 42m" (绝不触发杀进程) │
│   Clock 2: last_activity_at  ──► 计算 silentMs = now - last_activity_at         │
│                                                                                 │
│   1. 等待批准/问题/held消息? ────────► waiting_approval (橙)                     │
│   2. 进程退出的信号==137/OOM/gone? ──► crashed (红, oom_killed)                  │
│   3. silentMs < stall_threshold_ms? ─► working (绿, 哪怕跑 45m 仍保持 working!)  │
│   4. 进程存活 && silentMs >= 阈值? ──► stalled (橙提示, 不强杀, 主Agent/UI可Steer)│
└─────────────────────────────────────────────────────────────────────────────────┘
          │                                       │
          ▼                                       ▼
   推送/查询给主 Agent (GET /reachable)     推送至 UI (MultiAgentDetailPanel)
```

### 2.3 Web 前端核心三大界面组装图

```text
┌─────────────────────────────────────────────────────────────────────────────────┐
│ Sidebar (session-row)     Main Chat + ComposerToolbar       EasyPanel -> Detail │
│ ┌──────────────────────┐ ┌──────────────────────────────┐ ┌───────────────────┐ │
│ │ [Claude] 接口重构    │ │                              │ │ <Claude Code ·    │ │
│ │ [Codex]  压测优化    │ │   主对话流 (零刷新保留)      │ │  Claude Opus 4.5> │ │
│ │ [Roys]   周报汇总    │ │                              │ ├───────────────────┤ │
│ │                      │ ├──────────────────────────────┤ │ Tab1: Agents (v)  │ │
│ │ Filter: [All v]      │ │ [Claude Code v] [Opus 4.5 v] │ │  ● researcher     │ │
│ └──────────────────────┘ │  └─ Options Popover          │ │    Working · 42m  │ │
│                          └──────────────────────────────┘ │  ▲ tester (Quiet) │ │
│                                                           │   └─点开 SubagentPanel│
│                                                           │     ← Team | Steer  │
│                                                           └───────────────────┘ │
└─────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 核心代码实现骨架

### 3.1 外部进程白名单环境 (`src/harness/shared/external-env.ts`)
```ts
export function buildExternalHarnessEnv(input: {
  harnessId: string;
  stateDir: string;
  llmProxyPort: number;
  supervisorToken: string;
  traceparent?: string;
}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '/home/kortix',
    LANG: 'C.UTF-8',
    KORTIX_SUPERVISOR_TOKEN: input.supervisorToken,
    KORTIX_RUNTIME_STATE_DIR: input.stateDir,
    // 强制所有外部 CLI 经本机 llm-proxy 出站，彻底不暴露 KORTIX_TOKEN 或真 Key
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${input.llmProxyPort}/anthropic`,
    ANTHROPIC_API_KEY: 'kortix-llm-proxy-injected',
    OPENAI_BASE_URL: `http://127.0.0.1:${input.llmProxyPort}/v1`,
    OPENAI_API_KEY: 'kortix-llm-proxy-injected',
    ...(input.traceparent ? { TRACEPARENT: input.traceparent } : {}),
  };
}
```

### 3.2 工具硬超时与副作用幂等 WAL (`tool-timeout.ts` & `tool-idempotency-wal.ts`)
```ts
export async function withToolHardTimeout<T>(
  toolName: string,
  timeoutMs: number,
  parentSignal: AbortSignal,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ac = new AbortController();
  const onParentAbort = () => ac.abort(parentSignal.reason);
  parentSignal.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => ac.abort(new Error(`tool_timeout:${toolName}:${timeoutMs}ms`)), timeoutMs);
  try {
    return await fn(ac.signal);
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

export function computeToolIdempotencyKey(sessionId: string, turnMessageId: string, toolCallId: string): string {
  return sha256Hex(`${sessionId}:${turnMessageId}:${toolCallId}`);
}
```

### 3.3 Codex `config.toml` 生成器 (`src/harness/codex/config-gen.ts`)
```ts
export function renderCodexConfigToml(opts: {
  llmProxyPort: number;
  mcpUrl: string;
  mcpTokenEnv: string;
  approvalPolicy?: string;
  sandboxMode?: string;
  reasoningEffort?: string;
}): string {
  return [
    `model_provider = "kortix"`,
    `approval_policy = "${opts.approvalPolicy ?? 'on-request'}"`,
    `sandbox_mode = "${opts.sandboxMode ?? 'workspace-write'}"`,
    opts.reasoningEffort ? `model_reasoning_effort = "${opts.reasoningEffort}"` : '',
    `[model_providers.kortix]`,
    `name = "kortix"`,
    `base_url = "http://127.0.0.1:${opts.llmProxyPort}/v1"`,
    `wire_api = "responses"`,
    `env_key = "OPENAI_API_KEY"`,
    `[mcp_servers.kortix]`,
    `url = "${opts.mcpUrl}"`,
    `bearer_token_env_var = "${opts.mcpTokenEnv}"`,
  ].filter(Boolean).join('\n');
}
```

### 3.4 7 状态防误杀纯函数 (`packages/sdk/src/core/multi-agent/projection.ts`)
```ts
export function deriveAgentLiveness(input: {
  turnActive: boolean;
  sandboxStatus?: string;
  endReason?: string | null;
  exitCode?: number | null;
  attention?: 'question' | 'approval' | 'held_message' | null;
  workingSince: string | null;
  lastActivityAt: string;
  stallThresholdMs: number;
  nowMs: number;
}): AgentLivenessState {
  if (input.attention) return 'waiting_approval';
  if (input.exitCode === 137 || input.endReason === 'runtime_gone' || input.sandboxStatus === 'error') return 'crashed';
  if (input.endReason === 'failed') return 'failed';
  if (!input.turnActive) return input.workingSince ? 'completed' : 'starting';
  const silentMs = input.nowMs - Date.parse(input.lastActivityAt);
  // 只要 silentMs < stallThresholdMs，哪怕已运行 45 分钟依然保持 working
  return silentMs >= input.stallThresholdMs ? 'stalled' : 'working';
}
```

---

## 4. 关键代码执行链

### 4.1 崩溃重启后自动修复悬挂工具调用链
```text
Sandbox 崩溃重启 (generation + 1)
  └─► session-log-boot.ts:reconcileSessionLog() -> POST /log/restore
       └─► ExternalSessionLogAdapter.restoreFromSessionLog(log)
            ├─► 扫描所有 status === 'streaming' 的遗留 tool_call block
            ├─► 为其补写合成结果: { is_error: true, content: 'Tool execution interrupted by runtime crash' }
            └─► 上报修正块至 session-log-journal.ts (下一轮 Claude/Codex 绝不报 400 tool_use 无匹配错误)
```

### 4.2 `Claude Code` 原生 + `HarnessMcpBridge` 状态机流转
```mermaid
stateDiagram-v2
  [*] --> starting
  starting --> working: "首条模型/工具/输出心跳"
  working --> working: "last_activity_at 刷新 (30+ 分钟仍保持 working)"
  working --> waiting_approval: "待批准/待回答/held 消息"
  waiting_approval --> working: "用户批准或回复"
  working --> stalled: "进程存活且静默 >= stall_threshold_ms (不自动杀)"
  stalled --> working: "收到用户 Steer 或产生新输出"
  working --> completed: "正常完成"
  stalled --> completed: "正常完成"
  working --> failed: "模型或工具致命错误"
  working --> crashed: "SIGKILL / exit 137 OOM / runtime_gone"
  stalled --> crashed: "进程异常退出"
```
