# Phase 2 架构设计：跨 Harness 记忆、三层 RBAC 检索与 CLI

Phase 2 基于 PostgreSQL 原生全文检索与现有 `on_behalf_of` 权限体系，构建**异步写入解耦、两阶段防漂移 RBAC 校验、比例连接池保护**的跨 Harness 会话检索系统，并通过 MCP 与 CLI 暴露给所有 6 个 Harness。

---

## 1. Phase 2 `[NEW]` / `[MOD]` 目录文件树

```text
packages/
├── db/
│   ├── migrations/[NEW] <ts>_session_log_search_entries.sql
│   └── src/schema/[MOD] kortix.ts
└── sdk/src/
    ├── core/rest/projects-client/[MOD] {sessions,models}.ts  # searchProjectSessions()
    └── core/client/[MOD] kortix.ts

apps/
├── api/src/projects/
│   ├── lib/[NEW] interactive-cross-session.ts               # 5 条件 on_behalf_of 守卫
│   ├── lib/[MOD] session-visibility.ts                      # 增 interactiveSameUserRead 选项
│   ├── session-search/
│   │   ├── [NEW] extract.ts                                 # 脱敏 + file_paths 提取 + 16KB 截断
│   │   ├── [NEW] indexer-worker.ts                          # job_queue 消费者
│   │   ├── [NEW] retriever.ts                               # SessionRetriever + PostgresFtsRetriever
│   │   ├── [NEW] scorer.ts                                  # SearchScorer + Bm25RecencyScorer
│   │   └── [NEW] service.ts                                 # 编排 Stage 1 + Stage 2
│   ├── routes/
│   │   ├── [NEW] session-search.ts                          # POST /sessions/search, GET /messages/:id
│   │   └── [MOD] session-log.ts                             # 启用 interactiveSameUserRead
│   └── [MOD] {session-log-ingest,session-log-purge}.ts
├── kortix-sandbox-agent-server/src/
│   ├── harness/shared/[MOD] mcp-bridge.ts                   # 暴露跨会话检索工具给外部 Harness
│   └── services/tools/platform/
│       ├── [NEW] kortix_session_search.ts
│       └── [NEW] kortix_session_read.ts
└── cli/src/commands/[MOD] {sessions,models}.ts              # --harness, search, read
```

---

## 2. 架构可视化图 (ASCII)

### 2.1 异步检索投影写入管线 (ADR-5)

```text
┌─────────────────────────────────────────────────────────────────────────────────┐
│ 1. 热路径写入 (session-log-ingest.ts:applyBatch)                                │
│    INSERT/UPDATE session_log_messages (零 GIN 锁等待)                           │
│    过滤 (status !== 'streaming' && kind !== 'context')                          │
│    ──► enqueueJob('session_search_index') + pg-broadcast 唤醒                   │
└───────────────────────────────────────┬─────────────────────────────────────────┘
                                        │ (1~2s 内异步消费)
                                        ▼
┌─────────────────────────────────────────────────────────────────────────────────┐
│ 2. 后台投影消费者 (indexer-worker.ts -> extractSearchEntry)                     │
│    密钥脱敏 (RUNTIME_AUDIT_SECRET_VALUE_RE) + 截断 <= 16 KiB + 抽取 file_paths  │
│    ──► UPSERT kortix.session_log_search_entries ('simple' tsvector GIN)         │
└─────────────────────────────────────────────────────────────────────────────────┘
```

### 2.2 两阶段跨 Harness 检索与连接池保护管线

```text
┌─────────────────────────────────────────────────────────────────────────────────┐
│ POST /v1/workspaces/:workspaceId/sessions/search (KORTIX_TOKEN)                 │
├─────────────────────────────────────────────────────────────────────────────────┤
│ [Guard 1] 比例并发信号量: max(2, floor(DB_POOL_MAX * 0.3))                      │
│           (10 连接下最多占 3 槽，死保 7 槽给发消息与鉴权；超额即返 503)         │
│ [Guard 2] resolveInteractiveHumanUserId() (5 条件实时核验)                      │
│ [Stage 1] PostgresFtsRetriever (SET LOCAL statement_timeout = '3000ms')         │
│           SQL 下推: account_id + project_id + simple tsvector -> 取 limit * 4   │
│ [Stage 2] loadVisibleSessionsForList(..., { interactiveSameUserRead: true })    │
│           服务端权威逐会话复核 -> Bm25RecencyScorer 精排 -> 审计写入            │
└─────────────────────────────────────────────────────────────────────────────────┘
```

### 2.3 三层 RBAC 判定决策树

```text
Target Session Row
  ├─► Tier 1: 同 account_id & project_id? 未删除? 非未加私有频道? 非他人DM?
  │     └─[任一不满足]──► 拒绝 (不可见)
  ├─► Tier 2A: visibility === 'project' (同工作区共享会话)?
  │     └─[是]──► 放行 (同工作区同事跨人、跨 Harness 互查!)
  ├─► Tier 2B: 本人 private / 被授权 restricted 会话?
  │     └─► 满足 5 条件 (origin='user' + on_behalf_of===userId + 仅只读 + 禁管理员越权)?
  │           ├─[是]──► 放行只读 (本人多 Harness 接力)
  │           └─[否]──► 回落 Tier 3
  └─► Tier 3 (无人值守 / 触发器 / 多人介入): 仅自己与直接派生链可见
```

---

## 3. 核心代码实现骨架

### 3.1 投影表 SQL DDL (`kortix.session_log_search_entries`)
```sql
CREATE TABLE IF NOT EXISTS kortix.session_log_search_entries (
  session_id   text NOT NULL REFERENCES kortix.project_sessions(session_id) ON DELETE CASCADE,
  message_id   text NOT NULL,
  account_id   uuid NOT NULL,
  project_id   uuid NOT NULL,
  thread_id    text NOT NULL,
  seq          integer NOT NULL,
  harness      text NOT NULL,
  role         text NOT NULL,
  created_at   timestamptz NOT NULL,
  title_text   text NOT NULL DEFAULT '',
  body_text    text NOT NULL DEFAULT '',
  file_paths   text[] NOT NULL DEFAULT '{}'::text[],
  tool_names   text[] NOT NULL DEFAULT '{}'::text[],
  search       tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple'::regconfig, regexp_replace(title_text, '[^[:alnum:]]+', ' ', 'g')), 'A') ||
    setweight(to_tsvector('simple'::regconfig, regexp_replace(array_to_string(file_paths, ' '), '[^[:alnum:]]+', ' ', 'g')), 'B') ||
    setweight(to_tsvector('simple'::regconfig, regexp_replace(body_text, '[^[:alnum:]]+', ' ', 'g')), 'D')
  ) STORED,
  indexed_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, message_id),
  CONSTRAINT session_log_search_entries_role_check CHECK (role IN ('user', 'assistant', 'system'))
);

ALTER TABLE kortix.session_log_search_entries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE kortix.session_log_search_entries FROM anon, authenticated;

CREATE INDEX idx_session_log_search_project_gin
  ON kortix.session_log_search_entries USING gin (search) WITH (gin_pending_list_limit = 4096);
CREATE INDEX idx_session_log_search_project_scope
  ON kortix.session_log_search_entries (account_id, project_id, harness, created_at DESC);
CREATE INDEX idx_session_log_search_file_paths_gin
  ON kortix.session_log_search_entries USING gin (file_paths);
```

### 3.2 5 条件交互身份守卫 (`interactive-cross-session.ts`)
```ts
export async function resolveInteractiveHumanUserId(input: {
  boundCredentialSessionId: string | null;
  credentialKind: string;
  loadedUserId: string;
  tokenRow: { sessionId: string | null; onBehalfOfUserId: string | null } | null;
  callerSession: { origin: string } | null;
}): Promise<string | null> {
  if (!input.boundCredentialSessionId) return null;
  if (input.credentialKind !== 'agent_session' && input.credentialKind !== 'pat') return null;
  if (!input.tokenRow || input.tokenRow.sessionId !== input.boundCredentialSessionId) return null;
  if (!input.tokenRow.onBehalfOfUserId || input.tokenRow.onBehalfOfUserId !== input.loadedUserId) return null;
  if (input.callerSession?.origin !== 'user') return null;
  return input.loadedUserId;
}
```

### 3.3 脱敏与文件路径抽取 (`session-search/extract.ts`)
```ts
export function extractSearchEntry(
  sessionId: string, projectId: string, accountId: string,
  sessionTitle: string, message: SessionLogMessage,
): SearchEntryUpsert {
  const rawBody = flattenBlocksTextAndToolSummaries(message.blocks);
  const redacted = redactSecretValues(jsonbSafeString(rawBody)).slice(0, 16 * 1024);
  const filePaths = extractNormalizedFilePaths(message.blocks);
  const toolNames = extractToolNames(message.blocks);
  return {
    sessionId, messageId: message.id, accountId, projectId,
    threadId: message.thread_id, seq: message.seq,
    harness: message.producer?.harness ?? 'pi',
    role: message.role, createdAt: message.created_at,
    titleText: [sessionTitle, ...toolNames].join(' '),
    bodyText: redacted, filePaths, toolNames,
  };
}
```

### 3.4 检索接口 Seam (`session-search/retriever.ts` & `scorer.ts`)
```ts
export interface SessionRetriever {
  readonly id: string; // 'pg-fts' (Phase 2 默认；未来可扩展而不改路由与 RBAC)
  searchCandidates(scope: SearchRbacScope, query: SessionSearchQuery): Promise<RawSearchCandidate[]>;
}
export interface SearchScorer {
  score(candidates: RawSearchCandidate[], query: SessionSearchQuery): ScoredSearchHit[];
}
```

### 3.5 平台/MCP 检索工具 (`kortix_session_search.ts`)
```ts
export const SessionSearchArgsSchema = z.object({
  query: z.string().min(1).max(256),
  harnesses: z.array(z.enum(HARNESS_IDS)).optional(),
  file_paths: z.array(z.string()).optional(),
  include_current: z.boolean().optional().default(false),
  limit: z.number().int().min(1).max(20).optional().default(10),
});
// 执行时默认传 exclude_session_id: params.include_current ? undefined : process.env.KORTIX_SESSION_ID
```

---

## 4. 关键代码执行链

```text
Codex 需要了解上午 Claude Code 改过什么
  └─► 1. Codex 调用 MCP tool: kortix_session_search({ query: "auth token", harnesses: ["claude-code"] })
       └─► 2. HarnessMcpBridge -> kortix_session_search.ts (注入 exclude_session_id = 当前 Codex 会话)
            └─► 3. POST /v1/workspaces/:id/sessions/search (带 KORTIX_TOKEN + traceparent)
                 └─► 4. session-search/service.ts: 占信号量 -> 5条件核验 -> Stage1 FTS(3s) -> Stage2 RBAC复核
                      └─► 5. 返回命中片段 (含 session_id, seq, file_paths, snippet)
                           └─► 6. Codex 按需调用 kortix_session_read(session_id, before_seq) 读取完整上下文
```
