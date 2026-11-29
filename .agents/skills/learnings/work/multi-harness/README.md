---
title: Multi-Harness Agent OS (Roys Alpha Parity + AICodeWith + Cross-Harness Memory)
status: planned, architecture & ADR-1..ADR-8 locked 2026-11-29
owner: platform
updated: 2026-11-29
---

# Multi-Harness Agent OS 规划与架构总览

本专题规划 Kortix CompanyOS 二次开发的核心能力：在保留并强化现有企业级底座的前提下，集成与 Roys Alpha 宣传视频（`01:44–02:07` 多 Harness/多模型选择与并行、`01:19–01:36` 多智能体并行）对等的多 Harness 能力，接入 **AICodeWith**（`https://api.aicodewith.com`）统一网关，构建 **PostgreSQL 原生跨 Harness 检索与三层 RBAC 隔离**，统一 **7 状态防误杀多智能体/DAG 前端可视化**，并内置 **企业级高并发、进程组监管与全链路可观测性**。

> **重要声明**：当前处于**规划与架构定稿阶段**，不直接修改业务代码，也不向原上游仓库提交 GitHub Issue。

---

## 6 个目标 Harness 矩阵

| 展示名称 | 内部 ID (`HarnessId`) | 定位与执行方式 | 核心特性与插件 | 支持协议 (`supportedApis`) | 落地阶段 |
|---|---|---|---|---|---|
| **Roys Alpha** | `pi`（默认内置） | `kortixd` 进程内定制引擎（完整保留 13 个 CompanyOS 定制扩展） | `codemode`、`workflow`、`subagents`、`kortix-context-record`、`goal-mode`、`follow-through`、`agent_teams` 等 | `openai-chat`, `anthropic-messages`, `openai-responses` + `claude-agent` | Phase 0 |
| **Pi** | `pi-minimal` | `kortixd` 进程内纯净极简版 Pi 核心循环（`profile: 'minimal'`） | 零重型定制扩展，仅保留原生工作区工具 + `llm-proxy` + `kortix.session/2` + 跨会话检索 MCP | `openai-chat` | Phase 0 |
| **Claude Code** | `claude-code` | 满血原生 `@anthropic-ai/claude-agent-sdk` / `claude` CLI 子进程 | 保留全部原生工具、SubAgent、Agent Teams、Skills、`CLAUDE.md` + `HarnessMcpBridge` | `anthropic-messages` | Phase 1 |
| **Codex** | `codex` | 满血原生 `codex app-server` / `@openai/codex-sdk` 子进程 | 原生 `wire_api = "responses"`、加密 `reasoning`、并发 `spawn_agent` + `HarnessMcpBridge` | `openai-responses` | Phase 1 |
| **DeepSeek Harness** | `deepseek-harness` | 满血 `deepseek-ai/deepseek-harness`（`dsh` Cordis 引擎）子进程 | 原生 4 模式（`standard`/`code`/`minimal`/`creator`）+ 镜像预装锁版本 `@nanmicoder/dsh-agent-teams`、`ranxianglei/billion-context` | `openai-chat`, `anthropic-messages` | Phase 3 |
| **Hermes** | `hermes` | 满血 `NousResearch/hermes-agent` ACP server 子进程 | 原生 `hermes acp` JSON-RPC、工具集与 `delegate_task` + `HarnessMcpBridge` | `openai-chat`, `anthropic-messages`, `openai-responses` | Phase 3 |

---

## 分阶段路线图

| 阶段 | 核心交付物 |
|---|---|
| **Phase 0：底座契约、AICodeWith 网关与 Roys Alpha / Pi 拆分** | `harness-registry.ts` 单一真值、`project_sessions.(harness, harness_options)` 不可变列、`DB_POOL_MAX = 10`、`AICodeWith` 一级多协议 Provider + 同协议直通快路径、`?harness=` 模型兼容过滤、`llm-proxy` `x-api-key` 剥离、沙盒镜像分层、`Roys Alpha`/`Pi` 分离、`HarnessSupervisor(-pgid)` 与 8 跳 `traceparent` 底盘 |
| **Phase 1：首批满血 Harness + 7 状态活性 + Web 核心界面** | `claude-code` 与 `codex` 满血适配器、`HarnessMcpBridge`、`ExternalSessionLogAdapter`、工具硬超时与幂等 WAL、7 状态防误杀 SubAgent 活性状态机、`MultiAgentProjection` 契约、Web 三大核心面（Composer 双选择器、侧边栏 Harness 徽标、右侧 `<Harness> · <Model>` 与 Tab 1 Agents 并行钻取）、`kortix.yaml` `harness` 字段 |
| **Phase 2：跨 Harness 记忆、三层 RBAC 检索与 CLI** | `kortix.session_log_search_entries` 异步投影表（`kortix.job_queue` + `pg-broadcast`）、比例并发信号量 `max(2, floor(poolMax * 0.3))` + `3s` 超时、三层 RBAC（`on_behalf_of` 仅开放同用户交互只读）、`kortix_session_search` / `kortix_session_read` 工具、`SessionRetriever`/`SearchScorer` 扩展 seam、CLI `--harness` 与 `sessions search/read` |
| **Phase 3：DSH / Hermes、DAG 与信箱 UI、规模化加固** | `deepseek-harness`（4 模式 + `dsh-agent-teams` + `billion-context`）与 `hermes` 适配器、Tab 2 零闪烁交互式 DAG 图（`dag-layout.ts`）与 Tab 3 团队信箱、工作区 `SessionsBoard` 2–4 分屏监控、企业级规模化加固（`SandboxAdmissionGate`、L1+L2 `RateLimiterStore`、`UpstreamConcurrencyGate`、月分区与 4 小时 200 会话压测演练） |

---

## 文档导航

### 1. 规划、领域模型与决策记录
- [Wayfinder 决策地图](wayfinder-map.md) — Destination、已决上下文指针、Fog of war 与 Out of scope
- [领域统一词汇表](glossary.md) — 纯业务与领域概念定义（无实现细节）
- [架构决策记录 (ADR-1 ~ ADR-8)](decisions.md) — 不可逆决策的背景、备选、选型与反转条件
- [需求对齐与架构讨论纪要](discussions.md) — Round 1/2 问答、双/三架构师 Proposal 审视与最终拍板记录
- [产品需求文档 (PRD)](prd.md) — 问题陈述、SLO 指标、25+ User Stories、UI 规范与范围边界

### 2. 总体与分阶段 Spec
- [Spec 总览](specs/overview.md) — 跨阶段依赖图、系统级契约不变量与统一测试 Seam
- [Phase 0 Spec](specs/phase-0.md) — 底座契约、AICodeWith 网关、`Roys Alpha`/`Pi` 拆分与基础加固
- [Phase 1 Spec](specs/phase-1.md) — 满血 `Claude Code` + `Codex`、7 状态活性与核心 Web UI
- [Phase 2 Spec](specs/phase-2.md) — 跨 Harness 记忆、三层 RBAC 检索与 CLI
- [Phase 3 Spec](specs/phase-3.md) — `DeepSeek Harness` + `Hermes`、DAG/信箱 UI 与规模化加固

### 3. 总体、分阶段与企业级专项架构
- [总体架构文档](architecture/overview.md) — 系统上下文图、A–F 六条核心代码链路、DB Schema 总览与 7 大反模式预防
- [Phase 0 架构设计](architecture/phase-0.md) — 文件级模块设计、DDL、同协议直通快路径与镜像分层
- [Phase 1 架构设计](architecture/phase-1.md) — `HarnessMcpBridge`、`claude-code`/`codex` 适配器、7 状态机与核心 UI 组件树
- [Phase 2 架构设计](architecture/phase-2.md) — FTS 投影表 DDL、异步索引器、`on_behalf_of` RBAC 序列图与检索路由
- [Phase 3 架构设计](architecture/phase-3.md) — `dsh`/`hermes` 适配器、无依赖分层 DAG 排版算法与 `SessionsBoard` 分屏
- [企业级高并发、高可用与全链路观测专项架构](architecture/enterprise-hardening.md) — 缺口分析、全局配额/限流/熔断、进程组监管、8 跳 `traceparent` 与 5 分钟 3-SQL 排障手册

### 4. 分阶段验收文档 (TDD + 压测 + 混沌 + 安全)
- [Phase 0 验收文档](acceptance/phase-0.md)
- [Phase 1 验收文档](acceptance/phase-1.md)
- [Phase 2 验收文档](acceptance/phase-2.md)
- [Phase 3 验收文档](acceptance/phase-3.md)

---

## 如何接手 Phase 0 实施

1. 通读 [decisions.md](decisions.md)（ADR-1 ~ ADR-8）与 [architecture/overview.md](architecture/overview.md) 中的 7 大架构反模式。
2. 创建独立工作树：`pnpm worktree create --name multi-harness-p0 --db --yes --no-start`。
3. 严格按 [specs/phase-0.md](specs/phase-0.md) 与 [architecture/phase-0.md](architecture/phase-0.md) 顺序实施，并通过 [acceptance/phase-0.md](acceptance/phase-0.md) 全量门禁后再推进 Phase 1。
