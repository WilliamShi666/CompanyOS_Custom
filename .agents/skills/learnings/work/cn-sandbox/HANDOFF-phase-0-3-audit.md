# cn-e2b（阿里云 Agent Sandbox Express）Phase 0–3 审计交接

- 审计日期：2026-12-07
- 审计基线：`dev` @ `6aa122ac53`（在 `e66498d721` 基础上已合入 6 笔缺陷修复 `484b487fa5`..`dd34af3683` 与 `6aa122ac53` 桌面 env-inject 修复，全部为本地提交）
- 审计人：Claude Code
- 读者：**无法访问阿里云的编码 agent** / 真机验收跟进人员

---

## 0. 给写代码的 agent 的上下文（必读）

### 0.1 你在修什么

CompanyOS 原本只能跑 Platinum 沙箱。`cn-sandbox` 这条分支加了第二个 provider：`cn-e2b`，目标是**让中国大陆用户用阿里云沙箱，体验与 Platinum 完全一致**。

代码已经合并进 `dev`。Phase 0–3 的验收文档在：

```
.agents/skills/learnings/work/cn-sandbox/
├── poc-aliyun-hangzhou.md            # 阿里云行为的事实清单（最重要）
├── architecture-master.md
├── acceptance/phase-0-acceptance.md  # 解耦层 + DB enum
├── acceptance/phase-1-acceptance.md  # provider + 模板 + WS 轮换
├── acceptance/phase-2-acceptance.md  # Drives / Memory 去 Platinum 化
├── acceptance/phase-3-browser-e2e-acceptance.md
└── specs/phase-*.md
```

我（上一个 agent）在真机上跑完了 Phase 3 浏览器验收。**7 项里 6 项 PASS，1 项部分通过。** 本文件记录的是**验收过程中和验收之后复核代码发现、但至今未修的缺陷**。

### 0.2 你没有阿里云访问权，这决定了你怎么工作

你**不能**：

- 调 `https://api.cn-hangzhou.sandbox.aliyuncs.com`
- 创建/删除沙箱或模板
- 跑任何需要 `CN_SANDBOX_API_KEY` 的东西

你**能**：

- 读本仓库全部源码
- 跑单元测试（mock HTTP 即可，`cn-e2b.test.ts` 已有成熟的 fetch mock 模式）
- 跑 `pnpm --filter kortix-api typecheck`
- 跑 `pnpm --filter kortix-api lint`

**因此：本文件里「证据」一栏都是我实测到的真机输出。你不需要复现它，你需要把它当成事实来写测试。** 每条缺陷的「离线可验证的修复」一栏说明怎么用 mock 把它钉死。

### 0.3 阿里云 ACS Express 的关键事实（摘自 PoC，决定了很多设计）

| 事实 | 内容 |
|---|---|
| API | E2B 兼容 REST，`X-API-Key` 头 |
| `POST /sandboxes` | **静默丢弃所有环境字段**（`envVars` / `envs` / `environment` / `metadata` 全部无效） |
| `POST /sandboxes` 返回 | `sandboxID`、`templateID`、`domain`、`envdAccessToken`、`trafficAccessToken` |
| `metadata` | 创建设置了**会回读**（`GET /sandboxes/{id}` 的 `metadata` 字段能看到 `kortix.managed` 等） |
| `envVars` | **不会**回读，也进不了 guest 进程 |
| `GET /templates/{id}` | **只认 templateID**，传名字返回 `404 {"code":404,"message":"template not found"}` |
| `GET /templates` | 列表 item 的字段是 `templateID`、`names[]`、`aliases[]`、`buildStatus`。**没有 `name` 字段** |
| WebSocket | 硬上限 **58.0 s**，之后 code `1006`。心跳无效 |
| 暂停 | `POST /sandboxes/{id}/pause` → `204`，**实测 35.0 s 才到 `paused`**（PoC 当天是 6.3 s） |
| 恢复 | `POST /sandboxes/{id}/resume` → 但**网关会阻塞到 HTTP 客户端超时** |
| 私有流量 | `network:{allowPublicTraffic:false}` + `e2b-traffic-access-token` 头 |
| 端口 | `49983` 保留给 envd；`8000` = kortix-agent，`6901` = voxl 桌面，`3211` = HTML 预览 |

### 0.4 硬约束（违反即打回）

1. **Platinum 路径零回归。** 任何改动都不能让 Platinum 的 create / proxy / pause / resume / 模板构建行为发生变化。
2. **实验性代码必须 flag 门控且默认关闭。** 参考 `apps/api/src/platform/providers/cn-e2b-env-inject.ts` 的写法：`CN_SANDBOX_ENV_INJECT=1` 才开，开关关闭时连一次 DB 查询都不做。
3. **不要提 PR 到 `kortix-ai/CompanyOS`。** 本地 `dev` 分支提交可以。
4. **不要把真实 ID、密钥、账号写进任何 tracked 文件。** 本文件用 `<template_id>` 之类的占位符。
5. **不要跑全量测试。** 只跑 `pnpm --filter kortix-api test <具体文件>`。

### 0.5 工作树里的实验已合入本地 `dev`

原未提交的方案 B 实验代码（`apps/api/src/config.ts`、`apps/api/src/platform/providers/cn-e2b.ts`、`apps/api/src/platform/providers/cn-e2b-env-inject.ts`）已随 `ff076e9d29` 与 `6aa122ac53` 提交到本地 `dev`（仍由 `CN_SANDBOX_ENV_INJECT=1` 默认关闭门控）。`6aa122ac53` 同时修复了 env-inject 的 Bug A（保留完整 `KORTIX_DESKTOP_ALLOWED_HOSTS` allowlist）与 Bug B（重启 `kortix-desktop`），真机复测 `GET /p/<ext>/6901/` 由 `403` 变为 `200`。

---

## 1. 缺陷清单

严重度：`P0` = 用户可见功能坏；`P1` = 特定路径坏；`P2` = 潜伏/代码卫生。

---

### 缺陷 1 — `normalizeTemplateItem` 读错字段，按名字查模板恒 404

**严重度：P0**（`myKortix` 会话完全无法创建）  
**状态：已修复并真机验证（`484b487fa5`）** — `cn-e2b-aliyun-openapi.ts` 已解析 `names[]` 与 `aliases[]`，`getTemplate()` 404 兜底按 `templateId` / `name` / `names[]` / `aliases[]` 匹配；单测（`cn-e2b-aliyun-openapi.test.ts`）与 `cn-hangzhou` 真机模板查询均通过。

**现象（实测）**

```
<template_id_1>                     200 {"templateID":"<template_id_1>",...}
kortix-cn-e2b-dev                        200 {"templateID":"<template_id_1>",...}
kortix-mykortix-dev-1f749db600735e0b     404 {"code":404,"message":"template not found"}
```

同一个 `GET /templates/{x}` 路由，`kortix-cn-e2b-dev` 正常，hash 名 404。

**根因**

`apps/api/src/snapshots/providers/cn-e2b-aliyun-openapi.ts:454-476`

```ts
function normalizeTemplateItem(item: Record<string, unknown>): AliyunTemplateRecord | null {
  const templateId = String(item.templateID ?? item.templateId ?? item.id ?? '').trim();
  const aliases = Array.isArray(item.aliases) ? item.aliases.map(String) : [];
  const name = String(item.name ?? item.alias ?? aliases[0] ?? templateId).trim();
  //                       ^^^^ 阿里云不返回这个字段      ^^^^^^^^^^ 只有 aliases 非空才命中
  ...
  return {
    templateId: templateId || name,
    name: name || templateId,   // ← 别名存在时 name = 别名；别名数组为空时 name = templateId
    ...
  };
}
```

阿里云列表 item 的真实形状（实测）：

```json
{"templateID":"<template_id_2>","names":["kortix-mykortix-dev-1f749db600735e0b"],"buildStatus":null,"cpuCount":4,"memoryMB":8192,"diskSizeMB":null}
```

**只有 `names[]`，没有 `aliases[]`，没有 `name`。** 所以 `name` 退化成 `templateId`。

于是 `getTemplate(hash名)` 拿到 404 后走的 list 兜底：

```ts
// cn-e2b-aliyun-openapi.ts:366-370
if (res.status === 404) {
  const listed = await this.listTemplates();
  return listed.find((t) => t.templateId === templateIdOrName || t.name === templateIdOrName) ?? null;
}
```

`t.name` 是 `"<template_id_2>"`，`t.templateId` 也是 `"<template_id_2>"`，永远不等于 hash 名 → 返回 `null`。

`kortix-cn-e2b-dev` 之所以能过，是因为那条模板的 item 恰好有 `aliases:["kortix-cn-e2b-dev"]`（我在控制台创建时填的别名），`aliases[0]` 命中了。**这是巧合，不是设计。**

**为什么严重**

`myKortix` 运行时（My Kortix 个人 agent）100% 走 `ensureMyKortixSandboxImage`，它生成的是 hash 名。所以 My Kortix 会话必然创建失败。

**离线可验证的修复**

```ts
const names = Array.isArray(item.names) ? item.names.map(String) : [];
const aliases = Array.isArray(item.aliases) ? item.aliases.map(String) : [];
const name = String(item.name ?? item.alias ?? aliases[0] ?? names[0] ?? templateId).trim();
```

并且 `getTemplate` 的兜底要**同时**匹配 `names` 的每一项，不只是首项。建议把 `AliyunTemplateRecord` 加上 `names: string[]` / `aliases: string[]`，兜底改成：

```ts
return listed.find((t) =>
  t.templateId === templateIdOrName ||
  t.name === templateIdOrName ||
  t.names.includes(templateIdOrName) ||
  t.aliases.includes(templateIdOrName)
) ?? null;
```

**测试**：`apps/api/src/snapshots/providers/cn-e2b-aliyun-openapi.test.ts` 里加两条用例，fixture 直接用上面那两段真实 JSON（一条有 `aliases`，一条只有 `names`）。断言 `getTemplate(hash名).templateId` 正确。

---

### 缺陷 2 — `buildSnapshot` 的返回值被丢弃，`externalTemplateId` 丢失

**严重度：P1**  
**状态：已修复（`dd34af3683`）** — `runtime-images.ts`、`builder.ts` 与 `session-sandbox.ts` 已接住并透传 `externalTemplateId`，单测（`meta-image-build-dedupe.test.ts`）与 Platinum 零回归测试（`platinum.test.ts`）均通过。

**根因**

```
apps/api/src/snapshots/runtime-images.ts:279   await provider.buildSnapshot({...});   // ← 没接返回值
apps/api/src/snapshots/builder.ts:683          if (!swapped) await provider.buildSnapshot({...});
```

契约明确允许返回 `{ externalTemplateId }`：

```ts
// apps/api/src/snapshots/providers/index.ts:104-107
/**
 * ... May return the exact external template id the
 * build produced (Platinum); providers with no external-id concept return void.
 */
buildSnapshot(input: BuildableTemplate, tap?: BuildLogTap): Promise<BuildSnapshotResult | void>;
```

cn-e2b 的 `buildSnapshot` **是**会返回 `externalTemplateId` 的（`snapshots/providers/cn-e2b.ts:244,253,271`），但两个调用点都不接。

**为什么重要**

这不是「cn-e2b 特有」的 bug —— Platinum 那边 `externalTemplateId` 只喂给 `provider-transition`（`provider-transition-runner.ts:559`），而 `runInlineBuild` 走的是另一条路。但 cn-e2b 的 create **只认名字**（`cn-e2b.ts:535-536` 用 `opts.snapshot`），而 `opts.snapshot` 来自 `ensureMyKortixSandboxImage` 生成的 hash 名。于是「模板真实 id」这条信息在从 build 到 create 的路上断了，直接导致缺陷 1 的后果被放大：**就算 getTemplate 修好了，hash 名也不是 templateID，create 仍然可能拿错东西。**

**修复**

把返回值接住，写进 `EnsureSandboxImageResult`（`apps/api/src/snapshots/builder.ts:78-91` 已有 `spec` 字段的先例）：

```ts
export interface EnsureSandboxImageResult {
  // ...
  externalTemplateId?: string | null;
}
```

`runInlineBuild` / `ensureMyKortixSandboxImage` 把 `buildSnapshot` 的 `externalTemplateId` 透传到结果里，`session-sandbox.ts:847` 的 `providerCreateInput.snapshot` 优先用它。

**注意**：这会改变 Platinum 的 `EnsureSandboxImageResult` 形状。Platinum 的 `buildSnapshot` 返回 `{ externalTemplateId }`（`snapshots/providers/platinum.ts:357`），所以透传对它是 no-op（字段已有值就是同一个）。**但你要为 Platinum 补一条回归测试**，证明 `snapshot` 的值没有因此变化。

**测试**：`meta-image-build-dedupe.test.ts` 已经在盯 `ensureMyKortixSandboxImage`，加一条断言 `result.externalTemplateId` 等于 fake provider 返回的值。

---

### 缺陷 3 — `getSnapshotState` 里有一个恒等式三元

**严重度：P2**（死代码，但会误导下一个读代码的人）  
**状态：已修复（`dd34af3683`）** — 已删除 `apps/api/src/snapshots/providers/cn-e2b.ts` 中的冗余三元表达式。

**根因**

```ts
// apps/api/src/snapshots/providers/cn-e2b.ts:133-137
const targetName =
  snapshotName === cfg.defaultTemplate || snapshotName === cfg.myKortixTemplate
    ? snapshotName
    : snapshotName;   // ← 两个分支一样
```

`runtime-images.ts:119` 的注释说 `ensureMyKortixSandboxImage` 删除 snapshot「只在它自己的 build 失败时」，暗示这里做过名字映射。代码里没有。

**修复**

要么删掉三元（`const targetName = snapshotName;`），要么**如果真的需要映射**，在这里实现「hash 名 → 配置的 template 名」的解析。考虑到缺陷 1 和缺陷 2 的修法，我倾向于**直接删掉**，让名字解析集中在一处。

---

### 缺陷 4 — 配额 GC 看不见 cn-e2b 的模板，org 配额会被吃满

**严重度：P1**  
**状态：已修复，单元覆盖（`143551842e`）** — `kortix-mykortix-` 已加入 `MANAGED_PREFIXES`，`SnapshotQuotaIo.pinnedNames` 保护 `cn-e2b` 预置模板；`unit-quota-gc-select.test.ts` 与 `quota-gc-cn-e2b.test.ts` 通过（未在真机把 org 配额打满演练）。

**根因**

```ts
// apps/api/src/snapshots/quota-gc-select.ts:155-164
export const MANAGED_PREFIXES = [
  DEFAULT_PREFIX,          // 'kortix-default-'
  'kortix-tpl-',
  'kortix-wproj-',
  PPWARM_PREFIX,           // 'kortix-ppwarm-'
  SCOPED_PPWARM_PREFIX,    // 'kpp2-'
  APP_DEPLOYMENT_PREFIX,   // 'kortix-app-'
  APP_IMAGE_PREFIX,        // 'kortix-appimg-'
] as const;

export function isManaged(name: string): boolean {
  return MANAGED_PREFIXES.some((p) => name.startsWith(p));
}
```

验证：

```js
isManaged('kortix-mykortix-dev-1f749db600735e0b')  // false
isManaged('kortix-cn-e2b-dev')                     // false
isManaged('kortix-default-abc')                    // true
```

`reconcileCnE2bTemplateQuota()` 确实接进了 `maintenance.ts:487`，也用了 `platinumOrgBudget(config.CN_SANDBOX_TEMPLATE_QUOTA)`（默认 100），但 `selectSnapshotsToReap` 第一步就是 `all.filter((s) => isManaged(s.name))` —— **cn-e2b 的所有模板名都不在名单里，`managedCount` 恒为 0，`doomed` 恒为空。**

这和 `quota-gc-select.ts:102-107` 里记的 2026-09-27 那次事故（`kortix-app-` 不在 `MANAGED_PREFIXES`，39/99 配额被占）是**同一个 bug 的第二次发生**。

**修复**

`kortix-mykortix-` 必须加进 `MANAGED_PREFIXES`。`kortix-cn-e2b-dev` / `kortix-cn-e2b-<project>` 这类「用户显式命名」的模板要不要收？

我的判断：
- `kortix-mykortix-*` 是**内容寻址**的（`myKortixSnapshotName(contentHash)` 每次 deploy 换名），必须收，走 rule 4（保留最新 12 个）。
- 显式命名的 `CN_SANDBOX_TEMPLATE` / `CN_SANDBOX_MYKORTIX_TEMPLATE` 是**用户配置的 pinned 模板**，应该走 rule 5 的 idle 门（7 天未用才收），并且 `referenced` 里要有保护——但 `referenced` 读的是 `sandbox_templates.provider_snapshot_name`，cn-e2b 的预置模板**不在那张表里**。

所以最稳的改法是给 `SnapshotQuotaIo` 加一个可选的 `pinnedNames(): Promise<Set<string>>`，cn-e2b 的实现返回 `{cfg.defaultTemplate, cfg.myKortixTemplate}`，`selectSnapshotsToReap` 把它并进 `pinned`。

**测试**：`quota-gc-select.test.ts` 加两条：`kortix-mykortix-dev-<hash>` 在压力下被选进 `doomed`；配置里的 pinned 模板名不被选。

---

### 缺陷 5 — `stopTimeoutMs` = 15 s，但实测 pause 要 35 s

**严重度：P0**（用户点 Stop 会拿到 502）  
**状态：已修复并真机验证（`ff076e9d29`）** — `cn-hangzhou` 真机实测 `POST /stop` → **`200` in `12.3s`**（不再因 15 s 阈值误报 502）。

**根因**

```ts
// apps/api/src/platform/providers/cn-e2b.ts:291
this.stopTimeoutMs = deps.stopTimeoutMs ?? 15_000;
```

`stop()` 的轮询循环（`:794-803`）在 15 s 后抛：

```ts
throw new Error(
  `[cn-e2b] stop for ${externalId} did not reach paused within ${this.stopTimeoutMs}ms (last state: ${lastStatus})`,
);
```

而 `POST /sandboxes/{id}/pause` 本身要 **35.0 s** 才让状态变 `paused`（实测日志：`pause -> 204 35.041492s` / `paused`）。

产品侧 `apps/api/src/projects/session-lifecycle/stop.ts:178-205` 的 `settleStop` 会重试一次，第二次再失败就返回 `502 {error: "...did not reach paused within 15000ms..."}`。

**为什么 PoC 没抓到**

PoC 当天（2026-12-06）pause 是 6.3–6.5 s。这 5 倍劣化是**阿里云侧**的变化，不是我们的回归。`phase-1-acceptance.md` 里「`stop()` pauses to `state: paused` in `6.3-6.5 s` (`< 15 s`)」这条断言已经过时。

**修复**

```ts
this.stopTimeoutMs = deps.stopTimeoutMs ?? 120_000;   // 2 分钟，绑到 request deadline 之外
```

同时把 `POST /pause` 那次 HTTP 调用的 `timeoutMs: 30_000`（`:780`）提上去 —— 35 s 的 pause 已经**超过**这个客户端超时了，所以实际上现在连 `204` 都拿不到，会先抛 `AbortSignal.timeout`。

**关键点**：`stop.ts` 里 `provider.stop()` **本身**没有外部预算包裹（`within()` 只包住它前面的 `flushDriveSyncBeforeStop`）。所以 provider 内部的 `stopTimeoutMs` 就是唯一的等待上限 —— 调大它才能让 stop 成功，调大不会撑爆 HTTP 请求以外的任何东西。但要注意：HTTP 请求本身受 `request_deadline`（25 s）约束，而 `/v1/projects/:id/sessions/:sid/stop` 不在 `EXEMPT_FRAGMENTS` 里。**所以真正的修法是：provider 的 pause 调用改成 fire-and-forget + 由后台 reconciler 收尾，而不是把 25 s 的 HTTP 请求拉长到 120 s。** 先把 `stopTimeoutMs` 提到 120 s 让 provider 层正确，再评估路由层是否需要异步化。

**测试**：`apps/api/src/platform/providers/cn-e2b.test.ts` 里 mock 一个 35 s 才 `paused` 的 provider（用 fake timers），断言 `stop()` 正常返回而不是抛错。

---

### 缺陷 6 — `start()` 的 resume 调用阻塞超过 30 s

**严重度：P1**  
**状态：已修复并真机验证（`ff076e9d29`）** — fire-and-forget + `getStatus` 轮询上线后，`cn-hangzhou` 真机实测 `POST /start` → **`200` in `0.2s`**，**`3.4s`** 到达 `running`。

**根因**

```ts
// apps/api/src/platform/providers/cn-e2b.ts:700-704
let res = await this.requestJson<E2bSandboxRecord>(cfg, `/sandboxes/${encodedId}/resume`, {
  method: 'POST',
  body: { timeout: backstopSec },
  timeoutMs: 30_000,          // ← 客户端 30 s 超时
});
```

**实测**：`POST /sandboxes/<id>/resume` 在网关侧阻塞到客户端放弃：

```
[cn-e2b] POST /sandboxes/sbx-.../resume failed: The operation timed out.
```

但沙箱**实际 8.9 s 就起来了**（`wake total=8949ms provider-start=+8815ms`）。也就是说：resume 是一次「发出去就返回 204 很快」的调用，但**阿里云网关把它当成同步阻塞调用**，一直 hold 到你超时。

**修复方向**

resume 是幂等的。三个选项，按推荐排序：

1. **fire-and-forget + 轮询**：`timeoutMs: 5_000` 发出去，捕获超时当作「已提交」，然后靠已有的 `getStatus` 轮询循环（`:750-769`）等 `running`。这最贴合现有代码结构。
2. 换成 `POST /v2/sandboxes/{id}/connect`（`:706` 已有这个 fallback）。
3. 把 `timeoutMs` 提到 120 s。**不推荐** —— 白白占住一个请求。

**测试**：mock fetch 让 `/resume` 抛 `AbortSignal.timeout`，断言 `start()` 仍然通过轮询拿到 `running` 并成功返回。

---

### 缺陷 7 — `create()` 完全忽略 `resourceSpec`

**严重度：P1**（App 机器规格被静默丢弃）  
**状态：已真机确认为无效路径（`cn-hangzhou` 2026-12-07 实测）**

**真机实测输出**：

```text
请求 cpuCount=2 memoryMB=4096 diskSizeMB=30720
实际 {"cpuCount":4,"memoryMB":8192,"diskSizeMB":15360}
```

阿里云 `POST /sandboxes` 对带 `cpuCount` / `memoryMB` / `diskSizeMB` 的请求返回 `201`，但静默忽略这三个字段，实际仍按模板固化规格启动。

**当前处理与 follow-up**：

- `apps/api/src/platform/providers/cn-e2b.ts` 的 `create()` 保留这三个字段（零成本，且已加注释标明真机实测被忽略；若阿里云未来开放按次覆盖可自动生效）。
- **`resourceSpec` 唯一真实出路是「每个规格建一个模板」（记为 follow-up，暂不实现）。**

**原根因记录**

```
$ grep -c resourceSpec apps/api/src/platform/providers/cn-e2b.ts
0
$ grep -c resourceSpec apps/api/src/platform/providers/platinum.ts
4
```

契约（`contract.ts:107-112`）说：

```ts
/** Provider-normalized App machine limits. Session snapshots retain their existing limits. */
resourceSpec?: { cpuCores: number; memoryGb: number; diskGb: number };
```

Platinum 在 `platinum.ts:740-745` 用了：

```ts
if (opts.resourceSpec) {
  createBody.cpu = opts.resourceSpec.cpuCores;
  createBody.ram_mb = Math.round(opts.resourceSpec.memoryGb * 1024);
  createBody.disk_gb = opts.resourceSpec.diskGb;
}
```

cn-e2b 的 `create()` 从头到尾没读。所以用户在 App 里设的 CPU / 内存 / 磁盘**被静默丢弃**，只有模板自带的规格生效。

**原离线修法（已执行并被真机验证推翻假设）**

`POST /sandboxes` 的 body 已在 `ff076e9d29` 加上 `cpuCount` / `memoryMB` / `diskSizeMB`。真机已确认阿里云在 `201` 时忽略这三个字段，因此保留字段作为前向兼容（附注释），后续以「每规格建一个模板」作为 follow-up 落地。

---

### 缺陷 8 — drive-sync 路径鉴权与路径归一化不一致（Phase 3 第 5 项部分通过的根因）

**严重度：P1**  
**状态：已修复并真机验证（`c7b0b65030`）** — 真机实测越界路径返回 `403 path_outside_mount`，不存在路径返回 `404 path_not_found`，`kortixd` 侧不再出现 `[drive-sync] cycle failed ... 404` 死循环。

**现象（实测）**

带 session sandbox 凭据请求：

```
GET .../drive-sync/<driveId>/files?path=/Users/cn-e2b-test   → 404 path_not_found   （正确）
GET .../drive-sync/<driveId>/files?path=/Users              → 404 Drive not found    （错误）
GET .../drive-sync/<driveId>/files?path=/                   → 404 Drive not found    （错误）
```

daemon 侧日志：`[drive-sync] cycle failed ... 404` 死循环，`/workspace` 永远空。

**根因**

```ts
// apps/api/src/projects/routes/session-drive-sync.ts:107-109
if (!isUuid(driveId) || !syncMountAllows(scope.mounts, driveId, path, 'read')) {
  return refuse(c, 404, 'Drive not found');   // ← 把「路径越界」和「drive 不存在」混成同一个 404
}
```

```ts
// apps/api/src/drives/sync.ts:37-41
export function pathWithin(path: string, dir: string | undefined): boolean {
  if (!dir || dir === '/') return true;
  const base = dir.endsWith('/') ? dir.slice(0, -1) : dir;
  return path === base || path.startsWith(`${base}/`);
}
```

```ts
// apps/api/src/drives/access.ts:28-34
export function normalizeDrivePath(raw: string | undefined | null): string | null {
  const value = (raw ?? '/').trim() || '/';
  ...
  return `/${segments.join('/')}`;   // 根路径归一成 '/'
}
```

挂载点 `subdir` 是 `/Users/cn-e2b-test` 这种具体目录。`pathWithin('/Users', '/Users/cn-e2b-test')` → `false`，`syncMountAllows` 返回 `false`，于是 `driveFor` 走 `Drive not found`。

**但这个 404 是错的**，原因有二：

1. **语义错**：drive 明明存在，只是这个路径不在挂载范围内。正确的响应是 `403` 或 `400 path_outside_mount`，不是 `Drive not found`。
2. **daemon 无法自愈**：daemon 拿到 `Drive not found` 会认为整个 drive 丢了，于是**每个 cycle 重试**。如果它拿到的是「路径越界」，它会跳过这个路径。这就是 `[drive-sync] cycle failed ... 404` 死循环的成因。

**修复**

把两种拒绝分开：

```ts
if (!isUuid(driveId)) return refuse(c, 400, 'Invalid drive id');
const drive = await getDrive(driveId);
if (!drive || drive.accountId !== scope.accountId) return refuse(c, 404, 'Drive not found');
if (!syncMountAllows(scope.mounts, driveId, path, 'read')) {
  return c.json({ error: 'Path is outside this session\'s mount', code: 'path_outside_mount' }, 403);
}
```

注意要用 `code` 而不是只给文案，daemon 才能分支。

**同时确认**：daemon 侧（`kortixd`）拿到 `path_outside_mount` 后是否跳过而不是重试。这条要看 `apps/kortix-sandbox-agent-server/` 下的 drive-sync 循环。

---

### 缺陷 9 — Drive 写操作超过 25 s 请求上限

**严重度：P1**  
**状态：豁免已实现且边界单测验证；真机未在 MinIO 触发 25 s（需真阿里云 OSS 复现）**

- `c7b0b65030` 已将 `/v1/drives` 纳入 deadline 豁免；`apps/api/src/middleware/request-deadline.test.ts` 与 `apps/api/src/__tests__/unit-request-deadline.test.ts` 已验证 `/v1/drives` 豁免且 `/v1/drives-other` 仍受 25 s 边界限制。
- 真机环境使用本地 MinIO，未触发 25 s 请求超时（需要接入真实阿里云 OSS 才能复现慢删路径）。
- **Follow-up**：把 `DELETE /files` 改成 `202` 异步作业（目前靠豁免硬扛）。

**现象（实测）**

```
DELETE /v1/drives/<id>/files   → 503 request_deadline 25.006s
GET    /v1/drives              → 503 request_deadline 25.006s
```

**根因**

`apps/api/src/middleware/request-deadline.ts:44-49` 默认 25 s，`app.use('/v1/*', requestDeadline)`（`http-middleware.ts:373`）。`/v1/drives` 不在 `EXEMPT_PREFIXES`，也不在 `EXEMPT_FRAGMENTS`。

对象存储的删除要遍历 + 打 S3，冷路径可能真的超过 25 s。

**修复**

两个方向，**建议都做**：

1. 把 `/v1/drives` 加进 `EXEMPT_FRAGMENTS` —— 但**先量**，别学 `quota-gc-select.ts` 里那次「豁免太宽」的教训。
2. 更好的做法：把 `DELETE /files` 变成异步作业（返回 `202` + 作业 id），因为对象存储的批量删除天然是异步的。

第 2 条是本仓库「`request_deadline` 是预期内的降级」这条设计哲学的延伸，但工作量大。**先做 1 让用户能用，把 2 记成 follow-up。**

---

### 缺陷 10 — reaper 不按 `ALLOWED_SANDBOX_PROVIDERS` 过滤

**严重度：P1**（多 provider 部署下会误杀）  
**状态：已修复（`215897d777`）— 仅单元覆盖，未真机演练（需两个 API 实例共享真库并行跑）**

**现象（实测）**

一个 `ALLOWED_SANDBOX_PROVIDERS=platinum`（且没有 cn-e2b key）的 API 实例，它的 reaper 把 cn-e2b 的沙箱判成 `provider_reported_removed`，4–10 s 内把会话标成 `failed (runtime_gone)`。

我当时的规避手段是给测试 API 单开一个数据库（`kortix_cn_acceptance`），把两个实例的 reaper 隔开。**这是绕过，不是修复。**

**根因**

`apps/api/src/projects/reaping/box-reaper.ts` 的 `reconcileNotRunningSandbox` 里没有任何 `config.isProviderEnabled(...)` / `ALLOWED_SANDBOX_PROVIDERS` 判断。`listManagedRunningSandboxes` 的 provider 实现里有 `kortix.env` 过滤（`box-reaper.ts:317` 注释），但那是 env 不是 provider。

**修复**

在 `reconcileNotRunningSandbox` 入口加：

```ts
if (!config.isProviderEnabled(row.provider)) return;  // 本实例不管这个 provider
```

**测试**：`box-reaper.test.ts` 加一条：`ALLOWED_SANDBOX_PROVIDERS=platinum` 时，cn-e2b 的行不被触碰。

---

### 缺陷 11 — 阿里云丢弃 `envVars`（已知，方案 B 已实现且验证通过，含 `6aa122ac53` Bug A+B 修复）

**严重度：P0**（已绕过并补齐桌面 allowlist 与重启）

这条**已经修了**，记录在此是为了让你知道为什么 `cn-e2b-env-inject.ts` 存在，以及它的替代方案是什么。

- **Bug A + Bug B 真机修复（`6aa122ac53`）**：
  - **Bug A**：`buildCnE2bBootEnv` 原本用裸 `CN_SANDBOX_DOMAIN` 覆盖了 API 已算好的 `KORTIX_DESKTOP_ALLOWED_HOSTS`（丢掉默认域名与前导点），已改为保留完整 allowlist。
  - **Bug B**：`buildInjectScript` 原本只重启 daemon entrypoint，未重启 `kortix-desktop`，导致 `voxl` 持旧 `--allowed-hosts`；现同步停止并带完整 env 重启 `kortix-desktop`。
  - **真机实测（`cn-hangzhou` 2026-12-07）**：`GET /p/<ext>/6901/` 由 `403` 变为 **`200`**，`voxl` argv 包含 `.cn-hangzhou.sandbox.aliyuncs.com`。

**现象**：`POST /sandboxes` 静默丢弃 `envVars` / `envs` / `environment` / `metadata`。guest 进程环境里一个都没有。

**后果链**：daemon 缺 `KORTIX_TOKEN` / `KORTIX_API_URL` / `KORTIX_LLM_BASE_URL` → `pi runtime start failed` → `/kortix/runtime/*` 全 404 → 控制面读 `daemon_503` → 会话卡 `stopped`，沙箱实际健康。

**方案 B（已实现，`CN_SANDBOX_ENV_INJECT=1`）**

`apps/api/src/platform/providers/cn-e2b-env-inject.ts`：用 envd 的 `process.Process/Start`（会带 `envs`）重启模板 entrypoint，把完整会话环境塞进去。

**已验证通过**：`[cn-e2b] env inject: daemon restarted with the session environment` → `[boot] proxy up; pi runtime ready` → `runtimeReady: true` → transcript 拿到 `CN_E2B_FINAL_OK`。

**方案 A（更干净，推荐你做）**

把环境写进**模板的 `startCommand`**。控制台明确说「镜像入口：系统不会执行镜像的 ENTRYPOINT/CMD」，执行的是 startCommand。所以：

```sh
if [ "$(id -u)" -eq 0 ]; then
  KORTIX_TOKEN="$KORTIX_TOKEN" ... /usr/local/bin/kortix-entrypoint --cn-e2b-background
else
  sudo -n -E ... 
fi
```

问题：**每次会话的环境变量都不同**（token、sessionID），而模板是共享的。所以方案 A 只能走「每个会话一个模板」，代价不可接受。

**结论**：方案 B 是当前唯一可行的。如果你的目标是清理，把方案 B 从 `cn-e2b.ts` 的 `create()` 里抽干净，加上完整的单测（`buildInjectScript` 的 shell 转义是重点：`shellQuote` 处理含单引号的值）。

---

## 2. 验证状态总表（已真机验证 vs 仍未验证）

以下是 `phase-1-acceptance.md` / `phase-3-browser-e2e-acceptance.md` 及本轮缺陷复测后的准确状态（**未验证项保持显式未验，不当成已通过**）：

| 项 | 状态 | 实测输出 / 备注 |
|---|---|---|
| C1 Tier A — PTY 48 s 无缝双 socket 交换 | **已真机验证（`cn-hangzhou`）** | `open 117ms`, `t=65999ms readyState=1 OPEN`, `T0_alive` & `T70_alive` same shell PID across `58s` cut, `0` `1006` |
| C2 — HTML 预览 `content-disposition` 剥离 | **已真机验证（`cn-hangzhou`）** | `GET :3211/` `content-disposition` absent, `content-type` preserved, inline render |
| 缺陷 1 — `names[]`/`aliases[]` 模板查询 | **已真机验证（`484b487fa5`）** | 按 hash 名查模板正常 |
| 缺陷 2+3 — `externalTemplateId` 透传 / 去死三元 | **已修复 + 单元/回归验证（`dd34af3683`）** | `meta-image-build-dedupe.test.ts` + Platinum 零回归通过 |
| 缺陷 5 — `stop()` pause 超时 | **已真机验证（`ff076e9d29`）** | `POST /stop` → `200` in `12.3s` |
| 缺陷 6 — `start()` resume 阻塞超时 | **已真机验证（`ff076e9d29`）** | `POST /start` → `200` in `0.2s`, `3.4s` to `running` |
| 缺陷 7 — `POST /sandboxes` `resourceSpec` 三个字段 | **已真机确认为无效路径** | 请求 `cpuCount=2 memoryMB=4096 diskSizeMB=30720` → 实际 `{"cpuCount":4,"memoryMB":8192,"diskSizeMB":15360}`；保留字段并加注释，follow-up 为每规格建一个模板 |
| 缺陷 8 — `drive-sync` 路径鉴权与 daemon 恢复 | **已真机验证（`c7b0b65030`）** | `403 path_outside_mount` / `404 path_not_found` / 无 daemon 死循环 |
| 缺陷 9 — `/v1/drives` 25 s deadline 豁免 | **单测验证；真机未触发** | `/v1/drives` 豁免 + `/v1/drives-other` 受限单测通过；本地 MinIO 未触发 25 s，需真阿里云 OSS 复现；follow-up: `DELETE /files` 改 `202` 异步作业 |
| 缺陷 10 — reaper 按 `ALLOWED_SANDBOX_PROVIDERS` 过滤 | **仅单元覆盖，未真机演练** | `215897d777` 单测通过；需两个 API 实例共享真库并行跑才能真机演练 |
| 缺陷 11 Bug A+B — `env-inject` allowlist + `kortix-desktop` 重启 | **已真机验证（`6aa122ac53`）** | `GET /p/<ext>/6901/` `403` → `200` |
| C4 — `CN_SANDBOX_AUTO_RESUME=false` 的完整代理路径 | **未验证** | 只验了默认 `true` |
| C6 — 完整 CompanyOS 镜像的所有断言 | **部分（规格清单未逐项核对）** | `kortix-cn-e2b-dev` 模板 ready 了，但「4 vCPU / 8 GiB / 20 GiB 磁盘」等逐项规格断言仍未全勾 |
| 非阿里云 preset（`tencent-ags` / `ppio` / 等） | **未验证** | 共用 `create()` 代码路径，从未真机跑过 |
| 阿里云 OSS 真机（而非本地 MinIO） | **未验证** | Drives 只验了 MinIO，真实 OSS 冷路径与 25 s deadline 均未真机实测 |
| ACR Enterprise 实例 | **未验证 / 不存在** | `cn-hangzhou` 只有 Personal 版，官方标注「不适合稳定生产构建」 |

---

## 3. 建议的修复顺序

1. **缺陷 1**（`names` 字段）—— 一条改动，挡住 My Kortix 全线，最高性价比。
2. **缺陷 5 + 6**（超时）—— 纯常量 + 重试策略，零风险，修完 Stop/Wake 立刻可用。
3. **缺陷 10**（reaper 过滤）—— 三行，防误杀。
4. **缺陷 4**（配额 GC）—— 不修的话，跑一段时间后 org 配额满，所有构建失败。
5. **缺陷 8 + 9**（drive-sync 404 + 25 s deadline）—— 修完 Phase 3 第 5 项才算真通过。
6. **缺陷 2 + 3**（返回值 + 死代码）—— 和 1 一起做。
7. **缺陷 7**（`resourceSpec`）—— 最后做，因为需要真机确认字段名。

---

## 4. 每条修完的验收标准

- `pnpm --filter kortix-api typecheck` 退出 0
- `pnpm --filter kortix-api lint` 无新增错误（`apps/api/eslint-suppressions.json` 不许变大）
- 新增的单测文件单独跑通：`pnpm --filter kortix-api test <file>`
- **Platinum 零回归**：改动涉及 `runtime-images.ts` / `builder.ts` / `quota-gc-select.ts` 的，必须附上
  ```
  pnpm --filter kortix-api test src/platform/providers/platinum.test.ts \
    src/snapshots/meta-image-build-dedupe.test.ts \
    src/snapshots/quota-gc-select.test.ts
  ```
  的真实输出
- 回复里**逐条**写：改了哪个文件、哪一行、为什么、测了什么、哪一项你**没法**验（比如阿里云字段）

---

## 5. 联系点

- 真机验收证据：`output/cn-e2b-acceptance/`（gitignored，本机）
- 阿里云行为原始记录：`.agents/skills/learnings/work/cn-sandbox/poc-aliyun-hangzhou.md`（§7 是 Phase 1 的真机结果）
- 相关 learnings：`.agents/skills/learnings/entries/2026-12-06T162122Z-send-top-level-autopause-and-autoresume-on-e2b-rest-post-san.md`
