---
title: Phase 2.5 Architecture — 6-Harness File Outputs & CN Catalog Hardening
status: Approved (2026-12-02)
owner: platform
updated: 2026-12-02
---

# Phase 2.5 架构设计

## 1. 全 6 Harness 文件产出统一管线

```mermaid
flowchart LR
  subgraph Harnesses["6 Harnesses (Transcript ToolCallBlock)"]
    H1["pi / pi-minimal\nwrite / edit (path)"]
    H2["deepseek-harness\nwrite / write_file (path/file_path)"]
    H3["claude-code\nWrite / Edit / MultiEdit / NotebookEdit (file_path/notebook_path)"]
    H4["codex\napply_patch (input.changes / *** Begin Patch)"]
    H5["hermes\nwrite_file / patch (path)"]
  end

  subgraph SDK["@kortix/sdk (Zero Export Changes)"]
    TK["toolKind(name)\nread/write/edit/apply_patch"]
    IP["inputPath(input)\nfilePath/file_path/path/notebook_path"]
    TM["tool-meta / narration / step-label / state / view-model / classify"]
  end

  subgraph UI["@kortix/ui"]
    PF["patchFilesFromCall(call)\nmetadata.files -> input.changes -> result JSON -> patchText -> inputPath"]
    DO["deriveOutputs(calls)"]
    OP["Right Panel Outputs +\nrunning->idle FilePreview auto-open"]
    AFC["ActivityFileChips\n(in-turn tool burst)"]
    TFO["TurnFileOutputs\n(inline turn-end file bar in TurnFooter)"]
  end

  H1 & H2 & H3 & H4 & H5 --> TK & IP
  TK & IP --> TM
  TK & IP --> PF --> DO
  DO --> OP
  DO --> TFO
  TK & IP --> AFC
```

### 关键架构不变量
1. **单一真相源**：右侧 `Outputs`、回合底部 `TurnFileOutputs`、工具折叠区 `ActivityFileChips` 全部消费同一个 `toolKind` + `inputPath` + `patchFilesFromCall` + `deriveOutputs`，禁止在组件内维护第二套工具名硬编码表。
2. **Memo 安全**：`TurnFileOutputs` 挂载在 `packages/ui/src/session/thread/transcript.tsx` 的 `TurnFooter` 中（`!working` 时渲染，位于 `TurnOutcomes` 之前），仅通过 `useFilePreviewStore((s) => s.openPreview)` 触发预览，**不订阅 `SessionPanelContext`**，防止破坏 `SessionTurn` 的 `React.memo`。
3. **公共 API 零破坏**：`@kortix/sdk` 不修改 `exports`、`publishConfig.exports` 或任何导出符号名；严格执行 RED → GREEN → `typecheck` + `test` + `smoke:install`。

---

## 2. Phase 2.5 目录硬化与 `instance_url` 引导架构

```mermaid
flowchart TD
  Card["CN Catalog Card (cn-catalog.ts)"]
  Card -->|"mode: token_exchange / api_key / plaza_key"| Fixed["Verified Official / Built-in URL\n(Feishu, DingTalk, WeCom, Yuque, Amap,\nGitee, Tencent Docs, Tencent LBS, Flomo,\nBailian Verified Slugs)"]
  Card -->|"mode: instance_url"| Guided["Dynamic Instance Guided Modal\n(Aliyun Bailian Custom, ModelScope Plaza,\nTencent Cloud MCP Plaza)"]
  Guided --> Paste["Paste Instance URL or mcpServers JSON"]
  Paste --> Validate["Server-side validateInstanceUrl()\nHTTPS-only + allowedHosts + SSRF guard"]
  Validate --> Install["Create MCP Connector with instanceUrl +\nShared Plaza Key or BYO Key"]
```

### 精确目录清点（共 16 张 100% 真可用精选卡片）
| 分类 | `slug` | 接入模式 | 端点 / 引导说明 |
| :--- | :--- | :--- | :--- |
| 内置深度套件（4） | `feishu`、`dingtalk`、`wecom`、`yuque` | `token_exchange` / `api_key` | `cn.mcp.kortix.com/{feishu,dingtalk,wecom,yuque}`（飞书同时保留 `mcp.feishu.cn/mcp`） |
| 官方直连远程 MCP（5） | `amap`、`gitee`、`tencent_docs`、`tencent_lbs`、`flomo` | `api_key`（`?key=` 或 Bearer） | `mcp.amap.com/mcp`、`api.gitee.com/mcp`、`docs.qq.com/openapi/mcp`、`mcp.map.qq.com/sse`、`flomoapp.com/mcp` |
| 百炼精选固定 MCP（4） | `bailian_web_search`、`bailian_web_fetch`、`bailian_amap`、`bailian_wanxiang` | `plaza_key`（单 Key 共享/BYO） | `dashscope.aliyuncs.com/api/v1/mcps/{WebSearch,WebFetch,amap-maps,TextGenerateImage}/mcp` |
| 动态实例广场引导（3） | `aliyun_bailian`、`modelscope`、`tencent_cloud_mcp` | `instance_url`（+ 可选广场共享 Key） | 百炼自定义 `mcpCode`（天眼查/支付宝/阿里云运维等）、魔搭专属 `{id}/sse`、腾讯云 MCP 广场 Hosted URL |

*(注：旧 slug `bailian_fetch` 通过 `aliases` 兼容搜索，并确保无遗留硬编码断言冲突。)*
