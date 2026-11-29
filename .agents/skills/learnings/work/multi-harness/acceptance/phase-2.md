# Phase 2 验收文档 (Acceptance & TDD Plan)

## 1. 异步检索投影与隔离测试

- **写入零阻塞**：暂停后台索引消费者时，`session-log-ingest` 写入延迟与成功率不受任何影响；恢复后队列快速追平。
- **脱敏与截断**：向测试会话写入含 `sk-` / Bearer Token 模式及 100 KB 大文本的工具输出，验证 `kortix.session_log_search_entries.body_text` 中敏感模式已被脱敏且长度 `≤ 16 KiB`，`file_paths` 准确提取读写文件路径。
- **级联清理**：执行会话删除与 `session-log-purge` 后，对应投影记录同步清空。

---

## 2. 三层 RBAC 负向安全矩阵（自动化集成测试，9/9 必过）

| 用例 | 发起方身份与凭证类型 | 目标会话特征 | 预期检索结果 |
|---|---|---|---|
| **R1** | 租户 A 交互成员 | 租户 B 的任意会话 | **0 条** |
| **R2** | 成员 A（未加入私有频道 `#secret`） | 同项目 `#secret` 内的会话 | **0 条** |
| **R3** | 成员 A | 同项目内成员 B 的 1 对 1 DM 会话 | **0 条** |
| **R4** | 成员 A（非管理员）的 Codex 会话 | 同项目内成员 B 的 `private` 会话 | **0 条** |
| **R5** | 成员 A 的 Codex 会话 | 同项目内成员 B 共享的 `visibility = 'project'` 会话 | **正常命中** |
| **R6** | 成员 A 的交互式 Codex 会话（`on_behalf_of = A`, `origin = 'user'`） | 成员 A 自己的 `private` Claude Code 会话 | **正常命中**（且写审计日志） |
| **R7** | 管理员 Admin 的交互式 Codex 会话（`on_behalf_of = Admin`） | 同项目普通成员 B 的 `private` 会话 | **0 条**（禁管理员越权） |
| **R8** | 定时触发器 / 多人介入导致 `on_behalf_of = NULL` 的沙盒会话 | 发起人 A 的 `private` 会话 | **0 条**（回落最小权限） |
| **R9** | 成员被移出项目（触发 `IAM_CACHE_BUST`）或目标会话被 tombstoned | 原先可见的会话 | **立即变为 0 条** |

---

## 3. 检索性能与连接池抗压混沌门禁

- **基准压测**：在 `100 万` 索引行规模下运行 50 并发检索 + 活跃日志写入：
  - 检索耗时 `P50 ≤ 80 ms`、`P95 ≤ 300 ms`、`P99 ≤ 800 ms`；
  - 100 活跃会话下异步索引滞后 `P95 ≤ 5 s`。
- **Chaos 2.1（慢查询洪峰 / 连接池保底）**：同时发起 200 个慢通配符检索请求：
  - 比例信号量（`DB_POOL_MAX = 10` 时限 3 个并发）将超额请求秒拒为 `503 search_busy`；
  - 超过 3 秒的查询被 `SET LOCAL statement_timeout = '3000ms'` 精准终止并返回 `503 search_timeout`；
  - **主连接池始终保留 ≥ 70%（≥ 7 个）空闲连接**，同期 `GET /v1/notifications`、`POST /turn-stream` 等核心业务 P95 延迟增幅 `< +15%`。

---

## 4. 端到端跨 Harness 闭环与 CLI 验收

- **跨 Harness 接力 E2E**：用户用 `Claude Code` 在会话 A 修改指定文件并给出结论 → 立即新开 `Codex` 会话 B 提问“会话 A 改了哪些文件及原因” → Codex 自动调用 `kortix_session_search` 与 `kortix_session_read`（且默认排除自身会话 B）并准确回答。
- **CLI 验收**：执行 `kortix sessions create --harness codex`、`kortix sessions list --harness claude-code`、`kortix sessions search "<query>" --harness claude-code`、`kortix sessions read <session_id>`、`kortix models list --harness codex` 全部返回预期结构与正确退出码。
