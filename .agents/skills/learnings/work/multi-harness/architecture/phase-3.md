# Phase 3 架构设计：`DeepSeek Harness` + `Hermes`、DAG/信箱 UI 与分屏看板

Phase 3 补齐 `deepseek-harness` 与 `hermes` 满血适配器，交付零依赖零闪烁的 **交互式 Task DAG 图**、**团队信箱动态**、**工作区 2–4 分屏并行看板**，并完成规模化压测收敛。

---

## 1. Phase 3 `[NEW]` / `[MOD]` 目录文件树

```text
packages/
├── db/migrations/[NEW] <ts>_session_tasks_failed_summary.sql
└── ui/src/
    ├── session/agents/
    │   ├── [NEW] dag-layout.ts & dag-layout.test.ts       # ~200 行纯 TS Kahn + 最长路径 + Barycenter
    │   ├── [NEW] task-dag-graph.tsx                       # HTML 卡片 + SVG 边 + zoomAtPoint 零闪烁画布
    │   ├── [NEW] team-activity-feed.tsx                   # Peer Mailbox + HeldMessageCard 置顶审批
    │   └── [MOD] {multi-agent-detail-panel,tasks-panel}.tsx
    └── workspace/sessions/[MOD] {sessions-board,board-grouping,board-state-mark}.tsx

apps/
├── api/src/projects/routes/[MOD] team-tasks.ts            # 按 session.team_tasks 能力放开读写
├── kortix-sandbox-agent-server/src/harness/
│   ├── [MOD] harness.ts & eslint.config.mjs (ADAPTERS += 'deepseek-harness', 'hermes')
│   ├── [NEW] deepseek-harness/{service,runtime,profile-config,mapper}.ts
│   └── [NEW] hermes/{service,runtime,mapper}.ts
└── web/src/app/[locale]/(system)/debug/session-fixture/[MOD] seed.ts
```

---

## 2. 架构可视化图 (ASCII)

### 2.1 `DeepSeek Harness` & `Hermes` 模块组装图

```text
┌─────────────────────────────────────────┐   ┌─────────────────────────────────────────┐
│ src/harness/deepseek-harness/           │   │ src/harness/hermes/                     │
│  - /opt/kortix/dsh/bin/dsh (Cordis)     │   │  - /opt/kortix/hermes/venv/bin/hermes   │
│  - --mode <standard|code|minimal|creator│   │  - hermes acp (JSON-RPC stdio)          │
│  - profile-config.ts: 仅挂接预装目录    │   │  - ACP mcpServers -> HarnessMcpBridge   │
│    /opt/kortix/dsh/plugins/             │   │  - delegate_task -> AgentNode           │
│    ├─ @nanmicoder/dsh-agent-teams       │   └────────────────────┬────────────────────┘
│    └─ ranxianglei/billion-context       │                        │
│       (停用 context-record; >256KB S3)  │                        │
└───────────────────┬─────────────────────┘                        │
                    └──────────────────────┬───────────────────────┘
                                           ▼
     共享底座: HarnessSupervisor (-pgid) + llm-proxy + ExternalSessionLogAdapter
               + session_runtime_projections.projection.multi_agent
```

### 2.2 自适应三标签 `MultiAgentDetailPanel` UI 线框图

```text
┌───────────────────────────────────────────────────────────────────────────────┐
│ DetailLayer (Task Graph 启用时自动扩展至 70% 宽分屏)                           │
│  Tabs: [ Agents (4) ]   [ Task Graph (5) * ]   [ Activity (8) ]   [Graph|List]│
├───────────────────────────────────────────────────────────────────────────────┤
│                                                                               │
│   ┌──────────────┐         ┌──────────────┐         ┌──────────────┐          │
│   │ ● #1 Done    │────────►│ ● #2 Working │────────►│ ○ #5 Blocked │          │
│   │ 接口方案设计 │   ┌────►│ 后端路由实现 │   ┌────►│ 联调与回归   │          │
│   │ @architect   │   │     │ @coder-1     │   │     │ @qa-agent    │          │
│   └──────┬───────┘   │     └──────────────┘   │     └──────────────┘          │
│          │           │                        │                               │
│          ├───────────┼────►┌──────────────┐   │                               │
│          │                 │ ● #3 Working │───┘                               │
│          │                 │ 前端 DAG UI  │                                   │
│          │                 │ @coder-2     │                                   │
│          │                 └──────────────┘                                   │
│          │                                                                    │
│          └────────────────►┌──────────────┐                                   │
│                            │ ▲ #4 Failed  │ (连线高亮红 var(--kortix-red))    │
│                            │ 迁移脚本检查 │                                   │
│                            └──────────────┘                                   │
│                                                                               │
│  * 点击卡片上的 @coder-1 -> 直接跳转该 Worker 实时 SubagentPanel (← Task Graph)│
└───────────────────────────────────────────────────────────────────────────────┘
```

### 2.3 工作区 `SessionsBoard` 2–4 窗格 Split Peek 线框图

```text
┌───────────────────────────────────────────────────────────────────────────────┐
│ /workspaces/[id]/sessions?view=board                     [Split Peek: 4 Panes]│
├─────────────────────────────┬─────────────────────────────────────────────────┤
│ Needs attention (置顶)      │ ┌──────────────────────┬──────────────────────┐ │
│  ▲ [DSH]   迁移检查 (Quiet) │ │ Claude Code · Opus   │ Codex · GPT-5-Codex  │ │
│  ✕ [Codex] 单测失败         │ │ 实时流: Edit auth.ts │ 实时流: Running test │ │
│ Working                     │ ├──────────────────────┼──────────────────────┤ │
│  ● [Claude] 重构认证        │ │ DSH (Team) · V4      │ Hermes · Qwen3-Max   │ │
│  ● [Hermes] 日志归因        │ │ 实时流: 3/5 tasks    │ 实时流: delegate_task│ │
│                             │ └──────────────────────┴──────────────────────┘ │
└─────────────────────────────┴─────────────────────────────────────────────────┘
```

---

## 3. 核心代码实现骨架

### 3.1 `DeepSeek Harness` 锁版本插件装配 (`profile-config.ts`)
```ts
const PREBAKED_DSH_PLUGINS: Record<'dsh-agent-teams' | 'billion-context', string> = {
  'dsh-agent-teams': '/opt/kortix/dsh/plugins/dsh-agent-teams',
  'billion-context': '/opt/kortix/dsh/plugins/billion-context',
};

export function buildDshPatchYaml(options: { mode?: string; plugins?: Array<'dsh-agent-teams' | 'billion-context'> }) {
  const resolvedPlugins = (options.plugins ?? []).map((p) => PREBAKED_DSH_PLUGINS[p]);
  // ADR-7: 启用 billion-context 时由 DSH 独占压缩，禁用内部重复压缩
  return { mode: options.mode ?? 'standard', plugins: resolvedPlugins, disableAutoCompact: options.plugins?.includes('billion-context') ?? false };
}
```

### 3.2 零依赖分层拓扑排版 (`packages/ui/src/session/agents/dag-layout.ts`)
```ts
export function computeTaskDagLayout(tasks: readonly TaskNode[]): DagLayoutResult {
  // 1. Kahn 拓扑排序（遇异常环路按 seq 顺序安全破环，防止死循环）
  // 2. 最长路径分层: layer(t) = max(0, ...depends_on.map(d => layer(d) + 1))
  // 3. 单轮 Barycenter 启发式重排每层纵坐标减少连线交叉
  // 4. 固定几何计算: x = layer * (224 + 48), y = row * (76 + 14), 输出节点坐标与三次贝塞尔边
  return { nodes, edges, width, height };
}
```

### 3.3 零闪烁 DAG 画布记忆化 (`task-dag-graph.tsx`)
```tsx
// 关键不变量: 仅当任务 ID 与依赖拓扑变化时重算排版；任务状态变更时 (x, y) 纹丝不动
const topologyKey = tasks.map((t) => `${t.id}:${t.depends_on.join(',')}`).sort().join('|');
const layout = useMemo(() => computeTaskDagLayout(tasks), [topologyKey]);
```

### 3.4 `session_tasks` 增量迁移 SQL
```sql
ALTER TABLE kortix.session_tasks DROP CONSTRAINT IF EXISTS session_tasks_status_check;
ALTER TABLE kortix.session_tasks
  ADD CONSTRAINT session_tasks_status_check CHECK (status IN ('pending', 'in_progress', 'completed', 'failed'));
ALTER TABLE kortix.session_tasks ADD COLUMN IF NOT EXISTS summary text;
```

---

## 4. 关键代码执行链

```text
dsh-agent-teams 拆解 5 个带 depends_on 任务的 DAG
  └─► deepseek-harness/mapper.ts 归一化 -> 更新 session_tasks + runtime_projection.multi_agent
       └─► 发送轻量流帧 kortix.control.multi_agent (watermark)
            └─► useMultiAgentProjection() 合并更新 -> has_dag_edges === true
                 └─► MultiAgentDetailPanel 自动展开 70% 宽屏并默认激活 TaskDagGraph
                      └─► topologyKey 不变时仅局部刷新任务卡片状态徽标 (0 闪烁)
                           └─► 点击 @coder-1 卡片标签 -> openSubagent(id, { backLabel: 'Task Graph' })
```
