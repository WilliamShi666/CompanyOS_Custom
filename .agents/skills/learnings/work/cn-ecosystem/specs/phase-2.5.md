---
title: Phase 2.5 Spec — 6-Harness File Outputs & CN Ecosystem Catalog Live Hardening
status: Approved (2026-12-02)
owner: platform
updated: 2026-12-02
---

# Phase 2.5 Spec：全 6 Harness 文件产出展示 + 中国生态目录“真可用”硬化

## 1. 目标与验收原则

1. **全 6 Harness 文件产出一致可见（Priority 1 收口）**：
   - 无论用户选用 `pi`、`pi-minimal`、`deepseek-harness`、`claude-code`、`codex` 还是 `hermes`，只要 Agent 创建或修改了工作区文件：
     - 右侧 `Outputs` 卡片自动列出所有创建/修改文件（跳过删除和失败调用，路径归一化去重）；
     - 回合从 `running -> idle` 结束时，按既有 `use-panel-handoffs.tsx` 逻辑自动弹出右侧 `FilePreview`；
     - 对话面板助手回合正文底部自动展示一行紧凑、可点击的「Created / Updated files」文件条（复用 `ActivityFileChip` 原语，最多首屏展示 6 个 + `+N more` 展开），点击直接打开右侧 `FilePreview`；
     - 对话流工具步骤中的 `activity-file-chips`、`narration`、`step-label`、`tool-meta`、`state`、`apply-patch-tool` 全部统一通过 `toolKind` 与 `patchFilesFromCall` 适配 6 套 Harness 命名。
   - **SDK 契约红线**：遵守 `.agents/skills/sdk/SKILL.md` — 零新增/重命名/删除导出，`public-surface.snapshot.json` 与 `public-type-surface.snapshot.json` 零变更，先写失败测试（RED → GREEN → REFACTOR），跑齐 `typecheck` + `test` + `smoke:install`。
   - **Hermes ACP `write_file` 说明**：修复 `apps/kortix-sandbox-agent-server/src/harness/hermes/runtime.ts` 会触发 `kortix-agent` 重编与 ~20 分钟 Platinum 上传，本阶段先在 SDK + UI 层彻底打通 6 Harness 文件识别与展示；Hermes 守护进程修复单列合并窗口，不阻塞前端与目录硬化交付。

2. **中国生态目录零死链硬化（Phase 2.5 核心）**：
   - 基于 2026-12-02 对 `apps/api/src/connectors/cn-catalog.ts` 全量 25 张卡片的 DNS + HTTP/MCP + 官方文档实测审计，严格执行 **“宁缺毋滥、零死链、动态实例有清晰引导”**：
     - **保留并实测可用（L1 / L2）**：
       - `feishu`（官方远程 `https://mcp.feishu.cn/mcp` + 内置 `cn.mcp.kortix.com/feishu`）
       - `dingtalk`（内置 `cn.mcp.kortix.com/dingtalk`，`api.dingtalk.com/v1.0/oauth2/accessToken` 实测可达）
       - `wecom`（内置 `cn.mcp.kortix.com/wecom`，`qyapi.weixin.qq.com/cgi-bin/gettoken` 实测可达 + 出口代理提示）
       - `yuque`（内置 `cn.mcp.kortix.com/yuque`，`*.yuque.com` 校验）
       - `amap`（升级为官方推荐 Streamable HTTP `https://mcp.amap.com/mcp`，`?key=` 鉴权）
       - `gitee`（官方 Streamable HTTP `https://api.gitee.com/mcp`，Bearer PAT）
     - **修正真实端点与鉴权（Fix URL / Auth）**：
       - `tencent_docs`：URL 修正为实测可达的 **`https://docs.qq.com/openapi/mcp`**（实测 HTTP 401 `Bearer token required`），新增/主推个人 MCP Token `api_key` 模式并链接至实测 HTTP 200 的自助领票页 `https://docs.qq.com/open/auth/mcp.html`。
       - `tencent_lbs`：从 `tencentCloudPlazaEntry` 移出为 **`official_direct`**，保持实测可达的 `https://mcp.map.qq.com/sse`（实测 HTTP 400 `key is empty`），鉴权修正为 Query `?key=`（`https://lbs.qq.com/`）。
       - `flomo`：URL 修正为官方远程 MCP **`https://flomoapp.com/mcp`**（替换错误的 `/iwh/mcp`）。
       - `bailian_fetch`：URL 修正为官方 slug `https://dashscope.aliyuncs.com/api/v1/mcps/WebFetch/mcp`。
       - `bailian_wanxiang`：URL 修正为官方 slug `https://dashscope.aliyuncs.com/api/v1/mcps/TextGenerateImage/mcp`。
       - `bailian_amap` / `bailian_web_search`：保留已核对官方 slug（`amap-maps` / `WebSearch`）。
       - 新增已核对官方百炼内置服务替换失效占位：`bailian_web_parser`（`WebParser`）、`bailian_video_gen`（`VideoGenerate`）、`bailian_code_interpreter`（`CodeInterpreter`）。
     - **升级为 `instance_url` 动态实例引导模式**：
       - 新增 `cnSetup.mode: 'instance_url'`（含可选 `plazaGroup` / `sharedSecretName` / `urlPlaceholder` / `urlPatternHint` / `docsUrl`）：用户在表单中粘贴从广场控制台复制的实例 MCP URL（或 `mcpServers` JSON），同时自动复用工作区共享 Key（或自带 BYO Key），严禁提交必然 404 的静态假地址。
       - `aliyun_bailian`（阿里云百炼自定义 MCP：`https://dashscope.aliyuncs.com/api/v1/mcps/{mcpCode}/mcp`，覆盖天眼查 `tyc-mcp`、支付宝、阿里云运维等需控制台开通的广场服务）
       - `modelscope`（魔搭 ModelScope 托管 MCP：用户在 `https://www.modelscope.cn/mcp` 复制专属 `https://mcp.api-inference.modelscope.net/{instance_id}/sse`）
       - `tencent_cloud_mcp`（合并原 NXDOMAIN 的 `tencent_cos`/`tencent_cls`/`tencent_cloudbase` 为统一的 **腾讯云 MCP 广场 (Tencent Cloud MCP)** `instance_url` 引导卡，直达实测 HTTP 200 的 `https://cloud.tencent.com/developer/mcp`）
     - **移除无公开可用远程 MCP 端点的死链占位卡**：
       - 移除 `qiniu`（`mcp.qiniu.com` NXDOMAIN，仅支持本地自托管 CLI）
       - 移除 `coze`（`mcp.coze.cn/mcp` 实测 404，官方无公开 Bot/Workflow 远程 MCP，待后续按需补 `cn.mcp.kortix.com/coze` REST 适配器）
       - 移除 `wps`（`openapi.wps.cn/mcp` 无自助远程 MCP，仅限企业人工申请试用）
       - 移除重复占位 `modelscope_fetch`、`bailian_tianyancha`、`bailian_alipay`、`bailian_aliyun_ops`（由 `aliyun_bailian` 与 `modelscope` 动态实例引导统一承接，避免未开通/错误 slug 触发 404）。

## 2. 数据契约变更

1. `packages/api-contract` & `apps/api/src/connectors/mcp-apps.ts`：
   - `CnSetupConfig.mode` 扩展支持 `'instance_url'`；
   - `CnSetupConfig` 新增可选字段 `urlPlaceholder?: string`、`urlHint?: string`、`allowedHosts?: readonly string[]`、`defaultTransport?: 'http' | 'sse'`、`requiresApiKey?: boolean`。
2. `apps/api/src/connectors/catalog-install.ts`（或安装路由）：
   - 当目录项 `cnSetup.mode === 'instance_url'` 时，允许客户端在安装请求中传入经过 `https://` + `allowedHosts`（若声明）校验的 `instanceUrl` 与 `transport`，覆盖目录占位 URL 写入连接器记录；未提供合法 `instanceUrl` 时返回明确 400 错误，绝不落库不可达占位地址。
3. `apps/web` 安装弹窗（CN 引导安装表单）：
   - 支持 `instance_url` 模式：展示控制台直达链接、实例 URL 输入框（支持直接粘贴 URL 或 `mcpServers` JSON 自动提取 URL + Transport）、Transport 切换（`Streamable HTTP` / `Legacy SSE`）以及可选的广场共享 Key / BYO Key 复用控件。
   - 中国生态分区数量徽章动态读取后端实际目录条数，不再硬编码 `25`。

## 3. 安全护栏

- `instanceUrl` 强制校验：仅允许 `https://`，拒绝内网/回环/元数据 IP，且当卡片声明 `allowedHosts` 时强制后缀/精确域名白名单校验（与 `yuque` 同源标准），杜绝 SSRF。
- 零明文密钥回显、零真实测试凭据入库。
