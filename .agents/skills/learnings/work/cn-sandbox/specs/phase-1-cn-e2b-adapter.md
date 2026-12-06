---
title: Phase 1 Implementation Spec — cn-e2b Domestic Sandbox Adapter (Alibaba Cloud ACS Express)
phase: 1
status: locked-to-contract-lock-7
baseline: dev @ 09b39d6ac0
poc_reference: .agents/skills/learnings/work/cn-sandbox/poc-aliyun-hangzhou.md
---

# Phase 1 Implementation Spec: `cn-e2b` Domestic Sandbox Adapter

## 1. Objective & Scope

Implement the `cn-e2b` sandbox provider and snapshot adapter targeting **Alibaba Cloud Agent Sandbox Express (`cn-hangzhou`)** as primary preset, while preserving multi-vendor E2B-compatible portability (`tencent-ags`, `ppio`, `huawei-agentsphere`, `baidu-ax`, `ucloud`, `cubesandbox`, `custom`).

Deliver full feature parity with Platinum for domestic Ubuntu 24.04 sessions:
- My Kortix (`kortix-mykortix`) + all 6 Harnesses (`pi` / Roys Alpha, `pi-minimal`, `claude-code`, `codex`, `deepseek-harness`, `hermes`) + `suna-harness-parity` invariants.
- Live `voxl:6901` H.264-over-WS desktop, xterm PTY (`:8000/kortix/pty`), HTML preview (`:3211`), Slides (`:3210`), custom web app ports, and Chrome CDP bridge (`:8000` / `:9333`).
- All 7 hard PoC constraints from `poc-aliyun-hangzhou.md` engineered into runtime, proxy, image, and client layers.

---

## 2. Configuration & Environment Variables

Add to `envSchema` and exported `config` in `apps/api/src/config.ts`:

| Env Var | Type / Default | Purpose |
|---|---|---|
| `CN_SANDBOX_PRESET` | `'aliyun-acs' \| 'tencent-ags' \| 'ppio' \| 'huawei-agentsphere' \| 'baidu-ax' \| 'ucloud' \| 'cubesandbox' \| 'custom'`, default `'aliyun-acs'` | Selects default API URL, domain template, and vendor quirks |
| `CN_SANDBOX_API_KEY` | `optStr` (secret — dotenvx/local `.env.local` only) | Data-plane E2B `X-API-Key` (`e2b_...`) |
| `CN_SANDBOX_API_URL` | `optUrl('')` | Explicit override (e.g. `https://api.cn-hangzhou.sandbox.aliyuncs.com`) |
| `CN_SANDBOX_DOMAIN` | `optStr` | Explicit override (e.g. `cn-hangzhou.sandbox.aliyuncs.com`) |
| `CN_SANDBOX_TEMPLATE` | `optStr` | Optional pre-built default session template ID/alias override |
| `CN_SANDBOX_MYKORTIX_TEMPLATE` | `optStr` | Optional pre-built My Kortix template ID/alias override |
| `CN_SANDBOX_TEMPLATE_QUOTA` | `optInt(100)` | Org template cap for `reconcileCnE2bTemplateQuota` |
| `CN_SANDBOX_PRIVATE_TRAFFIC` | `optBoolTrue` (`true`) | Sends `network: { allowPublicTraffic: false }` on create; enforces `e2b-traffic-access-token` |
| `CN_SANDBOX_AUTO_RESUME` | `optBoolTrue` (`true`) | Sends top-level `autoPause: true` and `autoResume: { enabled: true }` on create (never nested `lifecycle`, which the ACS gateway silently ignores) |
| `CN_SANDBOX_WS_ROTATE_MS` | `optInt(48_000)` | Proactive WS upstream handover interval (`<58_000` ms ACS hard cut; `0` disables) |
| `CN_SANDBOX_DEFAULT_CPU` | `optInt(4)` | Default template vCPU (sized up from ACS default 2 vCPU) |
| `CN_SANDBOX_DEFAULT_MEMORY_GB` | `optInt(8)` | Default template RAM GiB (sized up from ACS default 2 GiB) |
| `CN_SANDBOX_DEFAULT_DISK_GB` | `optInt(20)` | Default template disk GiB (sized up from ACS default 15 GiB) |
| `CN_SANDBOX_ALIYUN_ACCESS_KEY_ID` | `optStr` (secret) | Aliyun OpenAPI AccessKey for `sandbox20260820` (`CreateTemplate`) |
| `CN_SANDBOX_ALIYUN_ACCESS_KEY_SECRET` | `optStr` (secret) | Aliyun OpenAPI AccessKeySecret for signing ROA/RPC calls |
| `CN_SANDBOX_ALIYUN_REGION` | `optStrDefault('cn-hangzhou')` | Aliyun region for ACS + OpenAPI endpoint |
| `CN_SANDBOX_ALIYUN_TEAM_ID` | `optStr` | Aliyun Agent Sandbox Team ID required by `CreateTemplate` |
| `CN_SANDBOX_ACR_REGISTRY` | `optStr` | ACR Enterprise/Personal registry host (e.g. `registry.cn-hangzhou.aliyuncs.com` or `<inst>-registry.cn-hangzhou.cr.aliyuncs.com`) |
| `CN_SANDBOX_ACR_NAMESPACE` | `optStr` | ACR namespace holding built Kortix images |
| `CN_SANDBOX_ACR_USERNAME` | `optStr` (secret) | Registry pull/push username |
| `CN_SANDBOX_ACR_PASSWORD` | `optStr` (secret) | Registry pull/push password |
| `CN_SANDBOX_DOCKER_MIRROR` | `optStrDefault('docker.m.daocloud.io')` | Domestic Docker Hub mirror for `FROM` base image pulls |

### 2.1 Preset Resolver (`apps/api/src/platform/providers/cn-e2b-presets.ts`)

```ts
export type CnSandboxPreset =
  | 'aliyun-acs'
  | 'tencent-ags'
  | 'ppio'
  | 'huawei-agentsphere'
  | 'baidu-ax'
  | 'ucloud'
  | 'cubesandbox'
  | 'custom';

export interface ResolvedCnE2bConfig {
  preset: CnSandboxPreset;
  apiKey: string;
  apiUrl: string;
  domain: string;
  region: string;
  privateTraffic: boolean;
  autoResume: boolean;
  wsProactiveRotateMs: number;
  wsMaxLifetimeMs: number;
  stripAttachmentDisposition: boolean;
  defaultTemplate: string;
  myKortixTemplate: string;
  defaultCpu: number;
  defaultMemoryGb: number;
  defaultDiskGb: number;
}

export function resolveCnE2bConfig(): ResolvedCnE2bConfig;
```

Default endpoint derivation for `'aliyun-acs'`:
- `region = config.CN_SANDBOX_ALIYUN_REGION || 'cn-hangzhou'`
- `domain = config.CN_SANDBOX_DOMAIN || `${region}.sandbox.aliyuncs.com``
- `apiUrl = config.CN_SANDBOX_API_URL || `https://api.${domain}``
- `wsMaxLifetimeMs = 58_000`, `wsProactiveRotateMs = config.CN_SANDBOX_WS_ROTATE_MS` (default `48_000`), `stripAttachmentDisposition = true`.

Other presets map their documented E2B domain/API URLs (`tencentags.com`, `sandbox.ppio.cn`, etc.) with `stripAttachmentDisposition = false`, `wsProactiveRotateMs = 0` unless overridden by `CN_SANDBOX_WS_ROTATE_MS`.

---

## 3. Runtime Provider: `CnE2bProvider` (`apps/api/src/platform/providers/cn-e2b.ts`)

### 3.1 Dependency Choice

Use direct `fetch` against the E2B REST API (`{apiUrl}/sandboxes`, `{apiUrl}/sandboxes/{id}`, `{apiUrl}/sandboxes/{id}/pause`, `{apiUrl}/sandboxes/{id}/resume`, `{apiUrl}/sandboxes/{id}/timeout`, `{apiUrl}/templates`) PLUS `envd` Connect/HTTP API on `https://49983-{sandboxId}.{domain}` (with `X-Access-Token: <envdAccessToken>`) for `exec()` — OR optionally wrap the `e2b` JS SDK (`e2b@^2.67.1`) for `commands.run` / `files`.
**Recommendation**: Use direct REST `fetch` for control-plane lifecycle (zero Node-only SDK bundle bloat in Bun, explicit timeouts, exact header control, exact response inspection) and use `e2b` SDK (or direct `envd` RPC) for `exec()` with `{ background: true }` support. Pin `e2b` in `apps/api/package.json` if SDK `Sandbox.connect` is used for `exec`.

### 3.2 `capabilities` Declaration

```ts
readonly name: ProviderName = 'cn-e2b';
readonly provisioning: ProvisioningTraits = { async: false, stages: [] };
// Cache resolved ingress for 4 min; token is per-sandbox and lives for sandbox lifetime,
// but invalidates immediately on 403/502.
readonly ingressCacheTtlMs = 4 * 60_000;
readonly capabilities: SandboxProviderCapabilities = {
  workspaceVolumes: false,
  nativeDriveMounts: false,
  liveVolumeAttach: false,
  binaryPatchSwap: false,
  appVolumes: false,
  wsKeepaliveMs: 25_000,
  wsMaxLifetimeMs: this.cfg.wsMaxLifetimeMs,       // 58_000 on aliyun-acs
  wsProactiveRotateMs: this.cfg.wsProactiveRotateMs, // 48_000 default
  stripAttachmentDisposition: this.cfg.stripAttachmentDisposition, // true on aliyun-acs
  autoResumeOnHttp: this.cfg.autoResume,
};
```

### 3.3 Method-by-Method Contract Mapping

#### `create(opts: CreateSandboxOpts): Promise<ProvisionResult>`
1. Call `assertWorkloadCredential('cn-e2b', opts, opts.envVars ?? {})`.
2. Reject if `opts.residentialProxy` is set (fail closed with `RESIDENTIAL_PROXY_NOT_OFFERED_MESSAGE`, matching Platinum-only rule).
3. Resolve `templateID`: `opts.snapshot || (isMyKortix ? cfg.myKortixTemplate : cfg.defaultTemplate)`. Throw `SandboxTemplateNotFoundError` if empty.
4. Compute `timeoutSeconds`:
   - `workloadType === 'monitor'` or `opts.autoStopInterval === 0`: set max provider timeout (e.g. `86400`, renewed by reaper `renewLifecycle`).
   - Normal session: `Math.min(86400, providerAutoStopBackstopMinutes() * 60)` (default `43200` s = 12 h; clamped to provider max).
5. Build `envVars` to inject into sandbox:
   - Spread `opts.envVars`.
   - **CRITICAL (`voxl:6901` Host allowlist)**: Compute `KORTIX_DESKTOP_ALLOWED_HOSTS` by merging existing value (or default `.aec.local,.daytonaproxy01.net`) with `.${this.cfg.domain}` (e.g. `.cn-hangzhou.sandbox.aliyuncs.com`). Without this, `apps/sandbox/entrypoint.sh:78` starts `voxl` rejecting ACS `Host` headers with 403!
   - Inject `KORTIX_SANDBOX_PROVIDER=cn-e2b`.
6. Build `POST {apiUrl}/sandboxes` payload:
   ```json
   {
     "templateID": "<templateID>",
     "timeout": 43200,
     "metadata": {
       "kortix.env": "<INTERNAL_KORTIX_ENV>",
       "kortix.instance": "<currentInstanceId()>",
       "kortix.sandbox_id": "<opts.sandboxId>",
       "kortix.workload": "<workloadType>",
       "kortix.account_id": "<opts.accountId>"
     },
     "envVars": { "...": "..." },
     "network": {
       "allowPublicTraffic": false
     },
     "autoPause": true,
     "autoResume": {
       "enabled": true
     }
   }
   ```
   - Omit `network.allowPublicTraffic: false` only if `CN_SANDBOX_PRIVATE_TRAFFIC=false`.
   - Always send top-level `autoPause: true` and `autoResume: { enabled: this.cfg.autoResume }` on the REST wire format — **NEVER** nested `lifecycle: { onTimeout: 'pause', autoResume: ... }`. Live PoC (`poc-aliyun-hangzhou.md §7`) proved `lifecycle` is the JS SDK constructor option only; raw `POST /sandboxes` with a nested `lifecycle` object returns `201` while the ACS gateway silently ignores it (leaving paused sandboxes answering `500` instead of auto-resuming in 345–399 ms).
7. Parse `201` response:
   - `externalId = body.sandboxID`
   - `envdAccessToken = body.envdAccessToken` (store in memory cache AND encrypted/server-side `metadata` — **NEVER log raw token**, redact in all error/debug logs!)
   - `trafficAccessToken = body.trafficAccessToken` (present when `allowPublicTraffic: false` — store in `session_sandboxes.metadata.cnE2bTrafficAccessToken` + replica-local cache; **NEVER log raw token**!)
   - `baseUrl = https://8000-${externalId}.${body.domain || this.cfg.domain}`
8. Return `{ externalId, baseUrl, metadata: { cnE2bDomain: body.domain || this.cfg.domain, cnE2bTrafficAccessToken: trafficAccessToken ?? null, cnE2bEnvdAccessToken: envdAccessToken ?? null, cnE2bTemplateId: body.templateID } }`.
9. Error mapping:
   - `404` on template -> throw `SandboxTemplateNotFoundError`.
   - `409` / template still building -> throw `SnapshotStillBuildingError`.

#### `createFromExternalId(externalTemplateId, opts)`
- Delegates directly to `this.create({ ...opts, snapshot: externalTemplateId })`.
- On definitive `404` (template GC'd), throws `SandboxTemplateNotFoundError`.

#### `getStatus(externalId: string): Promise<SandboxStatus>`
- Call `GET {apiUrl}/sandboxes/{externalId}` with `X-API-Key` (10 s timeout).
- Mapping:
  - `200` + `state === 'running'` -> `'running'`
  - `200` + `state === 'paused'` -> `'stopped'`
  - `200` + `state === 'starting' | 'pausing' | 'resuming'` -> `'unknown'` (transitional)
  - `200` + `state === 'failed' | 'error'` -> `'terminal'`
  - `404` -> `'removed'`
  - Network/5xx -> `'unknown'`

#### `start(externalId: string, opts?: SandboxStartOptions): Promise<void>`
- Call `POST {apiUrl}/sandboxes/{externalId}/resume` (or E2B `POST /sandboxes/{id}/connect` / `timeout` payload `{ timeout: backstopSec }`, 30 s timeout).
- PoC measured resume time: ~521 ms; files and background processes (`kortix-agent`, `voxl`, `Xvfb`) survive intact.
- Refresh cached `trafficAccessToken` / `envdAccessToken` if returned by resume response.
- If `409` / already running, verify `getStatus(externalId) === 'running'` and return cleanly (idempotent).
- Poll `getStatus` up to 30 s if transitional (`resuming`), invoking `opts?.onProgress?.('wait')` if >10 s.

#### `stop(externalId: string): Promise<void>`
- Call `POST {apiUrl}/sandboxes/{externalId}/pause` (30 s timeout; PoC measured 5.4–6.5 s).
- `204` or `200` = paused (deep sleep; compute billing stops, RAM + disk preserved).
- `404` = already removed -> return cleanly (idempotent).
- `409` -> check `getStatus`: if `'stopped' | 'removed'`, return cleanly.

#### `remove(externalId: string): Promise<void>`
- Call `DELETE {apiUrl}/sandboxes/{externalId}` (20 s timeout; PoC confirmed `204`).
- `404` = already gone -> return cleanly.
- Evict `externalId` from local token caches.

#### `renewLifecycle(externalId: string): Promise<void>`
- First check `getStatus(externalId)` or ensure API call does NOT wake a paused box:
  - `POST {apiUrl}/sandboxes/{externalId}/timeout` with `{ timeout: backstopSec }`.
  - If `404` or `409` (paused/not running), do NOT wake — return silently (satisfies `contract.ts:286` "must not wake a stopped sandbox").

#### `ensureRunning(externalId: string): Promise<void>`
- Call `getStatus(externalId)`.
- If `'running'`, return.
- If `'stopped'`, call `this.start(externalId)`.

#### `exec(externalId: string, command: string[], opts: SandboxExecOptions): Promise<SandboxExecResult>`
- Uses `envd` on `49983` (`https://49983-${externalId}.${domain}`) authenticated via `envdAccessToken` (fetched from cache -> `session_sandboxes.metadata` -> `GET /sandboxes/{id}` if available).
- **PoC Constraint**: Never launch daemons with `nohup cmd &` in a foreground exec (blocks until `deadline_exceeded`). Provide an internal helper `execBackground(externalId, cmd)` using `background: true` for daemon relaunch / `ensureAppRuntimeStarted`.
- For root operations (mirroring Platinum's `exec` running as root): run via `sudo -n` (PoC confirmed `uid=1000(user)` has passwordless `sudo`).
- Bound by `opts.timeoutMs` + 5 s transport margin.

#### `routeIngress(request: SandboxIngressRequest): SandboxIngressRoute`
- `effectivePort`: `isOpencodePort(request.port) || (request.transport === 'websocket' && isPtyWebSocketPath(request.path)) ? 8000 : request.port`.
- `websocket`:
  ```ts
  websocket: request.transport === 'websocket'
    ? {
        keepaliveMs: this.capabilities.wsKeepaliveMs,
        proactiveRotateMs: this.cfg.wsProactiveRotateMs > 0 ? this.cfg.wsProactiveRotateMs : undefined,
        ...(isPtyWebSocketPath(request.path) ? { queryDefaults: { cursor: '0' } } : {}),
      }
    : undefined,
  ```
  - Note: Unlike Platinum (which strips custom headers on WS upgrade and needs `__kortix_user_context` query param), test whether ACS gateway forwards `X-Kortix-User-Context` on WS upgrade; to be fail-safe on all `cn-e2b` presets, ALSO set `userContextQueryParam: '__kortix_user_context'` for port `8000` WS upgrades (daemon accepts either header or query param).

#### `resolveIngress(externalId: string, request: SandboxIngressRequest): Promise<ResolvedSandboxIngress>`
- Compute `route = this.routeIngress(request)`.
- Lookup sandbox domain + `trafficAccessToken` (from replica cache -> DB `session_sandboxes.metadata` -> `app_runtimes.metadata`).
- Construct `url = https://${route.effectivePort}-${externalId}.${domain}`.
- Build `headers`:
  - If `this.cfg.privateTraffic` and `trafficAccessToken` is present: `{ 'e2b-traffic-access-token': trafficAccessToken }`.
  - If `this.cfg.privateTraffic` and token is missing: throw an error (fail closed — never silently send unauthenticated traffic to a private sandbox).
- Return `{ url, headers, effectivePort: route.effectivePort, websocket: route.websocket }`.

#### `isNotRunningResponse(res: Response, externalId: string)` & `classifyProxyResponse(res, ctx)`
**PoC Hard Constraint #4**: On Alibaba Cloud ACS Express, a paused sandbox (without `autoResume`) AND a killed sandbox BOTH return `500 InternalServerError` with identical JSON bodies (`x-fc-error-type` is `FCCommonError` vs `InvocationError`, which is undocumented/fragile).
Therefore:
```ts
async isNotRunningResponse(
  res: Response,
  externalId: string,
): Promise<'running' | 'paused' | 'dead' | 'unknown'> {
  if (res.status === 404) {
    const text = await res.clone().text().catch(() => '');
    if (text.includes('SandboxNotFound')) return 'dead';
  }
  if (res.status !== 500 && res.status !== 502 && res.status !== 503 && res.status !== 404) {
    return 'running';
  }
  const state = await this.getStatus(externalId);
  if (state === 'running') return 'running';
  if (state === 'stopped') return 'paused';
  if (state === 'removed' || state === 'terminal') return 'dead';
  return 'unknown';
}

async classifyProxyResponse(
  res: Response,
  ctx: { externalId: string; port: number },
): Promise<ProxyResponseClassification | null> {
  if (res.status === 403) {
    const text = await res.clone().text().catch(() => '');
    if (text.includes('e2b-traffic-access-token') || text.includes('session ingress denied')) {
      return { kind: 'auth-failed', safeToRetryWrite: true, reason: 'cn_e2b_traffic_token_rejected' };
    }
  }
  if (res.status === 404 || res.status === 500 || res.status === 502 || res.status === 503) {
    // Only invoke GET /sandboxes/{id} when gateway error header is present (x-fc-error-type)
    // OR status is 502/503, avoiding control-plane calls on legitimate app 404s/500s.
    const isGatewayError = res.headers.has('x-fc-error-type') || res.status === 502 || res.status === 503;
    if (!isGatewayError) return null;
    const verdict = await this.isNotRunningResponse(res, ctx.externalId);
    if (verdict === 'paused') {
      return { kind: 'not-running', safeToRetryWrite: true, reason: 'cn_e2b_sandbox_paused' };
    }
    if (verdict === 'dead') {
      return { kind: 'dead', safeToRetryWrite: false, reason: 'cn_e2b_sandbox_removed' };
    }
  }
  return null;
}
```

#### `ensureAppRuntimeStarted(externalId: string): Promise<void>`
- Because ACS Gen-2 ignores `ENTRYPOINT`/`CMD`, check if `kortix-appd` listens on `:7331`; if not, launch `/kortix/bin/kortix-appd` via `execBackground(externalId, ...)` (`background: true`). Idempotent.

#### `listManagedRunningSandboxes()`
- Call `GET {apiUrl}/sandboxes` (`X-API-Key`).
- Filter to items whose `metadata['kortix.env'] === config.INTERNAL_KORTIX_ENV` and `metadata['kortix.instance'] === currentInstanceId()` (never reap another environment's boxes!).
- Return `{ externalId: item.sandboxID, createdAt: item.startedAt ? new Date(item.startedAt) : null }`.

---

## 4. WebSocket 58.0s Hard-Cut Mitigation (`sandbox-proxy` + Client)

**PoC Hard Constraint #1**: ACS Express gateway closes **every** WebSocket at **58.0 s** (`code 1006`) regardless of PING frames or 1 msg/s traffic.

### 4.1 Two-Layer Defense Architecture

```text
Browser (voxl:6901 / xterm PTY:8000 / Chrome:9333)
   |
   |  Single persistent client WebSocket (NEVER interrupted at 58s for stateless/resumable legs)
   v
apps/api/src/sandbox-proxy/ws-proxy.ts  [Proactive Rotation Timer: 48_000 ms]
   |
   +--- [t=0..48s]   Upstream WS #1 ---> wss://<port>-<id>.cn-hangzhou.sandbox.aliyuncs.com
   |
   +--- [t=48s]      Open Upstream WS #2 in parallel (refreshUpstream())
   |                 Wait for WS #2 `onopen` (<= 5s handshake budget)
   |                 Swap `state.upstream = WS #2`, drain buffered frames, close WS #1 cleanly
   |
   +--- [Fallback]   If upstream closes unexpectedly (1006 / 4502), client reconnects cleanly
                     without error banner flash (PTY cursor resume, voxl iframe/WS auto-reconnect)
```

### 4.2 Protocol-Specific Behavior in `apps/api/src/sandbox-proxy/ws-proxy.ts`

1. **PTY WebSocket (`/kortix/pty/{id}/connect` on `:8000`)**:
   - The PTY daemon supports `?cursor=<offset>` resumption!
   - Server-side proactive rotation at `proactiveRotateMs` (`48_000 ms`):
     - Track byte/cursor offset or let `ws-proxy` open `nextUpstream` with updated `cursor` (or when cursor tracking is client-owned, close client with custom close code `4090` / reason `'proactive-rotate'` OR swap transparently if daemon replays from tracked cursor).
     - **Simplest zero-corruption design for PTY**:
       - `ws-proxy.ts` sends `4090` (`'upstream-rotate'`) at `48_000 ms` OR swaps upstream with `?cursor=<lastCursor>` if cursor frames are parsed.
       - In `packages/ui/src/terminal/pty-connection.ts`: treat close code `4090` (and `reason.includes('upstream-rotate')`) as `'reconnect'` with **0 ms delay** (immediate silent reconnect using the terminal's current cursor, NO `"Reconnecting..."` overlay flash, NO failure counter increment!).
       - Even if an unexpected `1006` arrives at 58 s, `classifyPtyClose` already returns `'reconnect'`; reset `failuresRef` on successful open and add a fast 200 ms first retry so PTY stays seamless across >65 s and multi-minute sessions.
2. **Desktop WebSocket (`voxl:6901`)**:
   - `voxl` streams H.264 video frames + input events over WebSocket from the embedded voxl web client loaded inside `SessionDesktop` iframe (`packages/ui/src/session/panel/session-desktop.tsx`).
   - Because `voxl` is a stateful binary H.264 stream (starting with SPS/PPS keyframe negotiation on `open`), raw mid-stream socket splicing without keyframe re-init would corrupt the decoder.
   - **Required design (two complementary layers)**:
     - Layer A (`ws-proxy.ts` + `preview-bridge` / `voxl` reconnect): At `48_000 ms`, `ws-proxy.ts` proactively closes the `6901` socket with code `4090` (`'upstream-rotate'`) before the 58 s `1006` hard cut, AND `voxl`'s client (or a lightweight injected reconnect wrapper on `6901` HTML in `sandbox-proxy/preview-bridge.ts`) immediately opens a fresh WebSocket (receiving a fresh H.264 keyframe in ~260 ms) while preserving the iframe DOM and user `control` state!
     - Layer B (`packages/ui/src/session/panel/session-desktop.tsx`): Do NOT unmount or reset `control` state on transient WS reconnect; only show offline notice when `probePreviewPort` confirms HTTP `unreachable`.
3. **Chrome CDP Bridge (`:8000` / `:9333`)**:
   - `apps/api/src/chrome/ws.ts` terminates the Chrome extension socket directly at `apps/api` (NOT through ACS gateway).
   - The in-sandbox `kortix-agent` bridge (`apps/kortix-sandbox-agent-server`) connects **outbound** to `KORTIX_API_URL` (or proxied via `apps/api`) — outbound connections from the sandbox to `KORTIX_API_URL` do NOT hit the ACS inbound 58 s preview gateway cut!
   - If any inbound WS to `:9333` traverses the ACS gateway, `ws-proxy.ts` applies the same `48_000 ms` proactive rotation (`4090`) and client reconnect loop.

---

## 5. Snapshot Adapter & Gen-2 Image Build (`cn-e2b`)

### 5.1 Why E2B SDK `Template.build` Cannot Be Used on ACS Express

PoC verified (`poc-aliyun-hangzhou.md §5`):
- `Template.build(fromImage(...).runCmd(...))` returns `400 steps are not supported without steps-to-start-command`.
- Plain `Template.build(fromImage(...))` fails with `412 public accelerated image is not available`.
- **Working paths**:
  1. **Alibaba Cloud OpenAPI (`sandbox20260820`) `CreateTemplate`** referencing a custom image pushed to **ACR** (`CN_SANDBOX_ACR_REGISTRY/CN_SANDBOX_ACR_NAMESPACE/<snapshotName>`).
  2. **Pre-built template override** (`CN_SANDBOX_TEMPLATE` / `CN_SANDBOX_MYKORTIX_TEMPLATE`) created via OpenAPI script or Aliyun Console for fast local/dev bring-up.

### 5.2 Files & Interfaces

1. `apps/api/src/snapshots/providers/cn-e2b-aliyun-openapi.ts`:
   ```ts
   export interface CreateAliyunTemplateInput {
     name: string;
     image: string; // ACR image URI
     cpu: number;
     memoryMb: number;
     diskSizeMb: number;
     startCmd: string;
     readyCmd: string;
     registryCredentials?: { username: string; password: string };
   }

   export class AliyunSandboxOpenApiClient {
     isConfigured(): boolean;
     createTemplate(input: CreateAliyunTemplateInput): Promise<{ templateId: string; status: string }>;
     getTemplate(templateIdOrName: string): Promise<{ templateId: string; name: string; status: string } | null>;
     listTemplates(): Promise<Array<{ templateId: string; name: string; status: string; createdAt?: string }>>;
     deleteTemplate(templateIdOrName: string): Promise<void>;
   }
   ```
   - Implements Alibaba Cloud ACS3-HMAC-SHA256 signing (`x-acs-action`, `x-acs-version: 2026-08-20`, `x-acs-date`, `x-acs-signature-nonce`, `x-acs-content-sha256`, `Authorization: ACS3-HMAC-SHA256 ...`) using `node:crypto` — zero Python runtime dependency needed inside `apps/api`!
   - Also supports data-plane fallback (`GET/DELETE {CN_SANDBOX_API_URL}/templates`) for listing/deleting templates using `CN_SANDBOX_API_KEY`.

2. `apps/api/src/snapshots/providers/cn-e2b.ts` (`export const cnE2bProvider: SandboxProviderAdapter`):
   - `id = 'cn-e2b'`.
   - `isConfigured()`: `Boolean(config.CN_SANDBOX_API_KEY)`.
   - `getSnapshotState(snapshotName)`:
     - Check if `snapshotName` matches configured `CN_SANDBOX_TEMPLATE` or `CN_SANDBOX_MYKORTIX_TEMPLATE` -> verify via `GET {apiUrl}/templates` -> map `ready | active` -> `'active'`, `building` -> `'building'`, `failed` -> `'build_failed'`, absent -> `'missing'`.
   - `buildSnapshot(input: BuildableTemplate, tap?: BuildLogTap)`:
     1. If `input.isShared` and override env (`CN_SANDBOX_TEMPLATE` or `CN_SANDBOX_MYKORTIX_TEMPLATE`) is set and active on the provider, return `{ externalTemplateId }` immediately (fast path for pre-built console/CI templates).
     2. Otherwise, stage layered Dockerfile via `stageRuntimeBuildContext` with `cnMirror: true` (`CN_SANDBOX_DOCKER_MIRROR`), build OCI `linux/amd64` image locally/CI (`docker buildx` / `podman`), push to ACR (`CN_SANDBOX_ACR_REGISTRY/CN_SANDBOX_ACR_NAMESPACE/${input.snapshotName}:latest`), then call `AliyunSandboxOpenApiClient.createTemplate(...)` with Gen-2 `startCmd` and `readyCmd`.
     3. Poll `getTemplate` (calling `tap?.heartbeat?.()` every poll, max 10 min) until `status === 'ready'`. Return `{ externalTemplateId: templateId }`.
   - `swapAgent`: omitted (`undefined`) — `builder.ts` automatically falls back to standard image build.
   - `deleteSnapshot` & `listSnapshots`: call `DELETE /templates/{id}` / `GET /templates` via data plane or OpenAPI.
   - Register in `apps/api/src/snapshots/providers/index.ts`: `ADAPTERS.set(cnE2bProvider.id, cnE2bProvider);`.

### 5.3 Gen-2 Image & Entrypoint Compatibility (`apps/sandbox/Dockerfile`, `entrypoint.sh`, `packages/shared/src/sandbox/*`)

PoC verified 5 Gen-2 constraints that MUST be handled cleanly without breaking Platinum:

1. **PID 1 is `systemd`, `envd` reserves port `49983`, `ENTRYPOINT`/`CMD` ignored**:
   - Kortix services MUST NOT bind `49983`.
   - In `cn-e2b` template `CreateTemplate`, pass:
     - `startCmd`: `if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/kortix-entrypoint --cn-e2b-background; else sudo -n -E /usr/local/bin/kortix-entrypoint --cn-e2b-background; fi` (handles both `root`, verified default user on custom ACR images, and non-`root` `user` uid `1000` on official templates; starts `kortix-entrypoint` detached in background so `startCmd` exits cleanly and snapshot captures running `kortix-agent:8000` + `voxl:6901` + `systemd` + `envd:49983`!).
     - `readyCmd`: `curl -fsS http://127.0.0.1:8000/kortix/health` (polls until exit 0, max 5 min).
   - Also install an optional disabled-by-default systemd unit `/etc/systemd/system/kortix-sandbox.service` (or invoke via `startCmd` ONLY — **NEVER enable both** or port `8000` clashes per PoC §5!).
2. **`root` (custom ACR) vs `user` (uid 1000, official `base`) vs `kortix` (uid 1000)**:
   - `apps/sandbox/Dockerfile:121` & `packages/shared/src/sandbox/defaults.ts:87-90` create `kortix` at uid `1000`.
   - Live PoC (`poc-aliyun-hangzhou.md §7`) verified that custom ACR images boot with default user `root`, while official `base` runs as `user` (`uid 1000`, passwordless `sudo`).
   - **Resolution in `apps/sandbox/entrypoint.sh` & `defaults.ts`**:
     - `startCmd` checks `id -u` and invokes `/usr/local/bin/kortix-entrypoint --cn-e2b-background` directly when `root`, or via `sudo -n -E` when non-`root`.
     - Inside `entrypoint.sh`: when invoked as `root`, existing line 133 drops privileges to `kortix` (`setpriv --reuid kortix ...`); when building with `CN_E2B_COMPAT=1` on a base where `user` holds uid 1000, keep `user` at 1000 and create `kortix` at next uid with passwordless `sudo` so `sudo -n -E -u kortix` works identically across both `root` and `user`.
     - In `apps/sandbox/entrypoint.sh`: support `--cn-e2b-background` flag (spawns main supervisor via `setsid -f` into `/var/log/kortix-entrypoint.log`, waits for `/kortix/health`, exits 0) AND ensure `KORTIX_DESKTOP_ALLOWED_HOSTS` supports comma-separated wildcards including `.sandbox.aliyuncs.com` (default fallback remains `.aec.local,.daytonaproxy01.net` for Platinum/Daytona; `CnE2bProvider.create` injects `.${domain}`).
3. **Domestic Mirrors (`CN_MIRROR=1` build arg)**:
   - Add `ARG CN_MIRROR=0` and `ARG DOCKER_MIRROR=""` to `apps/sandbox/Dockerfile` and `cnMirror?: boolean` option to `KortixToolchainLayerOpts` in `packages/shared/src/sandbox/dockerfile-layer.ts`:
     - Base image prefix: `${DOCKER_MIRROR:+${DOCKER_MIRROR}/}ubuntu:24.04` (e.g. `docker.m.daocloud.io/library/ubuntu:24.04`).
     - `apt`: switch `/etc/apt/sources.list.d/ubuntu.sources` to `mirrors.aliyun.com` when `CN_MIRROR=1`.
     - `npm`/`pnpm`: `npm_config_registry=https://registry.npmmirror.com`.
     - `uv`/`pip`: `UV_INDEX_URL=https://mirrors.aliyun.com/pypi/simple/`.
     - When `CN_MIRROR=0` (default): rendered Dockerfile is **byte-identical** to current `dev` so existing `defaults.test.ts` and `desktop.test.ts` pass untouched!

---

## 6. PoC Closure Status & Remaining Open Items (`poc-aliyun-hangzhou.md §7`)

Live verification on `cn-hangzhou` (`2026-12-06` to `2026-12-07`) closed the core technical unknowns:

| Item | Status | Live Evidence / Locked Decision |
|---|---|---|
| **`P-1`: Non-official ACR image `envd:49983` auto-injection (`poc_custom_plain`)** | **VERIFIED / CLOSED** | Plain Debian 12 custom image from ACR built in `<75 s`, booted in `1,568 ms` with PID 1 `systemd`, `/usr/bin/envd` auto-injected and listening on `49983`, default user `root`, shell exec + file read/write passed. |
| **Desktop port decision (`desktop` market template vs `voxl:6901`)** | **VERIFIED / LOCKED** | Official `desktop` template runs `x11vnc + noVNC` on `:6080` only after `stream.start`, does **not** expose `:6901`, and lacks `kortix-agent:8000` / 6 Harnesses. **Locked decision**: keep `:6901` (`voxl`) on the self-built CompanyOS `apps/sandbox` Ubuntu 24.04 image; do not use the official Desktop market image. |
| **C2: HTML body `content-disposition: attachment` strip (`:3211`)** | **VERIFIED / CLOSED** | ACS gateway injects `content-disposition: attachment` on `text/html`; `clientResponseHeaders(..., { stripAttachmentDisposition: true })` removes it while preserving `content-type: text/html; charset=utf-8`. |
| **C1 (Tier B), C3, C4, C5 live checks** | **VERIFIED / CLOSED** | C1: 130 s `:6901` WS echo completed 25/25 messages across 2 `4090 upstream-rotate` cycles (48.2 s, 96.4 s) with `0` `1006` drops. C3: `403` without token, `200` with token. C4: killed sandbox `500 InvocationError` + `GET /sandboxes/{id}` `404` -> `'dead'`. C5: top-level `autoPause: true` + `autoResume: { enabled: true }` resumed paused sandbox in `399 ms` (`200`). |
| **PoC Cleanup** | **VERIFIED / CLOSED** | All live sandboxes deleted (`GET /sandboxes` -> `200 []`); temporary templates (`poc_console_base`, `poc_custom_plain`, generated Desktop template) and ACR test image deleted. |

**Remaining open items before full production cutover**:
1. **ACR Enterprise provisioning (`cn-hangzhou`)**: Hangzhou currently has a Personal ACR instance only (flagged by Aliyun as unsuitable for production builds). Provision an ACR Enterprise instance with effective VPC binding and outbound `443/TCP` security group before production template builds.
2. **Live Tier A PTY seamless swap (`:8000/kortix/pty`)**: Re-verify Tier A 48 s rotation through the full `apps/api` route against live `cn-hangzhou` (the 130 s C1 live check exercised Tier B via local `Bun.serve`).
3. **Additional presets & SDK `files.write/read` check**: Re-verify non-`aliyun-acs` presets (`tencent-ags`, `ppio`, etc.) against top-level `autoPause`/`autoResume`, confirm SDK `files.write/read` on custom ACR images, and re-confirm whether the 58 s WS hard limit is configurable at gateway/template level.

---

## 7. Failure Modes, Retries & Quota GC

| Failure Mode | Handling |
|---|---|
| ACS `500 InternalServerError` on paused sandbox (no `autoResume`) | `classifyProxyResponse` queries `GET /sandboxes/{id}` -> sees `paused` -> returns `'not-running'` -> `retry.ts` calls `wakeSandbox` -> `CnE2bProvider.start()` resumes in ~521 ms -> retries request. |
| ACS `500 InvocationError` on killed sandbox | `classifyProxyResponse` queries `GET /sandboxes/{id}` -> sees `404` -> returns `'dead'` -> marks `sawDeadSignal = true`, transitions row to `error` after retry budget, stops hammering. |
| ACS `403` missing/wrong `e2b-traffic-access-token` | `classifyProxyResponse` returns `'auth-failed'` -> invalidates ingress cache -> reloads token from DB/provider -> retries once on `GET`/`HEAD`. |
| `commands.run` hangs on background daemon | All daemon launches (`ensureAppRuntimeStarted`, recovery) MUST pass `{ background: true }` and never `nohup ... &` in foreground. |
| ACS org template quota fills up | `impl-cne2b` exports `reconcileCnE2bTemplateQuota()` from `apps/api/src/snapshots/quota-gc.ts` (reusing `selectSnapshotsToReap` and `CN_SANDBOX_TEMPLATE_QUOTA`); `impl-ui-cli` (owner of `apps/api/src/projects/maintenance.ts`) wires the call gated by `config.isProviderEnabled('cn-e2b')` (or Phase 0 adds the conditional hook). |

---

## 8. Parallel Worker File Ownership (`impl-cne2b`)

In Stages 1–2 (after Phase 0 merges), worker `impl-cne2b` exclusively owns:
- `apps/api/src/platform/providers/cn-e2b.ts` (new)
- `apps/api/src/platform/providers/cn-e2b-presets.ts` (new)
- `apps/api/src/platform/providers/cn-e2b.test.ts` (new)
- `apps/api/src/snapshots/providers/cn-e2b.ts` (new)
- `apps/api/src/snapshots/providers/cn-e2b-aliyun-openapi.ts` (new)
- `apps/api/src/snapshots/providers/cn-e2b.test.ts` (new)
- `apps/api/src/snapshots/providers/index.ts` (register `cnE2bProvider`)
- `apps/api/src/snapshots/quota-gc.ts` (add `reconcileCnE2bTemplateQuota`)
- `apps/api/src/sandbox-proxy/ws-proxy.ts` (proactive rotation timer + `4090` / handover)
- `apps/api/src/sandbox-proxy/preview-response.ts`, `provider-auth.ts`, `forward/*` (except `turn-start.ts`, owned by `impl-drives`) (Phase 1 proxy refinements)
- `apps/sandbox/Dockerfile`, `apps/sandbox/entrypoint.sh`
- `packages/shared/src/sandbox/dockerfile-layer.ts`, `packages/shared/src/sandbox/defaults.ts`

Zero overlap with `impl-drives` or `impl-ui-cli`.
