# Phase 2 Spec：跨 Harness 记忆、三层 RBAC 检索与 CLI

## 问题与目标

当用户在同项目或同工作区下先后使用不同 Harness（如先用 `Claude Code` 改造接口，再开 `Codex` 或 `DeepSeek Harness` 继续联调）时，需要一种低延迟、零越权、且不拖垮数据库交易链路的方式，让后续 Harness 精准检索前序会话的工作内容与文件变更。

---

## 核心功能与行为契约

### 1. 异步 PostgreSQL 检索投影 (`kortix.session_log_search_entries`, ADR-5)
- 建立与原始日志表解耦的检索投影表 `kortix.session_log_search_entries`，使用 PostgreSQL 原生 `'simple'` `tsvector` GIN 索引（权重分配：标题/工具名 `A`、文件路径 `B`、正文摘要 `D`）以及 `file_paths text[]` GIN 索引，并设置 `gin_pending_list_limit = 4MB`。
- 在 `session-log-ingest.ts` 写入主记录后，仅将**已落定（`status !== 'streaming'`）且非系统上下文（`kind !== 'context'`）**的消息通过 `kortix.job_queue` 入队，配合 `pg-broadcast` 唤醒后台消费者异步投影（正常延迟 < 1–2 秒）。
- 投影提取纯函数 `extractSearchEntry` 强制执行：密钥模式脱敏（`RUNTIME_AUDIT_SECRET_VALUE_RE`）、`≤ 16KB` 正文截断、以及从读写/终端工具参数中提取标准化 `file_paths`。
- 删除/过期清理与 `project_sessions` `ON DELETE CASCADE` 及 `session-log-purge.ts` 联动同步清除。

### 2. 三层 RBAC 权限隔离与两阶段检索 (ADR-4)
- **Tier 1（不可逾越的硬边界）**：严格锁定当前 `(account_id, project_id)`；排除已删除（tombstoned）会话；排除未加入的私有频道（`private space`）及他人 1 对 1 私聊（DM）；保留 KaaB 后端兄弟隔离。
- **Tier 2（团队共享互通 + 本人交互私有自查）**：
  - 同工作区内所有可见空间下的 `visibility = 'project'` 团队共享会话，**允许同工作区同事跨人、跨 Harness 互查**。
  - 当且仅当 `interactiveSameUserRead: true` 在只读检索/读日志接口触发，且实时核验满足全部 5 项条件（沙盒绑定凭证、`token.sessionId === boundCredentialSessionId`、非缓存的最新 `account_tokens.on_behalf_of_user_id === loaded.userId`、`callerSession.origin === 'user'`、且强制关闭管理员越权 `canManageProject: false, accountSessionOversight: false`）时，允许沙盒会话**只读**检索发起人本人的 `private` 与被授权 `restricted` 会话。
- **Tier 3（无人值守 / 受管 / 多人介入会话）**：`on_behalf_of_user_id` 为 `NULL` 时自动回落至 `agentSessionStanding`，仅可见 `visibility = 'project'` 会话与自身派生链。
- **两阶段防漂移校验**：Stage 1 SQL 下推过滤并粗排取 `limit * 4` 候选；Stage 2 批量调用权威鉴权函数 `loadVisibleSessionsForList` 二次复核，彻底杜绝 SQL 条件漂移导致的越权泄露。所有 Tier 2 跨会话访问记录审计日志。

### 3. 检索 API、连接池保护与扩展 Seam
- 新增 `POST /v1/workspaces/:workspaceId/sessions/search`（支持 `query`、`harnesses`、`session_ids`、`exclude_session_id`、`file_paths`、`roles`、`from`/`to` 与游标分页），并在 `GET .../sessions/:sid/log` 及新增消息上下文窗口接口上启用 `interactiveSameUserRead`。
- **连接池反压保护**：检索路由受限于动态比例信号量 `max(2, floor(DB_POOL_MAX * 0.3))`（在 `DB_POOL_MAX = 10` 时最多占 3 个，保底留 7 个连接给核心业务），超额快速返回 `503 search_busy`；单次查询强制 `SET LOCAL statement_timeout = '3000ms'`。
- **轻量化未来扩展 Seam**：定义 `SessionRetriever` 与 `SearchScorer` 接口（Phase 2 仅实现 `PostgresFtsRetriever` + `Bm25RecencyScorer`），不引入重型 RAG 或 Reranker 模型。

### 4. MCP 工具与 CLI 支持
- 新增平台/MCP 工具 `kortix_session_search`（默认排除当前 `session_id`）与 `kortix_session_read`（受 49KB 输出上限保护），同时暴露给 `pi`/`pi-minimal` 与 `HarnessMcpBridge`。
- CLI 新增 `kortix sessions create --harness`、`sessions list --harness`、`sessions search`、`sessions read` 与 `models list --harness`。

---

## 测试 Seam 与退出标准

- 9 场景三层 RBAC 负向安全矩阵全部通过（跨租户、未加私有频道、他人 DM、他人私有会话、同工作区共享、本人交互自查、管理员不越权、无人值守不越权、成员撤销后立即失效）。
- 100 万索引行 + 50 并发压测达标（P95 ≤ 300ms），200 并发慢查询洪峰下核心业务延迟波动 < +15%。
- 端到端跨 Harness 闭环：Claude Code 完成修改 → Codex 立即检索并准确还原改动文件与上下文。
