---
title: Phase 3.5 Spec — China Enterprise Core Systems Pack (R&D / ERP / Finance / CRM / Contracts / HR / E-Commerce)
status: Approved (2026-12-04)
owner: platform
updated: 2026-12-04
---

# Phase 3.5 Spec：中国企业核心业务系统连接器全家桶

## 1. 目标与边界（延续 ADR-1 零新增 `ActionBinding` 原则）

在不引入任何外部 iPaaS 或新 `ActionBinding` 的前提下，基于现有 `https://cn.mcp.kortix.com/<service>` 进程内虚拟 MCP 宿主与声明式凭据引擎，全面覆盖中国企业高频核心系统 6 大业务域（共 **10 套企业级内置 MCP 套件**，全部带显式 `read` / `write` / `destructive` 风险分级，写/财务/合同/Offer/退款操作默认触发飞书/钉钉/企微卡片人工审批）：

| 业务域 | `slug` / 虚拟源 | 名称 | 鉴权与租户形态 | 核心工具（读 / 写 / 高危） |
| :--- | :--- | :--- | :--- | :--- |
| **研发管理** | `yunxiao` (`cn.mcp.kortix.com/yunxiao`) | **阿里云云效 (Aliyun Yunxiao)** | Personal Access Token (`x-yunxiao-token`) + `organizationId` | 读：查代码库、MR、工作项、流水线；写：创建工作项、触发流水线、评论 MR |
| **研发管理** | `zentao` (`cn.mcp.kortix.com/zentao`) | **禅道 (ZenTao)** | 自部署/云端 `https://` 实例域名（SSRF 校验）+ `Token` Header | 读：查产品、项目、需求、Bug、任务；写：提 Bug、更新任务状态、记录工时 |
| **研发管理** | `tapd` (`cn.mcp.kortix.com/tapd`) | **腾讯 TAPD (Tencent TAPD)** | Basic Auth（`api_user:api_password`）+ `workspace_id` | 读：查需求、缺陷、迭代；写：创建需求、创建缺陷、添加评论 |
| **ERP / 财务** | `kingdee` (`cn.mcp.kortix.com/kingdee`) | **金蝶云 (Kingdee Cloud)** | `client_id` + `client_secret` + `app_key` / 租户域名（`*.kingdee.com`） | 读：查客户、物料、库存、销售订单、财务凭证；写：创建销售订单（`write`）；高危：审核单据/提交凭证（`destructive`） |
| **ERP / 财务** | `yonyou` (`cn.mcp.kortix.com/yonyou`) | **用友 YonSuite / BIP (Yonyou)** | `appKey` + `appSecret`（HMAC-SHA256 签名换票） | 读：查组织/员工、客户、库存、销售订单、凭证；写：创建销售订单（`write`）；高危：审批/过账凭证（`destructive`） |
| **CRM / 销售** | `fxiaoke` (`cn.mcp.kortix.com/fxiaoke`) | **纷享销客 (Fxiaoke CRM)** | `appId` + `appSecret` + `permanentCode`（自动换 `corpAccessToken`） | 读：查客户、线索、商机、联系人；写：新建线索/跟进记录、更新商机阶段 |
| **电子合同** | `esign` (`cn.mcp.kortix.com/esign`) | **e签宝 (eSign)** | `X-Tsign-Open-App-Id` + `app_secret`（`token_exchange` / 签名） | 读：查合同模板、签署流程详情与状态、下载已签文件链接；写：创建合同草稿；高危：发起正式签署/撤销签署流程（`destructive`） |
| **HR / 招聘** | `moka` (`cn.mcp.kortix.com/moka`) | **Moka 招聘 / HR (Moka HR)** | Basic Auth (`API Key`) | 读：查在招职位、候选人列表、面试安排、人才库；写：更新候选人阶段、安排面试；高危：发起 Offer 审批/录用归档（`destructive`） |
| **电商 ERP** | `jushuitan` (`cn.mcp.kortix.com/jushuitan`) | **聚水潭 ERP (Jushuitan ERP)** | `app_key` + `app_secret` + `access_token`（MD5 请求签名） | 读：查商品 SKU、实时库存、店铺订单、售后单；写：更新订单备注、同步库存；高危：审核发货/拦截取消订单（`destructive`） |
| **电商商城** | `youzan` (`cn.mcp.kortix.com/youzan`) | **有赞商城 (Youzan)** | `client_id` + `client_secret` + `grant_id`（`token_exchange` `silent` 模式） | 读：查商品列表、交易订单、客户信息；写：更新商品库存/订单备注；高危：同意退款/关闭订单（`destructive`） |

## 2. 架构与安全约束

1. **统一注册**：全部 10 个适配器注册于 `apps/api/src/connectors/cn/server.ts`（总计 Top 4 办公 + 10 企业核心系统 = **14 个进程内国内 MCP 套件**），并在 `apps/api/src/connectors/cn-catalog.ts` 上架对应双语卡片（总计 16 + 10 = **26 张零死链精选中国生态卡片**）。
2. **安全护栏**：
   - 所有固定云端 API 域名严格走 `https://` 硬编码官方域名白名单；支持自定义租户域名的系统（如 `zentao`、`kingdee`）强制复用 `validateCnInstanceUrl`（HTTPS + `isPrivateIp` 防 SSRF）。
   - 所有路径参数严格经过 `safeSegment` 防路径穿越。
   - 所有密钥、Token、签名、Basic Auth 头严禁进入日志、异常文本或沙盒。
   - 财务凭证审核/过账、合同正式发起/撤销、Offer 录用、电商发货/退款等高危写操作**强制声明 `destructiveHint: true, readOnlyHint: false`**，自动进入 CompanyOS 人工审批门禁。
3. **测试门禁**：每个企业套件必须配齐纯单测（覆盖工具注册、风险分级注解、鉴权/签名构造、路径穿越拒绝、SSRF 域名校验、上游错误脱敏）。
