---
title: Phase 3 Acceptance Plan — Feishu Channel (Wave 1) & DingTalk/WeCom (Wave 2)
status: Ready
owner: platform
updated: 2026-12-02
---

# Phase 3 Wave 1（飞书双向 Channel）验收标准

## 1. 自动化门禁（定向快速运行）

1. **`@kortix/shared`**：`packages/shared/src/channel-descriptors.test.ts` + `pnpm --filter @kortix/shared typecheck`
2. **`@kortix/sdk`**（遵守 `.agents/skills/sdk/SKILL.md`）：
   - `pnpm --filter @kortix/sdk typecheck`
   - `pnpm --filter @kortix/sdk test`（含 `channels.test.ts` 类型等式断言 + 快照核对）
   - `pnpm --filter @kortix/sdk run smoke:install`
3. **`kortix-api`**：
   - `apps/api/src/channels/feishu/pbbp2.test.ts`（64-bit `BigInt`、分片、畸形帧拒收）
   - `apps/api/src/channels/feishu/render.test.ts`（审批卡/提问卡/命令卡、`@_user_N` 剥离）
   - `apps/api/src/channels/feishu/gateway.test.ts`（本地 Mock WS Server：`endpoint` 发现、心跳 `ping/pong`、3 片重组、3s `biz_rt` ACK、`event_id` 去重、退避重连、优雅停机）
   - `apps/api/src/channels/feishu/feishu.integration.test.ts`（连接/断开、fail-closed 访客拦截与放行、群聊 `@Bot` 线程路由、审批卡片 Allow/Deny 回调全闭环）
   - `apps/api/src/connectors/channel-write-scope.test.ts` + `apps/api/src/connectors/mcp-apps.test.ts`（确认 `feishu.cn` Discover 卡片合并无重复）
   - `pnpm --filter kortix-api typecheck`
4. **`@kortix/ui` & `@kortix/web`**：
   - `packages/ui/src/internal/connector-logo/connector-mark-files.test.ts`（校验 `apps/web/public/connector-icons/feishu.svg` 一致）
   - `pnpm --filter @kortix/ui typecheck` & `pnpm --filter @kortix/web typecheck`（串行）

## 2. 真机端到端验收（使用本地 `~/.config/kortix-local/cn-test-creds.env` 飞书凭据）

| 编号 | 验收场景 | 通过标准 |
| :--- | :--- | :--- |
| **P3-E2E-01** | Web 管理后台连接飞书 Channel | 打开工作区 `Customize → Channels`，点开 Feishu 行填入 `FEISHU_APP_ID` / `FEISHU_APP_SECRET`（`Region: China`），保存成功显示 Bot 名称与已连接态，0 console error |
| **P3-E2E-02** | 真实飞书 WebSocket 长连接握手与心跳 | 后端向 `https://open.feishu.cn/callback/ws/endpoint` 实机请求返回 `code: 0`，建立真实 `wss://` 连接并完成真实 `pbbp2` `ping/pong` 帧交换 |
| **P3-E2E-03** | 飞书单聊/群聊 `@Bot` 与审批卡片闭环 | 在飞书客户端与机器人对话或点击测试审批卡片按钮，事件经 WS 到达本地 API，Agent 回复正常，审批决策正确落库并刷新飞书卡片状态 |
