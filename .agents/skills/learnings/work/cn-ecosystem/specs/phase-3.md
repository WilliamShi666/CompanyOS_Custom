---
title: Phase 3 Spec — China Domestic IM Bidirectional Channels (Feishu / DingTalk / WeCom)
status: Approved Wave 1 Ready (2026-12-02)
owner: platform
updated: 2026-12-02
---

# Phase 3 Spec：中国主流 IM 双向 Channels（Wave 1 飞书 + Wave 2 钉钉 / 企业微信）

## 1. 阶段拆分与原则（ADR-10）

- **Wave 1（立即实施 + 真机闭环）**：通用 CN Channel 注册骨架 + **飞书 Channel (`feishu`)**（WebSocket 长连接 + 单聊/群聊 `@Bot` + 线程回复 + Interactive Card Allow/Deny 审批按钮 + Web 管理后台配置行），使用本地 `FEISHU_APP_ID` / `FEISHU_APP_SECRET` 完成实机端到端验证。
- **Wave 2（紧接推进）**：**钉钉 Channel (`dingtalk`)**（Stream 长连接 + AI 互动卡片/审批）与 **企业微信 Channel (`wecom`)**（HTTP `GET`/`POST` + SHA1 验签 + AES-256-CBC 加解密 + 固定出口代理 `KORTIX_WECOM_EGRESS_PROXY_URL`）。
- **零新增重型外部 SDK 依赖**：不引入 `@larksuiteoapi/node-sdk`，复用 Bun 原生 `WebSocket` / `fetch` + 零依赖 `pbbp2` 二进制帧编解码器（~120 行）+ `apps/api/src/channels/core/*` 既有会话/线程/审批/访问控制底座。

---

## 2. Wave 1：飞书双向 Channel 详细契约

### 2.1 平台注册与目录合并
- `packages/shared/src/channel-descriptors.ts`：`CHANNEL_PLATFORM_IDS` 新增 `'feishu'`：
  - `label: 'Feishu'`、`envelope: 'Feishu'`
  - `catalog.domain: 'feishu.cn'`（自动与 `cn-catalog.ts` 的 `feishu` 卡片合并到同一 Discover 条目，零重复）
  - `messageChars: 4000`、`buttons: { max: 6, dataBytes: 256 }`
  - `access.userId: /^ou_[A-Za-z0-9]{8,64}$/`（自动纳入 `CHANNEL_ACCESS_PLATFORMS`）
- `packages/manifest-schema` 自动推导 `kortix_feishu` 保留 slug，无需手工修改。
- `packages/sdk`：遵守 `.agents/skills/sdk/SKILL.md`，在 `DiscoverKortixApp['app']`、`ChannelAccessPlatform` 及 `channels.ts` / facade 增量添加 `feishu`（TDD + 全部发布门禁）。

### 2.2 BYO 企业自建应用连接与路由
- API 路由（`apps/api/src/projects/routes/channel-feishu.ts`，镜像 Telegram 路由）：
  - `GET /v1/projects/:workspaceId/channels/feishu/installation`
  - `POST /v1/projects/:workspaceId/channels/feishu/connect`（入参：`app_id`、`app_secret`、`region?: 'cn' | 'intl'`、`allowed_user_ids?: string[]`；校验 `tenant_access_token` 与 `GET /bot/v3/info`，加密持久化至 `chat_installs` + `install-secrets.ts`，自动物化 `kortix_feishu` 连接器）
  - `PUT /v1/projects/:workspaceId/channels/feishu/allowed-users`
  - `DELETE /v1/projects/:workspaceId/channels/feishu`（停用 WS 连接并清理 install/bindings/threads/secrets）
  - 复用 `registerChannelAccessRoutes(feishuAccessPort)` 提供访问请求审批、用户列表等路由。
- 安全约束：每个 `app_id` 唯一绑定一个项目（防跨项目串线）；`app_secret` 仅加密入库，绝不在 API 响应、日志或沙盒中明文回显。

### 2.3 WebSocket 长连接协议（`pbbp2` + `/callback/ws/endpoint`）
- **端点发现**：`POST https://open.feishu.cn/callback/ws/endpoint`（`intl` 为 `open.larksuite.com`），携带 `{ AppID, AppSecret }`，校验返回的 `wss://` 域名属于 `*.feishu.cn` / `*.larksuite.com`（防 SSRF）。
- **帧编解码**：零依赖 `apps/api/src/channels/feishu/pbbp2.ts` 实现 `pbbp2.Frame`（`SeqID`/`LogID` 用 `BigInt`）与 `pbbp2.Header`，支持多片 `sum > 1` 分片重组（30s TTL）。
- **心跳保活与重连**：按服务端 `ClientConfig.PingInterval`（夹紧 10s–120s）发送 `method=0, type=ping` 控制帧，处理 `pong` 动态配置更新；断线指数退避重连，认证致命错误停止重连；Leader Worker（`worker/jobs/feishu-gateway.ts`）管理多项目 `Map<appId, FeishuWsClient>` 生命周期并支持连接/断开实时调和。
- **3 秒内必回 ACK**：对 `method=1` 数据帧（`type=event` / `type=card`）按 `event_id` 幂等去重后立即回写带 `biz_rt` 的 ACK 帧。

### 2.4 双向对话与交互式审批卡片
- **入站消息 (`im.message.receive_v1`)**：
  - Fail-closed 访客门禁：`gateSender` 校验发送者 `open_id`；未授权单聊自动触发配对提示并记录访问请求。
  - 单聊（`p2p`）直接路由，群聊（`group`）需 `@Bot`（自动剥离 `@_user_N`）或属于已绑定线程（`root_id`）。
  - 路由至 `channels/core/conversation.ts`（`routeChannelMessage`），支持既有全部斜杠命令（`/help`、`/status`、`/new`、`/stop`、`/model`、`/agent`）与问题卡片（`kq:`）。
  - `channel-write-scope.ts` 限制飞书来源会话只能向当前会话绑定的 `chat_id` / 线程写消息。
- **审批卡片 (`approval-card-relay.ts` + `card.action.trigger`)**：
  - 高风险连接器调用需要审批时，向对应飞书会话发送 Interactive Card（含动作摘要、风险级别、Allow / Deny 按钮及 Web 审批兜底链接），在 `connector_calls.result_summary.chat_card` 记录 `{ platform: 'feishu', chat_id, message_id }`。
  - 点击卡片按钮触发 `card.action.trigger`：先 fail-closed 校验 `operator.open_id` 属于 `install.allowedUserIds` 且调用属于当前绑定会话；通过后调用 `decideConnectorApproval(..., { auditSource: 'feishu_card', resume: 'queue' })`，并在 WS ACK 与 `PATCH /open-apis/im/v1/messages/{message_id}` 中实时更新卡片为已批准/已拒绝/执行结果状态。

---

## 3. Wave 2 契约预留（钉钉 Stream + 企业微信 HTTP AES-CBC）

- **钉钉 (`dingtalk`)**：复用本波建立的 CN Channel 模式，采用钉钉 Stream 长连接（`POST /v1.0/gateway/connections/open` → JSON WebSocket frames）+ AI 互动卡片审批；`CHANNEL_PLATFORM_IDS` 追加 `'dingtalk'`。
- **企业微信 (`wecom`)**：`GET`/`POST /v1/channels/wecom/webhook/:channelId` 实现 SHA1 验签与 `EncodingAESKey`（AES-256-CBC, PKCS#7, 32-byte block）XML 加解密，出站复用 `KORTIX_WECOM_EGRESS_PROXY_URL` 固定出口代理；`CHANNEL_PLATFORM_IDS` 追加 `'wecom'`。
