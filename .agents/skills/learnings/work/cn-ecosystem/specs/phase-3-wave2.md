---
title: Phase 3 Wave 2 Spec — DingTalk Stream Channel & WeCom HTTP AES-CBC Channel
status: Approved (2026-12-04)
owner: platform
updated: 2026-12-04
---

# Phase 3 Wave 2 Spec：钉钉 Stream 长连接 Channel + 企业微信 HTTP AES-CBC Channel

## 1. 目标与架构一致性

沿用 Phase 3 Wave 1（飞书 Channel `fd35af9e35` + `9840fe287d`）已验证的零重型外部 SDK 架构、安全边界与全栈契约，补齐中国企业三大 IM 双向入口的最后两块拼图：

1. **钉钉双向 Channel (`dingtalk`)**：
   - **连接协议**：零依赖 JSON WebSocket Stream 长连接（`POST https://api.dingtalk.com/v1.0/gateway/connections/open` → `wss://wss-open-connection.dingtalk.com/...?ticket=...`，免公网回调域名）。
   - **帧处理**：处理 `SYSTEM` (`ping` → 立即回复 `200` `pong` 含原 `opaque`) 与 `CALLBACK` (`/v1.0/im/bot/messages/get` 单聊/群聊 `@Bot` 消息、`/v1.0/card/instances/callback` 互动卡片按钮回调)，按 `messageId` 幂等去重并回写 `{ code: 200, headers: { contentType: 'application/json', messageId }, message: 'OK', data: '{}' }` ACK。
   - **审批与回复**：单聊/群聊消息经 `sessionWebhook` 或开放平台机器人回复接口投递；高风险连接器审批投递钉钉互动卡片（Allow / Deny + Web 审批兜底链接），严格 fail-closed 校验 `senderStaffId` 属于 `allowedUserIds` 且归属当前绑定会话。
   - **实机验证**：使用本地 `~/.config/kortix-local/cn-test-creds.env` 的 `DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET` 完成真实 Stream 长连接握手与 `ping`/`pong` 保活验证。

2. **企业微信双向 Channel (`wecom`)**：
   - **连接协议**：HTTP 回调路由（企业微信不支持原生 WS 长连接）：
     - `GET /v1/channels/wecom/webhook/:projectId`：校验 SHA1 签名 `sha1(sort(token, timestamp, nonce, echostr))`，用 43 位 `EncodingAESKey`（Base64 解码 32 字节 AES-256-CBC Key，`IV = key[0..15]`，PKCS#7 32 字节块填充）解密 `echostr`，校验尾部 `corpid` 一致后返回明文 `echostr`。
     - `POST /v1/channels/wecom/webhook/:projectId`：校验 SHA1 签名、解析 `<xml><Encrypt>`、AES-256-CBC 解密明文 XML（校验尾部 `corpid`），解析 `text` / `event`（含 `template_card_event` 审批按钮回调），5 秒内返回 `success` 并异步入队事件箱。
   - **出站代理与令牌**：复用按 `(corpid, agentId)` 缓存的 `cgi-bin/gettoken`（提前 60s 续期）与可选固定出口代理 `KORTIX_WECOM_EGRESS_PROXY_URL`；发送应用消息与 `template_card`（`button_interaction` 审批卡片 + `update_template_card` 审批结果刷新）。
   - **实机验证**：使用本地 `WECOM_CORP_ID` / `WECOM_CORP_SECRET` / `WECOM_AGENT_ID` 完成实机 `gettoken` + Connect 路由验证，并用真实 AES-256-CBC 加密报文完成本地全链路回调/审批集成验收。

## 2. 全栈注册与安全红线（同飞书 `9840fe287d` 零阻塞标准）

- `@kortix/shared`：`CHANNEL_PLATFORM_IDS` 追加 `'dingtalk'`, `'wecom'`；`catalog.domain` 分别匹配 `dingtalk.com` 与 `work.weixin.qq.com` 自动合并 Discover 卡片；`audit-route-labels.ts` 补齐两家全部管理路由。
- `@kortix/sdk`（严格遵守 `sdk/SKILL.md`）：纯增量添加 `DingTalkInstallation` / `WeComInstallation` 与 `get/connect/setAllowedUsers/disconnect` 函数及 `project(id).channels.{dingtalk,wecom}` 门面，零破坏导出，`version` 不变，过全部发布门禁。
- `@kortix/ui` + `apps/web`：新增品牌图标 `dingtalk.tsx`/`wecom.tsx` 与 `apps/web/public/connector-icons/{dingtalk,wecom}.svg`、`DingTalkChannelRow`（AppKey + AppSecret + Stream 说明）与 `WeComChannelRow`（CorpID + AgentId + Secret + Token + EncodingAESKey + Webhook URL 一键复制 + 固定出口 IP 提示）、全部穷举侧栏/筛选/发送卡与中英文 i18n。
- **安全红线**：
  - 事务级 `pg_advisory_xact_lock` 防 `appKey` / `(corpid, agentId)` 跨项目竞态冲突（409）；
  - `/installation` 仅返回 `access_request_count`，绝不泄露访客 PII，绝不回显 `app_secret` / `corpsecret` / `callback_token` / `encoding_aes_key`；
  - `isTrustedDingTalkStreamUrl` 严格校验 `wss:` + `*.dingtalk.com`；
  - `channel-write-scope.ts` 严格约束 `kortix_dingtalk` / `kortix_wecom` 仅能向当前绑定会话/群/用户写消息；
  - 审批卡片回调 fail-closed 校验操作者白名单 + `split_part` 精确线程绑定（禁用未转义 `LIKE`）。
