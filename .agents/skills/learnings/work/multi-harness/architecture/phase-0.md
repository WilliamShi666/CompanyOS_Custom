# Phase 0 架构设计：底座契约、AICodeWith 网关与 Roys Alpha / Pi 拆分

Phase 0 专注于打通**跨层契约真值**、**`AICodeWith` 同协议直通网关**、**`Roys Alpha`/`Pi` 内核拆分**、**沙盒镜像分层**以及**进程组监管与 8 跳 Trace 底盘**。

---

## 1. Phase 0 `[NEW]` / `[MOD]` 目录文件树

```text
packages/
├── api-contract/src/
│   ├── [NEW] harness-registry.ts              # HARNESS_IDS, HARNESS_REGISTRY, optionsSchema
│   ├── [MOD] sandbox-layout.ts                # 追加 harness-registry.ts 至 KORTIXD_SHARED_SOURCES
│   └── [MOD] session-log/{wire,capabilities}.ts
├── db/
│   ├── migrations/
│   │   ├── [NEW] <ts>_project_sessions_harness.sql      # 加 harness + harness_options + NOT VALID 约束
│   │   ├── [NEW] <ts>_project_sessions_harness_val.sql  # VALIDATE CONSTRAINT
│   │   └── [NEW] <ts>_trace_id_harness_columns.sql      # session_turns & gateway_request_logs
│   └── src/
│       ├── [MOD] connection-defaults.ts       # DEFAULT_DB_POOL_MAX = 10
│       └── [MOD] schema/kortix.ts
├── llm-gateway/src/pipeline/
│   ├── [NEW] direct-dispatch.ts               # 同协议直通快路径 (Anthropic / Responses)
│   ├── [MOD] circuit-breaker.ts               # breakerKey() 纳入 protocol 维度
│   ├── [MOD] streaming.ts                     # DEFAULT_INACTIVITY_MS 收紧至 120s / 300s
│   └── [MOD] request-origin.ts                # 扩展 harnessId, traceId
├── shared/src/
│   ├── [NEW] otel-batcher.ts                  # 2048 Span 有界批量 OTLP 导出器
│   └── [MOD] sandbox/dockerfile-layer.ts & runtime-versions.json
└── sdk/src/
    └── [NEW] core/harness-registry.ts         # 与 api-contract 同步的无框架镜像

apps/
├── api/src/
│   ├── llm-gateway/
│   │   ├── providers/[NEW] registry.ts        # FirstClassProviderAdapter 接口
│   │   ├── providers/[NEW] aicodewith.ts      # AICodeWith 三协议解析实现
│   │   └── [MOD] models/{provider-registry,servable-catalog}.ts & resolution/resolve-candidates.ts
│   ├── projects/
│   │   ├── routes/[MOD] {project-sessions,models}.ts
│   │   └── session-lifecycle/[MOD] create-session.ts
│   └── shared/[MOD] database-capacity.ts
├── llm-gateway/src/
│   ├── [MOD] server.ts & routes.ts            # 接入 DirectDispatch & traceparent
│   └── [NEW] metrics.ts                       # Prometheus /metrics
├── kortix-sandbox-agent-server/src/
│   ├── harness/
│   │   ├── [MOD] harness.ts                   # 注册 pi, pi-minimal (+ Phase 1/3 占位)
│   │   ├── [MOD] pi/{service,runtime}.ts      # PiRuntimeProfile: 'full' | 'minimal'
│   │   └── [NEW] shared/{supervisor,request-trace}.ts
│   └── services/llm-proxy/[MOD] llm-proxy.ts  # 剥离 x-api-key + 注入 traceparent/x-kortix-harness
└── sandbox/[MOD] Dockerfile                   # Chromium 之后预装锁版本工具链
```

---

## 2. 架构可视化图 (ASCII)

### 2.1 `AICodeWith` 三协议路由与 `DirectDispatch` 同协议直通快路径

```text
Inbound HTTP Request (from llm-proxy)
  │
  ├─► POST /v1/messages (Claude Code)
  ├─► POST /v1/responses (Codex)
  └─► POST /v1/chat/completions (Pi / DSH / Hermes)
          │
          ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ apps/llm-gateway/src/routes.ts                                             │
│   1. 鉴权 + 计费额度预占 (/internal/gateway)                               │
│   2. resolveCandidates() -> aicodewith.ts 解析目标 UpstreamDescriptor       │
└─────────────────────────┬──────────────────────────────┬───────────────────┘
                          │                              │
        [Ingress == Upstream.kind]              [Ingress != Upstream.kind]
      (/v1/messages -> 'anthropic')            (如 chat/completions -> claude)
     (/v1/responses -> 'openai-responses')               │
                          │                              ▼
                          ▼                ┌─────────────────────────────────┐
┌────────────────────────────────────────┐ │ Existing Ingress Translator     │
│ DirectDispatch (direct-dispatch.ts)    │ │ + AI SDK + callUpstream()       │
│ - 仅改写 JSON.model 与注入上游 Key      │ └─────────────────────────────────┘
│ - 100% 保留 cache_control/thinking签名 │
│ - 100% 保留 Codex 加密 reasoning       │
│ - 走协议分片熔断器 (breakerKey+protocol)│
│ - 流式 SSE 旁路扫描 Token 用量结算     │
└─────────────────────────┬──────────────┘
                          ▼
   AICodeWith (https://api.aicodewith.com)
   ├─► /v1/messages           (Claude)
   ├─► /chatgpt/v1/responses  (Codex / GPT-5.x)
   └─► /v1/chat/completions   (DeepSeek / Compat)
```

### 2.2 沙盒镜像分层缓存架构

```text
┌───────────────────────────────────────────────────────────────────┐
│ Layer 1: Base OS + bun / node / uv                                │  ◄─ 极少变动
├───────────────────────────────────────────────────────────────────┤
│ Layer 2: apt / pip + Chromium (~150 MB)                           │  ◄─ 缓存锚点！绝不上移变动层
├───────────────────────────────────────────────────────────────────┤
│ Layer 3: Pinned External Harnesses (runtime-versions.json 锁 SHA) │
│   ├─ /opt/kortix/claude/bin/claude                                │
│   ├─ /opt/kortix/codex/bin/codex                                  │
│   ├─ /opt/kortix/dsh/ (dsh + plugins/dsh-agent-teams, billion-ctx)│
│   └─ /opt/kortix/hermes/venv/bin/hermes                           │
├───────────────────────────────────────────────────────────────────┤
│ Layer 4: COPY kortix-agent (kortixd) + kortix CLI                 │  ◄─ 高频迭代层，不影响 Chromium 缓存
└───────────────────────────────────────────────────────────────────┘
```

### 2.3 `Roys Alpha` (`pi`) vs 纯净 `Pi` (`pi-minimal`) Profile 组装

```text
                src/harness/pi/service.ts
                ┌───────────┴───────────┐
                ▼                       ▼
     piDefinition ('pi')     piMinimalDefinition ('pi-minimal')
      display: Roys Alpha             display: Pi
       profile: 'full'             profile: 'minimal'
                │                       │
                └───────────┬───────────┘
                            ▼
                PiRuntime (pi/runtime.ts)
     ┌──────────────────────┴──────────────────────┐
     │ 共享底座: AgentCore, read/write/edit/bash,   │
     │ llm-proxy, SessionLogPort, TurnRelay        │
     └──────────────────────┬──────────────────────┘
                            │
        [profile === 'full']│           [profile === 'minimal']
                            ▼                       ▼
     加载全部 13 个扩展 + 项目包:            跳过全部 13 个扩展，
     codemode, workflow, subagents,         仅挂载基础工具 + 检索 MCP
     context-record, goal, follow-through...
```

---

## 3. 核心代码实现骨架

### 3.1 Harness 注册表 (`packages/api-contract/src/harness-registry.ts`)
```ts
import { z } from 'zod';

export const HARNESS_IDS = [
  'pi',
  'pi-minimal',
  'claude-code',
  'codex',
  'deepseek-harness',
  'hermes',
] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export type WireDialect = 'openai-chat' | 'anthropic-messages' | 'openai-responses';

export interface HarnessMetadata {
  readonly id: HarnessId;
  readonly displayName: string;
  readonly supportedApis: readonly WireDialect[];
  readonly optionsSchema: z.ZodType<Record<string, unknown>>;
}

export const HARNESS_REGISTRY: Record<HarnessId, HarnessMetadata> = {
  pi: {
    id: 'pi',
    displayName: 'Roys Alpha',
    supportedApis: ['openai-chat', 'anthropic-messages', 'openai-responses'],
    optionsSchema: z.object({
      codemode: z.enum(['on', 'only', 'off']).optional(),
      context: z.enum(['record', 'summary']).optional(),
    }).strict(),
  },
  'pi-minimal': {
    id: 'pi-minimal',
    displayName: 'Pi',
    supportedApis: ['openai-chat'],
    optionsSchema: z.object({ context: z.enum(['record', 'summary']).optional() }).strict(),
  },
  'claude-code': {
    id: 'claude-code',
    displayName: 'Claude Code',
    supportedApis: ['anthropic-messages'],
    optionsSchema: z.object({
      permission_mode: z.enum(['default', 'acceptEdits', 'plan']).optional(),
      max_turns: z.number().int().positive().max(200).optional(),
      thinking_budget: z.number().int().nonnegative().optional(),
    }).strict(),
  },
  codex: {
    id: 'codex',
    displayName: 'Codex',
    supportedApis: ['openai-responses'],
    optionsSchema: z.object({
      approval_policy: z.enum(['on-request', 'never']).optional(),
      sandbox_mode: z.enum(['workspace-write', 'danger-full-access']).optional(),
      reasoning_effort: z.enum(['low', 'medium', 'high']).optional(),
    }).strict(),
  },
  'deepseek-harness': {
    id: 'deepseek-harness',
    displayName: 'DeepSeek Harness',
    supportedApis: ['openai-chat', 'anthropic-messages'],
    optionsSchema: z.object({
      mode: z.enum(['standard', 'code', 'minimal', 'creator']).optional(),
      plugins: z.array(z.enum(['dsh-agent-teams', 'billion-context'])).optional(),
    }).strict(),
  },
  hermes: {
    id: 'hermes',
    displayName: 'Hermes',
    supportedApis: ['openai-chat', 'anthropic-messages', 'openai-responses'],
    optionsSchema: z.object({
      profile: z.string().min(1).max(64).optional(),
      enabled_toolsets: z.array(z.string().min(1)).optional(),
    }).strict(),
  },
};

export function isModelCompatibleWithHarness(
  harness: HarnessId,
  modelWireApis: readonly WireDialect[],
): boolean {
  const allowed = HARNESS_REGISTRY[harness].supportedApis;
  return modelWireApis.some((api) => allowed.includes(api));
}
```

### 3.2 `AICodeWith` 一级 Provider (`apps/api/src/llm-gateway/providers/aicodewith.ts`)
```ts
export interface FirstClassProviderAdapter {
  readonly id: string;
  supportedApis(modelId: string): readonly WireDialect[];
  resolveDescriptor(modelId: string, apiKey: string, baseUrl?: string): UpstreamDescriptor;
}

export const aicodewithProvider: FirstClassProviderAdapter = {
  id: 'aicodewith',
  supportedApis(modelId: string) {
    if (modelId.startsWith('claude-')) return ['anthropic-messages', 'openai-chat'];
    if (modelId.startsWith('gpt-5') || modelId.startsWith('codex-')) return ['openai-responses', 'openai-chat'];
    return ['openai-chat'];
  },
  resolveDescriptor(modelId: string, apiKey: string, baseUrl = process.env.AICODEWITH_BASE_URL ?? 'https://api.aicodewith.com') {
    const base = baseUrl.replace(/\/+$/, '');
    if (modelId.startsWith('claude-')) {
      return { provider: 'aicodewith', kind: 'anthropic', baseUrl: `${base}/v1`, resolvedModel: modelId, auth: { header: 'x-api-key', value: apiKey } };
    }
    if (modelId.startsWith('gpt-5') || modelId.startsWith('codex-')) {
      return { provider: 'aicodewith', kind: 'openai-responses', baseUrl: `${base}/chatgpt/v1`, resolvedModel: modelId, auth: { header: 'authorization', value: `Bearer ${apiKey}` } };
    }
    return { provider: 'aicodewith', kind: 'openai-compat', baseUrl: `${base}/v1`, resolvedModel: modelId, auth: { header: 'authorization', value: `Bearer ${apiKey}` } };
  },
};
```

### 3.3 同协议直通快路径 (`packages/llm-gateway/src/pipeline/direct-dispatch.ts`)
```ts
export function shouldDirectDispatch(ingressDialect: WireDialect, upstreamKind: string): boolean {
  return (
    (ingressDialect === 'anthropic-messages' && upstreamKind === 'anthropic') ||
    (ingressDialect === 'openai-responses' && upstreamKind === 'openai-responses')
  );
}

// 熔断器键纳入 protocol，防止 AICodeWith 单协议故障连累其余协议
export function breakerKey(descriptor: UpstreamDescriptor, model: string, protocol: WireDialect): string {
  return [descriptor.provider, protocol, descriptor.baseUrl ?? '', descriptor.resolvedModel ?? model, descriptor.credentialId].join('|');
}
```

### 3.4 `llm-proxy` 密钥剥离与全链路透传 (`llm-proxy.ts`)
```ts
const STRIP_REQ_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding',
  'authorization', 'x-api-key', // 同时剥离 Claude Code 发送的 x-api-key 占位符
]);

// 在 proxyToGateway() 中强制补打上下文头（外部 CLI 无需感知）：
upstreamHeaders.set('authorization', `Bearer ${liveKortixToken}`);
if (traceCtx) {
  upstreamHeaders.set('traceparent', formatChildTraceparent(traceCtx));
  upstreamHeaders.set('x-kortix-harness', traceCtx.harnessId);
  upstreamHeaders.set('x-kortix-turn-id', traceCtx.messageId);
}
```

### 3.5 `HarnessSupervisor` 进程组监管 (`src/harness/shared/supervisor.ts`)
```ts
export class HarnessSupervisor {
  spawn(cmd: string[], opts: { env: Record<string, string>; cwd: string; harnessId: string }) {
    const child = Bun.spawn(cmd, { ...opts, detached: true, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    // 记录 pgid (= child.pid) 至 ${stateDir}/supervisor-pgids.json，支持 kortixd 崩溃重启后清理孤儿树
    this.persistPgid(child.pid, opts.harnessId);
    return child;
  }

  async stopGroup(pgid: number, rpcCancel?: () => Promise<void>): Promise<void> {
    if (rpcCancel) await Promise.race([rpcCancel().catch(() => {}), Bun.sleep(3_000)]);
    try { process.kill(-pgid, 'SIGTERM'); } catch { return; }
    if (await this.waitPgidExit(pgid, 5_000)) return;
    try { process.kill(-pgid, 'SIGKILL'); } catch {}
    await this.reapBySupervisorTokenInProc(pgid);
  }
}
```

---

## 4. 数据库 DDL 片段 (`project_sessions` 与 Trace 列)

```sql
SET lock_timeout = '3s';
ALTER TABLE kortix.project_sessions
  ADD COLUMN IF NOT EXISTS harness text NOT NULL DEFAULT 'pi',
  ADD COLUMN IF NOT EXISTS harness_options jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE kortix.project_sessions
  ADD CONSTRAINT project_sessions_harness_check
  CHECK (harness IN ('pi', 'pi-minimal', 'claude-code', 'codex', 'deepseek-harness', 'hermes'))
  NOT VALID;
-- 独立迁移：ALTER TABLE kortix.project_sessions VALIDATE CONSTRAINT project_sessions_harness_check;
-- 并发索引（.concurrent.ts）：
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_project_sessions_project_harness_live
  ON kortix.project_sessions (project_id, harness, updated_at DESC, session_id DESC)
  WHERE ((metadata ? 'deletedAt') IS NOT TRUE);
```
- `packages/db/src/connection-defaults.ts`：`DEFAULT_DB_POOL_MAX = 10`（同步更新 `database-capacity.ts`）。
