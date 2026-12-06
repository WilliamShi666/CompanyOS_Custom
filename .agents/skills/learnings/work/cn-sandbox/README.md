---
title: China Domestic Sandbox & Cloud Computer Dual Execution Path (国产沙箱/云电脑双执行路径)
status: all decisions D1–D4 locked (2026-12-06): Route A (cn-e2b) with Alibaba Cloud ACS Agent Sandbox as Phase 1 primary target + full Drives/Memory Platinum decoupling (zero cross-border data) + Ubuntu 24.04 only + internal company self-use (ELv2); starting ACS console setup & PoC
owner: platform
updated: 2026-12-06
---

# CompanyOS 国产沙箱 / 云电脑双执行路径架构选型与规划报告

> **调研基准**：仓库 `/mnt/d/CompanyOS`，分支 `dev`（提交 `09b39d6ac0`），全部结论基于磁盘最新源码实读与 2025–2026 公开文档核验。  
> **GitNexus 状态核验**：`.gitnexus` 索引停留在 `1675f13`（2026-11-28，`gitnexus status` 报告 `stale`），落后当前 `dev` 52 个提交（缺失多 Harness 矩阵、飞书/钉钉/企微通道与 10 套国内企业 MCP）。本次调研**未使用**旧索引。  
> **并行工作树核验**：`/mnt/d/suna-harness-parity` 已从 `09b39d6ac0` 切出，目前 0 新增提交、0 未提交改动；`/mnt/d/suna-multi-harness` 与 `/mnt/d/suna-cn-ecosystem` 的主体改动均已合入 `dev`，国内生态目前均在 `apps/api` 服务端实现，尚无国产沙箱 Provider 或隧道实现。  
> **重要声明**：本文档仅包含架构调研与技术规划，不包含任何真实密钥、客户或个人信息。

> [!WARNING]
> **商业合规提示（非法律意见）**：仓库根目录 `WHITE-LABEL-LICENSE.md`（ELv2 + Exclusive Compute Agreement v2026-10-19）规定免费白标授权必须独占使用 Platinum 算力（`ALLOWED_SANDBOX_PROVIDERS=platinum`），配置其他沙箱或自建沙箱集群将导致该免费白标授权立即终止且无 90 天过渡期。在商业化/白标交付前，请确认适用的企业商业授权协议。

---

## 1. 核心架构结论（先看结论）

本次交叉比对源码与国内 10+ 种云沙箱/云电脑产品，得出 **4 个决定选型方向的关键事实**：

1. **普通用户看到的“云电脑桌面”不是 Platinum 提供的，也不需要传统“云电脑（VDI）”**：
   - 实时桌面画面来自沙箱容器内部的 **`Xvfb + XFCE + PulseAudio + voxl`（H.264-over-WebSocket，端口 `6901`）**，而非 Platinum 专属协议，也不需要 WebRTC/UDP。
   - 浏览器**从不直连 Platinum**。桌面（`6901`）、语音中继（`6902`）、Agent/终端 PTY/文件浏览（`8000`）、HTML 静态预览（`3211`）、演示文稿（`3210`）及任意用户 Web 应用端口，全部经由 `apps/api/src/sandbox-proxy/` 中转。
   - **直接推论**：只要国产沙箱能运行 CompanyOS 的标准 **Ubuntu 24.04 镜像**并向 `apps/api/src/sandbox-proxy/` 暴露 HTTP/WS 端口，**非技术用户获得的体验（实时桌面接管、终端、文件浏览、应用预览、Chrome 桥接）与 Platinum 100% 一致**。传统云电脑（无影云电脑 ECD、华为云 Workspace、三大运营商云电脑）启动慢、无 Dockerfile CI/CD、无任意端口预览，反而会破坏产品体验。
2. **Platinum 最深的隐藏耦合不在“计算沙箱”，而在 “Platinum Volumes（持久化卷）”**：
   - 计算层已有双接口抽象（`SandboxProvider` + `SandboxProviderAdapter`）、项目级路由（`provider-precedence.ts`）和零停机切换表（`provider_transitions`）。
   - 但 **Drives 网盘**、**My Kortix 个人记忆**、**Session `/workspace` 卷**、**动态 Kortix App 持久化卷** 绕过 `SandboxProvider`，直接调用 Platinum `/v1/volumes/*`。要做到“纯国内部署、数据不出境、零 Platinum 依赖”，必须同步抽象 **Volume / Drive 存储层**。
3. **My Kortix、Worker 与 `harness-parity` 的协同边界清晰，不会被国产沙箱破坏**：
   - **My Kortix（总管家）** 并非运行在 `apps/api` 上，也不是单例常驻机器，而是**按会话独立启动一个轻量化 Ubuntu 24.04 沙箱**（固定使用 `pi` / `Roys Alpha`，使用 `kortix-mykortix` 镜像，无 `/workspace` 卷、不拉项目代码库、非 Space 场景通过 `kortix drive` CLI 访问网盘）。
   - **执行/写代码 Agent（`Roys Alpha`、`Pi`、`Claude Code`、`Codex`、`DeepSeek Harness`、`Hermes`）** 按委派任务各自启动独立会话沙箱，内置于 `kortix-agent`（端口 `8000`）并通过 `HarnessMcpBridge` + `KORTIX_API_URL` 进行跨沙箱团队协同（ADR-9 `cloud-team-bridge`）。
   - 因此，只要国产沙箱完整运行 `apps/sandbox` 镜像并打通 `apps/api <-> kortix-agent:8000` 双向通信，**所有 6 种 Harness 及正在推进的 `harness-parity` 能力均自动获得对等支持**。
4. **2026 年国内沙箱生态已事实收敛为两条标准路线 —— 仅需新增 2 个 Provider 适配器即可覆盖全部国产场景**：
   - **路线 A（国内公有云托管 — 最快落地）**：新增一个可配置厂商 Profile 的 **`cn-e2b` 适配器**。2025–2026 年国内主流 Agent 沙箱（**阿里云 ACS Agent Sandbox**、**腾讯云 AGS**、**PPIO 派欧云**、**华为云 AgentSphere**、**百度智能云 AX**、**UCloud 优刻得** 及开源 **Tencent CubeSandbox**）已普遍兼容 E2B HTTP/SDK 契约，一套适配器即可覆盖多云，零厂商锁定。
   - **路线 B（政企内网私有化 / 断网 / 信创 ARM64）**：新增 **`opensandbox` 适配器**，对接 Apache-2.0 开源的 **`opensandbox-group/OpenSandbox`**（原 `alibaba/OpenSandbox`），运行在任意国内 K8s（ACK / TKE / VKE / CCE 或本地 openEuler/麒麟 K8s）+ **Kata Containers / 华为 Kuasar (StratoVirt)** + Harbor 私有镜像仓之上。

---

## 2. 现有代码库深度审计：Platinum 耦合全景与数据模型

### 2.1 现有沙箱抽象与多 Provider 路由能力（已具备的基础）

代码库中已经存在两套清晰的 Provider 抽象及分层路由机制：

| 层次 | 接口 / 模块 | 核心源码位置 | 现状 |
|---|---|---|---|
| **运行时生命周期与入口路由** | `SandboxProvider`（`create`, `start`, `stop`, `remove`, `getStatus`, `ensureRunning`, `resolveIngress`, `routeIngress`, `exec`, `recoverInPlace` 等） | `apps/api/src/platform/providers/contract.ts:247-336`, `apps/api/src/platform/providers/index.ts:8-68` | 仅实现 `platinum`（主用）与 `daytona`（已废弃，`deprecated.ts` 拒绝新建）；`e2b` 与 `local-docker` 已移除 |
| **镜像/快照构建** | `SandboxProviderAdapter`（`buildSnapshot`, `getSnapshotState`, `deleteSnapshot`, `listSnapshots`, `swapAgent`） | `apps/api/src/snapshots/providers/index.ts:97-169` | 仅实现 `platinum` 与 `daytona` |
| **配置与开关** | `ALLOWED_SANDBOX_PROVIDERS`、`SandboxProviderName` | `apps/api/src/config.ts:50, 909, 1199` | 硬编码 `KNOWN_PROVIDERS = ['platinum', 'daytona']` |
| **分层路由选择** | 请求指定 `body.provider` -> 项目固定 `projects.metadata.default_sandbox_provider` -> 权重分发 `platform_settings.provider_distribution` -> 默认 Provider | `apps/api/src/projects/lib/provider-precedence.ts:1-72`, `apps/api/src/projects/lib/provider-balancer.ts:1-58` | **天然支持 Platinum 与国产沙箱共存**（可按项目/租户/请求路由） |
| **无停机 Provider 切换** | `kortix.provider_transitions` 表（`pending -> building -> ready -> activating -> activated`） | `packages/db/src/schema/kortix.ts:4096-4172`, `apps/api/src/snapshots/provider-transition-service.ts:1-288` | 已有完整状态机支持项目平滑切换底层沙箱 |

### 2.2 Platinum 能力调用全清单与泄露耦合点（必须解耦的 6 大区域）

除 `apps/api/src/platform/providers/platinum.ts`（1,630 行）与 `apps/api/src/snapshots/providers/platinum*.ts` 外，Platinum 的专有假设已渗透到以下 6 个业务子系统：

| 耦合区域 | 具体代码位置 | Platinum 专有依赖 | 解耦难度与改造方案 |
|---|---|---|---|
| **1. Drives 网盘与 My Kortix 个人记忆（最高耦合）** | `apps/api/src/drives/volumes.ts`, `apps/api/src/memory/volume-ops.ts`, `apps/api/src/sandbox-proxy/forward/turn-start.ts:415`, `kortix.drives.platinum_volume_*` | 直接调 `POST/PUT/GET /v1/volumes/*`（文件 CRUD、分块上传、commit/tag/fork、热挂载/卸载）及 `isPlatinumConfigured()` 检查 | **高**。好消息：沙箱内 `kortix-agent` 已内置非 Platinum 的 HTTP 同步回退 `KORTIX_DRIVE_SYNC=1`（`apps/kortix-sandbox-agent-server/src/services/drive-sync/drive-sync.ts:10-16`）。服务端需抽象 `DriveStorageBackend`（国内版用 **OSS/COS/MinIO + Postgres 版本索引** 或 **CFS/NAS/EFS** 实现同等 CRUD 与同步接口）。 |
| **2. Session `/workspace` 卷与缓存** | `apps/api/src/platform/services/workspace-volume.ts`, `apps/api/src/projects/lib/session-create.ts:2460`, `apps/api/src/projects/workspace-cache/builder.ts` | 仅当 `providerName === 'platinum'` 才分配 `kws-<sessionId>` 卷；`platinum_cache` 特性开关直接以 Platinum 命名 | **中**。非 Platinum 路径天然可退化为“沙箱内存+磁盘休眠/恢复 + 现有 API 裸 Git 镜像（`packages/ui/src/files/runtime/sandbox-explorer-source.ts:39-66`）”；如需长会话重度持久化，可抽象 `WorkspaceVolumeProvider` 对接国内 CFS/EFS/K8s PVC。 |
| **3. Kortix Apps（动态容器应用）** | `apps/api/src/apps/routes.ts:916-926`, `apps/api/src/apps/hosting.ts`, `apps/api/src/apps/volume-store.ts`, `apps/kortix-app-runtime/build.sh`, `packages/ui/src/apps/kortix-app-url.ts:13-14` | 静态应用（`KORTIX_APPS_STATIC_HOSTING=true`）已脱离 Platinum；但动态 App 在 `isPlatinumEnabled()` 时强制选 `platinum`，`app_volumes` 直调 `platinumFetch`，`kortix-appd` 仅编 `amd64`，前端硬编码 `.apps.kortix.com` | **中**。放开 `chooseReleaseProvider` 路由；抽象 `AppVolumeStore`；补充 `kortix-app-runtime` 的 `arm64` 构建；前端动态读取 `KORTIX_APPS_BASE_DOMAIN`。 |
| **4. Sandbox Proxy 数据面中转** | `apps/api/src/sandbox-proxy/backend.ts`, `apps/api/src/sandbox-proxy/forward/retry.ts:461-491`, `apps/api/src/sandbox-proxy/ws-proxy.ts:31-45`, `apps/api/src/platform/providers/ingress-url.ts` | 直接读取 `x-pt-edge-verdict`、`x-pt-preview-token`、`?t=`，硬编码端口 `4096->8000` 映射及 Platinum 60s WS 断连对应的 25s 保活 | **低–中**。将“未运行判定”、“鉴权头/查询参数注入”、“WS 保活周期”下沉为 `SandboxProvider` 接口方法。 |
| **5. 镜像分发、热更新与配额 GC** | `apps/api/src/snapshots/builder.ts:46`, `apps/api/src/snapshots/quota-gc.ts`, `apps/api/src/projects/maintenance.ts:462` | 直接调用 `preparePlatinumTemplateRegion` 与 `reconcilePlatinumTemplateQuota`；依赖 Platinum `/v1/templates/from-patch` 原地替换 `/usr/local/bin/kortix-agent` | **低–中**。国内镜像构建统一走标准 OCI Registry（ACR / TCR / SWR / Harbor）+ Provider 模板构建；`swapAgent` 设为可选能力（无原地 patch 时退化为轻量分层镜像层 rebuild）。 |
| **6. 计费、托管推理、前端/CLI 硬编码与 DB 枚举** | `apps/api/src/billing/services/storage-charges.ts`, `apps/api/src/llm-gateway/models/managed-models.ts`, `apps/api/src/projects/dictation/transcribe.ts:103-132`, `packages/ui/src/internal/lib/sandbox-providers.ts:4-15`, `apps/cli/src/commands/self-host.ts:2598-2685`, `packages/db/src/schema/kortix.ts:68-72` | 计费对账直调 Platinum `/v1/billing/*`；语音听写默认调 `PLATINUM_INFERENCE_URL`；UI 仅认识 `platinum`/`daytona`；`kortix self-host` 只引导配置 Platinum；Postgres 枚举 `kortix.sandbox_provider` 仅含 `'daytona'\|'platinum'\|'e2b'` | **低**。按 Provider 隔离计费对账；国内听写切国内 ASR/本地 Whisper；扩展 DB 枚举与 UI/CLI 注册表。 |

**已确认的有利条件**：
- **零 Redis 运行时依赖**：整个 `apps/api` 与 `apps/llm-gateway` 已移除 Redis，分布式锁全部由 Postgres Advisory Lock 承担，大幅降低国内政企私有化部署复杂度。
- **沙箱无须 SSH，无须直连浏览器**：`apps/sandbox/Dockerfile` 本身不装 `sshd`；桌面/终端/文件/应用预览全走 `apps/api/src/sandbox-proxy/`。
- **沙箱主镜像原生双架构**：`apps/sandbox/Dockerfile` 已同时支持 `amd64`（`bun-linux-x64`）和 `arm64`（`bun-linux-arm64`），天然为华为鲲鹏信创铺好了路（仅需验证 `voxl` 桌面依赖在 `arm64` Ubuntu 24.04 的包完整性，以及补齐 `kortix-app-runtime` 的 `arm64` 编译）。

---

## 3. 沙箱内部运行时、My Kortix vs Worker 差异与 `harness-parity` 边界

### 3.1 沙箱内部进程拓扑与双向通信契约

```text
+----------------------------------+          +--------------------------------------------------+
|       用户浏览器 / Chrome 扩展     |          |        CompanyOS 控制面 (国内 VPC / 自托管)        |
|                                  |          |                                                  |
|  [apps/web UI]                   | HTTPS/WS |  [apps/api]                                      |
|   Desktop / Preview / Terminal   +--------->|   - sandbox-proxy (统一入口中转)                  |
|   Files / Drives / Apps          | (隔离预览 |   - Session / Drives / Git Proxy                 |
|                                  |  子域名)  |        |                                         |
|  [Kortix Chrome Ext]             | WSS      |        +--> [PostgreSQL + OSS / COS / MinIO]     |
|   (CDP WebSocket)                +--------->|                                                  |
+----------------------------------+ /v1/     |  [apps/llm-gateway]                              |
                                     chrome/ws|   (DeepSeek / Qwen / GLM / 豆包 / BYOK)          |
                                              +----------+-------------------------^-------------+
                                                         |                         |
                             入向 HTTP/WS                |                         | 出向 HTTPS
               SandboxProvider.resolveIngress()          |                         | - KORTIX_API_URL:
               + 运维 SandboxProvider.exec()              |                         |   turn-stream / logs /
                                                         |                         |   cloud-team-bridge /
                                                         v                         |   drive-sync / git-proxy
+----------------------------------------------------------------------------------+-------------+
|                             国产沙箱 / Platinum 沙箱 (Ubuntu 24.04)                             |
|                                                                                                |
|  [entrypoint.sh (Supervisor)]                                                                  |
|     |                                                                                          |
|     +--> [kortix-agent :8000]          Hono HTTP/WS + PTY + Files + Chrome Bridge (:9333)      |
|     +--> [Xvfb + XFCE + voxl :6901]    实时桌面画面 (H.264 over WebSocket，无需 UDP/WebRTC)     |
|     +--> [static-web :3211 / :3210]    HTML / Slides 预览 + 用户自建 Web App 任意端口            |
|     +--> [llm-proxy :4319]             注入真实 Token -> 转发至 KORTIX_LLM_BASE_URL             |
|     +--> [egress-shim :4321]           网络边界密钥句柄替换代理                                  |
|     +--> [HarnessMcpBridge :ephemeral] Streamable HTTP MCP -> ADR-9 cloud-team-bridge          |
|     |                                                                                          |
|     +--> Agent 执行体:                                                                          |
|            (1) 进程内: Roys Alpha (pi) / Pi (pi-minimal)                                       |
|            (2) 子进程 (-pgid): Claude Code / Codex / DeepSeek Harness (dsh) / Hermes           |
|                (环境变量已剥离真实 Key，强制经 llm-proxy:4319 + HarnessMcpBridge 协同)           |
+------------------------------------------------------------------------------------------------+
```

### 3.2 My Kortix（总管家）vs Worker / 写代码 / 外接 Harness 沙箱对比

| 维度 | **My Kortix (`mykortix`)** | **Worker / Coding / 外接 Harness（独立会话）** | **同沙箱子任务（`session: 'same'`）** |
|---|---|---|---|
| **运行位置** | **独立按会话创建的云沙箱**（不在 API 节点，也非全局共享 VM） | 每次 `agent()`/`kortix_agent` 委派创建**新的独立会话沙箱**（最大嵌套深度 2） | 复用当前会话沙箱 |
| **使用镜像** | `kortix-mykortix-<env>-<hash16>`（固定平台默认 Ubuntu 24.04 + `KORTIX_PROJECT_AUTO_CLONE=0`，2C/4G/20G） | **项目自定义分层镜像**（`buildLayeredDockerfile` 叠加项目 Dockerfile + `kortix-agent` + 全部 6 个 Harness） | 同父会话镜像 |
| **执行 Harness** | 强制锁定 **`pi`（Roys Alpha）** | 6 选 1：`pi`（Roys Alpha）、`pi-minimal`（Pi）、`claude-code`、`codex`、`deepseek-harness`（`dsh`）、`hermes` | `pi`/`pi-minimal` 进程内子循环；外接 Harness 保留本地子代理 |
| **工作区与代码库** | `workspaceVolume: null`，无项目代码检出，禁止直接改项目文件 | 独立 `/workspace`（Platinum 用 `kws-<sessionId>` 卷；非 Platinum 用容器本地盘 + 休眠/Git 镜像），经 `git-proxy` 访问仓库 | 共享当前 `/workspace` |
| **Drives 网盘访问** | Space 线程内挂载；非 Space 场景仅用 `kortix drive` CLI | 按策略挂载 `/drives`（Platinum 卷挂载；非 Platinum 走 `KORTIX_DRIVE_SYNC=1` HTTP 同步） | 共享挂载 |
| **凭证与密钥隔离** | 继承发起人权限（`on_behalf_of`），无服务账号 | 独立 `KORTIX_TOKEN` + Agent 服务账号；`buildExternalHarnessEnv()` 对外接 Harness **剥离** `KORTIX_TOKEN` 和真实模型 Key，强制经 `llm-proxy:4319` + `egress-shim:4321` + `HarnessMcpBridge` | 同父会话隔离边界 |

### 3.3 对接并行工作 `suna-harness-parity` 的核心架构约束

`suna-harness-parity` 的目标是让 `Claude Code`、`Codex`、`DeepSeek Harness`、`Hermes` 在协作体验（Loops、Goals、`on-idle`、后台 `agent()`、`send_message`、`session_tasks`、`agent_teams`、与 My Kortix 双向协同）上与 `Roys Alpha` 完全对齐。调研确认其全部协同契约都建立在 **`kortix-agent` 与 `KORTIX_API_URL` 之上**。因此，国产沙箱层只需守住以下 **6 条不变量**，就不会与 `harness-parity` 产生任何冲突或返工：

1. **完整运行 `apps/sandbox` Ubuntu 24.04 镜像**：不能用只支持单条 Python/Bash 脚本的“代码解释器沙箱”或托管式黑盒 Agent 平台替代，必须允许运行 `entrypoint.sh`、`kortix-agent`、子进程组（`-pgid` 信号管理，ADR-6）及 `/dev/shm/kortix/agent-env.sh`。
2. **完整支持多端口入向 HTTP + WebSocket 代理**：`apps/api/src/sandbox-proxy/` 必须能按端口路由到沙箱的 `8000`（Agent + PTY WS + Chrome Bridge WS）、`6901`（`voxl` H.264 WS 桌面）、`6902`（Voice WS）、`3211`（HTML 预览）、`3210`（Slides）及用户自定义端口。
3. **沙箱出向可达 `KORTIX_API_URL` 与 `KORTIX_LLM_BASE_URL`**：支撑 `turn-stream`、日志 WAL、ADR-9 `cloud-team-bridge`、`git-proxy`、`drive-sync` 与 LLM 网关直通（ADR-3）。国内 VPC 部署时可通过内网地址直连，延迟更低且数据不出 VPC。
4. **充足的规格上限（至少支持 4C/8G ~ 8C/16G）**：同时运行 `Xvfb + XFCE + Chromium + kortix-agent + Claude Code/Codex/dsh + 编译构建` 时，内存容易突破 4–8 GiB。
5. **非技术用户预览子域名（`KORTIX_PREVIEW_BASE_DOMAIN`）**：国内部署必须为预览配置泛解析域名 + TLS（如 `*.p.company-ai.cn`），确保前端 iframe 获得独立 Origin 与 `allow-same-origin`；否则退化到 `/v1/p/<id>/<port>/` 路径模式会导致前端构建的应用白屏/接口 404。
6. **不依赖 `packages/agent-tunnel` 作为云沙箱默认通道**（当前 `agent-tunnel` 仅服务于用户本地电脑连接）；仅当未来遇到“沙箱位于无入向网关的严格内网”时，才将其扩展为可选的沙箱反向隧道模式。

---

## 4. 国内沙箱与云电脑全景选型对比（2025–2026 实测调研）

### 4.1 综合横向对比矩阵

| 维度 | **阿里云 ACS Agent Sandbox** *(托管首选)* | **腾讯云 AGS** *(托管/企业首选)* | **PPIO 派欧云** *(低成本快启)* | **UCloud 优刻得** *(中立国资云)* | **华为云 AgentSphere** *(信创公有云)* | **百度智能云 AX** | **火山引擎 AgentKit / veFaaS** | **阿里云无影 AgentBay** *(云电脑系)* | **OpenSandbox** *(私有化/信创首选)* | **腾讯 CubeSandbox** *(私有化 KVM 首选)* |
|---|---|---|---|---|---|---|---|---|---|---|
| **协议 / SDK 兼容** | **~100% E2B SDK** + K8s CRD | **100% E2B SDK** (`*.tencentags.com`) + API 3.0 | **100% E2B SDK** (`E2B_DOMAIN`) + `ppio-sandbox` | **E2B 风格 API** (`ucloud-sandbox` Py/Go) | **100% E2B SDK** (`E2B_API_URL`) | **100% E2B SDK** | 自有 OpenAPI（E2B 仅部分/未完全证实） | 自有 `wuying-agentbay-sdk` | **Apache-2.0** 多语言 SDK (TS/Py/Go/Java) | **Apache-2.0** + **100% E2B SDK** |
| **自定义 Ubuntu 24.04 镜像（内置 `kortix-agent`+`voxl`+6 Harness）** | **完整支持**（ACR 拉取） | **完整支持**（TCR 拉取；需保留 `envd:49983` 健康检查，与 `kortix-agent:8000` 并存） | **完整支持**（标准 `Dockerfile` + `--cmd`/`--ready-cmd`） | **支持**（`template.dockerfile`；内置 `claude-code` 模板） | **支持**（`Template.from_image`，**当前偏重 ARM64**，x86 需确认） | **支持**（公/私镜像仓） | **完整支持**（`ToolType="Private"` + 火山 CR） | **严重受限**：仅 `CodeSpace` 支持 Dockerfile；`linux_latest` 桌面仅支持控制台手工做镜像 | **完整支持**（任意 OCI 镜像 + Harbor 私仓） | **完整支持**（OCI 镜像；需含 `envd:49983`） |
| **隔离技术** | Kata / MicroVM | RustVMM + KVM MicroVM | Firecracker MicroVM | MicroVM（公开文档未明确具体 VMM） | MicroVM（内核级） | MicroVM | Kata / Firecracker | 云电脑虚拟化（ASP） | `runc` / **gVisor / Kata / Kuasar(StratoVirt) / Firecracker** | **RustVMM + KVM MicroVM** |
| **冷启动 / 休眠唤醒** | 预热池秒级/亚秒；深度休眠 1–10s（Performance 亚秒） | **~60ms**（预热/快照） | **<200ms** 冷启，~1s 唤醒 | 毫秒~1s（快照 50–200ms） | **~100ms**（快照预热） | 秒级冷启 / 毫秒温启 | 轻量 50ms；重镜像需 WarmPool/快照 | 数秒~10s+（无公开 P99 SLA） | FastSandbox **~65ms P50**；K8s 靠 WarmPool | **<60ms**（CoW 快照克隆，<5MB 开销） |
| **内存+磁盘 Pause/Resume 与快照** | **强**：深度休眠（停计费）+ Checkpoint 批量克隆 | **极强**：`PauseSandbox` + 快照 + CubeCoW 增量内存快照 | **强（限北京 v2 区）**：`betaPause` 存内存+盘 + Snapshot | **支持**：Pause/Resume + Snapshot | **支持**：`pause()`/`connect()`（停计费） | **强**：Pause/Resume + 快照 + **`Fork`** | **有坑**：`ResumeFromSnapshot` 需原会话 TTL 过期，且 **`DeleteSession` 会连带删快照** | **弱**：`beta_pause` 需邮件白名单；无快照 Fork | **强**：OCI rootfs 提交休眠（FastSandbox 支持内存+盘） | **极强**：`CubeCoW` 增量内存快照 + **跨节点恢复(S3/COS)** |
| **任意端口 HTTP/WS 预览（对 `sandbox-proxy` 至关重要）** | **原生极佳**：`get_host(port)` (`<port>-<id>.domain`) | **原生极佳**：`getHost(port)` + `CubeProxy` `traffic_access_token` | **原生极佳**：`getHost(port)` + `traffic_access_token` + L4 | **支持**：`get_host`（入口鉴权令牌待确认） | **支持**：动态端口映射与预览 URL | **支持**：端口预览 URL | **受限**：每会话**仅暴露单端口（`8080`）**，需内部 nginx/AIO 路径代理或外部泛域名网关 | **受限**：`get_link` 仅开放 **`30100–30199`** 且限 Pro/Ultra，其他端口需邮件白名单 | **原生极佳**：内置 `components/ingress`（Header/路径多路复用 HTTP+WS） | **原生极佳**：`getHost(port)` + `CubeProxy` |
| **桌面/浏览器实时画面（面向非技术用户）** | 跑镜像内 **`voxl:6901`**，与 Platinum 100% 体验一致 | 跑镜像内 **`voxl:6901`**（另附 WebRTC/noVNC/Android/Win） | 跑镜像内 **`voxl:6901`**（无 UDP，但 `voxl` 走 WS，零影响！） | 跑镜像内 **`voxl:6901`** | 跑镜像内 **`voxl:6901`** | 跑镜像内 **`voxl:6901`** | 经 `:8080` 反代 `voxl:6901`（或用 AIO noVNC） | 自带 **ASP** 超清流 + `call-for-user`（体验极好，但需改写前端桌面协议） | 经 `components/ingress` 代理镜像内 **`voxl:6901`** | 经 `CubeProxy` 代理镜像内 **`voxl:6901`** |
| **持久化存储** | 云盘 / NAS / OSS | COS / CFS / CBS（Agent CBS） | 本地 20G；**Volume 仍在内测**，需 `s3fs-fuse` | 独立 Volume + US3 / UPFS | OBS + SFS Turbo（POSIX） | CFS 共享文件系统 | **强**：EFS 跨会话共享 POSIX + TOS/NAS | Context Sync（启停拷 OSS，大目录慢）；直接挂载限 `aio-ubuntu-2404` | **K8s PVC**（支持国内云盘/Ceph/NAS/CFS） | COS / S3（跨节点状态）+ 本地盘 |
| **私有化 / VPC / 信创支持** | VPC + 安全组 + PrivateLink（公有云托管） | VPC + CLB + 零凭证代理（公有云托管；私有化走 CubeSandbox） | 沪/京双区 ICP；VPC/私有化需企业定制；**内存上限 8 GiB**；出网仅支持 IP/CIDR | 科创板中立云，京/沪/广 VPC + 政企私有云选项 | 鲲鹏 ARM64 原生；HCS 私有化 SKU/报价需向厂商核实 | `vpcDomain` 公有云为主，纯离线信创未证实 | 完整 VPC + `InternalEndpoint` + JWT + TLS 日志 | 支持 VPC 绑定（`v0.22.0`），但仍属阿里托管服务 | **最强**：任意国内 K8s + **鲲鹏 ARM64 / openEuler / 麒麟 / 统信** + 100% 断网私有化 | **强（需硬件条件）**：需**物理机 KVM 或腾讯 PVM**；ARM64 需物理 KVM（无 PVM） |
| **参考单价（4C8G 活跃估算）** | **最便宜**：Default 档 **~0.62 元/时**（0.078/C + 0.039/G） | 偏高：**~1.89 元/时**（0.2916/C + 0.09/G） | **极便宜**：**~0.86 元/时**（0.108/C + 0.054/G，上限 8G） | 官网未公开单价（按秒后付费，需控制台核实） | 需向华为云核实公开单价 | 需向百度云核实公开单价 | 偏高：**~1.85 元/时**（估算） | 999–1,499 元/月订阅 + ~0.88 元/时 | **仅付底层 K8s 节点/ECS 成本**，无云沙箱溢价 | **仅付底层裸金属/PVM + COS 成本** |

### 4.2 明确排除的方案及原因

- **Daytona（开源自托管）**：**排除**。`github.com/daytonaio/daytona` 已于 **2026 年 6 月归档只读**，核心已转闭源；最终快照 `v0.190.0` 为 AGPL-3.0 且无安全补丁、ARM64 存在兼容缺陷。
- **E2B 官方开源自托管（`e2b-dev/infra` / `E2B Embed`）**：**排除**。多节点 Nomad/Consul 方案已退役，现有 `E2B Embed` 仅支持单机 Docker Compose，且强依赖裸金属 `/dev/kvm`、4 KiB 宿主页大小（ARM64 国产发行版易踩坑）及外网镜像构建链路。
- **传统 VDI 云电脑（阿里云无影 ECD、华为云 Workspace、天翼/移动/联通云电脑、火山云桌面）**：**排除作为主沙箱**。面向人类办公桌面设计，分钟级开机、无 Dockerfile 流水线、无任意端口 HTTP 预览路由、无 `exec` API。
- **阿里云无影 AgentBay 作为主沙箱**：**不建议作为主路径**（仅建议保留为未来“需要 Windows / Android 桌面操作”的专项扩展工具），原因是其 `linux_latest` 不支持 Dockerfile CI/CD、端口硬锁 `30100–30199`、休眠需白名单、且强绑定自有 ASP 桌面协议。
- **纯 MaaS 厂商（DeepSeek / Kimi / MiniMax / 硅基流动）与黑盒托管 Agent（智谱 Managed Agents / 扣子 SaaS）**：不提供可供 `kortix-agent` 自定义部署的底层计算沙箱。
- **`kubernetes-sigs/agent-sandbox` 单独使用**：可行，但原生 K8s 不含内存休眠（仅 GKE 支持）、不含 `execd` 和出网防火墙；**`OpenSandbox`**（兼容 `agent-sandbox` CRD 与 `OpenKruise Agents`）在其之上补齐了 `execd`、OCI 休眠、`components/ingress`、`components/egress`，显著降低自研量。

---

## 5. 推荐目标架构：保留 Platinum + “双适配器”国产执行架构

### 5.1 架构设计原则

1. **Platinum 执行路径 100% 保留，零回归**：现有 `PlatinumProvider`、`PlatinumAdapter`、`PlatinumDriveVolumeStore` 保持原样运行，不破坏现有海外/云端能力。
2. **用 2 个标准国产 Provider 覆盖 95% 以上国内企业需求，杜绝单一云厂商锁定**：
   - **`cn-e2b`（E2B 兼容国内托管云适配器）**：通过 `CN_SANDBOX_PRESET` + `CN_SANDBOX_API_URL` + `CN_SANDBOX_DOMAIN` 即可无缝切换 **阿里云 ACS Agent Sandbox**、**腾讯云 AGS**、**PPIO（`cn-beijing-1`）**、**华为云 AgentSphere**、**百度 AX**、**UCloud**、以及私有部署的 **Tencent CubeSandbox**。
   - **`opensandbox`（私有化 / 内网 / 信创 K8s 适配器）**：通过 `@alibaba-group/opensandbox`（或直调 REST API）对接客户 VPC 或本地机房部署的 **`opensandbox-group/OpenSandbox`**，底层可自由选择 **Kata Containers**、**华为 Kuasar (StratoVirt)**（鲲鹏 ARM64 + openEuler/麒麟/统信）或 **Firecracker + OverlayBD**。
3. **支持同实例混合调度 + 项目级平滑迁移**：借助现有 `provider-precedence.ts` 与 `provider_transitions`，同一个 CompanyOS 实例可同时配置 `ALLOWED_SANDBOX_PROVIDERS=platinum,cn-e2b` 或纯国内模式 `ALLOWED_SANDBOX_PROVIDERS=cn-e2b,opensandbox`。
4. **“两层解耦”让非技术用户完全无感**：
   - 计算层：`SandboxProvider` + `SandboxProviderAdapter` 屏蔽底层云差异；
   - 存储层：新增 `DriveStorageBackend`（抽象 Platinum Volumes vs 国内对象存储 OSS/COS/MinIO + Postgres / POSIX CFS），配合沙箱内已有的 `KORTIX_DRIVE_SYNC=1`，彻底切断对 Platinum Volumes 的硬依赖。

### 5.2 目标架构拓扑图

```text
                         +---------------------------------------------------+
                         |              用户端 (完全无感，一套前端)             |
                         |  apps/web + packages/ui (voxl桌面/预览/终端/Drives) |
                         |  kortix CLI / 飞书 / 钉钉 / 企业微信                |
                         +-------------------------+-------------------------+
                                                   |
                                                   v
+-------------------------------------------------------------------------------------------------+
|                                      apps/api (控制面与代理面)                                   |
|                                                                                                 |
|  [sandbox-proxy (去 Platinum 化)] ----> 统一调用 provider.resolveIngress() / isNotRunning()      |
|  [provider-precedence.ts]        ----> 按请求 / 项目 / 权重 / 默认路由                            |
|  [SandboxProvider & SnapshotAdapter 接口]   [DriveStorageBackend 接口]   [AppVolumeStore 接口]   |
+----------------+---------------------------------------+----------------------------------------+
                 |                                       |
      +----------+--------------------+                  +-------------------------------+
      |                               |                  |                               |
      v                               v                  v                               v
+---------------------------+   +-------------------------------------+   +------------------------------+
| 路径 1: Platinum (完整保留)|   | 路径 2A: 国内公有云 (cn-e2b 适配器)   |   | 路径 2B: 私有化/信创          |
|                           |   |                                     |   | (opensandbox 适配器)          |
| - PlatinumProvider        |   | - CnE2bProvider / SnapshotAdapter   |   |                              |
| - PlatinumAdapter         |   |   (按 Vendor Preset 一键切换):       |   | - OpenSandboxProvider        |
| - PlatinumDriveVolumeStore|   |   * 阿里云 ACS Agent Sandbox (首选)  |   | - OpenSandbox Server         |
|   (/v1/volumes/*)         |   |   * 腾讯云 AGS / CubeSandbox        |   |   + components/ingress/egress|
+---------------------------+   |   * PPIO / 华为 AgentSphere         |   |   + 任意国内 K8s + Harbor     |
                                |   * 百度 AX / UCloud                |   |   + Kata / Kuasar(StratoVirt)|
                                +-------------------------------------+   |     / Firecracker            |
                                                                          |     (x86_64 & 鲲鹏 ARM64)    |
                                                                          +------------------------------+
                                                    |                                    |
                                                    +-----------------+------------------+
                                                                      v
                                              +------------------------------------------------+
                                              |                 国内存储与模型底座               |
                                              | - ObjectDriveVolumeStore (OSS/COS/MinIO + PG)  |
                                              | - apps/llm-gateway (DeepSeek/Qwen/GLM/豆包/vLLM)|
                                              +------------------------------------------------+
```

### 5.3 不同国内客户场景的选型推荐对照

| 客户类型与部署环境 | 推荐沙箱执行路径 | 推荐 Drives/存储后端 | 关键理由 |
|---|---|---|---|
| **场景 1：SaaS / 快速验证 / 中小国内企业（公有云）** | **`cn-e2b` -> 阿里云 ACS Agent Sandbox**（主推）或 **PPIO 北京 v2**（快速试水） | OSS / COS + Postgres（或过渡期 `KORTIX_DRIVE_SYNC=1`） | ACS 性价比最高（4C8G ~0.62 元/时）、无 8G 内存上限、完整 VPC/PrivateLink、原生任意端口预览；PPIO 接入最快、零月费门槛（注意 8G 内存上限）。 |
| **场景 2：中大型互联网/企业（强 VPC 隔离 + 高稳定 SLA）** | **`cn-e2b` -> 腾讯云 AGS**（或同 VPC 自托管 **CubeSandbox**）或 **阿里云 ACS** | 腾讯云 COS + CFS / 阿里云 OSS + NAS | 腾讯云支持 COS/CFS/CBS 全套存储、零凭证网关、`CubeCoW` 跨节点休眠恢复；如客户已在华为云/百度云/UCloud，同套 `cn-e2b` 直接切配置即可。 |
| **场景 3：政企 / 金融 / 国企（内网私有化 / 断网 / 信创 ARM64+国产 OS）** | **`opensandbox` -> OpenSandbox + 国内 K8s + Kuasar(StratoVirt)/Kata + Harbor** | 客户内网 MinIO / Ceph RGW + PVC/NFS + Postgres | 100% Apache-2.0 开源、数据零出网、原生支持鲲鹏 ARM64 + openEuler/银河麒麟/统信 UOS；`components/ingress` 直接承接 `sandbox-proxy` 多端口 HTTP/WS。 |
| **场景 4：海外 + 国内混合租户部署** | **`ALLOWED_SANDBOX_PROVIDERS=platinum,cn-e2b`**（按项目/租户固定路由） | 按租户区域选择存储后端 | 复用现有 `projects.metadata.default_sandbox_provider` 与 `provider_transitions`，互不干扰。 |

---

## 6. 分阶段落地规划（暂不写代码，供架构评审确认）

### Phase 0：解耦接缝清理（零功能变更，保护 Platinum 不回归）
1. **扩展 Provider 契约（`apps/api/src/platform/providers/contract.ts`）**：
   - 将 Platinum 硬编码下沉到 `SandboxProvider` 可选/标准方法：`isNotRunningResponse(res)`、`wsKeepaliveMs`、`supportsWorkspaceVolumes`、`supportsNativeDriveMounts`、`supportsLiveVolumeAttach`、`supportsBinaryPatchSwap`。
2. **清理 `sandbox-proxy` 泄露点**：
   - 改造 `apps/api/src/sandbox-proxy/backend.ts`、`forward/retry.ts`、`ws-proxy.ts`，去掉 `x-pt-edge-verdict` / `x-pt-preview-token` 直接判断，改为委托 `provider`。
3. **解除动态 App 与前端域名硬编码**：
   - `apps/api/src/apps/routes.ts:916-926` 去掉 `if (isPlatinumEnabled()) return 'platinum'` 强制覆盖；
   - `packages/ui/src/apps/kortix-app-url.ts:13-14` 改为动态读取 `KORTIX_APPS_BASE_DOMAIN`；
   - 计费对账任务（`apps/api/src/billing/services/storage-charges.ts` 等）与维护任务（`apps/api/src/projects/maintenance.ts:462`）仅在 `isPlatinumEnabled()` 时执行 Platinum 专属对账。
4. **数据库迁移**：
   - 新增迁移扩展 `kortix.sandbox_provider` 枚举，加入 `'cn_e2b'` 与 `'opensandbox'`（需遵循仓库 `migration` skill）。

### Phase 1：首个国产托管沙箱路径落地（`cn-e2b` 适配器 + 全链路体验验证）
1. **实现 `CnE2bProvider` & `CnE2bSnapshotAdapter`**：
   - 支持 Preset 配置（`acs` / `tencent-ags` / `ppio` / `huawei-agentsphere` / `baidu-ax` / `ucloud` / `cubesandbox`），统一走 `E2B` REST 契约：
     - 生命周期：`create` / `pause` / `resume(connect)` / `kill` / `getStatus` / `renewLifecycle`（映射 `setTimeout`）；
     - 入口路由：`resolveIngress(externalId, { port })` -> `getHost(port)` + `traffic_access_token`（如支持）+ `Authorization: Bearer <serviceKey>`；
     - 运维执行：`exec()` 映射 E2B `commands.run`；
     - 镜像构建：`buildSnapshot()` 打包 `buildLayeredDockerfile` 上下文（使用国内镜像源加速 `apt`/`npm`/`uv`/`pip`/Docker 基础镜像），构建并缓存到厂商模板库（兼容 CubeSandbox/AGS `envd:49983` 共存脚本）。
2. **My Kortix + 6 Harness + 桌面端到端对齐**：
   - 验证 `kortix-mykortix` 模板与项目模板在 `cn-e2b` 上构建与启动；
   - 验证普通用户视角 6 项核心能力：**`voxl:6901` 实时桌面与接管**、**独立子域名 Web 应用预览**、**xterm.js 终端 PTY**、**文件浏览器与停机 Git 镜像回退**、**Chrome 扩展 CDP 桥接**、**My Kortix 委派 Roys Alpha / Claude Code / Codex / DeepSeek / Hermes**。
3. **国内镜像源加速改造（`apps/sandbox/Dockerfile` 与 `packages/shared/src/sandbox/dockerfile-layer.ts`）**：
   - 增加构建参数（如 `CN_MIRROR=1`），切换 Ubuntu `apt`（阿里云/清华源）、`npm`/`pnpm`（npmmirror）、`uv`/`pip`（阿里云/清华 PyPI）、Playwright/Chromium 镜像源，解决国内构建超时问题。

### Phase 2：彻底去 Platinum 存储耦合（Drives / Memory / App Volumes / 国内听写）
1. **抽象 `DriveStorageBackend` 接口**：
   - `PlatinumDriveStorageBackend`：封装现有 `apps/api/src/drives/volumes.ts` 与 `apps/api/src/memory/volume-ops.ts`，保持 0 行为变化；
   - `ObjectDriveStorageBackend`（国内版）：基于国内 S3 兼容对象存储（阿里云 OSS / 腾讯云 COS / 华为 OBS / 私有化 MinIO）+ Postgres 目录与版本索引实现 Drive 文件 CRUD、分块上传、历史版本与 My Kortix 个人记忆存储；沙箱侧自动开启 `KORTIX_DRIVE_SYNC=1` 实现双向实时同步（并解除 `apps/api/src/sandbox-proxy/forward/turn-start.ts:415` 对 `isPlatinumConfigured()` 的硬性判断）。
2. **抽象 `AppVolumeStore` & `WorkspaceVolumeProvider`（可选增强）**：
   - 动态 App 持久化卷支持挂载云盘/CFS/PVC；语音听写支持配置国内 ASR 或自托管 Whisper 端点。
3. **更新 `kortix self-host` 与管理后台 UI**：
   - `apps/cli/src/commands/self-host.ts` 增加国产沙箱向导选项、国内预览泛域名 TLS 指引（AliDNS/DNSPod/acme-dns）；
   - `packages/ui/src/internal/lib/sandbox-providers.ts` 与设置页补齐新 Provider 标识与提示文案。

### Phase 3：政企私有化 / 断网 / 信创路径（`opensandbox` 适配器 + ARM64 全栈）
1. **实现 `OpenSandboxProvider` & `OpenSandboxSnapshotAdapter`**：
   - 对接 `opensandbox-group/OpenSandbox`（Apache-2.0）：生命周期 API、`components/ingress` 多端口代理、`components/egress` 出网管控、OCI Snapshot 休眠与 K8s PVC 挂载；
   - 提供国内 K8s + Harbor + **Kata Containers / 华为 Kuasar (StratoVirt)** 一键部署 Helm/清单指南。
2. **补齐 ARM64（鲲鹏信创）全栈镜像**：
   - 改造 `apps/kortix-app-runtime/build.sh` 支持 `GOARCH=arm64`；
   - 实测 `apps/sandbox/Dockerfile` 在 `linux/arm64` 下 `voxl`（`libx264-164`/`libyuv0`）、Playwright Chromium 及 4 个外接 Harness 二进制（`claude-code`、`codex`、`dsh`、`hermes`）的可用性。

### Phase 4（按需可选）：扩展能力
- **反向隧道传输模式（Sandbox Reverse Tunnel）**：若某政企客户沙箱无法提供入向 HTTP/WS 网关，可复用 `packages/agent-tunnel` 协议架构为 `kortix-agent` 增加出向 WebSocket 多路复用通道。
- **Windows / Android 桌面专项工具**：仅当客户明确要求操控 Windows 专有桌面软件（如金蝶/用友客户端、税控软件）或 Android 手机 App 时，再将 **阿里云无影 AgentBay** 作为独立工具能力（而非替换整个主沙箱）按需接入。

---

## 7. 关键技术风险与落地前需实测核验项

| 风险项 | 影响面 | 建议验证方式（写代码前做 1 天 PoC） |
|---|---|---|
| **1. `voxl` 与多 Harness 镜像在目标厂商上的构建与启动耗时** | 镜像约数 GB（含 Ubuntu 24.04 + XFCE + Chromium + Node + Python + 4 Harness），部分厂商有模板大小/构建超时限制 | 实测将精简/国内源版 `apps/sandbox/Dockerfile` 推入 **阿里云 ACS** / **腾讯云 AGS** / **PPIO**，记录构建耗时、冷启动 P50/P99、暂停与唤醒耗时。 |
| **2. `envd:49983` / 厂商 init 与 `entrypoint.sh` 共存** | 腾讯云 AGS / CubeSandbox 要求保留 `envd:49983/health`；Platinum 用 `/sbin/pt-init`；若冲突会导致探针失败被杀 | 编写薄包装启动脚本，在非 Platinum 环境同时拉起厂商探针守护进程与 `kortix-entrypoint`。 |
| **3. `voxl:6901` 与 PTY WebSocket 穿过厂商网关的稳定性** | 长连接 WS 可能被厂商 L7 网关 60s/300s 静默断开，或因 Header 剥离导致黑屏 | 实测经 `apps/api/src/sandbox-proxy` 代理 `getHost(6901)` 与 `getHost(8000)` 连续操作 15 分钟桌面与终端，确认心跳周期与帧率。 |
| **4. 预览泛域名与国内 ICP 备案 / TLS 证书** | 国内公网域名需 ICP 备案；未配 `KORTIX_PREVIEW_BASE_DOMAIN` 会退化为路径代理破坏 Web 应用预览 | 确认客户部署采用“国内已备案主域下的 `*.p.<domain>` 泛解析 + Caddy/云负载均衡 TLS”还是“企业内网 DNS + 私有 CA”。 |
| **5. `OpenSandbox` 在信创 ARM64 上的外接 Harness 二进制可用性** | `apps/sandbox/Dockerfile` 中 `claude-code`/`codex`/`dsh`/`hermes` 部分预编译二进制需核验 `linux/arm64` 完整性 | 在 ARM64 容器内实际跑通 6 种 Harness 冒烟测试。 |
| **6. 厂商未公开细节核实** | 华为 AgentSphere 的 x86 自定义镜像与 HCS 离线报价；UCloud 官方 RMB 单价、JS/TS SDK 与入口鉴权；阿里云 ACS `PauseSession` 在国内各区是否已全量 GA | 在选定 1–2 家主攻厂商后，直接通过控制台与厂商架构师逐项确认。 |

---

## 8. 架构决策记录（Decisions）

| 编号 | 决策项 | 当前结论 | 备注 |
|---|---|---|---|
| **D1** | 执行路径优先级 | **已锁定：优先专注路线 A（`cn-e2b` 国内公有云统一适配器），首发目标：阿里云智能体沙箱极速版（华东1·杭州 `cn-hangzhou`）**；路线 B（`opensandbox` 私有化/信创 K8s）延后 | Phase 1 优先在阿里云智能体沙箱极速版完成 API Key 创建、模板构建、预览、暂停唤醒与 `voxl:6901` PoC |
| **D2** | Drives 与 My Kortix 个人记忆去 Platinum | **已锁定：选项 1 — 彻底去 Platinum，数据全境不出海** | Phase 2 必做：抽象 `DriveStorageBackend`，基于国内对象存储（OSS/COS/MinIO）+ Postgres 替代 Platinum Volumes，配合 `KORTIX_DRIVE_SYNC=1`（同时可评估极速版原生 OSS/AgenticFS 存储卷挂载） |
| **D3** | Windows / Android 桌面操控 | **已锁定：暂不纳入** | 当前聚焦标准 Ubuntu 24.04 + `voxl:6901` 全功能对齐，不引入无影 AgentBay 作为主路径 |
| **D4** | 商业授权边界 | **已确认：仅公司内部自用（非对外商业化托管 SaaS）** | 遵循基础 `LICENSE`（ELv2），不签署/不依赖免费白标独占算力协议，合规使用国产沙箱 |

---

## 9. 阿里云智能体沙箱控制台实测核验记录（2026-12-06，华东1·杭州）

已通过 `agent-browser` 实时登录核验 `https://console.aliyun.com/sandbox/cn-hangzhou/`，确认以下一手事实（不含任何真实账号/Team ID 或密钥）：

1. **版本与服务开通状态**：
   - 控制台提供 **「极速版 · Serverless Native」**（全托管免运维 K8s，100% E2B SDK/CLI 兼容）与 **「容器版 · K8s Native」**（需 ACS/ACK 集群）。本项目路线 A 使用 **极速版**。
   - 已完成首次开通服务关联角色授权（`AliyunServiceRoleForFC`、`AliyunServiceRoleForAgentSandbox`），且 ACS CPU 按量付费已开通；默认 Team 为 **通用型 QoS**，状态正常。
   - 当前账号在 `cn-hangzhou` 已有现成的 OSS Bucket、NAS、VPC、云解析 DNS 资源。
2. **数据面接入参数（`cn-hangzhou`）**：
   - `E2B_API_URL=https://api.cn-hangzhou.sandbox.aliyuncs.com`
   - `E2B_DOMAIN=cn-hangzhou.sandbox.aliyuncs.com`
   - `E2B_API_KEY=e2b_...`（**尚未创建**，待下一阶段在「极速版 → API Keys」页面由人工确认创建，并仅存放在被 `.gitignore` 忽略的本地文件如 `output/aliyun-sandbox.env` 中，绝不入库）。
3. **自定义模板实测约束（设计必读）**：
   - 支持直接从 **阿里云 ACR** 拉取自定义镜像（支持公网访问 / VPC 内网访问），支持配置 vCPU / 内存 / 磁盘及高级配置（日志 / 网络访问 / 存储挂载）。
   - **关键约束 ①**：极速版**不执行镜像自带的 `ENTRYPOINT`/`CMD`**，必须在模板的 **「启动命令」** 中显式启动服务（构建期后台执行一次，脚本退出不影响构建）。
   - **关键约束 ②**：启动命令与就绪检查均以 **`user` 用户（非 root，忽略 Dockerfile `USER`）** 执行；就绪命令反复执行，退出码为 `0` 即就绪（最长等待 5 分钟）。适配 `apps/sandbox` 时需确保 `user` 可无密拉起 `kortix-entrypoint`，且就绪检查探测 `http://127.0.0.1:8000/kortix/health`。
4. **原生存储卷与域名管理**：
   - **存储卷**：原生支持 **`OSS`** 和 **`AgenticFS`** 两种类型（支持配置 RAM 角色、Bucket Name、`Bucket Path` 与 `ReadWrite`/`ReadOnly`），也支持创建沙箱时动态挂载。
   - **域名管理**：支持绑定自有根域名（控制链路 `api.<domain>` + 数据链路泛域名 `*.<domain>` + RSA PEM HTTPS 证书，主账号默认上限 5 个域名）。
5. **待 PoC 实测项**：
   - `lifecycle: { on_timeout: "pause", auto_resume: true }` 深度休眠/自动恢复在当前账号是否已默认开通，或是否需要提交白名单工单。
   - 浏览器自动化测试前置条件：需先确认并行工作树 `/mnt/d/suna-harness-parity` 已完成最终生产形态的浏览器自动化测试并释放内存，避免同一宿主机同时运行两套生产栈导致内存压力过大。
