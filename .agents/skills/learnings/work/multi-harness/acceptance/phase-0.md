# Phase 0 验收文档 (Acceptance & TDD Plan)

## 1. 静态门禁与架构边界 (T0)
- `bun run lint` 与 `bun run test:architecture`（`apps/kortix-sandbox-agent-server`）：验证四层依赖、新增适配器隔离与 `kortixd/opencode-names` 门禁全绿。
- `tests/unit/kortixd-package-boundary.test.ts` 与 `src/__tests__/shared-sources.test.ts`：验证 `harness-registry.ts` 已进入 `KORTIXD_SHARED_SOURCES` 与 `apps/sandbox/Dockerfile`。
- `packages/sdk`：`typecheck`、`contract-drift.test.ts`、`index.isomorphic.test.ts` 全部通过。
- `database-capacity.test.ts`：验证 `DB_POOL_MAX = 10` 后滚动部署连接数预算仍符合数据库上限约束。
- `tests/unit/no-docs-tree.test.ts` & `packages/db` squawk 迁移检查全绿。

---

## 2. TDD 与契约测试清单

| 用例编号 | 验证对象 | 输入与动作 | 预期可观测结果 |
|---|---|---|---|
| **P0-T1** | 会话不可变与校验 | `POST /sessions` 传非法 `harness_options`；传不兼容模型；成功创建后 `PATCH /sessions/:id` 试图修改 `harness` | 非法选项返回 `400`；不兼容返回 `400 model_incompatible_with_harness`；`PATCH` 返回 `400 harness_immutable` |
| **P0-T2** | `AICodeWith` 3 协议直通 | 向 `apps/llm-gateway` 发送带 `cache_control` 的 `/v1/messages` 与带加密 `reasoning` 的 `/v1/responses` 至 Mock 上游 | 上游收到的请求体完整保留 `cache_control`、thinking 签名与加密 `reasoning`；`gateway_request_logs` 准确结算 Token |
| **P0-T3** | 按协议隔离熔断 | 对 `(aicodewith, anthropic-messages)` 连续注入 5 次 `502` | 仅 `(aicodewith, messages)` 熔断器打开；`(aicodewith, responses)` 与 `(aicodewith, chat)` 保持闭合畅通 |
| **P0-T4** | `llm-proxy` 密钥剥离 | 带占位 `x-api-key: fake` 与 `Authorization: Bearer fake` 访问 `llm-proxy` | 发往网关的请求彻底清除 `x-api-key`，仅携带内存注入的真实会话 `KORTIX_TOKEN` |
| **P0-T5** | `Roys Alpha` vs `Pi` | 分别以 `KORTIX_HARNESS=pi` 与 `KORTIX_HARNESS=pi-minimal` 启动 `kortixd` | `pi` 加载 13 个定制扩展；`pi-minimal` 零重型扩展加载，且工具、日志持久化与恢复完全正常 |
| **P0-T6** | `HarnessSupervisor` `-pgid` | 启动会派生 3 级子进程的 Mock 外部进程并触发 `stop()` / `abort()` | 整棵进程树（父/子/孙）在 `≤ 8s` 内清零，`/proc` 无任何 `<defunct>` 或孤儿进程 |
| **P0-T7** | 8 跳 `traceparent` 穿透 | 带指定 `traceparent` 触发一轮测试请求直达 Mock `AICodeWith` | API、Mock 沙盒日志、`llm-gateway` 上游请求与 `gateway_request_logs.trace_id` 全部携带同一 `trace_id` 与 `harness_id` |

---

## 3. Phase 0 性能、混沌与安全门禁

- **性能指标**：网关自身附加开销（`prep_ms`，不含上游等待）在 200 req/s 压测下 `P50 ≤ 40 ms`、`P95 ≤ 150 ms`；`llm-proxy` 本机转发开销 `P95 ≤ 5 ms`；30 分钟稳态流式压测内存无持续增长（`RSS < 75%` 限制）。
- **Chaos 0.1（半路 SIGKILL）**：在外部进程运行中注入 `SIGKILL` → `kortixd` 在 `≤ 2s` 内捕获退出、刷盘已有日志并关闭 `activeTurns`（`harness_crashed` / `sandbox_oom`），零僵尸子进程。
- **Chaos 0.2（无视 AbortSignal 的卡死工具）**：注入忽略中断信号的 Mock 工具 → 工具硬超时精准触发并返回结构化 `tool_timeout`，用户点击 Stop 在 `≤ 10s` 内彻底收敛。
- **安全核查**：`CLOUDWATCH_SAFE_FIELDS`、stdout 与 OTLP Span 中绝不出现用户 Prompt、邮箱、Bearer Token 或 `sk-*` 密钥明文；伪造请求头无法绕过会话鉴权。
