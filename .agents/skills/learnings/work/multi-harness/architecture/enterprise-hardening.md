# 企业级高并发、高可用与全链路观测专项架构

本专项架构将多 Harness Agent OS 视为生产级高并发后端服务进行系统性加固（遵循 ADR-6：低成本底盘前置 Phase 0/1，规模化能力在 Phase 3 集中收口；同时按平台定位校准，不引入重型多路 RAG 或独立 Reranker 模型）。

---

## 1. 加固模块目录文件树 (`[NEW]` / `[MOD]`)

```text
packages/
├── shared/src/
│   ├── [NEW] rate-limit-store.ts              # RateLimiterStore 接口 + L1/L2 UNLOGGED PG 实现
│   └── [NEW] otel-batcher.ts                  # 2048 Span 有界环形批量 OTLP 导出器
└── llm-gateway/src/pipeline/
    ├── [NEW] upstream-concurrency.ts          # UpstreamConcurrencyGate (AIMD + 交互优先队列)
    ├── [MOD] circuit-breaker.ts               # breakerKey() 纳入 protocol + pg-broadcast
    └── [MOD] streaming.ts                     # 流静默超时收紧至 120s / 300s

apps/
├── api/src/
│   ├── projects/lib/[NEW] sandbox-admission-gate.ts  # 四级加权并发准入控制
│   └── shared/[MOD] {rate-limit,database-capacity}.ts
├── llm-gateway/src/
│   ├── [NEW] metrics.ts                       # Gateway Prometheus /metrics
│   └── [MOD] {server,routes,idempotency}.ts   # 流式首字节前 5s 并发锁
└── kortix-sandbox-agent-server/src/
    ├── harness/shared/[NEW] {supervisor,request-trace,tool-timeout,tool-idempotency-wal}.ts
    └── services/resources/[MOD] {resources,disk-cleanup}.ts  # 80/88/92% 水位 + 状态配额清理
```

---

## 2. 高并发、全链路观测与排障可视化 (ASCII)

### 2.1 全栈高并发防护与背压拓扑

```text
┌─────────────────────────────────────────────────────────────────────────────────┐
│ [1] 沙盒准入: SandboxAdmissionGate (pg_advisory_xact_lock + 4级加权配额 -> 429) │
├─────────────────────────────────────────────────────────────────────────────────┤
│ [2] API 背压: 比例信号量 max(2, floor(DB_POOL_MAX*0.3)) + 3s statement_timeout  │
├─────────────────────────────────────────────────────────────────────────────────┤
│ [3] 跨副本限流: RateLimiterStore (L1 本地桶 ◄──批量续租──► L2 UNLOGGED PG 表)  │
├─────────────────────────────────────────────────────────────────────────────────┤
│ [4] 网关并发: InflightBudget + UpstreamConcurrencyGate (AIMD) + 协议分片熔断器  │
├─────────────────────────────────────────────────────────────────────────────────┤
│ [5] 沙盒监管: HarnessSupervisor (-pgid, 80/88/92% 水位, 工具硬超时 + 幂等 WAL)  │
└─────────────────────────────────────────────────────────────────────────────────┘
```

### 2.2 8 跳 W3C `traceparent` 穿透链

```text
[1] Web / CLI ──► [2] apps/api (request-context) ──► [3] kortixd (request-trace ALS)
   traceparent       绑定 trace_id, harness_id          ├──► [4] External Harness (ENV/RPC)
                     记录 session_turns.trace_id        ├──► [5] HarnessMcpBridge (child span)
                                                        └──► [6] llm-proxy (强制补打 traceparent
                                                                  + x-kortix-harness + turn_id)
                                                                       │
                                                                       ▼
[8] AICodeWith ◄──(x-request-id + traceparent)── [7] apps/llm-gateway (记录 gateway_request_logs)
```

### 2.3 5 分钟 3-SQL 排障决策树

```text
报错 session_id / trace_id
  │
  ▼
[SQL 1] 查 kortix.session_turns JOIN session_sandboxes
  ├─ state='delivering' & end_reason='abandoned' ──► 跳点 2->3: 沙盒未就绪/代理超时
  ├─ end_reason='runtime_gone' & oom_guard != null ──► 跳点 3: 沙盒 OOM (Harness 内存超限)
  ├─ end_error.name = 'TimeoutError'               ──► 跳点 3: 看门狗/工具超时 ──► [SQL 3]
  └─ end_reason='failed'                           ──► 跳点 4: 网关/AICodeWith ──► [SQL 2]
                                                        │
[SQL 2] 查 kortix.gateway_request_logs                  ▼
  ├─ timing.admit_ms 高  ──► API 准入或 DB 拥堵
  ├─ status 429/5xx      ──► AICodeWith 上游限流/异常
  └─ 无记录              ──► 调用模型前在沙盒内部挂掉 ──► [SQL 3]
                                                        │
[SQL 3] 查 kortix.audit_events_all (+ /kortix/diag)     ▼
  └─ 定位最后一个 phase='started' 但无 'completed' 的 tool_call_id 或 RBAC 拦截记录
```

---

## 3. 核心代码实现骨架

### 3.1 四级加权沙盒准入 (`sandbox-admission-gate.ts`)
```ts
const HARNESS_WEIGHT: Record<HarnessId, number> = {
  pi: 1.0, 'pi-minimal': 1.0, hermes: 1.0, 'claude-code': 1.5, codex: 1.5, 'deepseek-harness': 2.0,
};

export async function assertSandboxAdmission(tx: DbTx, input: { accountId: string; projectId: string; harness: HarnessId; teamEnabled?: boolean }) {
  await tx.execute(sql`SET LOCAL lock_timeout = '2000ms'`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('quota:account:' || ${input.accountId}))`);
  const weight = input.harness === 'deepseek-harness' && input.teamEnabled ? 3.0 : HARNESS_WEIGHT[input.harness];
  // 统计 RUNNING_SANDBOX_STATUSES 活跃权重和，超过账户/项目/全局上限则抛 429 sandbox_concurrency_limit
  return { weight };
}
```

### 3.2 分层跨副本限流接口 (`packages/shared/src/rate-limit-store.ts`)
```ts
export interface RateLimiterStore {
  consume(key: string, policy: { limit: number; windowMs: number; cost?: number }): Promise<RateLimitResult>;
  acquireLease(key: string, maxConcurrency: number, ttlMs: number, ownerId: string): Promise<ConcurrencyLease>;
  releaseLease(key: string, ownerId: string): Promise<void>;
}
// 默认 L2 使用 UNLOGGED 表，零 WAL 开销，每批申请 50 个令牌，不阻塞单次请求
```

### 3.3 AIMD 上游并发信号量 (`upstream-concurrency.ts`)
```ts
export class UpstreamConcurrencyGate {
  onSuccess(key: string) { /* 连续 10 次 2xx 后 window = min(maxWindow, window + 1) */ }
  onThrottle(key: string) { /* 遇 429/503 立即 window = max(2, Math.floor(window / 2)) */ }
  canAdmit(key: string, priority: 'interactive' | 'background'): boolean {
    const util = this.inFlight(key) / this.window(key);
    return priority === 'background' ? util < 0.85 : util < 1.0;
  }
}
```

### 3.4 批量 OTLP 导出器 (`packages/shared/src/otel-batcher.ts`)
```ts
export class BoundedOtlpBatcher {
  private readonly ring: OtelSpan[] = [];
  enqueue(span: OtelSpan) {
    if (this.ring.length >= 2048) this.ring.shift(); // 满队列丢弃最旧，绝不阻塞主业务
    this.ring.push(span);
    if (this.ring.length >= 100) void this.flush();
  }
}
```

---

## 4. 基线缺口矩阵、重试归属与 3 条标准 RCA SQL

### 4.1 关键差距对照
| 领域 | 现有基线 | 加固增量 |
|---|---|---|
| **DB 连接池与检索** | `DB_POOL_MAX=6` | 调至 **`DB_POOL_MAX = 10`**；异步投影表 + 比例信号量 + `3s` 超时 |
| **熔断与流超时** | 无协议维度；静默 90 分钟 | `breakerKey` 加 `protocol` + `pg-broadcast`；静默收紧至 `120s`/`300s` |
| **进程组与工具** | 单 PID 清理；无工具硬超时 | `HarnessSupervisor` `-pgid` + 三级水位；工具硬超时 + 幂等 WAL |

### 4.2 单层重试归属（防风暴）
- `apps/llm-gateway` 独占请求内密钥池轮换与降级；外部 CLI 内部 HTTP 重试封顶 `≤ 1–2` 次；`kortixd` 仅在网关穷尽候选后做有界恢复；4xx、OOM 绝不重试；上下文溢出仅触发单次压缩重放。

### 4.3 5 分钟 RCA 标准 SQL
```sql
-- SQL 1: 查控制面轮次与沙盒归宿
SELECT t.turn_token, t.message_id, t.trace_id, t.harness_id, t.state, t.end_reason, t.end_error,
       s.status AS sandbox_status, s.stop_reason, s.metadata->>'lastMemoryGuardReason' AS oom_guard
FROM kortix.session_turns t LEFT JOIN kortix.session_sandboxes s ON s.sandbox_id = t.sandbox_id
WHERE t.session_id = $1 OR t.trace_id = $2 ORDER BY t.started_at DESC LIMIT 10;

-- SQL 2: 查网关与 AICodeWith 请求日志
SELECT request_id, created_at, provider, resolved_model, served_model, status, ok, error_code,
       latency_ms, attempts, candidates_tried, metadata->'timing' AS timing
FROM kortix.gateway_request_logs
WHERE session_id = $1 OR trace_id = $2 ORDER BY created_at DESC LIMIT 20;

-- SQL 3: 查工具与子进程审计明细
SELECT occurred_at, action, phase, outcome, error_code, correlation_id AS trace_id, tool_call_id, input_summary
FROM kortix.audit_events_all
WHERE session_id = $1 AND occurred_at >= now() - interval '24 hours' ORDER BY occurred_at DESC LIMIT 50;
```

---

## 5. 长程存储治理与轻量化扩展 Seam
- **单沙盒状态配额 (`disk-cleanup.ts`)**：`claude` 孤儿 JSONL >100MB 清理；`codex`/`hermes` 本地存储上限 512MB；`dsh` `billion-context` 缓存上限 1GB LRU 淘汰。
- **PG 长期治理 (Phase 3)**：`session_log_search_entries` 按月范围分区、低比例 autovacuum；单会话 >25,000 条消息冷归档至 S3 JSONL。
- **检索扩展 Seam**：`SessionRetriever` 与 `SearchScorer` 接口保留未来可选接入混合检索的扩展口（RBAC 始终下推至 Retriever 内部）。
