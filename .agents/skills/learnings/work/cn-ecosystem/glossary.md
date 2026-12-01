# 领域统一词汇表 (Domain Glossary)

本词汇表定义 `cn-ecosystem` 专题在 PRD、Spec、架构文档、UI 文案与代码命名中的标准领域术语。严禁混用近义词（例如不要交替使用“渠道/连接器/插件”或“广场/聚合器/代理”）。

| 标准术语 | 英文/代码对应名 | 严格定义 |
| :--- | :--- | :--- |
| **国内连接器** | `CN Connector` | 面向中国本土第三方软件与服务的标准连接器，供 Agent 通过统一网关调用外部能力并挂载轮询事件，不负责 IM 群聊对话入口。 |
| **国内渠道** | `CN Channel` | 允许用户在飞书、钉钉、企业微信内直接与 Agent 对话、接收回复并点击审批卡片的双向聊天通道（归属 Phase 3，与 Slack/Teams 并列）。 |
| **托管 MCP 广场** | `MCP Plaza` (`managed_plaza`) | 由第三方云平台或社区统一托管并提供多个 MCP 服务的聚合入口（如阿里云百炼 MCP 广场、魔搭 ModelScope MCP 广场、钉钉 MCP 广场），流量经由该广场中转。 |
| **官方直连** | `Official Direct` (`official_direct`) | 请求直接发往软件官方公开的远程 MCP 或 OpenAPI 端点，不经过第三方广场中转（如高德官方 MCP、飞书官方远程 MCP、Gitee MCP）。 |
| **进程内国内适配** | `In-Process CN Adapter` (`builtin_adapter`) | 运行于 API 进程内的虚拟 MCP 服务，负责将官方远程 MCP 尚未覆盖或缺失的国内高频平台 REST API 暴露为标准 MCP 工具集合，并复用统一的策略、审批与轮询事件机制。 |
| **换票凭据** | `Token Exchange Credential` (`token_exchange`) | 面向非 RFC 6749 标准机器间鉴权的凭据类型：使用长期静态密钥（如 `AppID`/`AppSecret`、`corpid`/`corpsecret`）按声明式 HTTP 模板周期换取短效访问令牌并自动续期。 |
| **OAuth2 方言** | `OAuth2 Dialect` | 对标准 OAuth2 授权码与刷新流的声明式协议变体描述，用于兼容国内开放平台常见的 JSON 请求体、驼峰字段名、嵌套响应路径与可选 PKCE 规则。 |
| **企业自建应用** | `BYO App` | 由客户或开发者在飞书、钉钉、企业微信等开放平台自行创建并填入自有 `AppID`/`AppSecret` 的接入方式，无需平台方等待官方应用商店审核。 |
| **平台级商店应用** | `Platform ISV App` (`kortix_client`) | 由平台运营方在第三方应用市场上架审核通过的公共 OAuth 应用，终端用户点击连接即可一键完成授权，无需自行创建开发者应用。 |
| **工作区共享凭据** | `Workspace Shared Credential` | 绑定在项目/工作区共享账户上的连接器或广场凭据，管理员配置一次后，工作区内有权限的成员均可共用，并可随时平滑替换为企业账号凭据。 |
| **成员自带凭据** | `Member BYO Credential` | 绑定在单个工作区成员个人账户上的连接器或广场凭据，仅该成员本人调用时生效，互不干扰。 |
| **来源信任标识** | `Source Trust Badge` | 展示在目录卡片与详情页的数据流向标签，用于向用户和管理员明确区分“官方直连”“第三方广场托管”与“Kortix 内置适配”。 |
| **中文别名** | `Catalog Alias` (`aliases`) | 挂在连接器目录项上的中英文简称与同义检索词（如“飞书 / Lark / 字节”“企微 / 企业微信”“高德 / Amap”），用于双语搜索命中与排序。 |
| **中国生态分区** | `China Ecosystem Section` | 连接器发现页中聚合所有中国本土官方直连、托管广场模板与内置适配应用的专属浏览分类。 |
| **双语展示名** | `Bilingual Display Name` | 中国生态应用在当前英文界面模式下的标准名称格式：`中文名 (English Name)`；待未来启用中文界面模式时仅展示纯中文名。 |
| **MCP 旧版 SSE 传输** | `MCP Legacy SSE Transport` | 基于 2024-11-05 规范的双通道 MCP 传输方式：先以 `GET` 建立 SSE 长连接获取消息投递端点，再向该端点 `POST` 请求并从同一 SSE 流读取响应。 |
| **单 Key 多服务复用** | `Shared Plaza Key Reuse` | 用户或管理员在项目内配置一次某托管广场的 API Key 后，安装该广场下的多个 MCP 服务时自动关联复用该 Key，免去重复填写。 |
