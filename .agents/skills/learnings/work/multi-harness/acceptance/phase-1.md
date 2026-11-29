# Phase 1 验收文档 (Acceptance & TDD Plan)

## 1. 参数化 Harness 一致性套件 (`pi`, `pi-minimal`, `claude-code`, `codex`)

对 4 个已交付 Harness 跑通同一组黑盒契约测试：
- **启动与原生能力**：`claude-code` 验证原生 `Read/Edit/Bash/Agent` 与 `CLAUDE.md` 未被禁用；`codex` 验证 `config.toml` 自动生成且 `wire_api = "responses"` 命中网关。
- **MCP 桥接**：通过 `HarnessMcpBridge` 成功调用受控 Kortix 平台工具并遵守工具权限白名单。
- **标准日志与崩溃恢复**：轮次起止、`steer`、`abort`、`session-log-ingest` 的 `409` generation fence 与 `422` seq 冲突全部正确；模拟进程半路崩溃重启后，系统自动为悬挂的 `status: 'streaming'` 工具调用补写合成中断结果，下一轮对话不报 `400` 协议错。

---

## 2. 7 状态防误杀 SubAgent 活性与幂等 TDD 门禁

- **SDK 活性单测 (`packages/sdk/src/core/multi-agent/projection.test.ts`)**：
  1. `working_since` 距今 45 分钟、但 `last_activity_at` 为 10 秒前的 SubAgent → 必须保持 `working`（**0 误杀**）。
  2. 进程存活但 `last_activity_at` 超过 4 分钟无进展 → 转为 `stalled`（`can_steer: true`, `can_stop: true`，**绝不自动强杀**）。
  3. 进程 OOM（`exitCode: 137` / `runtime_gone`）→ 秒级转为 `crashed`（`error_code: 'oom_killed'`）。
- **主 Agent 可见性契约**：验证 `GET /reachable` 返回子智能体精确的 `liveness`、`current_action` 与 `last_activity_at`，主 Agent 可区分“正在跑测试”与“已崩溃”。
- **全链路幂等性测试**：
  - 重复提交相同 `messageId` 仅启动 1 轮执行；
  - 跨 2 个网关副本重放非流式 `Idempotency-Key` 返回缓存且仅扣费 1 次；
  - 外部进程崩溃重放相同 `tool_call_id` 命中本地 `tool-results-wal.json`，副作用动作只执行 1 次。

---

## 3. Phase 1 并发、混沌与安全门禁

- **Chaos 1.1 (`AICodeWith` 429 风暴)**：注入 60 秒 100% `429` → 5 次失败内熔断并平滑降级至备选模型/密钥，无级联 `500`，重试放大倍率 `≤ 3×`。
- **Chaos 1.2 (流式中途断链)**：0 字节处断开自动透明重发；500 字节处断开输出规范 `incompleteStreamFrame` 并仅按已观测字符结算一次。
- **Chaos 1.3 (沙盒内存逼近 93%)**：88% 水位主动回收空闲子进程；92% 水位按 `-pgid` 清理失控子进程树，避免静默内核 OOM。
- **子进程环境安全红线**：检查 `claude` 与 `codex` 子进程 `/proc/<pid>/environ`，断言**零 `KORTIX_TOKEN`、零任何供应商真实 API Key**，仅见本机 `llm-proxy` 地址与占位密钥。

---

## 4. Web UI 与 `agent-browser` 视觉/交互验真

- **Composer 双选择器与侧边栏**：切换 `Claude Code` / `Codex` 时模型列表自动过滤并自动切换至兼容模型；会话创建后选择器锁定不可变；侧边栏正确展示 Harness 徽标与过滤器。
- **右侧面板与设计系统合规 (1440px & 720px)**：
  - 加载 4 并发子智能体测试种子（`1 working`, `1 waiting_approval`, `1 stalled`, `1 completed`）。
  - 断言严格遵循 `kortix-design-system`：仅 `working`（绿）、`waiting_approval`/`stalled`（橙）、`crashed`/`failed`（红）带状态色；`completed` 与 Harness/模型标签均为中性灰元信息色；列表无嵌套双边框。
  - 点击任意运行中子智能体行 → 右侧面板滑出实时工作视图与底部 Steer 输入框；点击 `← Team` 返回列表且左侧主对话完全不刷新。
- **流式零闪烁验证**：3 个子智能体以 10 events/s 并发推送 `log.block.delta` 时，兄弟行不发生 React 重挂载（remount=0），且用户向上滚动阅读历史时不被强制拉回底部。
- **热沙盒 TTFT 开销**：Mock 上游 0ms 延迟下，`API → kortixd → harness → gateway` 端到端首字开销 `P95 ≤ 350 ms`。
