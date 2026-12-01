# Phase 3 Spec（边界规划）：中国主流 IM 双向 Channels（飞书 / 钉钉 / 企业微信）

> **阶段定位**：本文件定义 Phase 3（国内 IM 双向聊天与审批渠道）的架构边界与接口契约，**不纳入 Phase 0–2 编码范围**。待 Phase 2 验收完成后，由产品负责人确认是否顺延立项实施。

---

## 1. 与 Phase 0–2 Connector 的职责边界

| 维度 | Phase 0–2：CN Connectors (`apps/api/src/connectors/`) | Phase 3：CN Channels (`apps/api/src/channels/`) |
| :--- | :--- | :--- |
| **交互方向** | Agent 主动调用外部应用 API（拉取/写入数据、轮询事件） | 人在 IM 群聊/单聊中 `@Agent` 对话，Agent 实时回复并投递交互式审批卡片 |
| **代码落点** | `apps/api/src/connectors/` | `apps/api/src/channels/` + `packages/shared/src/channel-descriptors.ts` |
| **共享底座** | 复用企业自建应用 `AppID`/`AppSecret` 与 `token_exchange` 凭据机制 | 复用同一套企业应用凭据与 CompanyOS 会话路由/审批状态机 |

---

## 2. 三大平台接入协议选型与边界契约

### 2.1 飞书 Channel (`feishu`)
- **事件接收（首选）**：采用飞书开放平台 **WebSocket 长连接模式**（免公网回调域名、免 AES 回调解密配置，极适合私有化自部署与本地开发）；可选保留 HTTP Webhook + `url_verification` challenge + AES-256-CBC 解密模式用于 Serverless 多副本部署。
- **交互能力**：支持私聊/群聊 `@Bot` 触发会话、线程回复（`reply_in_thread`）、流式或分段卡片更新、以及基于飞书 Interactive Card 回调的 CompanyOS **Allow / Deny 人工审批按钮**。

### 2.2 钉钉 Channel (`dingtalk`)
- **事件接收（首选）**：采用钉钉 **Stream 长连接模式**（同飞书 WebSocket 优势，免公网暴露）。
- **交互能力**：支持群聊/单聊 `@Bot`、钉钉 AI 互动卡片流式更新与审批回传。

### 2.3 企业微信 Channel (`wecom`)
- **事件接收**：企业微信不支持原生 WebSocket 长连接，必须通过 HTTP 回调接入：
  - `GET /v1/channels/wecom/webhook/:channelId?msg_signature=...&timestamp=...&nonce=...&echostr=...`：校验 SHA1 签名并使用 `EncodingAESKey`（AES-256-CBC, PKCS#7, 32-byte block）解密返回明文 `echostr`。
  - `POST /v1/channels/wecom/webhook/:channelId`：解析 XML 密文包、校验签名、解密 XML 事件体，5 秒内返回 `success` 并异步投递至会话管线。
- **出站要求**：必须满足企业微信后台**固定公网出口 IP 白名单**（复用 Phase 2 预留的可选静态出口代理能力）。

---

## 3. 注册契约预留

Phase 3 启动时，需在以下现有通道扩展点做增量注册（与 `slack`、`teams`、`telegram`、`discord` 同构）：
- `packages/shared/src/channel-descriptors.ts`：`CHANNEL_PLATFORMS` 扩展 `'feishu' | 'dingtalk' | 'wecom'`；
- `apps/api/src/connectors/mcp-apps.ts`：`KORTIX_APPS` 增加对应 Channel 入口并与 `cn-catalog.ts` 同域合并去重；
- `apps/api/src/channels/`：按平台独立目录实现适配器与生命周期保活（长连接断线重连 + 幂等事件去重 `event_id`/`MsgId`）。
