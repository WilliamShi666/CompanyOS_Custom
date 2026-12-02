---
title: Phase 3 Architecture — Feishu WebSocket Channel (Wave 1) & DingTalk/WeCom (Wave 2)
status: Approved Wave 1 Ready (2026-12-02)
owner: platform
updated: 2026-12-02
---

# Phase 3 架构设计：飞书双向 IM Channel（Wave 1）

## 1. 系统链路图

```mermaid
flowchart LR
  User["飞书用户\n单聊 / 群聊 @Bot / 点击审批卡片"]
  Feishu["飞书开放平台\n/callback/ws/endpoint + wss://"]

  subgraph Worker["kortix-api (Leader Worker)"]
    Mgr["FeishuGatewayManager\nMap<appId, FeishuWsClient>"]
    Codec["pbbp2.ts\nZero-dep Protobuf Frame Codec +\nChunk Reassembly + 3s ACK"]
    API["feishu/api.ts\nCached tenant_access_token +\nIM / Bot / Contact REST"]
  end

  subgraph Core["apps/api/src/channels/core/ (复用)"]
    Access["channel-access.ts\nFail-closed open_id Gate + Pairing"]
    Conv["conversation.ts\nrouteChannelMessage + threads"]
    Relay["approval-card-relay.ts\npostApprovalCard / markDecided"]
    Decide["connector-approval-decision.ts\ndecideConnectorApproval"]
  end

  Session["CompanyOS Agent Session\n(kortix_feishu connector + write scope)"]

  User <--> Feishu
  Feishu <-->|"Binary pbbp2 WS"| Codec <--> Mgr
  Mgr -->|"im.message.receive_v1"| Access --> Conv --> Session
  Session -->|"Reply via kortix_feishu"| API --> Feishu
  Session -->|"Approval Required"| Relay --> API
  Mgr -->|"card.action.trigger"| Access --> Decide --> Relay
```

## 2. 核心模块划分（`apps/api/src/channels/feishu/`）

| 文件 | 职责 |
| :--- | :--- |
| `types.ts` | `FeishuRegion` (`'cn' \| 'intl'`)、事件名常量、WS 配置与卡片负载类型 |
| `pbbp2.ts` | 零依赖 Protobuf `Frame` / `Header` 编解码（`BigInt` 64-bit varint + 截断/非法帧保护） |
| `api.ts` | 区域基址路由（`open.feishu.cn` / `open.larksuite.com`）、按 `(region, appId)` 缓存 `tenant_access_token`（提前 60s 续期）、IM 消息发送/回复/更新/Reaction/BotInfo/Contact 封装 |
| `installs.ts` | `chat_installs` + `install-secrets.ts` 加密存取、单 `app_id` 唯一项目约束、`releaseFeishuInstall` |
| `access.ts` | `feishuAccessPort: ChannelAccessPort`（`ou_*` 校验 + 联系人拉取） |
| `gateway.ts` | `FeishuWsClient`（端点发现 + 域名白名单 + 分片重组 + `ping`/`pong` + 3s `biz_rt` ACK + 退避重连）与 `FeishuGatewayManager`（多项目调和 + 优雅停机） |
| `render.ts` | 飞书 Interactive Card 2.0/1.0 JSON 构建器（审批卡/结果卡、提问卡 `kq:`、命令菜单卡 `kc:`、`@_user_N` 剥离与富文本解析） |
| `approval.ts` | `postFeishuApprovalCard`、`updateFeishuApprovalCard`、`handleFeishuApprovalAction` |
| `session.ts` | `feishuPort: ChannelPort & { questions: QuestionPort }`、注册事件消费者与会话通知端口 |

## 3. 安全红线

1. **WS 端点防 SSRF**：`/callback/ws/endpoint` 返回的 `URL` 必须为 `wss://` 且主机名匹配 `*.feishu.cn` 或 `*.larksuite.com`（测试环境仅允许显式注入的本地 mock 覆盖）。
2. **Fail-Closed 访问与审批控制**：未在 `allowed_user_ids` 中的用户既不能发起会话，也不能点击任何审批/提问卡片（返回拒绝 Toast 且不修改原卡片）。
3. **凭据隔离**：`FEISHU_APP_SECRET` 与 `tenant_access_token` 仅存服务端加密表与进程内存，绝不进入沙盒环境或 API 响应。
4. **会话写范围约束**：`channel-write-scope.ts` 限制飞书会话内 Agent 仅能向来源 `chat_id`/线程发送回复，禁止跨群广播越权。
