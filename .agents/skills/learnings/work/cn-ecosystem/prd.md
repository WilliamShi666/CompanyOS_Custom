# 产品需求文档 (PRD)：中国本土生态连接器 (CN Ecosystem Connectors)

**版本**：v1.0（需求与架构定稿版）  
**状态**：Planned（Phase 0–Phase 2 实施规划 + Phase 3 Channel 边界锁定）  
**目标工作区**：`/mnt/d/suna-cn-ecosystem`（分支 `cn-ecosystem`）  
**更新日期**：2026-12-01  

---

## 1. 问题陈述与产品目标

### 1.1 背景与核心痛点
1. **国内生态覆盖为零**：CompanyOS 现有连接器目录聚合了 Composio、Pipedream、`integrations.sh` 与 36 个精选远程 MCP，已覆盖数千款海外 SaaS，但**中国本土高频企业与开发者应用覆盖数为 0**（除国际版 Lark 外，飞书国内版、钉钉、企业微信、阿里云百炼、魔搭 ModelScope、高德地图、语雀、腾讯云、腾讯文档、Gitee、WPS 等全面缺失）。
2. **协议与鉴权水土不服**：
   - 阿里云百炼、魔搭 ModelScope、腾讯位置服务、百度千帆大量采用 **MCP 旧版 SSE（2024-11-05）** 端点，但当前执行层仅实现 Streamable HTTP，无法连通。
   - 飞书（`tenant_access_token`）、钉钉（`accessToken`）、企业微信（`gettoken`）及大量国内开放平台的机器间换票与 OAuth2 均采用非 RFC 6749 格式（JSON Body、驼峰字段、GET Query 换票、无 PKCE），当前无法自动续期，导致令牌每 2 小时过期失效。
3. **中文发现与非 ASCII 缺陷**：Discover 页面无“中国生态”分区、无中文别名检索，且遇到纯中文应用名或中文 MCP 工具名时会触发 `catalogSlug` 安装崩溃、`appNameKey` 域碰撞或 `seg()` 工具名丢失。
4. **个人/团队/企业平滑演进诉求**：团队在初期往往只有个人测试账号 Key（例如个人阿里云百炼 API Key）或企业自建应用（BYO `AppID/AppSecret`），需要能**先共享给团队用起来、同时允许成员自带 Key 互不干扰，并在未来获得企业账号或 ISV 商店审核后零改动平滑升级**。

### 1.2 产品目标与核心指标 (SLO)

| 指标维度 | 目标值 (SLO) |
| :--- | :--- |
| **Day 1（Phase 0）可接入国内生态规模** | 支持直连高德/Gitee/钉钉 MCP 广场，并兼容阿里云百炼全量 HTTP/SSE 与魔搭 ModelScope **~1,500+ 托管 MCP** 一键粘贴导入 |
| **Phase 1 精选开箱即用目录** | Discover `中国生态` 分区上架 **~25 款**高频国内应用卡片（覆盖阿里/腾讯/字节/效率/开发），支持中英文双语搜索命中率 100% |
| **令牌自动续期稳定性** | 飞书/钉钉/企微 `token_exchange` 与 OAuth2 方言在并发 20 请求触发刷新时，单次换票（`pg_advisory_xact_lock` 防刷新风暴）、0 重复换票、提前 60s 无感续期 |
| **MCP Legacy SSE 协议开销与可靠性** | 本地 Fake SSE Server 握手与单次工具调用附加开销 P95 ≤ 100 ms；跨源 `event: endpoint` SSRF 拦截率 **100%** |
| **安全与凭据隔离** | 任何国内 API Key、AppSecret、TAT/UAT、企业微信 Secret **0 泄露至 Sandbox 环境变量、前端 API 响应或标准日志** |
| **中文/非 ASCII 稳定性** | 纯中文连接器名称安装、目录合并去重、中文工具名归一化 **0 崩溃、0 空键碰撞** |
| **实机闭环验真** | 使用真实测试凭据在本地栈完成至少 1 条飞书真应用自动换票 + 远程/进程内 MCP 端到端 Agent 工具调用闭环 |

---

## 2. 分层生态覆盖矩阵

| 阶段 | 覆盖形态 | 代表应用与服务 | 用户接入方式 |
| :--- | :--- | :--- | :--- |
| **Phase 0** | 通用协议底座（MCP SSE + 非 ASCII 修复 + JSON 一键导入） | 高德地图 MCP、Gitee MCP、阿里云百炼全量 SSE/HTTP MCP、魔搭 ModelScope ~1,500+ MCP、钉钉 MCP 广场 | 直接填写 URL + Key，或从百炼/魔搭/钉钉广场复制 `mcpServers` JSON 一键粘贴 |
| **Phase 1** | 精选中文目录（~25 张卡片）+ 声明式动态换票 + 单 Key 双模式复用 | **字节**：飞书官方远程 MCP（cn/intl 双端点 + TAT/UAT 自动续期）、扣子 Coze 工作流模板<br>**阿里**：阿里云百炼高频商用组（高德、天眼查、支付宝、联网搜索、阿里云运维等，1 Key 复用）、钉钉开放平台 / MCP 广场、语雀<br>**腾讯**：腾讯云位置服务 / 腾讯云 MCP 广场精选、腾讯文档（OAuth2 方言模板）、企业微信基础模板（`gettoken` 自动续期）<br>**效率/开发**：Gitee、Flomo、金山 WPS（OpenAPI/OAuth2 模板） | 在 Discover `中国生态` 分区点击安装；广场类支持选用工作区共享默认 Key 或自带个人 BYO Key；开放平台类填 `AppID + AppSecret` 永久自动续期 |
| **Phase 2** | 进程内一等公民深度适配（`https://cn.mcp.kortix.com/<service>`）+ 轮询触发器 | **Top 4 高频办公套件**：<br>1. 飞书深度套件（多维表格 Bitable、IM 消息、日历、审批、云盘/文档补齐）<br>2. 企业微信套件（通讯录、应用/群消息、日程、微盘、审批）<br>3. 钉钉深度套件（文档、待办、日程、审批、群消息）<br>4. 语雀套件（知识库、文档读写与检索） | 复用 BYO 自建应用凭据，并预留 `kortix_client` 平台级 ISV 一键 OAuth 槽位；自动接入 Allow/Ask/Block 策略与 `mcp-events` 轮询触发器 |
| **Phase 3** | 国内 IM 双向 Channels（独立边界规划） | 飞书（WebSocket）、钉钉（Stream）、企业微信（HTTP AES-CBC） | 在群聊中 `@Agent` 对话与点击审批卡片（见 `specs/phase-3.md`） |

---

## 3. 核心用户故事 (User Stories)

### A. 发现、搜索与目录浏览（Phase 0 & Phase 1）
1. 作为中文使用者，即使当前界面是英文模式，我希望在 Connectors Discover 页面看到专属的 **`中国生态 (China Ecosystem)`** 分区，并且每个国内应用卡片默认显示 **`中文名 (English Name)`**（如 `飞书 (Feishu)`、`高德地图 (Amap)`），让我一眼找到熟悉的工具。
2. 作为用户，我希望在搜索框输入中文（`飞书`、`企微`、`高德`、`百炼`、`魔搭`、`语雀`）或英文/拼音简称（`feishu`、`lark`、`wecom`、`amap`、`dingtalk`、`bailian`）都能精准搜出对应应用。
3. 作为开发者，当我从阿里云百炼、魔搭 ModelScope 或钉钉 MCP 广场复制一段标准的 `mcpServers` JSON 配置粘贴进“Add MCP Server”弹窗时，系统应自动解析出服务器名称、URL、传输模式（`http`/`sse`）与请求头/鉴权位置，让我 5 秒完成接入。
4. 作为接入中文 MCP Server 的用户，即使上游 MCP 返回的工具名或描述包含中文，系统也能稳定同步、展示和调用，不发生安装报错或工具名消失。

### B. 凭据管理、广场单 Key 双模式与自动续期（Phase 1）
5. 作为团队管理员，我希望把自己的阿里云百炼个人 API Key 配置为**工作区共享默认 Key**，团队成员在安装高德、天眼查、联网搜索等百炼广场 MCP 服务时自动复用这把 Key，无需每人单独申请；未来当我获得企业账号 Key 后，只需在一处更新即可让全团队无缝切换。
6. 作为团队成员，当我不想共用团队默认 Key 或想使用自己的配额时，我希望在连接百炼/魔搭 MCP 时可以选择**自带个人 API Key（BYO Key）**，仅对我自己的调用生效，不影响他人。
7. 作为企业管理员，当我接入飞书（支持切换中国版 `open.feishu.cn` 与国际版 `open.larksuite.com`）、钉钉或企业微信自建应用时，我只需填入一次 `AppID` 与 `AppSecret`（或 `CorpID` 与 `Secret`），系统在后台自动换取并在过期前无感刷新访问令牌，彻底告别每 2 小时手动重填。
8. 作为使用飞书/钉钉/腾讯文档用户态授权的成员，我希望通过标准 OAuth 按钮完成个人身份授权，且系统能自动适配国内平台的 JSON 令牌接口、驼峰字段和可选 PKCE 规则。

### C. Top 4 办公套件深度使用与事件触发（Phase 2）
9. 作为飞书重度用户，我希望 Agent 不仅能读写飞书文档，还能直接操作多维表格（查表/读记录/新增/更新）、发送群/单聊消息、查询日程与云盘文件，并能在多维表格新增记录或收到新消息时通过轮询事件自动触发工作流。
10. 作为企业微信或钉钉用户，我希望 Agent 能读取通讯录/待办/日程/文档、发送工作通知，且删除文档、群发全员消息等高风险操作自动触发 CompanyOS 的人工审批门禁。
11. 作为知识库用户，我希望 Agent 能直接检索、阅读、创建和更新语雀知识库文档，且只读操作默认放行、写操作可按策略受控。
12. 作为处于动态出口 IP 环境的企业微信管理员，我希望在配置企业微信连接器时可填写可选的固定出口代理地址，以满足企微后台可信 IP 白名单要求。

### D. 安全、治理与合规（全阶段）
13. 作为企业安全负责人，我希望每个国内连接器卡片与详情页都清晰标注数据流向标签：**`官方直连` / `第三方广场托管` / `Kortix 内置适配`**；当企业安全策略不允许数据经由第三方云广场（如百炼/魔搭）中转时，管理员可一键关闭 `allow_managed_plaza` 策略阻止新增或调用托管广场连接器。
14. 作为安全审计员，我确认所有 API Key、AppSecret、动态换取的短效 Token 均仅保存在服务端加密存储中，**绝不进入 Sandbox 环境或前端明文返回**；远程 SSE MCP 服务端下发的回调端点若指向非同源或内网地址会被 100% 阻断。

---

## 4. UI / UX 核心交互规范

严格遵循 [kortix-design-system](file:///mnt/d/suna-cn-ecosystem/.agents/skills/kortix-design-system/SKILL.md)（细线边框、清晰信息层级、无装饰性冗余、不破坏既有海外目录体验）：

1. **Discover `中国生态` 分区与双语命名**：
   - 在分类列表与分区浏览中提供 `中国生态 (China Ecosystem)`（英文模式）分区入口。
   - **展示名渲染规则**：
     - 英文模式（当前默认）：中国生态应用展示 `中文名 (English Name)`，例如 `飞书 (Feishu)`、`企业微信 (WeCom)`、`阿里云百炼 (Aliyun Bailian)`。
     - 中文模式（未来启用 `zh` 时）：通过统一展示名辅助函数自动切换为纯 `中文名`，无需改动目录数据。
   - 本次不新增其他语种翻译。
2. **来源信任徽标 (`Source Trust Badge`)**：
   - 在中国生态卡片与安装抽屉中以克制的细线元信息徽标标示：`Official Direct`、`Managed Plaza` 或 `Built-in Adapter`（中文模式对应 `官方直连`、`第三方广场托管`、`内置适配`）。
3. **Add MCP Server JSON 粘贴导入**：
   - 在现有 Add MCP 弹窗顶部提供轻量“Paste `mcpServers` JSON”入口：粘贴百炼/魔搭/钉钉广场的 JSON 后自动填充 Name、URL、Transport（`http`/`sse`）、Headers 与 Auth 类型，用户确认后直接保存。
4. **凭据模式切换（广场共享 vs 成员自带）**：
   - 在百炼/魔搭等广场类连接器配置弹窗中，清晰提供两个单选选项：
     - **Use Workspace Shared Key（使用工作区共享默认 Key）**——显示当前工作区共享 Key 状态（已配置/未配置，管理员可直接填入或一键替换）。
     - **Use My Own API Key（使用我的个人 BYO Key）**——成员单独填入，仅本人生效。
5. **换票凭据表单（BYO 自建应用）**：
   - 安装飞书/钉钉/企业微信等需要 `token_exchange` 的卡片时，直接渲染面向人的友好字段（如飞书的 `App ID`、`App Secret`、`Region (China / Global)`；企微的 `Corp ID`、`Agent ID`、`Secret`、`Optional Egress Proxy`），后台自动拼装声明式 `token_exchange` 配置，**不让用户手写 JSON 模板**。

---

## 5. 范围边界与分阶段交付

- **纳入本次实施（Phase 0 → Phase 2）**：
  - Phase 0：MCP Legacy SSE 传输 + SSRF 同源护栏 + 4 处非 ASCII 修复 + `aliases` 搜索 + `中国生态` 分区与双语命名 + `mcpServers` JSON 导入。
  - Phase 1：声明式 `token_exchange` + OAuth2 方言 + 广场单 Key 双模式（共享默认 + 成员 BYO）+ 来源信任标识与工作区开关 + 首批 ~25 张精选国内目录卡片。
  - Phase 2：`cn.mcp.kortix.com` 进程内宿主 + Top 4 办公套件（飞书、企微、钉钉、语雀）+ `kortix_client` ISV 槽位 + `mcp-events` 轮询验证 + 企微可选出口代理。
- **仅规划契约、不纳入首期编码（Phase 3）**：飞书/钉钉/企微双向群聊 Channels（`specs/phase-3.md`）。
- **明确 Out of Scope**：国产无代码 iPaaS 底座桥接、独立外部 MCP 网关集群、非中文多语种扩展、长尾 ERP/内容平台逐一硬编码、将真实凭据写入受版本控制的文件。
