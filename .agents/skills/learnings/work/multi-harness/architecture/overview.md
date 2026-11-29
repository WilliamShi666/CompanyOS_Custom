# 总体架构文档 (System Architecture Overview)

本文档从全局视角可视化阐述 Kortix CompanyOS 多 Harness 改造的**系统拓扑**、**`kortixd` 四层模块组装**、**全仓 `[NEW]`/`[MOD]` 目录树**、**Flows A–F 六条核心代码执行链**、**DB 变更总览**与**7 大反模式预防**。

---

## 1. 全局系统拓扑 (ASCII)

```text
┌───────────────────────────────────────────────────────────────────────────────────────────────┐
│                                   User Surfaces (Web & CLI)                                   │
│  packages/ui (ComposerToolbar, MultiAgentDetailPanel, TaskDagGraph, SessionsBoard)            │
│  apps/web & apps/cli (kortix sessions create/search/read, models list --harness)              │
└───────────────────────────────────────────────┬───────────────────────────────────────────────┘
                                                │ HTTPS + W3C traceparent + Session/User JWT
                                                ▼
┌───────────────────────────────────────────────────────────────────────────────────────────────┐
│                               apps/api (Control Plane, DB_POOL_MAX=10)                        │
│                                                                                               │
│  ┌──────────────────────┐   ┌─────────────────────────┐   ┌────────────────────────────────┐  │
│  │ Session & Quota Gate │   │ Cross-Harness Search    │   │ LLM Control Plane              │  │
│  │ - harness-registry   │   │ - Proportional Semaphore│   │ - providers/aicodewith.ts      │  │
│  │ - SandboxAdmissionGate│  │   max(2, floor(pool*0.3))│  │ - /model-picker?harness=<id>   │  │
│  │ - session-runtime-env│   │ - 3-Tier RBAC (on_behalf)│  │ - /internal/gateway 计费鉴权   │  │
│  └──────────┬───────────┘   │ - 3s statement_timeout  │   └───────────────▲────────────────┘  │
│             │               └────────────┬────────────┘                   │                   │
└─────────────┼────────────────────────────┼────────────────────────────────┼───────────────────┘
              │                            ▼                                │
              │               ┌─────────────────────────┐                   │
              │               │ PostgreSQL (kortix)     │                   │
              │               │ - project_sessions      │                   │
              │               │ - session_log_* (v2)    │                   │
              │               │ - session_log_search_   │                   │
              │               │   entries (async GIN)   │                   │
              │               │ - job_queue + tasks     │                   │
              │               │ - gateway_request_logs  │                   │
              │               └─────────────────────────┘                   │
              │                                                             │
              │ Provision (KORTIX_HARNESS, KORTIX_HARNESS_OPTIONS)          │
              ▼                                                             │
┌───────────────────────────────────────────────────────────────────────────┼───────────────────┐
│                     Sandbox VM (kortixd Daemon, 4-Layer Strict DAG)       │                   │
│                                                                           │                   │
│  ┌──────────────────────────────────────────────────────────────────┐     │                   │
│  │ HarnessSupervisor (-pgid, 3-tier RSS 80/88/92%, Tool Timeout WAL)│     │                   │
│  └──────┬──────────────────────┬───────────────────────┬────────────┘     │                   │
│         ▼                      ▼                       ▼                  │                   │
│  ┌─────────────┐  ┌─────────────────────────┐  ┌───────────────────┐      │                   │
│  │ In-Process  │  │ Subprocess Adapters     │  │ Shared Bridges    │      │                   │
│  │ - pi (full) │  │ - claude-code (SDK/CLI) │  │ - llm-proxy       │──────┼──► apps/llm-gateway
│  │ - pi-minimal│  │ - codex (app-server)    │  │   (strip x-api-key│      │    - DirectDispatch
│  │             │  │ - deepseek-harness (dsh)│  │    inject token & │      │    - CircuitBreakers
│  │             │  │ - hermes (hermes acp)   │  │    traceparent)   │      │    - AICodeWith
│  └─────────────┘  └────────────┬────────────┘  │ - HarnessMcpBridge│──────┼──► apps/api
│                                └──────────────►│   (127.0.0.1/mcp) │      │    (/sessions/search)
│                                                └───────────────────┘      │
└───────────────────────────────────────────────────────────────────────────┘
```

### 系统上下文 (Mermaid)

```mermaid
flowchart LR
  User["Web UI (packages/ui + apps/web) & CLI (apps/cli)"] -->|"HTTPS + W3C traceparent"| Api["apps/api (Control Plane + RBAC + Search)"]
  Api -->|"SQL (DB_POOL_MAX=10) + job_queue"| PG[("PostgreSQL (kortix schema)")]
  Api -->|"Provision + KORTIX_HARNESS / OPTIONS"| Sandbox["Sandbox VM (kortixd Daemon)"]

  subgraph SandboxBox["Sandbox Runtime (kortixd 4-Layer)"]
    direction TB
    Proxy["llm-proxy (127.0.0.1, x-api-key + Auth 剥离注入)"]
    Mcp["HarnessMcpBridge (127.0.0.1/mcp)"]
    Sup["HarnessSupervisor (-pgid, 3级水位, 硬超时)"]
    Harnesses["6 Harnesses: pi | pi-minimal | claude-code | codex | deepseek-harness | hermes"]
    Harnesses -->|"LLM HTTP"| Proxy
    Harnesses -->|"MCP Streamable HTTP"| Mcp
    Sup -.->|"PGID 监管"| Harnesses
  end

  Mcp -->|"POST /sessions/search (KORTIX_TOKEN)"| Api
  Proxy -->|"HTTPS + KORTIX_TOKEN + traceparent"| Gw["apps/llm-gateway (Direct Fast-Path & Translators)"]
  Gw -->|"/internal/gateway 鉴权计费"| Api
  Gw -->|"Anthropic / Responses / Chat"| ACW["AICodeWith (api.aicodewith.com) & Other Providers"]
```

---

## 2. `kortixd` 四层模块组装与严格单向依赖

`apps/kortix-sandbox-agent-server` 由 `eslint-plugin-project-structure` 与 `scripts/check-architecture.mjs` 强制保障**严禁跨层逆向导入、严禁服务间互引、严禁适配器间互引**：

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ Layer 1: app   (src/main.ts, src/app/, src/routes/)                          │
│   HTTP 路由、启动装配、停机钩子；只调用 harness.ts 与 contract/ 端口        │
└───────────────────────────────────────┬──────────────────────────────────────┘
                                        │
                                        ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│ Layer 2: harness  (src/harness/)                                             │
│   ┌────────────────────────────────────────────────────────────────────┐     │
│   │ harness.ts  (唯一注册与解析边界: resolveHarness(cfg, id))           │     │
│   └──┬──────────┬──────────────┬───────────┬────────────────┬──────────┘     │
│      ▼          ▼              ▼           ▼                ▼                │
│   ┌──────┐ ┌───────────┐  ┌────────┐ ┌──────────────┐ ┌────────┐             │
│   │ pi/  │ │claude-code│  │ codex/ │ │deepseek-     │ │hermes/ │             │
│   │(full │ └─────┬─────┘  └───┬────┘ │harness/      │ └───┬────┘             │
│   │& min)│       │            │      └──────┬───────┘     │                  │
│   └──┬───┘       └────────────┴─────────────┴─────────────┘                  │
│      │                        │                                              │
│      ▼                        ▼                                              │
│   contract/ (Ports)      shared/ (supervisor, mcp-bridge, external-boot,     │
│                           external-session-log, external-env, tool-timeout,  │
│                           tool-idempotency-wal, request-trace)               │
└───────────────────────────────────────┬──────────────────────────────────────┘
                                        │ (唯一合法导入 services 的层)
                                        ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│ Layer 3: services  (src/services/<name>/ — 服务之间零互引！)                  │
│   llm-proxy/ | tools/ (platform/kortix_session_search|read) | resources/     │
│   config-provider/ | runtime-assets/ | egress-shim/ | event-bus/             │
└───────────────────────────────────────┬──────────────────────────────────────┘
                                        │
                                        ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│ Layer 4: shared  (src/lib/, src/types/)                                      │
│   无产品状态、无 Hono、纯构建块与共享类型定义                                │
└──────────────────────────────────────────────────────────────────────────────┘
```

> **关键设计落点**：正因为 `services` 之间不允许互相导入，而 `HarnessMcpBridge` 需要同时桥接 `services/tools/host` 与外部适配器，所以将其放在 **`src/harness/shared/mcp-bridge.ts`**（而非 `src/services/mcp-bridge/`），完美遵守四层 DAG。

### 2.1 `kortixd` 适配器统一端口契约 (`src/harness/harness.ts`)
```ts
export interface HarnessDefinition {
  readonly id: HarnessId;
  loadConfig(env: NodeJS.ProcessEnv): object;
  createService(cfg: Config, projectEnv?: ProjectEnvStore): HarnessService;
  run(context: HarnessBootContext): Promise<void>;
}
```

---

## 3. 全仓库 `[NEW]` / `[MOD]` 目录树总览

```text
packages/
├── api-contract/src/
│   ├── [NEW] harness-registry.ts              # 6 Harness 元数据、supportedApis、optionsSchema (入 KORTIXD_SHARED_SOURCES)
│   ├── [NEW] multi-agent-projection.ts        # kortix.multi_agent.v1 7状态活性 + DAG + 信箱契约
│   ├── [MOD] sandbox-layout.ts                # 追加共享源码文件清单
│   ├── [MOD] multi-agent.ts                   # SessionTaskStatus 增 'failed'，ReachableAgent 增 liveness
│   ├── [MOD] runtime-relay.ts                 # 放宽 AGENT_SETTING_HARNESSES
│   └── [MOD] session-log/{wire,capabilities}.ts
├── manifest-schema/src/
│   ├── [MOD] constants.ts                     # HARNESS_VALUES = HARNESS_IDS
│   └── [MOD] index.v3.ts                      # AgentBlockV3 增 harness, harness_options
├── db/
│   ├── migrations/                            # [NEW] project_sessions 扩展, trace_id, search_entries, session_tasks
│   └── src/
│       ├── [MOD] connection-defaults.ts       # DEFAULT_DB_POOL_MAX = 10
│       └── [MOD] schema/kortix.ts             # 镜像全量表结构
├── llm-gateway/src/pipeline/
│   ├── [NEW] direct-dispatch.ts               # 同协议直通快路径 (Anthropic / Responses)
│   ├── [NEW] upstream-concurrency.ts          # AIMD 并发信号量 + 交互优先队列
│   ├── [MOD] circuit-breaker.ts               # breakerKey() 纳入 protocol 维度
│   └── [MOD] streaming.ts                     # DEFAULT_INACTIVITY_MS 收紧至 120s/300s
├── shared/src/
│   ├── [NEW] rate-limit-store.ts              # RateLimiterStore (L1+L2 UNLOGGED PG + 可选 Redis)
│   ├── [NEW] otel-batcher.ts                  # 2048 Span 有界环形批量 OTLP 导出器
│   └── [MOD] sandbox/dockerfile-layer.ts & runtime-versions.json
└── sdk/src/
    ├── [NEW] core/harness-registry.ts & core/multi-agent/projection.ts
    ├── [NEW] react/use-multi-agent-projection.ts
    └── [MOD] core/{wire-values.ts, rest/projects-client/{sessions,models,multi-agent}.ts}

apps/
├── api/src/
│   ├── llm-gateway/providers/                 # [NEW] registry.ts, aicodewith.ts
│   ├── projects/
│   │   ├── lib/                               # [NEW] interactive-cross-session.ts, sandbox-admission-gate.ts
│   │   ├── session-search/                    # [NEW] extract.ts, indexer-worker.ts, retriever.ts, scorer.ts, service.ts
│   │   └── routes/                            # [NEW] session-search.ts; [MOD] project-sessions.ts, models.ts, session-log.ts
│   └── shared/                                # [MOD] database-capacity.ts, rate-limit.ts
├── llm-gateway/src/                           # [MOD] server.ts, routes.ts; [NEW] metrics.ts
├── kortix-sandbox-agent-server/src/
│   ├── harness/
│   │   ├── [MOD] harness.ts                   # 注册 6 个 HarnessDefinition
│   │   ├── [MOD] pi/{service,runtime}.ts      # PiRuntimeProfile: 'full' | 'minimal'
│   │   ├── [NEW] shared/{supervisor,mcp-bridge,external-env,external-boot,external-session-log,tool-timeout,tool-idempotency-wal,request-trace}.ts
│   │   ├── [NEW] claude-code/                 # 满血原生 Claude Agent SDK 适配器 (Phase 1)
│   │   ├── [NEW] codex/                       # 满血 codex app-server 适配器 (Phase 1)
│   │   ├── [NEW] deepseek-harness/            # 满血 dsh Cordis 适配器 (Phase 3)
│   │   └── [NEW] hermes/                      # 满血 hermes acp 适配器 (Phase 3)
│   └── services/
│       ├── [MOD] llm-proxy/llm-proxy.ts       # 剥离 x-api-key + 强制补打 traceparent / x-kortix-harness
│       └── tools/platform/                    # [NEW] kortix_session_search.ts, kortix_session_read.ts
├── sandbox/Dockerfile                         # [MOD] Chromium 后、kortix-agent 前锁版本预装 4 外部引擎
├── cli/src/commands/{sessions,models}.ts      # [MOD] --harness, sessions search/read
└── web/ & packages/ui/src/
    ├── session/composer/harness-selector.tsx  # [NEW] Composer 双选择器 + HarnessOptionsPopover
    ├── session/agents/                        # [NEW] liveness-badge.tsx, multi-agent-detail-panel.tsx, dag-layout.ts, task-dag-graph.tsx, team-activity-feed.tsx
    └── workspace/sessions/                    # [MOD] session-row.tsx, sessions-board.tsx (2-4 分屏)
```

---

## 4. Flows A–F 六条核心代码执行链

### Flow A：会话创建 → 沙盒启动（不可变锁定）
```text
POST /v1/workspaces/:id/sessions
  └─► routes/project-sessions.ts:createSessionRoute()
       ├─► harness-registry.ts:validateHarnessOptions()        // 校验 options & 模型 supportedApis
       ├─► create-session.ts:createProjectSession()            // 幂等检查 + 落库 harness(不可变)
       └─► session-sandbox-env-build.ts → session-runtime-env.ts:buildSessionRuntimeEnv()
            └─► 注入 KORTIX_HARNESS, KORTIX_HARNESS_OPTIONS
                 └─► kortixd/main.ts → harness.ts:resolveHarness()  // 惰性加载对应适配器
```

### Flow B：`kortixd` 外部适配器统一执行链
```text
Turn Start (POST /prompt)
  └─► external-boot.ts / Adapter.turns.prompt()
       ├─► external-env.ts:buildExternalHarnessEnv()           // 剥离真密钥与 KORTIX_TOKEN
       ├─► supervisor.ts:HarnessSupervisor.spawn()             // detached:true 独立 -pgid
       ├─► mcp-bridge.ts:HarnessMcpBridge (127.0.0.1/mcp)      // 挂接工具硬超时 + 幂等 WAL
       └─► Adapter Event Mapper → external-session-log.ts      // 实时写入 kortix.session/2
```

### Flow C：网关路由与 `AICodeWith` 直通快路径
```text
External Harness (Claude Code / Codex / DSH / Hermes / Pi)
  └─► localhost llm-proxy.ts (剥离 x-api-key & auth, 注入 KORTIX_TOKEN + traceparent + x-kortix-harness)
       └─► apps/llm-gateway/src/routes.ts
            └─► direct-dispatch.ts:shouldDirectDispatch()
                 ├─[同协议]─► executeDirectDispatch()           // 原样转发 Body/SSE, 保留 cache_control & reasoning
                 └─[跨协议]─► ingress translator → callUpstream()
                      └─► aicodewith.ts 解析目标端点 (/v1/messages | /chatgpt/v1 | /v1) + 协议分片熔断
```

### Flow D：标准日志写入与异步检索投影
```text
kortixd/shared/session-log-journal.ts (每 5s / turn_end 批量 gzip)
  └─► apps/api/src/projects/session-log-ingest.ts:applyBatch()
       ├─► INSERT/UPDATE kortix.session_log_messages           // 热路径零 GIN 写入抖动
       └─► (status !== 'streaming' && kind !== 'context')
            └─► enqueueJob('session_search_index') + pg-broadcast 唤醒
                 └─► indexer-worker.ts → extractSearchEntry()  // 脱敏 + <=16KB + file_paths
                      └─► UPSERT kortix.session_log_search_entries
```

### Flow E：跨 Harness 检索与三层 RBAC 读取
```text
Codex 调用 kortix_session_search
  └─► HarnessMcpBridge → POST /v1/workspaces/:id/sessions/search (KORTIX_TOKEN)
       ├─► 获取比例信号量 max(2, floor(DB_POOL_MAX * 0.3))     // 10 连接下最多占 3 槽
       ├─► interactive-cross-session.ts:resolveInteractiveHumanUserId() (5 项实时核验)
       ├─► Stage 1: PostgresFtsRetriever (SET LOCAL statement_timeout='3000ms')
       ├─► Stage 2: loadVisibleSessionsForList(..., { interactiveSameUserRead: true })
       └─► 写入审计 session.cross_harness_search → 返回脱敏结果
```

### Flow F：统一多智能体与零闪烁 DAG 前端数据流
```text
Daemon (runtime_projection.multi_agent + kortix.control.multi_agent)
  + REST (session_children + teammates + session_tasks + session_peer_messages)
  └─► packages/sdk/src/core/multi-agent/projection.ts:buildMultiAgentProjection()
       └─► useMultiAgentProjection() (7状态防误杀 + capabilities)
            ├─► BackgroundTasksCard / AgentsLine
            └─► MultiAgentDetailPanel
                 ├─► Tab 1: Agents (点击钻取 SubagentPanel + ← Team 面包屑 + Steer)
                 ├─► Tab 2: TaskDagGraph (dag-layout.ts 拓扑不变零重排)
                 └─► Tab 3: TeamActivityFeed (held 消息置顶审批)
```

---

## 5. 数据库 Schema 变更总览

| 表名 | 变更阶段 | 核心字段与索引 | 迁移安全策略 |
|---|---|---|---|
| `kortix.project_sessions` | Phase 0 | 新增 `harness text NOT NULL DEFAULT 'pi'`、`harness_options jsonb NOT NULL DEFAULT '{}'::jsonb` | `SET lock_timeout = '3s'` + `CHECK ... NOT VALID`，独立事务 `VALIDATE CONSTRAINT`；过滤索引走 `.concurrent.ts` |
| `kortix.session_log_search_entries` | Phase 2 | `(session_id, message_id)` PK、`harness`、`file_paths text[]`、`search tsvector GENERATED ALWAYS ('simple', A/B/D)` | 新表建 GIN + 复合 B-tree，`gin_pending_list_limit = 4096`，RLS 仅限 service_role，Phase 3 按月分区 |
| `kortix.session_tasks` | Phase 3 | `status` 约束增加 `'failed'`，新增 `summary text` | 仅扩展约束，保留 `claimTask` CAS 原子 SQL |
| `kortix.session_turns` & `gateway_request_logs` | Phase 0 | 新增 `trace_id text`、`harness_id text` 及索引 | 支撑 5 分钟 3-SQL 排障 |
| `kortix.rate_limit_buckets` | Phase 3 | `UNLOGGED` 表（`key`, `tokens`, `updated_at`） | 零 WAL 开销跨副本批量令牌续租 |

---

## 6. 必须预防的 7 大架构反模式

| # | 反模式陷阱 | 真实源码诱因 | 结构性预防措施 |
|---|---|---|---|
| 1 | **网关双向翻译阉割满血功能** | `anthropic-messages.ts` / `openai-responses.ts` 经 Chat 转译丢 `cache_control` 与加密 `reasoning` | Phase 0 落地 `DirectDispatch` 同协议直通快路径 |
| 2 | **主表建同步 GIN 堵死连接池** | `DEFAULT_DB_POOL_MAX` 仅 10，且 `stateless-sessions` 将迁移主日志 | 独立 `session_log_search_entries` + `job_queue` 异步投影 + 比例信号量 + 3s 超时 |
| 3 | **镜像层序错误炸毁构建缓存** | `dockerfile-layer.ts` 要求 Chromium 层在变动层之上 | 预装 Harness 严格置于 Chromium 之后、`COPY kortix-agent` 之前 |
| 4 | **沙盒子进程泄密或绕过网关** | `llm-proxy.ts` 漏剥 `x-api-key`；环境变量残留 provider key | `llm-proxy` 剥离 `x-api-key` + `external-env.ts` 严格白名单启动 |
| 5 | **误用 `c.get('sessionId')` 破坏 RBAC** | Web 登录用户 `c.get('sessionId')` 存的是 Supabase 会话 ID | RBAC 强制仅认 `callerKortixSessionId(c)` 并核验 `on_behalf_of_user_id` |
| 6 | **在 SDK/UI 中硬编码 `harness ===`** | 违反 `@kortix/sdk` 能力门控与可维护性 | UI 控制按钮仅认 `capabilities`；团队界面仅消费 `MultiAgentProjection` |
| 7 | **30 分钟硬超时误杀活跃 SubAgent** | `pi/runtime.ts` 在 `runningTools > 0` 时停表；单 PID 杀不死进程树 | 双时钟活性心跳（有进展绝不杀）+ 仅对具体工具超时 + `-pgid` 进程组监管 |
