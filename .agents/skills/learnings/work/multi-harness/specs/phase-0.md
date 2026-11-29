# Phase 0 Spec：底座契约、AICodeWith 网关与 Roys Alpha / Pi 拆分

## 问题与目标

当前 CompanyOS 在 Control Plane、模型网关和沙盒运行时均强绑定单一 `pi` 引擎，且网关存在双向翻译丢字段、`llm-proxy` 未剥离 `x-api-key`、缺乏进程组监管与全链路 Trace 等底座隐患。Phase 0 在不破坏任何现有 `pi` 生产流量的前提下，完成全部跨层契约、AICodeWith 一级接入、`Roys Alpha` / `Pi` 拆分以及低成本稳定性底盘。

---

## 核心功能与行为契约

### 1. Harness 注册表与会话不可变契约
- 定义 6 个标准 `HarnessId`：`pi`（`Roys Alpha`）、`pi-minimal`（`Pi`）、`claude-code`（`Claude Code`）、`codex`（`Codex`）、`deepseek-harness`（`DeepSeek Harness`）、`hermes`（`Hermes`）。
- 创建会话接口接受可选 `harness`（默认 `kortix.yaml` Agent 配置，再默认 `'pi'`）与 `harness_options`（严格按对应 Harness Zod Schema 校验，拒绝未知插件或未锁定包名并返回 `400`）。
- 校验所选模型与 `HARNESS_REGISTRY[harness].supportedApis` 的兼容性；不兼容时拒绝创建并返回 `400 model_incompatible_with_harness` 及推荐兼容模型列表。
- `project_sessions` 持久化 `harness` 与 `harness_options`；幂等重试创建时若 `harness` 不一致返回 `409`；`PATCH /sessions/:id` 试图修改 `harness` 返回 `400 harness_immutable`。

### 2. `AICodeWith` 一级 Provider 与同协议直通快路径
- 在模型网关控制面注册 `aicodewith` 为一级 Provider，支持通过项目/账户密钥池或部署级加密环境回退读取 `AICODEWITH_API_KEY` 与 `AICODEWITH_BASE_URL`（默认 `https://api.aicodewith.com`）。
- 同一 Provider 下按模型族路由至三条上游协议通道：
  - Claude 系列 → Anthropic Messages（`anthropic-messages`）
  - Codex / GPT-5 系列 → OpenAI Responses（`openai-responses`，`/chatgpt/v1`）
  - DeepSeek / 通用模型 → OpenAI Chat（`openai-chat`，`/v1`）
- **同协议直通快路径 (ADR-3)**：当入口请求与目标上游线协议一致时，网关仅执行鉴权、额度预占、限流/熔断与流式用量扫描，请求体与 SSE 事件流原样透传（保留 Anthropic `cache_control`、thinking 签名及 Codex 加密 `reasoning`）。
- 模型选择器接口支持 `?harness=<HarnessId>` 参数，仅返回与该 Harness 兼容的模型及 `wire_apis` 元数据。

### 3. `llm-proxy` 安全加固与沙盒镜像分层
- `llm-proxy` 同时剥离入站 `authorization` 与 `x-api-key`，并按路径识别协议后在内存注入有效 `KORTIX_TOKEN`。
- 沙盒镜像分层严格把预装锁版本 Harness 工具链置于 Chromium 基础层之后、`kortix-agent` 复制层之前，确保不破坏缓存复用。

### 4. `Roys Alpha` 与纯净 `Pi` 拆分 (ADR-1)
- 共用 `PiRuntime` 内核，通过 `PiRuntimeProfile`（`'full' | 'minimal'`）区分：
  - `pi`（**Roys Alpha**）：完整保留 13 个定制扩展与项目包加载。
  - `pi-minimal`（**Pi**）：跳过 13 个重型扩展，仅保留原生基础工具、`llm-proxy` 模型接入与 `kortix.session/2` 日志持久化。

### 5. Phase 0 稳定性与可观测底盘 (ADR-6)
- 数据库连接池默认基线调至 `DB_POOL_MAX = 10`（可配），同步校准滚动发布连接数预算检查。
- 网关 `CircuitBreakers` 键加入 `protocol` 维度；流静默超时从 90 分钟收紧为普通模型 `120s` / 推理模型 `300s`。
- `kortixd` 引入统一 `HarnessSupervisor`（`-pgid` 进程组管理与三级 `SIGTERM → SIGKILL` 清理）。
- 打通 API → `kortixd` → `llm-proxy` → `llm-gateway` → 上游的全链路 W3C `traceparent` 与 `x-kortix-harness`，接入轻量批量 OTLP 导出器及网关/`kortixd` Prometheus `/metrics`。

---

## 测试 Seam 与退出标准

- 静态门禁：架构边界检查、`KORTIXD_SHARED_SOURCES` 同步检查、SDK 同构与无 `docs/` 树测试全部通过。
- 契约测试：网关 3 协议直通零丢失测试、按协议隔离熔断测试、`llm-proxy` 剥离 `x-api-key` 测试、`PATCH` 不可变 `400` 测试、`HarnessSupervisor` 零僵尸进程测试、全链路 `traceparent` 透传测试。
- **Out of Scope**：Phase 0 不开放外部 4 个 Harness（`claude-code`、`codex`、`deepseek-harness`、`hermes`）的用户界面入口。
