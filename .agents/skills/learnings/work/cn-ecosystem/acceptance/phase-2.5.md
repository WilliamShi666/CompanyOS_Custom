---
title: Phase 2.5 Acceptance Plan — 6-Harness File Outputs & CN Catalog Hardening
status: Ready
owner: platform
updated: 2026-12-02
---

# Phase 2.5 验收标准

## 1. 自动化门禁（定向快速运行，遵守 `AGENTS.md` 与 `sdk/SKILL.md`）

1. **`@kortix/sdk` 全部发布门禁（必须先红后绿）**：
   - `pnpm --filter @kortix/sdk typecheck`
   - `pnpm --filter @kortix/sdk test`（验证总数 >= 改动前基线，含 `public-surface.snapshot` 与 `index.isomorphic.test.ts`）
   - `pnpm --filter @kortix/sdk run smoke:install`
2. **`@kortix/ui` 定向测试 + typecheck**：
   - `packages/ui/src/session/tool/shared/patch-files.test.ts`
   - `packages/ui/src/session/panel/shared/derive-panels.test.ts`
   - `packages/ui/src/session/turn/activity-file-chips.test.tsx`
   - `packages/ui/src/session/turn/turn-file-outputs.test.tsx`
   - `pnpm --filter @kortix/ui typecheck`
3. **`kortix-api` 定向测试 + typecheck**：
   - `apps/api/src/connectors/cn-catalog.test.ts`（断言零 NXDOMAIN/错误占位 URL、`instance_url` 白名单校验、全部 16 张卡元数据与双语搜索）
   - `apps/api/src/connectors/catalog-install*.test.ts`（`instance_url` 合法放行 + 越权域名/内网 IP 拒绝）
   - `pnpm --filter kortix-api typecheck`
4. **`apps/web` 定向测试 + typecheck**：
   - 中国生态安装弹窗 `instance_url` 表单渲染与校验单测
   - `pnpm --filter @kortix/web typecheck`（串行执行，禁止多 `tsgo` 并发）

## 2. 浏览器端到端验收（`agent-browser` 人类视角）

| 编号 | 验收场景 | 通过标准 |
| :--- | :--- | :--- |
| **P25-E2E-01** | 2 GB 默认内存沙箱并发与 `429 pool_exceeded` 校验 | 本地 API 加载 `KORTIX_SANDBOX_DEFAULT_MEMORY_GB=2`，新建会话成功启动且 Platinum 沙箱按 2 GB 规格创建 |
| **P25-E2E-02** | 外部 Harness（`claude-code` / `codex` / `hermes`）写文件自动展示 | 对话回合底部展示可点击文件条；右侧 `Outputs` 列出该文件；回合结束自动弹出 `FilePreview`；点击文件条可打开预览；0 console error |
| **P25-E2E-03** | 中国生态分区零死链与 `instance_url` 引导 | `/admin/connectors` 顶部 `中国生态 (China Ecosystem)` 展示硬化后的 16 张真可用卡片；点开 `魔搭 ModelScope` / `腾讯云 MCP 广场` / `阿里云百炼` 显示实例 URL 输入引导与控制台外链；提交非法域名被清晰拦截 |
| **P25-E2E-04** | 实测可用官方直连卡（腾讯文档 / 腾讯位置服务 / 高德 / Gitee） | 卡片展示正确端点与鉴权提示；已获取真凭据的平台完成实机工具同步并列示工具 |
