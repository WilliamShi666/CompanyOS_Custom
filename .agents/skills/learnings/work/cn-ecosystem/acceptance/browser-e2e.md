# 浏览器端到端自动化验收文档 (Unified Browser E2E Acceptance Plan)

**覆盖范围**：`multi-harness`（6-Harness + 多智能体/DAG + 看板） + `cn-ecosystem`（中国生态独立分区 + 双语搜索 + JSON 导入 + 百炼双模式 Key + 飞书/企微/钉钉/语雀引导安装与实机同步）  
**测试目标环境**：`http://localhost:3000`（Web）、`http://localhost:8008`（API）、`http://localhost:8090`（LLM Gateway）  
**测试视角**：真实人类用户视角，通过 `agent-browser` 驱动真实浏览器点击、输入、断言可见内容、捕获 Console/Network 异常与截图留证。

> **安全红线**：本文档不含任何真实密码、API Key 或个人敏感信息。实机测试账号与测试凭据由执行者从本机未入库的 `~/.config/kortix-local/cn-test-creds.env` 读取，严禁在日志、截图说明或代码提交中回显明文密钥。

---

## 一、执行规则与阻塞上报协议

1. **人类视角**：所有操作必须经由真实浏览器 DOM 交互（登录、点击卡片、输入表单、切换 Tab/筛选器），禁止直接调内部 API 跳过前端交互。
2. **零容忍异常**：每个用例均需检查浏览器 Console（0 `Error` / 0 React `Maximum update depth exceeded` / 0 未捕获异常）与 Network（0 非预期的 `4xx` / `5xx`）。
3. **遇阻即报、解耦修复**：
   - 若某用例因真实 Bug、环境阻塞或前后端契约错误无法通过，立刻向 `@coordinator` 上报：`@coordinator [blocker] <E2E-ID>: <复现步骤 + 实际可见表现 + Console/Network 精确报错 + 截图路径>`；
   - 继续执行其他无前置依赖的用例，等独立修复成员修复并通知复测后再重跑失败项。

---

## 二、用例矩阵（20 项核心浏览器端到端旅程）

### Part A：登录与工作区主页基线

| 编号 | 用例名称 | 人类操作步骤 | 通过标准 (Pass Criteria) |
| :--- | :--- | :--- | :--- |
| **E2E-01** | 登录与工作区主页健康加载 | 打开 `http://localhost:3000`，使用本地测试账号登录并进入工作区主页 | 页面在合理时间内渲染完成；**0 Console Error**、**0 `Maximum update depth exceeded`**；不出现 `No agents in this workspace`；Composer 输入框与 Agent 选择器正常展示 |

### Part B：`multi-harness` 多框架、多智能体与 DAG 验收

| 编号 | 用例名称 | 人类操作步骤 | 通过标准 (Pass Criteria) |
| :--- | :--- | :--- | :--- |
| **E2E-02** | 6-Harness 选择器、品牌图标与选项弹窗 | 在工作区 Composer 左下角点开 `HarnessSelector`，依次查看与切换全部 6 个 Harness，并点击 DeepSeek 选项弹窗 | 6 个 Harness（`Roys Alpha`、`Pi`、`Claude Code`、`Codex`、`DeepSeek Harness`、`Hermes`）全部可见且带对应品牌 `HarnessIcon`；切换时触发 `/model-picker?harness=<id>` 返回 `200`；DeepSeek 选项弹窗展示 4 种模式及插件开关 |
| **E2E-03** | 真实会话启动、Harness 锁定与侧边栏徽标 | 选中任一可用 Harness，输入测试消息并发送（依赖公网隧道与 Platinum 沙盒就绪） | 会话成功创建并进入运行态（无 `KORTIX_URL` 或 `sandbox provider` 报错）；右侧头部显示 `<Harness> · <Model>`；会话创建后 `HarnessSelector` 锁定为只读；左侧侧边栏展示 Harness 徽标与筛选器 |
| **E2E-04** | 多智能体 7 状态活性与钻取视图 | 打开多智能体确定性种子页 `/debug/session-fixture`（1440px 与 720px 视口），检视 Agents 列表并点击运行中子智能体行 | 遵循设计系统状态色（`working` 绿、`waiting_approval`/`stalled` 橙、`crashed`/`failed` 红、`completed` 中性灰）；点击行钻取进入实时工作视图与 Steer 输入框；点击 `← Team` 返回且左侧主对话无重载 |
| **E2E-05** | Task Graph DAG 图与团队信箱审批 | 在 `/debug/session-fixture` 的 DAG/团队种子中切换 `Agents` / `Task Graph` / `Activity` 标签，点击 DAG 节点负责人标签并批准一条 `held` 消息 | 3 标签按数据渐进披露；DAG 图无重叠无报错；点击节点负责 Agent 跳转至子智能体面板（带 `← Task Graph`）；点击「批准」后 `held` 消息实时变为 `delivered` |
| **E2E-06** | 工作区并行分屏看板 (`SessionsBoard`) | 打开 `/workspaces/<id>/sessions?view=board` | 看板页面正常渲染，支持 2–4 窗格并行观测不同 Harness 会话，无布局溢出与控制台错误 |

### Part C：`cn-ecosystem` 中国生态连接器验收

| 编号 | 用例名称 | 人类操作步骤 | 通过标准 (Pass Criteria) |
| :--- | :--- | :--- | :--- |
| **E2E-07** | `中国生态` 独立分区、双语命名与来源标识 | 打开 `/workspaces/<id>/admin/connectors`（保持默认 `One-click only = ON`） | 顶部独立呈现 `中国生态 (China Ecosystem)` 分区并显示数量 **`25`**；卡片标题为 **`中文名 (English Name)`**（如 `飞书 (Feishu)`、`高德地图 (Amap)`）；显示 `Official Direct` / `Managed Plaza` / `Built-in Adapter` 徽标；下方 `Global catalog` **无重复混排**的中国生态卡片 |
| **E2E-08** | `View all (25)` 展开与 `中国生态` 一键隔离筛选 | 点击 `View all (25)`，随后点击顶部 `中国生态` 筛选按钮及 Category 下拉框选择 `中国生态 (China Ecosystem)` | 展开后可见全部 25 款中国生态应用；开启 `中国生态` 筛选后列表中**仅显示中国生态应用（0 海外英文应用混入）** |
| **E2E-09** | 中英文与简称别名混合搜索 | 在搜索框依次输入 `飞书`、`企微`、`高德`、`百炼`、`魔搭`、`语雀`、`lark`、`wecom`、`amap`、`gitee` | 每个关键词均返回 HTTP `200` 且精准命中对应卡片，无“No matches”误报 |
| **E2E-10** | Add MCP Server：纯中文名 + SSE + `mcpServers` JSON 导入 | 打开 Add MCP Server 弹窗，粘贴百炼/魔搭 SSE `mcpServers` JSON；再粘贴含 `"command": "npx"` 的本地 stdio JSON | SSE JSON 自动回填纯中文 Name（允许提交）、URL、Transport 自动切为 `SSE`，且 `Authorization` 密钥被剥离不进入明文 Header；stdio JSON 被清晰提示拒绝 |
| **E2E-11** | 阿里云百炼单 Key 双模式（共享默认 vs 个人 BYO）与复用 | 点开任意百炼广场卡片进入安装弹窗，检验双模式切换，配置工作区共享 Key（取自本地 `cn-test-creds.env`）后安装第 2 个百炼服务 | 清晰展示 `Use Workspace Shared Key` 与 `Use My Own API Key` 单选；第 2 个百炼服务自动识别已有共享 Key 支持一键复用 |
| **E2E-12** | 飞书详情页、BYO 引导安装、真机换票与风险分级 | 点开 `飞书 (Feishu)` 详情页，核对内置套件与官方远程 MCP 双接入面；通过友好 BYO 表单填入本地 `FEISHU_APP_ID`/`FEISHU_APP_SECRET`（`Region: China`）完成安装与工具同步 | 详情页双语标题与 `Built-in Adapter` / `Official Direct` 描述准确；安装无需手写 JSON；保存后自动换票并同步出工具列表（内置 15 工具或远程 10 工具），Tools/Policy 页准确展示 `read` / `write` / `destructive` 风险分级 |
| **E2E-13** | 企业微信出口提示与语雀 `*.yuque.com` 域名校验 | 分别打开 `企业微信 (WeCom)` 与 `语雀 (Yuque)` 安装表单；在语雀域名框先输 `yuque.com.evil.example`，再改输 `team.yuque.com` | 企微表单展示可信公网出口 IP 白名单与 `KORTIX_WECOM_EGRESS_PROXY_URL` 提示；语雀拦截伪装域名 `yuque.com.evil.example`、放行合法 `team.yuque.com` |
| **E2E-14** | 真实会话调用中国生态连接器（闭环） | 待 **E2E-03** 沙盒启动与 **E2E-12** 飞书连接均通过后，在真实对话中让 Agent 列出已连接的飞书工具并调用一个只读工具（如 `im_list_chats` / `drive_list_files`） | Agent 经连接器网关成功调用并返回结果，且沙盒侧零密钥泄露 |

### Part D：全 6 Harness 实机单文件 Markdown 创建验收 (`E2E-15`..`E2E-20`)

> **前置条件**：工作区已配置可用模型密钥（如 DeepSeek / AICodeWith），且 Platinum 沙盒模板已包含 6 套 Harness 运行时二进制。每个用例均通过工作区主页 `HarnessSelector` 选中对应 Harness 与兼容模型，发起新建会话并提示 Agent 在 `/workspace` 中创建唯一的单文件 Markdown（要求不改动其他文件）。

| 编号 | 用例名称 | 人类操作步骤 | 通过标准 (Pass Criteria) |
| :--- | :--- | :--- | :--- |
| **E2E-15** | `Roys Alpha` (`pi`) 单文件 Markdown 创建 | 在主页选定 `Roys Alpha`（`pi`）及兼容模型，发送指令让 Agent 在 `/workspace/hello-pi.md` 写入单文件 Markdown 总结并报告完成 | Platinum 会话启动成功（`ready`），Agent 仅创建 `/workspace/hello-pi.md`（文件可在文件面板或回复中确认存在且非空），回合正常结束，**0 Console Error / 0 `502`** |
| **E2E-16** | `Pi` (`pi-minimal`) 单文件 Markdown 创建 | 在主页选定 `Pi`（`pi-minimal`）及兼容 `openai-chat` 模型，发送指令让 Agent 在 `/workspace/hello-pi-minimal.md` 写入单文件 Markdown 并报告完成 | 会话启动成功（`ready`），右侧头部与侧边栏显示 `Pi`，`/workspace/hello-pi-minimal.md` 成功写入且无多余文件，回合正常结束，**0 Console Error / 0 `502`** |
| **E2E-17** | `Claude Code` (`claude-code`) 单文件 Markdown 创建 | 在主页选定 `Claude Code`（`claude-code`）及兼容 `anthropic-messages` 模型，发送指令让 Agent 在 `/workspace/hello-claude-code.md` 写入单文件 Markdown 并报告完成 | 会话启动成功（`ready`、`external-boot` 正常），右侧头部与侧边栏显示 `Claude Code`，`/workspace/hello-claude-code.md` 成功创建且非空，回合正常结束，**0 Console Error / 0 `502`** |
| **E2E-18** | `Codex` (`codex`) 单文件 Markdown 创建 | 在主页选定 `Codex`（`codex`）及兼容 `openai-responses` 模型，发送指令让 Agent 在 `/workspace/hello-codex.md` 写入单文件 Markdown 并报告完成 | 会话启动成功（`ready`、`codex` 二进制就绪），右侧头部与侧边栏显示 `Codex`，`/workspace/hello-codex.md` 成功创建且非空，回合正常结束，**0 Console Error / 0 `502`** |
| **E2E-19** | `DeepSeek Harness` (`deepseek-harness`) 单文件 Markdown 创建 | 在主页选定 `DeepSeek Harness`（`deepseek-harness`）及兼容 `openai-chat` / `anthropic-messages` 模型，发送指令让 Agent 在 `/workspace/hello-deepseek-harness.md` 写入单文件 Markdown 并报告完成 | 会话启动成功（`ready`、`dsh` 二进制就绪），右侧头部与侧边栏显示 `DeepSeek Harness`，`/workspace/hello-deepseek-harness.md` 成功创建且非空，回合正常结束，**0 Console Error / 0 `502`** |
| **E2E-20** | `Hermes` (`hermes`) 单文件 Markdown 创建 | 在主页选定 `Hermes`（`hermes`）及兼容模型，发送指令让 Agent 在 `/workspace/hello-hermes.md` 写入单文件 Markdown 并报告完成 | 会话启动成功（`ready`、`hermes` 二进制就绪），右侧头部与侧边栏显示 `Hermes`，`/workspace/hello-hermes.md` 成功创建且非空，回合正常结束，**0 Console Error / 0 `502`** |

---

## 三、验收报告格式要求

测试成员完成后需输出逐项汇总表（`PASS` / `FAIL` / `BLOCKED`）、每个失败/阻塞项的根因线索与截图路径、以及 Console/Network 错误统计。
