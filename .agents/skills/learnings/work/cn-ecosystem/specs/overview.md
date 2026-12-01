# Spec 总览 (Overall Specification)

## 问题与目标

在 `/mnt/d/suna-cn-ecosystem`（分支 `cn-ecosystem`）为 Kortix CompanyOS 系统性接入中国本土第三方应用与工具生态：通过**四层轻量化混合架构**（现有网关零改动 + MCP Legacy SSE 与声明式 `token_exchange`/OAuth2 方言 + 进程内 `cn.mcp.kortix.com` 适配 + 中文目录与广场聚合），以最小代码侵入实现最高覆盖率与完整企业级治理边界。

---

## 跨阶段依赖图

```mermaid
flowchart LR
  P0["Phase 0: MCP Legacy SSE + SSRF 护栏 + 4 处非 ASCII 修复 + 中国生态分区 + JSON 导入"] --> P1["Phase 1: 声明式 token_exchange + OAuth2 方言 + 单 Key 双模式复用 + 来源标识 + 25 精选目录"]
  P1 --> P2["Phase 2: cn.mcp.kortix.com 进程内宿主 + Top 4 套件(飞书/企微/钉钉/语雀) + ISV 槽位 + 轮询事件"]
  P1 -.-> P3["Phase 3 (规划边界): 飞书/钉钉/企微双向 IM Channels"]
  P2 -.-> P3
```

---

## 系统级契约不变量 (Cross-Phase Invariants)

1. **零新增 `ActionBinding` 铁律**：所有中国生态应用必须通过既有 `mcp` 或 `openapi`/`http` 绑定归一化为 `NormalizedAction`，严禁为单一国内厂商或国内广场发明独立 `ActionBinding` 类型。
2. **沙盒零密钥铁律**：所有国内 API Key（百炼/魔搭/高德/语雀/Gitee）、自建应用 `AppSecret`/`CorpSecret`、动态换票所得短效令牌（TAT/UAT/`access_token`）仅在 `apps/api` 服务端加密存储与注入，绝不暴露于 Sandbox 环境变量、前端响应或日志。
3. **出站 SSRF 与同源护栏**：所有外部 MCP/OpenAPI/`token_exchange`/OAuth2 请求必须经由 `safeEgressFetch` / `connectorEgressFetch` 出站；MCP Legacy SSE 的 `event: endpoint` 地址必须与初始 URL 严格同源后方可携带凭据 `POST`。
4. **虚拟进程内宿主不可旁路**：`https://cn.mcp.kortix.com/<service>` 与 `https://google.mcp.kortix.com/<service>` 采用同等设计，域名在公网 DNS 不可解析，仅在 `egress.ts` 进程内拦截，从结构上阻止旁路。
5. **数据库向后兼容**：`connection_credentials.kind`（`varchar(32)`）与 `connection_oauth_applications.config_enc`（加密 JSON）保持向后兼容扩展，不破坏既有 `secret`/`connection`/`oauth2_client_credentials`/`oauth2_delegated` 行数据。
6. **双语命名与非 ASCII 确定性**：中国生态目录项统一由共享显示名规则渲染（当前英文模式 `中文名 (English Name)`，未来 `zh` 模式纯 `中文名`）；所有 slug、domain 去重键与 `NormalizedAction.path` 段对纯中文输入均具备确定性、无崩溃、无空键碰撞保证。
7. **无 `docs/` 目录禁令**：所有文档严格留在 `.agents/skills/learnings/work/cn-ecosystem/`，确保 `tests/unit/no-docs-tree.test.ts` 持续通过。

---

## 统一测试 Seam 矩阵 (Testing Seams)

| 验证层级 | 最高推荐 Seam | 覆盖行为 |
| :--- | :--- | :--- |
| **静态与契约门禁 (T0)** | `pnpm --filter @kortix/shared typecheck`、`@kortix/api-contract typecheck`、`apps/api typecheck`、`apps/web typecheck`、`tests/unit/no-docs-tree.test.ts` | 类型契约同步、跨包无循环依赖、无 `docs/` 违规 |
| **MCP Legacy SSE 传输** | `call.ts` / `sync.ts` + 本地 `Bun.serve` Fake SSE Server | `GET /sse` → `event: endpoint` → `POST` → SSE 响应回读、超时取消、405/404 自动回退、跨源 `endpoint` SSRF 阻断 |
| **动态换票与 OAuth2 方言** | `token-exchange.ts`、`oauth2-lifecycle.ts`、`credentials.ts` + Fake Token Server | 飞书/钉钉/企微换票报文、嵌套路径提取、并发锁防刷新风暴、JSON/驼峰/无 PKCE OAuth2 交换与刷新 |
| **双模式凭据与广场 Key 复用** | `credentials.ts` + 连接器路由单元测试 | 成员 BYO > 工作区共享默认 > 广场共享组优先级、管理员替换共享 Key 全局生效、策略禁用 `managed_plaza` 返回 `403` |
| **目录、别名搜索与非 ASCII** | `connector-catalog.ts`、`mcp-apps.ts`、`catalog-install.ts`、`normalize.ts`、`connector-sections.ts` | 中文名安装不报错、无空键碰撞、中文工具名稳定哈希、`china-ecosystem` 分区归属、双语显示名格式 |
| **进程内 Top 4 套件** | `egress.ts` → `cn/server.ts` + Fake 飞书/企微/钉钉/语雀 REST Server | 虚拟源路由、工具 `annotations` 风险分级、`cn`/`intl` 飞书端点切换、企微可选出口代理、`mcp-events` 轮询触发 |
| **端到端 Web UI 与实机闭环** | `agent-browser` 驱动本地栈（web `13000` / api `13008`）+ `output/cn-test-creds.env` 真实凭据 | Discover `中国生态` 浏览与双语搜索、`mcpServers` JSON 粘贴导入、双模式 Key 切换、真实飞书 TAT 换票与 Agent 会话调用 |
