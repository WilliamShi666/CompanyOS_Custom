# Spec 总览 (Overall Specification)

## 问题与目标

将 Kortix CompanyOS 从单一内置 `pi` 运行时演进为企业级 **6-Harness Agent OS 平台**（`Roys Alpha` [`pi`]、`Pi` [`pi-minimal`]、`Claude Code` [`claude-code`]、`Codex` [`codex`]、`DeepSeek Harness` [`deepseek-harness`]、`Hermes` [`hermes`]），接入 `AICodeWith` 多协议模型网关，交付基于 PostgreSQL 原生全文检索与三层 RBAC 的跨 Harness 会话记忆，以及统一的 7 状态防误杀多智能体/DAG 可视化界面。

---

## 跨阶段依赖图

```mermaid
flowchart LR
  P0["Phase 0: 底座契约 + AICodeWith 网关 + Roys Alpha/Pi 拆分 + 基础监管/Trace"] --> P1["Phase 1: 满血 Claude Code & Codex + 7 状态活性 + Web 核心 3 面"]
  P0 --> P2["Phase 2: 跨 Harness PG 检索 + 三层 RBAC + MCP 工具 + CLI"]
  P1 --> P2
  P1 --> P3["Phase 3: DSH & Hermes + DAG/信箱 UI + 分屏看板 + 规模化加固"]
  P2 --> P3
```

---

## 系统级契约不变量 (Cross-Phase Invariants)

1. **单一真值注册表 (`HARNESS_REGISTRY`)**：所有前端展示名、内部 ID、支持的线协议 `supportedApis`、`harness_options` Zod Schema 与原生能力集合均从契约层单一真值派生，禁止各端硬编码分支。
2. **`kortixd` 四层依赖有向无环图**：`app → harness → services → shared` 必须保持严格单向依赖。只有 `harness.ts` 可引入具体适配器；适配器之间零互引；外部共享契约必须进入 `KORTIXD_SHARED_SOURCES`。
3. **`@kortix/sdk` 发布契约约束**：公共导出只增不减；`core/` 保持无框架依赖；所有运行时控制按钮（Abort/Steer/Compact/MCP）基于 `GET /kortix/health` `capabilities` 能力门控，严禁在传输或渲染逻辑中写 `if (harness === ...)`；`session-log/types.ts` 保持跨包字节级同步。
4. **沙盒零真密钥铁律**：`AICODEWITH_API_KEY` 与任何上游供应商密钥绝不进入沙盒环境变量、`/dev/shm/kortix/agent-env.sh` 或子进程环境；所有 Harness 统一经沙盒 `llm-proxy` → `apps/llm-gateway` 出站。
5. **标准会话日志向后兼容 (`kortix.session/2`)**：保留 minor 1 兼容性，历史 `'pi'` 会话零迁移损耗；所有外部 Harness 均通过 `ExternalSessionLogAdapter` 规范化写入并标注 `producer.harness`。
6. **单会话单 Harness 不可变 (v1)**：会话创建时锁定 `harness` 与 `harness_options`，任何 `PATCH` 修改企图均返回 `400 harness_immutable`。

---

## 统一测试 Seam 矩阵 (Testing Seams)

遵循“选最高且稳定的黑盒测试 Seam、只测外部可观测行为”原则：

| 验证层级 | 最高推荐 Seam | 覆盖行为 |
|---|---|---|
| **契约与静态门禁 (T0)** | `eslint-plugin-project-structure` + `check-architecture.mjs` + `contract-drift.test.ts` + `no-docs-tree.test.ts` | 四层依赖、共享源同步、SDK 同构与无 `docs/` 树约束 |
| **模型网关与协议直通** | `apps/llm-gateway` HTTP Ingress (`/v1/messages`, `/v1/responses`, `/v1/chat/completions`) + 上游 Mock Server | 鉴权、计费预占、同协议零翻译透传、SSE 用量计量、按协议分片熔断 |
| **Control Plane API 与 RBAC** | `apps/api` HTTP Routes (`POST /sessions`, `GET /model-picker`, `POST /sessions/search`, `GET /sessions/:id/log`) + 真实 PostgreSQL | 不可变校验、三层 RBAC 负向矩阵、比例并发信号量与 3s 超时退避 |
| **沙盒 Daemon (`kortixd`)** | `kortixd` HTTP Ports + `HarnessSupervisor` + 沙盒 Mock 子进程 | `-pgid` 连根清理、7 状态防误杀心跳、工具硬超时与幂等 WAL、8 跳 `traceparent` |
| **SDK 与多智能体投影** | `buildMultiAgentProjection()` + `computeTaskDagLayout()` 纯函数单测 | 6 Harness 归一化、30+ 分钟活跃防误杀、DAG 拓扑稳定零偏移 |
| **端到端 Web UI** | `agent-browser` / Playwright + `/debug/session-fixture` 确定性种子数据 | Composer 双选择器、设计系统色彩/细线约束、7 状态钻取、DAG 零闪烁流式渲染 |
