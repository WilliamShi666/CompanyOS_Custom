---
title: China Domestic Ecosystem Connectors (中国本土生态连接器)
status: Phase 0–3.5 (26 CN catalog apps incl. 10 Enterprise Core Systems + Feishu/DingTalk/WeCom Channels) audited (0 blockers), Browser E2E PASS, and merged into dev (2026-12-04)
owner: platform
updated: 2026-12-04
---

# 中国本土生态连接器规划与架构总览 (China Domestic Ecosystem Connectors)

本专题规划 Kortix CompanyOS 的中国本土第三方应用与工具生态接入方案：在不新增 `ActionBinding`、不引入重型外部网关、完全复用 `NormalizedAction` 治理底座（策略、审批、加密凭据隔离、审计、CLI/SDK）的前提下，通过**四层轻量化混合架构**系统性接入阿里巴巴（百炼 MCP 广场 / 魔搭 ModelScope / 钉钉 / 语雀 / 高德）、腾讯（企业微信 / 腾讯云 MCP / 腾讯文档）、字节跳动（飞书 / 扣子）及更广泛的中国企业 SaaS（Gitee / 金山 WPS / Flomo / 金蝶 / 用友等）。

> **重要声明**：本目录为规划与架构设计文档集，不包含任何真实 API Key、App Secret、个人或客户信息。本地联调凭据仅存放于被 `.gitignore` 忽略的 `output/cn-test-creds.env`。

---

## 四层轻量化混合架构总览

| 层级 | 定位与职责 | 核心模块 | 落地阶段 |
| :--- | :--- | :--- | :--- |
| **Layer 1：现有连接器网关（零改动复用）** | 统一动作模型 `NormalizedAction`、Allow/Ask/Block 策略、人工审批、服务端凭据隔离、`mcp-events` 轮询触发器 | `apps/api/src/connectors/{types,policy,gateway}.ts` | 已有 |
| **Layer 2：通用协议与凭据底座最小增强** | 1. 补齐 MCP **Legacy SSE**（2024-11-05）传输与同源 SSRF 护栏<br>2. 声明式 **`token_exchange`** 自动续期与 **OAuth2 方言**（JSON/驼峰/嵌套路径/可选 PKCE） | `apps/api/src/connectors/{mcp-sse,call,sync,egress,credentials,token-exchange,oauth2-lifecycle}.ts` | Phase 0 / Phase 1 |
| **Layer 3：进程内国内 MCP 适配层** | 复用 `connectors/google/` 模式注册虚拟源 `https://cn.mcp.kortix.com/<service>`，仅为官方远程 MCP 不完整或缺失的 Top 4 办公套件提供薄适配 | `apps/api/src/connectors/cn/{host,server,feishu,wecom,dingtalk,yuque}.ts` | Phase 2 |
| **Layer 4：中文发现、目录分区与广场聚合** | 修复 4 处非 ASCII 缺陷、`aliases` 中英文别名搜索、`中国生态` 独立分类、`中文名 (English Name)` 显示规范、百炼/魔搭单 Key 共享 + BYO 双模式、`mcpServers` JSON 一键导入 | `packages/shared/src/connector-sections.ts`、`apps/api/src/connectors/{cn-catalog,mcp-apps,connector-catalog,catalog-install,normalize}.ts`、`apps/web` | Phase 0 / Phase 1 |
| **Phase 3（规划边界）：国内 IM 双向 Channels** | 飞书（WebSocket 长连接）、钉钉（Stream 长连接）、企业微信（HTTP AES-CBC + 可选静态出口代理）群聊 `@Agent` 与审批卡片 | `apps/api/src/channels/`、`packages/shared/src/channel-descriptors.ts` | Phase 3（独立规划） |

---

## 分阶段路线图

| 阶段 | 核心交付物 | 解锁生态规模 |
| :--- | :--- | :--- |
| **Phase 0：通用协议止血与零门槛导入** | MCP Legacy SSE 传输（含 `event: endpoint` 同源 + `safeEgressFetch` 校验）、`FetchResponse.body` 流式接口、4 处中文/非 ASCII 安全修复（`catalogSlug`/`v2AppKey`/`seg`/`aliases`）、Discover 新增 `中国生态` 分区与 `中文名 (English Name)` 显示规则、Add MCP 弹窗支持 `mcpServers` JSON 一键粘贴导入 | 立即可连高德、Gitee、阿里云百炼全量 SSE/HTTP、魔搭 ~1,500+ 托管 MCP、钉钉 MCP 广场 |
| **Phase 1：动态凭据引擎 + 精选国内目录 + 双模式 Key 复用** | 声明式 `token_exchange` 凭据自动续期（复用 `pg_advisory_xact_lock`）、OAuth2 方言参数（JSON Body / 字段映射 / 可选 PKCE）、广场单 Key 双模式（工作区共享默认 Key + 成员自带 BYO Key）、来源信任标识（官方直连 / 第三方广场托管 / Kortix 内置适配）与工作区策略开关、首批 ~25 张精选国内目录卡片（含飞书国内/国际双端点与自动续期） | 解决飞书/钉钉/企微 2 小时令牌过期难题；百炼 1 Key 解锁 30+ 商用服务；搜中文名即装即用 |
| **Phase 2：Top 4 办公套件进程内一等公民 + 轮询事件** | `https://cn.mcp.kortix.com/<service>` 进程内虚拟 MCP 宿主与 4 大高频套件（**飞书深度套件**、**企业微信套件**、**钉钉深度套件**、**语雀套件**）、显式 `read`/`write`/`destructive` 风险注解、`kortix_client` ISV 平台一键 OAuth 槽位预留、`mcp-events.ts` 轮询触发器验证、企业微信可选静态出口代理配置 | 深度覆盖多维表格/文档/消息/日程/审批/知识库；支持免手配升级一键登录 |
| **Phase 3（可选独立推进）：国内 IM Channels** | 飞书（WebSocket 长连接 + 卡片审批）、钉钉（Stream 长连接 + 互动卡片）、企业微信（HTTP GET/POST + AES-CBC + 固定出口 IP 指引） | 在飞书/钉钉/企微群聊中直接 `@Agent` 与审批 |

---

## 文档导航

### 1. 规划、领域模型与决策记录
- [Wayfinder 决策地图](wayfinder-map.md) — Destination、已锁定决策索引、Fog of war 与 Out of scope
- [领域统一词汇表](glossary.md) — 纯业务与领域概念定义（无实现细节）
- [需求对齐与方案评估纪要](discussions.md) — 调研结论、Round 1 决策问答与用户定稿记录
- [架构决策记录 (ADR-1 ~ ADR-7)](decisions.md) — 关键不可逆架构决策的背景、备选、取舍与反转条件
- [产品需求文档 (PRD)](prd.md) — 问题陈述、SLO 指标、User Stories、目录与 UI 规范、安全与范围边界

### 2. 总体与分阶段 Spec
- [Spec 总览](specs/overview.md) — 跨阶段依赖图、系统级契约不变量与统一测试 Seam 矩阵
- [Phase 0 Spec](specs/phase-0.md) — MCP Legacy SSE、非 ASCII 安全修复、中国生态分类与 JSON 导入
- [Phase 1 Spec](specs/phase-1.md) — `token_exchange`、OAuth2 方言、单 Key 双模式复用与精选国内目录
- [Phase 2 Spec](specs/phase-2.md) — `cn.mcp.kortix.com` Top 4 进程内 MCP 套件、ISV 槽位与轮询事件
- [Phase 2.5 Spec](specs/phase-2.5.md) — 全 6 Harness 文件产出展示 + 中国生态 24 款目录实测审计与零死链硬化
- [Phase 3 Spec（边界规划）](specs/phase-3.md) — 飞书/钉钉/企微 Channels 接口契约与演进边界
- [Phase 3 Wave 2 Spec](specs/phase-3-wave2.md) — 钉钉 Stream 与企业微信 HTTP AES-CBC 双向渠道契约
- [Phase 3.5 Enterprise Core Systems Spec](specs/phase-3.5-enterprise.md) — 研发/ERP/财务/CRM/合同/HR/电商 10 大企业核心系统 MCP 契约

### 3. 总体与分阶段架构设计
- [总体架构文档](architecture/overview.md) — 系统分层图、核心链路、DB Schema 零/最小变更验证与安全红线
- [Phase 0 架构设计](architecture/phase-0.md) — `mcp-sse.ts` 状态机、SSRF 护栏、非 ASCII 修复与前端导入解析
- [Phase 1 架构设计](architecture/phase-1.md) — `token-exchange.ts` 契约、OAuth2 方言序列化、双模式 Key 解析与目录结构
- [Phase 2 架构设计](architecture/phase-2.md) — `cn/host.ts` + `cn/server.ts` 宿主与四大套件工具契约设计
- [Phase 2.5 架构设计](architecture/phase-2.5.md) — 6 Harness `Outputs`/`TurnFileOutputs` 管线与 `instance_url` 动态广场引导

### 4. 分阶段验收与交接文档 (TDD + 安全 + 实机联调)
- [Phase 0 验收文档](acceptance/phase-0.md)
- [Phase 1 验收文档](acceptance/phase-1.md)
- [Phase 2 验收文档](acceptance/phase-2.md)
- [Phase 2.5 验收文档](acceptance/phase-2.5.md)
- [Phase 3 架构设计（Wave 1 飞书 Channel）](architecture/phase-3.md)
- [Phase 3 验收文档](acceptance/phase-3.md)
- [统一浏览器端到端验收文档 (E2E-01 .. E2E-20)](acceptance/browser-e2e.md)
- [2026-12-02 进度总结与跨会话交接文档](handoff-2026-12-02.md)
- [2026-12-03 Phase 2.5 + Phase 3 Wave 1 交接文档](handoff-2026-12-03.md)
- [2026-12-04 Phase 3 Wave 2 + Phase 3.5 企业核心系统交接文档](handoff-2026-12-04.md)
