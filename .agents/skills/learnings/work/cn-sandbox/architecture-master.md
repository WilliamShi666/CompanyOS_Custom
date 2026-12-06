---
title: "Master Architecture: CompanyOS Domestic Sandbox Dual Execution Path"
status: stage-0-design
owner: platform
baseline: "dev @ 09b39d6ac0"
updated: 2026-12-07
---

# Master Architecture: Domestic Sandbox & Platinum-Free Storage Dual Execution Path

> **Baseline**: Repository `/mnt/d/CompanyOS`, branch `dev` @ `09b39d6ac0`. Every file path, symbol, and line reference is verified against disk source.
> **Scope**: Dual execution path adding **`cn-e2b`** (Alibaba Cloud ACS Agent Sandbox Express `cn-hangzhou` primary + multi-vendor E2B presets) and **`ObjectDriveStorageBackend`** (OSS/MinIO + PostgreSQL) while keeping **Platinum 100% intact**.

---

## 1. Master System Topology

```text
+--------------------------------------------------------------------------------------+
|                       Clients (Single UI / Single Protocol)                          |
|  [apps/web + packages/ui]      [Kortix Chrome Ext]     [kortix CLI]   [CN Channels]  |
|  Desktop(6901) / PTY(8000)     /v1/chrome/ws +         REST + WS      Feishu/Ding/   |
|  Preview(3211,3210,*) / Drives /v1/p/<id>/8000/chrome                 WeCom          |
+------------------------------------------+-------------------------------------------+
                                           | HTTPS / WSS (Wildcard *.p.<domain> + API)
                                           v
+--------------------------------------------------------------------------------------+
|                           apps/api (Control Plane + Data Proxy)                      |
|                                                                                      |
|  +--------------------------------------------------------------------------------+  |
|  | sandbox-proxy (Provider-Agnostic)                                              |  |
|  | - backend.ts: loadSandbox -> resolveSandboxIngress -> buildSandboxUpstreamHdrs |  |
|  | - forward/retry.ts: delegates status/errors to provider.classifyProxyResponse  |  |
|  | - preview-response.ts: strips gateway attachment disposition when cap enabled  |  |
|  | - ws-proxy.ts: keepalive + proactive 48s upstream rotation (cn-e2b <58s cut)   |  |
|  +---------------------------------------+----------------------------------------+  |
|                                          |                                           |
|  +----------------------------+  +-------+-------------------+  +-----------------+  |
|  | Routing & Transitions      |  | SandboxProvider &         |  | DriveStorage    |  |
|  | - provider-precedence.ts   |  | SandboxProviderAdapter    |  | Backend Facade  |  |
|  | - provider-balancer.ts     |  | ('platinum'|'daytona'|    |  | drives/volumes  |  |
|  | - provider_transitions     |  |  'cn-e2b')                |  | + memory/ops    |  |
|  +----------------------------+  +----+------------------+---+  +---+---------+---+  |
+---------------------------------------|------------------|----------|---------|------+
                                        |                  |          |         |
               +------------------------+                  |          |         +---------------------+
               | Path 1: Platinum (100% Intact)            | Path 2A: Domestic Cloud (`cn-e2b`)       |
               v                                           v          |                               v
+-----------------------------------+     +---------------------------+----+        +-----------------------------------+
| Platinum Control Plane & Edge     |     | Alibaba Cloud ACS Express      |        | Domestic Object + Metadata Store  |
| - PlatinumProvider                |     | (or Tencent AGS/PPIO/Cube/...) |        | - ObjectDriveStorageBackend       |
| - PlatinumAdapter (from-patch)    |     | - CnE2bProvider (E2B REST)     |        |   reuses object-store/s3.ts       |
| - PlatinumDriveStorageBackend     |     | - cnE2bProvider (Aliyun        |        |   (@aws-sdk/client-s3)            |
|   (/v1/volumes/* + native mount)  |     |   OpenAPI sandbox20260820+ACR) |        |   -> Aliyun OSS / MinIO blobs     |
| - WorkspaceVolume (kws-<sid>)     |     | - Private ingress:             |        | - PostgreSQL (kortix schema):     |
+-----------------------------------+     |   e2b-traffic-access-token     |        |   drive_entries, drive_commits,   |
                                          | - Deep sleep: pause/autoResume |        |   drive_entry_versions,           |
   [Path 2B Reserved — Post-Phase 3]      +---------------+----------------+        |   drive_uploads                   |
   OpenSandbox K8s (Kata/Kuasar/ARM64)                    |                         +-----------------------------------+
                                                          | HTTPS/WSS (8000,6901,3211,...)       ^
                                                          v                                      | KORTIX_DRIVE_SYNC=1
                                          +------------------------------------------------------+--+
                                          | Ubuntu 24.04 Gen-2 Sandbox (4C/8G/20G+)                 |
                                          |  PID 1: /usr/sbin/init (systemd)                        |
                                          |  PID N: /usr/bin/envd (:49983 RESERVED — untouched)     |
                                          |  Start Cmd (root or uid 1000 -> sudo -n):                 |
                                          |    kortix-entrypoint -> kortix-agent (:8000)            |
                                          |      + PTY WS + Chrome Bridge (127.0.0.1:9333)          |
                                          |      + DriveSyncService (KORTIX_DRIVE_SYNC=1 -> API)    |
                                          |      + llm-proxy (:4319) + egress-shim (:4321)          |
                                          |      + Xvfb + XFCE + PulseAudio + voxl (:6901)          |
                                          |      + static-web (:3211 / :3210)                       |
                                          |      + 6 Harnesses (Roys Alpha/Pi/Claude/Codex/dsh/     |
                                          |        Hermes) + HarnessMcpBridge                       |
                                          +---------------------------------------------------------+
```

---

## 2. Locked Canonical Contract (`[contract-lock]`)

All architecture, implementation spec, and QA acceptance documents bind to these exact identifiers:

### 2.1 Provider Identifier & DB Enum (Single Spelling Everywhere)

- **Canonical provider string**: `'cn-e2b'` (hyphenated — never `'cn_e2b'`). `'opensandbox'` is reserved for future Route B (not added in Phase 0).
- **DB enum** (`packages/db/src/schema/kortix.ts:68`):
  ```ts
  export const sandboxProviderEnum = kortixSchema.enum('sandbox_provider', [
    'daytona',
    'platinum',
    'e2b',
    'cn-e2b',
  ]);
  ```
- **Lockstep registries**:
  - `packages/api-contract/src/index.ts:157`: `SANDBOX_PROVIDERS = ['platinum', 'daytona', 'cn-e2b'] as const`
  - `apps/api/src/config.ts:50,1199`: `SandboxProviderName = 'platinum' | 'daytona' | 'cn-e2b'`, `KNOWN_PROVIDERS = ['platinum', 'daytona', 'cn-e2b'] as const`
  - `apps/api/src/platform/providers/contract.ts:6`: `ProviderName = 'platinum' | 'daytona' | 'cn-e2b'`
  - `apps/api/src/snapshots/providers/index.ts`: registers `cnE2bProvider` (`id: 'cn-e2b'`)
  - `packages/ui/src/internal/lib/sandbox-providers.ts`: `PROVIDER_LABEL['cn-e2b'] = 'Domestic Cloud (cn-e2b)'`

### 2.2 `SandboxProvider` Contract Extensions (`apps/api/src/platform/providers/contract.ts`)

```ts
export interface SandboxProviderCapabilities {
  workspaceVolumes: boolean;           // platinum: true,  cn-e2b: false
  nativeDriveMounts: boolean;          // platinum: true,  cn-e2b: false
  liveVolumeAttach: boolean;           // platinum: true,  cn-e2b: false
  binaryPatchSwap: boolean;            // platinum: true,  cn-e2b: false
  appVolumes: boolean;                 // platinum: true,  cn-e2b: false (Phases 0-2)
  wsKeepaliveMs?: number;              // default PREVIEW_WS_KEEPALIVE_MS (25_000)
  wsMaxLifetimeMs?: number;            // cn-e2b: 58_000
  wsProactiveRotateMs?: number;        // cn-e2b: 48_000
  stripAttachmentDisposition?: boolean;// cn-e2b: true
  autoResumeOnHttp?: boolean;          // cn-e2b: true
}

export type ProxyResponseClassification = {
  kind: 'edge-refused' | 'port-not-exposed' | 'auth-failed' | 'not-running' | 'dead';
  safeToRetryWrite: boolean;
  reason?: string;
};

// Optional members added to SandboxProvider (Platinum/Daytona unaffected if omitted):
export interface SandboxProvider {
  // ... existing members ...
  readonly capabilities?: SandboxProviderCapabilities;
  isNotRunningResponse?(
    res: Response,
    externalId: string,
  ): Promise<'running' | 'paused' | 'dead' | 'unknown'>;
  isNotRunningError?(err: unknown): boolean;
  classifyProxyResponse?(
    res: Response,
    ctx: { externalId: string; port: number },
  ): Promise<ProxyResponseClassification | null>;
}
```

### 2.3 Canonical Environment Variables (`apps/api/src/config.ts`)

| Group | Variable | Default | Purpose |
|---|---|---|---|
| **Routing** | `ALLOWED_SANDBOX_PROVIDERS` | `'platinum'` | Comma-separated active providers (e.g., `platinum,cn-e2b` or `cn-e2b`). |
| **`cn-e2b` Data Plane** | `CN_SANDBOX_PRESET` | `'aliyun-acs'` | `'aliyun-acs'\|'tencent-ags'\|'ppio'\|'huawei-agentsphere'\|'baidu-ax'\|'ucloud'\|'cubesandbox'\|'custom'` |
| | `CN_SANDBOX_API_KEY` | `''` | E2B-compatible `X-API-Key` secret (required when `'cn-e2b'` is allowed). |
| | `CN_SANDBOX_API_URL` | preset default | Control-plane URL (ACS Hangzhou: `https://api.cn-hangzhou.sandbox.aliyuncs.com`). |
| | `CN_SANDBOX_DOMAIN` | preset default | Preview base domain (ACS Hangzhou: `cn-hangzhou.sandbox.aliyuncs.com`). |
| | `CN_SANDBOX_TEMPLATE` | `''` | Default prebuilt template name/ID fallback. |
| | `CN_SANDBOX_MYKORTIX_TEMPLATE` | `''` | Optional prebuilt My Kortix template override. |
| | `CN_SANDBOX_TEMPLATE_QUOTA` | `100` | Org template cap for snapshot quota GC. |
| | `CN_SANDBOX_PRIVATE_TRAFFIC` | `true` | Passes `network: { allowPublicTraffic: false }` + `e2b-traffic-access-token`. |
| | `CN_SANDBOX_AUTO_RESUME` | `true` | Sends top-level `autoPause: true` + `autoResume: { enabled: true \| false }` on REST `POST /sandboxes` (never nested `lifecycle`, which gateway silently ignores with `201`). |
| | `CN_SANDBOX_WS_ROTATE_MS` | `48000` | Proactive WS upstream rotation (< 58 s ACS hard cut); `0` disables. |
| | `CN_SANDBOX_DEFAULT_CPU` / `_MEMORY_GB` / `_DISK_GB` | `4` / `8` / `20` | Sizes up above ACS default 2C/2G/15G. |
| **`cn-e2b` Build / ACR** | `CN_SANDBOX_ALIYUN_ACCESS_KEY_ID` / `_SECRET` | `''` | Aliyun OpenAPI `sandbox20260820` `CreateTemplate` credentials. |
| | `CN_SANDBOX_ALIYUN_REGION` / `_TEAM_ID` | `'cn-hangzhou'` / `''` | Region and Sandbox Team ID for OpenAPI template creation. |
| | `CN_SANDBOX_ACR_REGISTRY` / `_NAMESPACE` / `_USERNAME` / `_PASSWORD` | `''` | ACR Enterprise image registry target + credentials for custom builds. |
| | `CN_SANDBOX_DOCKER_MIRROR` | `'docker.m.daocloud.io'` | Domestic Docker Hub pull mirror for `CN_MIRROR=1` builds. |
| **Phase 2 Drives** | `KORTIX_DRIVE_STORAGE_BACKEND` | `'auto'` | `'auto'\|'platinum'\|'object'`. `'object'` guarantees 0 Platinum calls. |
| | `KORTIX_DRIVE_S3_BUCKET` / `_REGION` / `_ENDPOINT` / `_PUBLIC_ENDPOINT` | `''` | Reuses `apps/api/src/object-store/s3.ts` (`ObjectStore`). |
| | `KORTIX_DRIVE_S3_FORCE_PATH_STYLE` / `_PREFIX` | `false` / `'drives/'` | `true` for MinIO, `false` for Aliyun OSS virtual-hosted style. |
| | `KORTIX_DRIVE_S3_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY` | `''` | Explicit S3/OSS/MinIO keypair (falls back to AWS SDK chain if empty). |
| | `KORTIX_DRIVE_MAX_BYTES_PER_VOLUME` / `_MAX_FILE_BYTES` | `50 GiB` / `10 GiB` | Local limit enforcement replacing `GET /v1/volumes/limits`. |
| **Apps & Dictation** | `KORTIX_APPS_BASE_DOMAIN` / `NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN` | `''` | Dynamic Apps host suffix replacing hardcoded `.apps.kortix.com`. |
| | `KORTIX_DICTATION_PROVIDER` / `_API_URL` / `_API_KEY` / `_MODEL` | `'platinum'`/`''` | Decouples audio transcription from `PLATINUM_INFERENCE_URL`. |

---

## 3. Architectural Solutions for All 7 PoC Hard Constraints

### 3.1 Constraint 1: 58.0 s Hard WebSocket Disconnect (Code `1006`)

**Observed Fact (`poc-aliyun-hangzhou.md` §3)**: Aliyun ACS gateway terminates every WebSocket at 58.0 s with close code `1006` regardless of traffic or ping intervals (20 s, 45 s, 1 msg/s). `PREVIEW_WS_KEEPALIVE_MS` (`25_000`) cannot extend it.

**Three Affected Channels** (all verified on disk):
1. **Desktop (`voxl:6901`)**: `wss://6901-<id>.<domain>/...` — stateful H.264 stream (SPS/PPS + IDR keyframe emitted on connect; client is `voxl` web UI framed inside `SessionDesktop`).
2. **Terminal PTY (`:8000`)**: `wss://8000-<id>.<domain>/kortix/pty/<ptyId>/connect?cursor=<n>` — cursor-resumable byte stream (`kortix-agent` supports `?cursor=`).
3. **Chrome Bridge (`:8000` -> `127.0.0.1:9333`)**: `wss://8000-<id>.<domain>/kortix/chrome/bridge?ticket=<t>` — JSON-RPC CDP tunnel from extension through preview proxy to in-sandbox loopback `9333`.

**Two-Tier Mitigation Architecture**:

```text
Tier A: Transparent Dual-Socket Upstream Handover (Stateless / Cursor-Resumable: PTY & generic WS)
Browser <=========== Single Long-Lived Client WS (Never Drops!) ===========> apps/api ws-proxy.ts
                                                                                |
  t = 0s .. 48s   [Upstream WS #1 (ACS Gateway)] ------------------------------>+--> kortix-agent:8000
  t = 48s         rotateTimer fires:                                            |
                  1. Dial Upstream WS #2 (fresh cursor / fresh ingress token)   |
                  2. On WS #2 open: buffer incoming client frames during cutover|
                  3. Switch state.upstream = WS #2; flush buffer; close WS #1   |
  t = 48s .. 96s  [Upstream WS #2 (ACS Gateway)] ------------------------------>+--> kortix-agent:8000
                  (Browser never sees 1006; shell session stays live forever)

Tier B: Graceful Proactive Rotation Close + Fast Client Reconnect (Stateful Streams: voxl:6901, Chrome Bridge)
Browser/Ext <------- Client WS -------> apps/api ws-proxy.ts <------- Upstream WS -------> Sandbox
  t = 48s         rotateTimer fires on stateful stream (port 6901 / /kortix/chrome/bridge):
                  1. Close upstream cleanly (avoid 58s 1006 cliff & stale half-open state)
                  2. Close client WS with custom code 4090 ("upstream-rotate")
                  3. Client catches 4090 (or 1006/4500 fallback):
                     - voxl / SessionDesktop: immediate 0ms reconnect (no backoff ladder),
                       keeps last rendered frame on canvas until fresh H.264 IDR keyframe (<300ms)
                     - PTY fallback (if dual-swap fails): classifyPtyClose() treats 4090 as
                       immediate zero-backoff reconnect with last cursor
                     - Chrome extension bridge: treats 4090/1006 as immediate reconnect using
                       existing attachment ticket; kortix-agent re-binds 127.0.0.1:9333
```

**Design rule**: `ws-proxy.ts` reads `proactiveRotateMs` from `ResolvedSandboxIngress.websocket` (set to `config.CN_SANDBOX_WS_ROTATE_MS = 48_000` for `cn-e2b`, `undefined` for Platinum/Daytona — zero behavior change for Platinum!).

### 3.2 Constraint 2: HTTP Gateway `content-disposition: attachment` Injection

**Observed Fact (`poc-aliyun-hangzhou.md` §3)**: ACS HTTP gateway injects `content-disposition: attachment` on preview responses, forcing browsers to download HTML previews instead of rendering them.

**Architecture (`apps/api/src/sandbox-proxy/preview-response.ts` + `forward/upstream.ts`)**:
- When `provider.capabilities?.stripAttachmentDisposition === true`:
  - Inspect upstream `content-disposition` header on `clientResponseHeaders()` for preview ports (`3211`, `3210`, `6901`, and user app ports; skip only when caller explicitly requested a download e.g. `?download=1` or upstream header carries an explicit `filename=` / `filename*=` parameter set by the user's app).
  - If the header is bare `attachment` (regex `/^\s*attachment\s*;?\s*$/i`), **delete** `content-disposition` so the browser renders `text/html`, JS, CSS, SVG, and PDFs inline.
  - Also pass `upstreamHeaders` cleanup cleanly without altering Platinum/Daytona behavior.

### 3.3 Constraint 3: Opt-In Private Preview Auth & `voxl` Host Allowlist

**Observed Fact (`poc-aliyun-hangzhou.md` §3)**: Default ACS sandboxes are publicly reachable on every port (`200`). Passing `network: { allowPublicTraffic: false }` enforces `e2b-traffic-access-token` (`403 AccessDenied` when missing/wrong). Additionally, `apps/sandbox/entrypoint.sh:78` runs `voxl --allowed-hosts="${KORTIX_DESKTOP_ALLOWED_HOSTS:-.aec.local,.daytonaproxy01.net}"`.

**Architecture**:
1. `CnE2bProvider.create()` sends `network: { allowPublicTraffic: false }` when `config.CN_SANDBOX_PRIVATE_TRAFFIC` is `true`.
2. Capture `trafficAccessToken` from create response (or refresh via `GET /sandboxes/{id}`), store in `session_sandboxes.config` (or encrypted provider metadata cache — NEVER logged!), and return `{ 'e2b-traffic-access-token': token }` from `resolveIngress()`.
3. `CnE2bProvider.create()` injects `KORTIX_DESKTOP_ALLOWED_HOSTS=".${domain},.aec.local,.daytonaproxy01.net"` into the sandbox env so `voxl:6901` accepts `6901-<sandbox_id>.<domain>`.
4. On upstream `403` with `AccessDenied` / `e2b-traffic-access-token`, `CnE2bProvider.classifyProxyResponse()` returns `{ kind: 'auth-failed', safeToRetryWrite: true }`, triggering `invalidatePreviewLink()` + token refresh + 1 retry on GET/HEAD.

### 3.4 Constraint 4: Authoritative `isNotRunningResponse()` via Control Plane

**Observed Fact (`poc-aliyun-hangzhou.md` §4)**: Both a paused sandbox (without `autoResume`) and a killed sandbox return HTTP `500` with identical JSON `{"Code":"InternalServerError",...}` (differing only in `x-fc-error-type`).

**Architecture**:
- `CnE2bProvider.classifyProxyResponse(res, { externalId })` checks:
  - `res.status === 404` with `SandboxNotFound` -> `{ kind: 'dead', safeToRetryWrite: false }`.
  - `res.status === 500` with `x-fc-error-type` header present -> invokes `this.isNotRunningResponse(res, externalId)` which queries `GET {CN_SANDBOX_API_URL}/sandboxes/{externalId}` (bounded 3 s timeout, single-flight coalesced per `externalId`):
    - `state === 'paused'` -> returns `'paused'` -> classification `{ kind: 'not-running', safeToRetryWrite: true }` (triggers `wakeSandbox()`).
    - HTTP `404` or `state === 'killed'` -> returns `'dead'` -> classification `{ kind: 'dead', safeToRetryWrite: false }` (marks `sawDeadSignal = true`).
    - `state === 'running'` -> returns `'running'` -> returns `null` (genuine application 500 passes straight through to client!).

### 3.5 Constraint 5: Deep Sleep Pause, Resume & `autoResume` Coordination

**Observed Fact (`poc-aliyun-hangzhou.md` §4, §7)**: Pause takes 5.4–6.5 s; `Sandbox.connect()` resumes in 521 ms preserving `/tmp`, filesystem, and background processes; top-level REST fields `autoPause: true` and `autoResume: { enabled: true }` resume on first HTTP request in 345–399 ms. Note: `lifecycle: { onTimeout: 'pause', autoResume: true }` is **JS SDK constructor input only** — sending nested `lifecycle` to REST `POST /sandboxes` returns `201` while silently ignoring it (leaving paused boxes returning `500` on HTTP).

**Architecture & Safety Interaction with Kortix `deadline_at`**:
- **Create**: pass `timeout` derived from `providerAutoStopBackstopMinutes() * 60` (clamped to provider ceiling) AND top-level `autoPause: true` and `autoResume: { enabled: config.CN_SANDBOX_AUTO_RESUME }` (never nested `lifecycle`).
- **Reaper Stop (`stop(externalId)`)**: When Kortix deliberately parks an expired box (`deadline_at <= now()`), `stop()` calls `POST /sandboxes/{id}/pause` and polls `GET /sandboxes/{id}` until `state === 'paused'` (15 s confirm deadline). Note: unlike Platinum where passive preview traffic could wake a stopped box, `sandbox-proxy/forward/access.ts` ALREADY gates stopped DB rows (`record.status !== 'active'`) BEFORE forwarding any HTTP request to the provider edge! Therefore, `autoResume: true` acts as a fast-resume safety net for active-deadline boxes that hit a provider-side timeout, while deliberately stopped boxes stay gated by `apps/api` until an explicit user wake/prompt.
- **Explicit Resume (`start(externalId)`)**: calls `POST /sandboxes/{id}/resume` (E2B `connect` endpoint) and confirms `state === 'running'`. Because ACS deep sleep preserves RAM and running processes (`kortix-agent:8000` survives!), `wakeSandbox()` only runs `recoverTurnsAfterRuntimeRestart()` if `kortix-agent` restarted (checked via daemon boot nonce) or `before === 'removed'`.

### 3.6 Constraint 6: Gen-2 Template & Image Pipeline

**Observed Facts (`poc-aliyun-hangzhou.md` §5, §7, `README.md` §9)**:
- E2B SDK `Template.build()` fails (`400`/`412`) on ACS Express -> use **Aliyun OpenAPI `sandbox20260820` (`CreateTemplate`)** (or prebuilt console template) pulling from **ACR Enterprise** (`cn-hangzhou`).
- PID 1 is `/usr/sbin/init` (`systemd`); `/usr/bin/envd` is **auto-injected** into custom ACR images and listens on **`49983` (RESERVED)**; image `ENTRYPOINT`/`CMD` are **ignored**.
- Official `base` runs as **`user` (uid 1000, passwordless `sudo`)**, whereas custom ACR images default to **`root`** (`poc-aliyun-hangzhou.md` §7). `startCmd` MUST handle both.
- Background shell commands via `envd` must use `commands.run(cmd, { background: true })` (not `nohup ... &`).
- Default resources are 2C/2G/15G -> CompanyOS templates MUST request **>= 4 vCPU, 8 GiB RAM, 20 GiB disk** (2C/4G/20G minimum for `mykortix`).
- Domestic builds use `CN_MIRROR=1` (`docker.m.daocloud.io`, mirrors.aliyun.com apt/PyPI, npmmirror).

**Gen-2 Boot Contract**:
- **Image user harmony**: `apps/sandbox/Dockerfile` creates `kortix` at uid 1000 (`if ubuntu -> userdel`). On ACS Gen-2, custom ACR images default to `root` while official `base` runs as `user` (uid 1000, passwordless `sudo`). Our Gen-2 template start command runs:
  `if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/kortix-entrypoint --cn-e2b-background; else sudo -n -E /usr/local/bin/kortix-entrypoint --cn-e2b-background; fi`
  (normalizes `/workspace`, `/dev/shm`, `PATH`, `KORTIX_DESKTOP_ALLOWED_HOSTS`, starts `kortix-desktop` + `kortix-agent:8000` detached as `kortix`/`user`, and NEVER touches `systemd` PID 1 or `envd:49983`).
- **Readiness command** (required by ACS Gen-2, up to 5 min wait):
  `curl -fsS http://127.0.0.1:8000/kortix/health >/dev/null`
- **No port conflict**: `kortix-agent` (`8000`), `voxl` (`6901`), `voice` (`6902`), `static-web` (`3211`/`3210`), `llm-proxy` (`4319`), `egress-shim` (`4321`), `chrome-bridge` (`9333`) all avoid `49983`.

### 3.7 Constraint 7: PoC Closure Status & Locked Desktop Architecture

Tracked in `prd-master.md` §6 (`P-1` through `P-6`). Two major branches closed via live `cn-hangzhou` verification (`poc-aliyun-hangzhou.md` §7, 2026-12-06..07):
- **`P-1` (`poc_custom_plain` non-official image `envd:49983` auto-injection) — CLOSED / VERIFIED**: A plain custom ACR image boots with PID 1 `systemd`, `/usr/bin/envd` auto-injected listening on `49983`, and default user `root`. CompanyOS builds `apps/sandbox/Dockerfile` (`ubuntu:24.04` + `CN_MIRROR=1`) directly to ACR Enterprise -> `CreateTemplate` via `sandbox20260820`.
- **Desktop Port Decision (`P-2`) — LOCKED**: Keep **`6901` (`voxl`) on our self-built `apps/sandbox` image**. The official ACS Desktop market image runs `x11vnc + noVNC` on **`6080`** (only after calling `stream.start`), does not expose `6901`, and lacks `kortix-agent:8000` and all 6 Harnesses.
- **Remaining Pre-Prod Items**: Provision ACR Enterprise in `cn-hangzhou` (`P-5`), run live Tier A PTY seamless swap on live gateway, and validate non-ACS presets (`tencent-ags`, `ppio`, etc.) against top-level `autoPause`/`autoResume`.

---

## 4. `suna-harness-parity` & 6-Harness Runtime Architecture

```text
+----------------------------------------------------------------------------------+
|                    cn-e2b Ubuntu 24.04 Sandbox (Gen-2 MicroVM)                   |
|                                                                                  |
|  [systemd PID 1] ---> [/usr/bin/envd :49983]  (Provider exec/files/health only)  |
|  [Template Start Cmd (root or user -> sudo -n)] ---> [kortix-entrypoint]         |
|     |                                                                            |
|     +--> [kortix-agent :8000]                                                    |
|     |       |-- In-process Harnesses:  Roys Alpha (pi), Pi (pi-minimal)          |
|     |       |-- Subprocess Harnesses (-pgid, buildExternalHarnessEnv):           |
|     |       |     * Claude Code   (/opt/kortix/claude/bin/claude)                |
|     |       |     * Codex         (/opt/kortix/codex/bin/codex)                  |
|     |       |     * DeepSeek      (/opt/kortix/dsh/bin/dsh + plugins)            |
|     |       |     * Hermes        (/opt/kortix/hermes/venv/bin/hermes)           |
|     |       |-- HarnessMcpBridge (:ephemeral) ---> KORTIX_API_URL (ADR-9 teams)  |
|     |       |-- llm-proxy (:4319)             ---> KORTIX_LLM_BASE_URL           |
|     |       |-- egress-shim (:4321)           ---> Secret handle substitution    |
|     |       |-- DriveSyncService (KORTIX_DRIVE_SYNC=1) ---> API /drive-sync      |
|     |       |-- PTY Manager (/kortix/pty/*) & Chrome Bridge (127.0.0.1:9333)     |
|     +--> [Xvfb :1 + XFCE + PulseAudio + voxl :6901]                              |
|     |       --allowed-hosts includes .<CN_SANDBOX_DOMAIN>                        |
|     +--> [static-web :3211 / :3210]  (gateway attachment stripped by proxy)      |
+----------------------------------------------------------------------------------+
```

**Conflict-Isolation Guarantee**:
- `suna-harness-parity` owns everything inside `kortix-agent`'s harness loop, team messaging, loops/goals, and external harness adapters.
- `cn-sandbox` owns ONLY the outer VM substrate (`SandboxProvider`), image delivery (`SandboxProviderAdapter`), proxy transport (`sandbox-proxy`), and server-side drive storage (`DriveStorageBackend`).
- Because `kortix-agent:8000`, `/dev/shm/kortix/agent-env.sh`, `-pgid`, `llm-proxy:4319`, `HarnessMcpBridge`, and `KORTIX_API_URL` behave identically on `cn-e2b` and `platinum`, all 6 Harnesses and every `suna-harness-parity` capability work without a single provider `if`-branch inside any harness.

---

## 5. Cross-Phase Dependency DAG & Parallel Worker Ownership

```text
                +---------------------------------------------------+
                | Phase 0 (Sequential Base — lands first)           |
                | - DB enum migration ('cn-e2b')                    |
                | - config.ts + api-contract + contract.ts seams    |
                | - sandbox-proxy/apps/billing/maintenance cleanup  |
                +-------------------+-------------------------------+
                                    |
          +-------------------------+-------------------------+
          |                         |                         |
          v                         v                         v
+--------------------+    +--------------------+    +--------------------+
| Worker: impl-cne2b |    | Worker: impl-drives|    | Worker: impl-ui-cli|
| (Phase 1)          |    | (Phase 2)          |    | (Phase 0/2/3)      |
| - cn-e2b.ts        |    | - storage-backend  |    | - sandbox-providers|
| - cn-e2b-presets   |    | - object-storage   |    | - kortix-app-url   |
| - snapshots/cn-e2b |    | - platinum-storage |    | - session-desktop  |
| - aliyun-openapi   |    | - volumes.ts facade|    | - pty-connection   |
| - ws-proxy rotate  |    | - sync.ts          |    | - self-host.ts     |
| - preview-response |    | - session-sandbox  |    | - apps/{routes,    |
| - forward/* (excl. |    | - turn-start.ts    |    |   volumes}.ts      |
|   turn-start.ts)   |    | - transcribe.ts    |    | - storage-charges  |
| - Dockerfile/entry |    | - Phase 2 DB tables|    | - maintenance.ts   |
| - dockerfile-layer |    |                    |    |                    |
+---------+----------+    +---------+----------+    +---------+----------+
          |                         |                         |
          +-------------------------+-------------------------+
                                    |
                                    v
                +---------------------------------------------------+
                | Phase 3 (Integration, Memory-Queue Gate & E2E)    |
                | - Verify suna-harness-parity E2E finished & RAM   |
                | - Pre-flight CN-network connectivity check        |
                | - Full browser E2E on cn-sandbox worktree stack   |
                +---------------------------------------------------+
```

Detailed per-phase architectures live in:
- [phase-0-arch.md](file:///mnt/d/CompanyOS/.agents/skills/learnings/work/cn-sandbox/architecture/phase-0-arch.md)
- [phase-1-arch.md](file:///mnt/d/CompanyOS/.agents/skills/learnings/work/cn-sandbox/architecture/phase-1-arch.md)
- [phase-2-arch.md](file:///mnt/d/CompanyOS/.agents/skills/learnings/work/cn-sandbox/architecture/phase-2-arch.md)
