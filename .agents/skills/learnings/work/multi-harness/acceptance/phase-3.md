# Phase 3 验收文档 (Acceptance & Enterprise Production Readiness)

## 1. `DeepSeek Harness` + `Hermes` 与 DAG 排版引擎测试

- **Harness 一致性测试**：
  - `deepseek-harness` 依次验证 4 种原生模式（`standard`/`code`/`minimal`/`creator`），验证镜像预装 `@nanmicoder/dsh-agent-teams`（派发子任务与信箱消息）与 `ranxianglei/billion-context`（单块 >256 KB 自动走 S3 blob 卸载、PG 仅留 16 KB 预览，且未触发双重压缩）。
  - `hermes` 验证 `hermes acp` 启动、工具集过滤、`HarnessMcpBridge` 调用与 `delegate_task` 归一化。
- **DAG 排版单测 (`packages/ui/src/session/agents/dag-layout.test.ts`)**：
  - 覆盖线性链（A→B→C）、菱形扇出扇入（A→{B,C,D}→E）、多连通分量、50 节点大图（排版耗时 `< 5 ms`）以及异常环路输入（安全断环、无死循环）。
  - **零偏移稳定性断言**：将节点状态从 `ready → in_progress → completed` 变更时，所有节点的 `(x, y)` 坐标必须 **100% 保持不变**。

---

## 2. 渐进式 UI 披露与并行看板 (`agent-browser`)

- **Codex 会话**：右侧面板仅展示 **Agents**（无空 Task Graph 噪声）。
- **`dsh-agent-teams` 8 节点菱形 DAG 种子**：右侧面板自动展开 70% 宽分屏，同时呈现 **Agents**、**Task Graph**（默认交互式 DAG 图）与 **Activity** 三标签；点击 DAG 节点上的负责 Agent 标签直接跳转至该 Worker 的实时 `SubagentPanel`（带 `← Task Graph` 面包屑）。
- **团队信箱审批**：在 **Activity** 置顶卡片点击「批准」某条 `held` 消息后，消息状态实时变为 `delivered`，无需整页刷新。
- **工作区并行看板 (`SessionsBoard`)**：开启 2–4 窗格 Split Peek，同屏实时观测 4 个不同 Harness 会话并发推进。

---

## 3. 企业级生产就绪压测、混沌与安全验收

- **`SandboxAdmissionGate` 并发竞态测试**：20 个并发请求同时触发 `POST /sessions`（含高权重 `dsh-agent-teams`）→ 精确按加权配额放行，超出配额的请求返回 `429 sandbox_concurrency_limit`。
- **自动化 5 分钟 3-SQL RCA 演练**：脚本依次注入 4 类典型故障（沙盒未送达、沙盒 OOM、`AICodeWith` 429、MCP 工具卡死），断言通过手册中的 3 条 SQL 自动精准定位到对应跳点、`trace_id` 与结构化 `error_code`。
- **4 小时多副本稳态压测 (Staging Soak)**：
  - 拓扑：`apps/api × 4`、`apps/llm-gateway × 2`、`worker × 1`。
  - 负载：200 并发混合 Harness 会话 + 500 rpm 网关流量 + 持续全文检索与日志写入。
  - 通过标准：**0 次意外 OOM 杀进程、0 残留僵尸进程组、0 未关闭孤儿 `activeTurns`、API 可用性 > 99.9%**。
- **Chaos 3.1（滚动发布重叠演练）**：在满载压测期间滚动重启 API / Gateway / Worker → 数据库总连接数始终低于滚动上限，Leader 租约平滑交接无重复任务，在途 SSE 流优雅排空。
- **安全渗透核查**：验证自定义 Base URL 经过 SSRF 出站校验（`resolvePinnedEgress`）；验证跨副本 `Idempotency-Key` 重放在 Token 吊销后仍触发 `reauthorize()` 拦截。
