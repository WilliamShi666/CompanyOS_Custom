<div align="center">

<p><a href="README.md">English</a> &nbsp;·&nbsp; <a href="README.zh-CN.md">简体中文</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/brandkit/Logo/Logomark/SVG/Logomark%20White.svg">
  <img src="apps/web/public/brandkit/Logo/Logomark/SVG/Logomark%20Black.svg" alt="Kortix" width="240" />
</picture>

# Kortix CompanyOS — 定制扩展版

**基于上游开源项目 [`kortix-ai/CompanyOS`](https://github.com/kortix-ai/CompanyOS) 的增量扩展版本：面向 AI 原生企业的开源操作系统。**

开源可控 &nbsp;·&nbsp; 双云沙箱架构 &nbsp;·&nbsp; 6 大 Agent Harness &nbsp;·&nbsp; 中国企业协作生态 &nbsp;·&nbsp; 主权自托管

本仓库直接构建在上游 [`kortix-ai/CompanyOS`](https://github.com/kortix-ai/CompanyOS)（`dev` 分支）之上，完整保留上游全部 Git 提交历史与 Elastic License 2.0（`LICENSE`）开源协议。所有定制能力均采用**严格增量扩展**设计：默认的 **Platinum** 计算沙箱与持久化卷路径 100% 保持原样、零回归，同时原生扩展了 **阿里云（`cn-e2b`）** 沙箱路径、**OSS/S3 + PostgreSQL** 网盘与记忆后端、**6 套 Agent Harness 矩阵**以及**飞书 / 钉钉 / 企业微信**双向协作通道。

[![Custom Repo Stars](https://img.shields.io/github/stars/WilliamShi666/CompanyOS_Custom?style=flat&color=111111&label=Stars)](https://github.com/WilliamShi666/CompanyOS_Custom/stargazers)
[![Upstream kortix-ai/CompanyOS](https://img.shields.io/badge/Upstream-kortix--ai%2FCompanyOS-111111.svg)](https://github.com/kortix-ai/CompanyOS)
[![License: ELv2](https://img.shields.io/badge/License-ELv2-111111.svg)](LICENSE)
[![Guide](https://img.shields.io/badge/Guide-kortix.com%2Fdocs-111111.svg)](https://kortix.com/docs/guide)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-111111.svg)](#参与贡献)

[上游仓库](https://github.com/kortix-ai/CompanyOS) · [官方网站](https://kortix.com) · [使用指南](https://kortix.com/docs/guide) · [产品宣言](MANIFESTO.md) · [开源协议](LICENSE)

<br />

<img src="apps/web/public/media/showcase/kortix-readme.gif" alt="Kortix CompanyOS 首页展示：主权企业级 AI 操作系统，以及 Agent 在独立会话沙箱中构建营收仪表盘" width="880" />

</div>

---

## 核心增量定制能力

本仓库持续与上游 [`kortix-ai/CompanyOS`](https://github.com/kortix-ai/CompanyOS) `dev` 分支同步，不破坏、不删减任何上游原生能力。Platinum 仍为默认且完整的标准路径，在此基础上新增四大核心工程扩展，覆盖多引擎 Agent 协同、双云算力与存储可移植性以及国内企业级接入能力。

### 1. 多 Harness Agent 矩阵（6 套引擎 + 全能力对齐）

在同一套云原生 CompanyOS 工作流中并行调度六大 Agent Harness，统一权限治理、委派协同与审计记录：

| Harness 引擎 | 定位与特点 | 核心对齐能力 |
| --- | --- | --- |
| **`PI`（Roys Alpha）** | Kortix 内置全功能云原生 Harness，也是 My Kortix 默认编排引擎 | 原生工具循环、技能体系、定时循环、目标交付与多 Agent 协同 |
| **`PI Minimal`** | 轻量化进程内 PI 运行时，适合精简任务执行 | 与完整会话、文件产物输出及工具链全面对齐，资源开销更低 |
| **`Claude Code`** | 运行在隔离云沙箱内的 Anthropic 编程 Harness | 托管技能自动投影、外部命令接入与回合运行守卫 |
| **`Codex`** | 运行在隔离云沙箱内的 OpenAI 编程 Harness | 统一外部系统提示词、工作区文件产物输出与实时回合流 |
| **`DeepSeek Harness`** | 支持 ACP v1 的 DeepSeek 编程 Harness（`dsh`）与插件开关控制 | 适配 Cordis 配置规范、SSE 流式缓冲与跨 Harness 模型矩阵路由 |
| **`Hermes`** | 支持 ACP/MCP 的自主执行 Harness（`hermes-agent[acp,mcp]`） | 原生挂载 Kortix MCP 工具集并完整接入云端多 Agent 委派流 |

- **统一云端工作流与委派对齐**：My Kortix 可按任务无缝委派至任意一套 Harness 并在独立子会话沙箱中执行，完整支持子会话任务卡片、`kortix_question` MCP 交互式提问以及会话中途切换 Harness。
- **`HarnessMcpBridge` 持久化桥接**：基于 Streamable HTTP 的 MCP 桥接服务可在运行时重启后保持存活，持续连接云端团队协作桥（`send_message`、`session_tasks`、`agent_teams`）；同时真实模型密钥与令牌被严格隔离在 `llm-proxy:4319` 与 `egress-shim:4321` 边界之后。
- **跨 Harness 检索与界面体验**：支持基于三层 RBAC 权限控制的跨 Harness PostgreSQL 全文检索（FTS）、统一输入框工具栏、任务 DAG 视图，以及覆盖全工作区与委派同事卡片的官方品牌 Harness 图标。

### 2. 双云沙箱与存储架构（`Platinum` + `cn-e2b` 阿里云）

根据部署区域、合规要求或项目属性灵活选择底层算力与存储方案，也可通过 `ALLOWED_SANDBOX_PROVIDERS` 与项目级路由在同一套 CompanyOS 实例中混合调度两条路径：

| 执行路径 | 计算沙箱底座 | 网盘（Drives）与 My Kortix 记忆存储 | 典型适用场景 |
| --- | --- | --- | --- |
| **Platinum 路径（默认，保持不变）** | **Platinum** 微虚拟机计算沙箱（`PlatinumProvider` + `PlatinumAdapter`） | **Platinum Volumes** 持久化卷（`PlatinumDriveStorageBackend`） | Kortix Cloud、海外 VPC 或官方白标部署 |
| **阿里云路径（`cn-e2b`，增量扩展）** | **阿里云智能体沙箱极速版（`cn-hangzhou`）**及兼容 E2B 协议的云厂商预设（`tencent-ags`、`ppio`、`huawei-agentsphere`、`baidu-ax`、`ucloud`、`cubesandbox`、`custom`） | **阿里云 OSS / S3 兼容对象存储 + PostgreSQL**（`ObjectDriveStorageBackend` + `KORTIX_DRIVE_SYNC=1`） | 中国内地 VPC、国内自托管云环境及海内外混合多区域团队 |

- **Platinum 零回归保障**：原有 Platinum 计算、持久化卷、镜像快照与缓存链路 100% 原样保留；存储后端通过 `KORTIX_DRIVE_STORAGE_BACKEND=auto|platinum|object` 显式切换，保持上游高度兼容。
- **面向生产环境的 `cn-e2b` 深度加固**：
  - **Tier A/B 48 秒主动 WebSocket 轮换**（`CN_SANDBOX_WS_ROTATE_MS=48000`）配合前端静默重连机制，主动规避云网关 58 秒空闲断连，保障 `voxl:6901` 实时云桌面与 `:8000` PTY 终端长连接稳定不中断。
  - **`:3211` HTML 预览与私有入口隔离**：完善预览响应头处理，并通过 `allowPublicTraffic: false`（`CN_SANDBOX_PRIVATE_TRAFFIC=true`）将沙箱流量严格收敛在 `apps/api/src/sandbox-proxy/` 代理之后。
  - **全生命周期与二代国内镜像构建**：发送顶层 `autoPause`/`autoResume` 字段（`CN_SANDBOX_AUTO_RESUME=true`）实现休眠自动唤醒，内置阿里云 OpenAPI 模板查询与配额 GC，并支持通过 `CN_MIRROR=1` 使用国内 APT、npm、PyPI 与容器镜像源加速 Gen-2 沙箱构建。

### 3. 中国企业生态与双向协作通道

- **原生企业双向消息通道**：全栈打通**飞书（Feishu）**、**钉钉 Stream（DingTalk Stream）**与**企业微信（WeCom，HTTP AES-CBC 加密回调）**，覆盖共享契约、SDK、Web 配置界面与 API 服务端，团队成员可在日常办公群聊与私聊中直接发起会话、调用 Agent 并接收结果推送。
- **协议与认证体系扩展**：在 Streamable HTTP 之外完整兼容 **MCP Legacy SSE** 传输协议，新增声明式 `token_exchange`、多厂商 **OAuth2 方言**适配以及平台共享/租户自持双模式连接器凭证体系。
- **精选中国企业 MCP 套件目录**：在连接器广场独立呈现中国企业生态专区，提供引导式安装弹窗、私有化 `instance_url` 配置模式，以及覆盖研发、ERP、财务、CRM、合同、人事与电商等核心场景的企业级 MCP 套件。

### 4. 完整保留上游提交历史

- 完整保留与上游 `kortix-ai/CompanyOS` `dev` 分支同步的 **24,945+ 条完整提交历史**（最新上游合并基线为 `0caa3c1a93`）。
- 每一个架构阶段演进、安全加固修复与上游同步合并记录均清晰可溯，便于团队审计代码脉络并持续跟进上游升级。

---

## 新一代云原生 Agent 操作系统

传统的 AI Agent 往往局限于单台电脑上的单个对话窗口：需要人工持续守候、长耗时任务会阻塞交互、所有任务挤在同一个上下文里，合上笔记本即中断执行。人类能同时盯住的会话数量极其有限，人的注意力远远先于模型能力触顶。

Kortix CompanyOS 将 Agent 会话从个人终端解放出来，打造真正的**云原生 Agent 运行时与企业操作系统**：每个任务在独立的云端计算机中持久化运行，系统为其提供调度、记忆、连接器、安全边界与人工审批闭环。

| 核心特性 | 能力说明 |
| --- | --- |
| **持续在线** | 计算与状态彻底分离。每个会话独享一台云端计算机，空闲后自动休眠，收到新消息或外部事件时携带完整状态唤醒；状态持久化保存在 Git 仓库、Drive 网盘、`/workspace` 与会话记录中。 |
| **事件驱动** | 定时任务、签名 Webhook、连接器事件、应用事件与变更请求合并均可自动唤醒 Agent，无需人工守候；代码级过滤器先剔除噪声再触发模型调用。 |
| **统一对话入口** | 你只需与 **My Kortix** 对话。它会即时响应，并将写作、调研、编程或应用构建等专项工作异步委派给对应 Agent 与 Harness 在独立会话中完成，绝不阻塞主对话。 |
| **多 Agent 集群** | 会话可在后台派发子任务、编排多 Agent 工作流并在会话之间互相通信，每个子会话完成后主动汇报结果。 |
| **长程任务记忆** | 当上下文窗口写满时，Agent 自动切入全新上下文，并按需精准检索历史会话全文记录，不靠有损摘要丢失关键细节。 |
| **弹性水平扩展** | 计算节点按需启停、状态持久独立，无论是运行在 Platinum 还是 `cn-e2b` 阿里云沙箱上，均可通过增加云端计算机实例实现弹性扩展。 |

```text
  Web · 桌面端 · 移动端          Slack · Teams · 邮件            外部事件
  飞书 · 钉钉 · 企业微信          群聊与私聊消息                  定时 · Webhook · 连接器
            │                             │                      应用事件 · 变更请求 · 循环
            ▼                             │                               │
     ┌─────────────┐                      │                        ┌──────┴──────┐
     │  My Kortix  │ 即时响应，            │                        │   Triggers  │ 代码过滤后
     │             │ 永不阻塞              │                        └──────┬──────┘ 启动或唤醒
     └──────┬──────┘                      │                               │
            │ 后台异步委派                 │                               │
            ▼                             ▼                               ▼
 ┌───────────────────────────────────────────────────────────────────────────────────┐
 │  Agent 会话：PI · PI Minimal · Claude Code · Codex · DeepSeek Harness · Hermes    │
 │  每个会话运行在独立云端计算机中（Platinum 沙箱 或 cn-e2b 阿里云沙箱）              │
 └───────────────────────────────────────────────────────────────────────────────────┘
                                          │
                                          │ 空闲自动休眠，按需携带完整历史唤醒
                                          ▼
  持久化状态：Git 仓库 · Drive（Platinum Volumes 或 OSS/S3 + PostgreSQL）· 会话日志
  所有合入 main 分支的变更均经过人工审批的变更请求（Change Request）
```

---

## 什么是 CompanyOS？

操作系统是计算机上一切软件赖以运行的基础层；CompanyOS 则是企业的 AI 基础层——决定企业内所有 AI Agent 在哪里执行工作、共享哪些上下文以及遵循何种权限边界。

| 计算机操作系统 | Kortix CompanyOS |
| --- | --- |
| Shell 命令行 | **My Kortix**：统一对话入口，负责理解意图并将任务路由给专业 Agent |
| 应用程序 | **Agents**：基于 `PI`、`PI Minimal`、`Claude Code`、`Codex`、`DeepSeek Harness` 或 `Hermes` 构建的定制 Agent |
| 共享函数库 | **Skills**：跨 Agent 与跨 Harness 复用的版本化操作手册与技能 |
| 文件系统 | **Drive**：基于 Platinum Volumes 或 OSS/S3 + PostgreSQL 的团队共享网盘与企业记忆 |
| 设备驱动 | **Connectors**：3,000+ 国际应用、精选中国企业 MCP 套件、OpenAPI、GraphQL 与原生 HTTP |
| 系统进程 | **Sessions**：运行在 Platinum 或 `cn-e2b` 上的独立云端计算机，空闲自动休眠 |
| 中断与调度器 | **Triggers**：7×24 小时响应定时任务、Webhook、应用事件与企业协作通道消息 |
| 用户与权限 | **角色、群组与审批**：三层 RBAC 权限治理与面向 `main` 分支的人工变更审批 |

整个企业的配置由 `kortix.yaml` 声明，每个 Agent、技能与规则均以代码文件形式存放在你自有主权的 Git 仓库中。

---

## 快速开始

三条命令初始化你的企业级 AI 仓库并一键发布上线：

```bash
# 1 · 安装 CLI 工具
curl -fsSL https://kortix.com/install | bash

# 2 · 初始化项目脚手架：生成 kortix.yaml 以及 Agent、技能与运行时配置
kortix init

# 3 · 推送仓库并将整套系统部署上线
kortix ship
```

在终端中发起会话并审阅 Agent 提交的变更请求：

```bash
kortix sessions new --prompt "汇总本周代码提交并创建一个变更请求"
kortix cr ls          # 审阅 Agent 提出的变更，确认无误后合并
kortix chat           # 在终端中直接与会话 Agent 对话
```

如需免部署快速体验，可直接访问上游托管云 **[kortix.com](https://kortix.com)**，或查阅完整 **[使用指南](https://kortix.com/docs/guide)**。

---

## 自托管部署

Kortix CompanyOS 原生支持自托管：只需一套 Docker Compose 栈，即可部署在你的云账号、专有网络（VPC）或本地机房服务器中。

```bash
curl -fsSL https://kortix.com/install | bash
kortix self-host start
kortix hosts use selfhost  # ↔  kortix hosts use cloud
```

### 选择沙箱与存储后端

**路径一：Platinum 路径（默认，保持不变）**

开箱即用 Platinum 计算沙箱与 Platinum Volumes，与上游 `kortix-ai/CompanyOS` 行为完全一致：

```bash
ALLOWED_SANDBOX_PROVIDERS=platinum
KORTIX_DRIVE_STORAGE_BACKEND=auto   # 配置 Platinum 后自动解析为 platinum 后端
```

**路径二：阿里云（`cn-e2b`）+ OSS / S3 + PostgreSQL 路径**

运行在阿里云智能体沙箱极速版（`cn-hangzhou`）之上——也可将 `CN_SANDBOX_PRESET` 切换为 `tencent-ags`、`ppio`、`huawei-agentsphere`、`baidu-ax`、`ucloud`、`cubesandbox` 或 `custom`——并搭配阿里云 OSS / S3 兼容对象存储与 PostgreSQL 承载 Drives 网盘与 My Kortix 记忆：

```bash
ALLOWED_SANDBOX_PROVIDERS=cn-e2b           # 混合部署可设为 platinum,cn-e2b
CN_SANDBOX_PRESET=aliyun-acs               # 默认区域：cn-hangzhou
CN_SANDBOX_API_KEY=<your-sandbox-api-key>
CN_SANDBOX_PRIVATE_TRAFFIC=true            # 启用 allowPublicTraffic: false 私有入口
CN_SANDBOX_AUTO_RESUME=true                # 启用顶层 autoPause / autoResume
CN_SANDBOX_WS_ROTATE_MS=48000              # 48 秒主动 WebSocket 轮换（避开 58 秒网关断连）

KORTIX_DRIVE_STORAGE_BACKEND=object        # 启用 ObjectDriveStorageBackend + KORTIX_DRIVE_SYNC=1
KORTIX_DRIVE_S3_BUCKET=<your-oss-bucket>
KORTIX_DRIVE_S3_REGION=cn-hangzhou
KORTIX_DRIVE_S3_ENDPOINT=https://oss-cn-hangzhou.aliyuncs.com
KORTIX_DRIVE_S3_ACCESS_KEY_ID=<your-access-key-id>
KORTIX_DRIVE_S3_SECRET_ACCESS_KEY=<your-access-key-secret>
```

在中国内地环境构建 Gen-2 沙箱镜像时，传入 `--build-arg CN_MIRROR=1` 即可自动切换国内 APT、npm、PyPI 与基础镜像源加速构建。更多基础设施配置说明请参阅 **[自托管指南](https://kortix.com/docs/host)**。

---

## 安全与治理

单会话独立云沙箱隔离 · 基于 `sandbox-proxy` 与 `allowPublicTraffic: false` 的私有入口收敛 · 面向人员与 Agent 的资源级 RBAC 权限 · 角色、群组与完整审计日志 · SAML 2.0 单点登录与 SCIM 2.0 同步 · 连接器凭证仅留存服务端，外接 Harness 密钥经 `llm-proxy` 与 `egress-shim` 严格隔离 · 项目级独立密钥静态加密 · Agent 合并默认拒绝与自定义审批策略 · 支持 Kortix Cloud、自有 VPC 或本地私有化部署。**[安全说明 →](https://kortix.com/security)**

---

## 开源协议与白标授权

- **源码开源协议**：本仓库完整沿用上游 [`kortix-ai/CompanyOS`](https://github.com/kortix-ai/CompanyOS) 的 **Elastic License 2.0（ELv2）**，完整条款与版权归属请参见 **[LICENSE](LICENSE)**。
- **白标授权说明**：上游 Kortix 为独占使用 **[Platinum](https://www.platinum.dev)** 算力的对外托管服务提供免费白标协议，具体条款请参见 **[WHITE-LABEL-LICENSE.md](WHITE-LABEL-LICENSE.md)**。企业内部自托管使用 Platinum 或 `cn-e2b` 均遵循 ELv2 条款；若基于非 Platinum 算力对外提供商业化多租户托管服务，请联系 Kortix 获取相应商业授权。

---

## 参与贡献

```bash
pnpm install
pnpm dev            # 同时启动 Web 与 API（scripts/dev-local.sh）
pnpm dev:web        # 仅启动 Web 前端
pnpm dev:api        # 仅启动 API 服务端
pnpm dev:sandbox    # 构建本地沙箱镜像
pnpm build          # 构建全部包
pnpm nuke           # 清理本地 Docker 环境
```

核心应用位于 `apps/` 目录（`web`、`api`、`cli`、`desktop-electron`、`mobile`、`sandbox`），产品指南与开发者文档位于 `apps/web/content/docs`。整个平台通过根目录 `VERSION` 文件统一版本发布。

本地密钥管理、测试流程与 Pull Request 规范请参见 **[CONTRIBUTING.md](CONTRIBUTING.md)**，欢迎提交 Issue 与 Pull Request。

---

<div align="center">
<br />
<strong>构建于开源 <a href="https://github.com/kortix-ai/CompanyOS">Kortix CompanyOS</a> 之上——双云架构、多 Harness 协同、企业级就绪。</strong>
<br /><br />
<a href="https://github.com/WilliamShi666/CompanyOS_Custom">WilliamShi666/CompanyOS_Custom</a> &nbsp;·&nbsp; <a href="https://github.com/kortix-ai/CompanyOS">kortix-ai/CompanyOS</a> &nbsp;·&nbsp; <a href="https://kortix.com">kortix.com</a>
</div>
