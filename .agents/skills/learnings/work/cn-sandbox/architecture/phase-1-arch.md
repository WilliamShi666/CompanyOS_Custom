---
title: "Phase 1 Architecture: cn-e2b Runtime Provider, Gen-2 Templates & Proxy Resilience"
status: stage-0-design
owner: platform
baseline: "dev @ 09b39d6ac0"
updated: 2026-12-07
---

# Phase 1 Architecture: `cn-e2b` Runtime Provider, Gen-2 Snapshot Builder & Proxy Resilience

> **Objective**: Deliver full domestic cloud sandbox execution on **Alibaba Cloud Agent Sandbox Express (`cn-hangzhou`)** via a vendor-preset E2B-compatible provider (`CnE2bProvider` + `cnE2bProvider`), absorbing all 7 PoC hard constraints from `poc-aliyun-hangzhou.md` and guaranteeing full Ubuntu 24.04 + `voxl:6901` + 6-Harness parity.

---

## 1. Module Decomposition & Preset Architecture

```text
apps/api/src/platform/providers/
  |-- cn-e2b-presets.ts     : Preset table ('aliyun-acs' | 'tencent-ags' | 'ppio' |
  |                           'huawei-agentsphere' | 'baidu-ax' | 'ucloud' |
  |                           'cubesandbox' | 'custom') -> default apiUrl, domain,
  |                           capability overrides (wsMaxLifetimeMs, stripAttachment, etc.)
  |-- cn-e2b.ts             : CnE2bProvider implements SandboxProvider (name = 'cn-e2b')
                              Direct REST client (zero heavy runtime SDK lock-in; uses
                              native fetch + AbortSignal.timeout matching platinum.ts)

apps/api/src/snapshots/providers/
  |-- cn-e2b-aliyun-openapi.ts : Signed Aliyun OpenAPI v3 ROA/RPC client for
  |                              sandbox20260820 (CreateTemplate, GetTemplate,
  |                              DeleteTemplate, ListTemplates) in pure TypeScript
  |                              (node:crypto HMAC-SHA256 — zero Python dep in apps/api)
  |-- cn-e2b.ts                : cnE2bProvider: SandboxProviderAdapter (id = 'cn-e2b')
                                 Handles ACR image build/push + CreateTemplate +
                                 prebuilt template adoption + quota GC IO
```

### Multi-Vendor Preset Matrix (`cn-e2b-presets.ts`)

| Preset | Default `apiUrl` / `domain` | `wsProactiveRotateMs` | `stripAttachmentDisposition` | Template Build Strategy |
|---|---|---|---|---|
| `aliyun-acs` *(Primary)* | `https://api.<region>.sandbox.aliyuncs.com` / `<region>.sandbox.aliyuncs.com` | `48_000` (58 s hard cut) | `true` | Aliyun OpenAPI `sandbox20260820` + ACR Enterprise (or prebuilt template) |
| `tencent-ags` | Operator-configured `*.tencentags.com` | `0` (overrideable) | `false` | TCR + AGS Template API |
| `ppio` | Operator-configured PPIO `E2B_DOMAIN` | `0` (overrideable) | `false` | E2B Template API |
| `huawei-agentsphere` / `baidu-ax` / `ucloud` / `cubesandbox` / `custom` | Explicit `CN_SANDBOX_API_URL` + `CN_SANDBOX_DOMAIN` | `CN_SANDBOX_WS_ROTATE_MS` | Overrideable | Prebuilt template or provider API |

---

## 2. Sandbox Lifecycle State Machine & Deep Sleep Coordination

PoC verified (`poc-aliyun-hangzhou.md` §2, §4, §7): cold start 594–703 ms (SDK/REST `base`), pause 5.4–6.5 s, explicit `connect` resume 521 ms (files + background processes survive), top-level `autoPause: true` + `autoResume: { enabled: true }` HTTP wake 345–399 ms.

```text
                       POST /sandboxes
                       { templateID, timeout, envVars, metadata,
                         network: { allowPublicTraffic: !CN_SANDBOX_PRIVATE_TRAFFIC },
                         autoPause: true,
                         autoResume: { enabled: CN_SANDBOX_AUTO_RESUME } }
                       (top-level E2B REST fields; NEVER nested `lifecycle`,
                        which gateway returns 201 for and silently ignores)
                                     |
                                     v
                              +-------------+
             +--------------->|   running   |<-----------------------------+
             |                +------+------+                              |
             |                       |                                     |
   POST /sandboxes/{id}/resume       |  stop(): POST /sandboxes/{id}/pause |
   (or HTTP autoResume 345-399ms     |          + poll GET state=='paused' |
    if DB row active & deadline>now) |          (confirm <= 15s)           |
             |                       |  OR provider timeout (autoPause)    |
             |                       v                                     |
             |                +-------------+                              |
             +----------------|   paused    |---(HTTP w/ autoResume)------>+
                              +------+------+     (only reachable if API
                                     |             allows active DB row)
                     remove(): DELETE /sandboxes/{id} (204)
                                     |
                                     v
                              +-------------+
                              | 404 removed | (Gateway returns 500 InvocationError;
                              +-------------+  GET /sandboxes/{id} returns 404)
```

### Method-by-Method Mapping (`CnE2bProvider`)

1. **`create(opts: CreateSandboxOpts)`**:
   - Calls `assertWorkloadCredential('cn-e2b', opts, opts.envVars ?? {})`.
   - Resolves `templateID`: `opts.snapshot || config.CN_SANDBOX_TEMPLATE` (for `mykortix`, `CN_SANDBOX_MYKORTIX_TEMPLATE` if set).
   - Builds `envVars`: merges caller env + **`KORTIX_DESKTOP_ALLOWED_HOSTS=".${domain},.aec.local,.daytonaproxy01.net"`** (critical so `voxl:6901` accepts `6901-<id>.<domain>` Host header!).
   - Builds ownership metadata tags (`kortix.managed`, `kortix.env`, `kortix.instance`, `kortix.sandbox_id`, `kortix.workload`) matching `platinum.ts` so `listManagedRunningSandboxes()` scopes orphan reaping strictly to this environment.
   - Passes `timeout: Math.min(providerAutoStopBackstopMinutes() * 60, maxProviderTimeoutSec)` (default 12 h or vendor cap), `network: { allowPublicTraffic: !config.CN_SANDBOX_PRIVATE_TRAFFIC }`, and top-level `autoPause: true` + `autoResume: { enabled: config.CN_SANDBOX_AUTO_RESUME }` (never nested `lifecycle`: `lifecycle` is JS SDK constructor input only, and the REST gateway returns `201` while silently ignoring it — verified in `poc-aliyun-hangzhou.md` §7).
   - Captures `sandboxID`, `envdAccessToken`, `trafficAccessToken` (never logged!), and stores `trafficAccessToken` + `envdAccessToken` in encrypted/redacted provider cache & `ProvisionResult.metadata` (redacted from audit/debug logs).
   - Verifies/boots `kortix-agent:8000` readiness (in case a base/custom template did not auto-start `kortix-entrypoint` via template start command, falls back to launching via `envd` `commands.run(..., { background: true })`).
2. **`start(externalId)`**:
   - Calls `POST /sandboxes/{externalId}/resume` (or E2B connect endpoint) with `{ timeout }`. Polls `GET /sandboxes/{externalId}` until `state === 'running'` (30 s budget).
3. **`stop(externalId)`**:
   - Calls `POST /sandboxes/{externalId}/pause` (204). Polls `GET /sandboxes/{externalId}` until `state === 'paused'` or `404` (15 s budget, covering PoC's 5.4–6.5 s pause latency). Throws on timeout so reaper keeps row active and retries cleanly.
4. **`remove(externalId)`**:
   - Calls `DELETE /sandboxes/{externalId}` (treats `204` and `404` as success); evicts cached tokens.
5. **`getStatus(externalId)`**:
   - Calls `GET /sandboxes/{externalId}` -> maps `running` -> `'running'`, `paused` -> `'stopped'`, `404` -> `'removed'`, `error`/`failed` -> `'terminal'`, else `'unknown'`.
6. **`renewLifecycle(externalId)`**:
   - Calls `POST /sandboxes/{externalId}/timeout` with `{ timeout }` (never wakes a paused sandbox; checks/handles `404`/`409` gracefully).
7. **`exec(externalId, command, opts)`**:
   - Calls `envd` (`https://49983-<externalId>.<domain>` with `X-Access-Token: <envdAccessToken>` / ConnectRPC `process.Process/Start`) with `timeoutMs`. Never uses `nohup ... &` for background processes — background execution explicitly sets `{ background: true }` per PoC §2.
8. **`ensureAppRuntimeStarted(externalId)`**:
   - Because Gen-2 ignores `ENTRYPOINT`/`CMD`, checks `/kortix/bin/kortix-appd` status and starts it via `exec()` in background mode if not running (idempotent).
9. **`listManagedRunningSandboxes()`**:
   - Calls `GET /sandboxes?state=running`, filters by `metadata['kortix.managed']`, `kortix.env`, and `kortix.instance`.

---

## 3. Private Ingress, `isNotRunningResponse()` & Header Stripping

```text
Browser/SDK --> apps/api sandbox-proxy --> ACS Edge (https://<port>-<id>.cn-hangzhou.sandbox.aliyuncs.com)
                                             |
  Request headers injected by proxy:         |
    - e2b-traffic-access-token: <token>  (when CN_SANDBOX_PRIVATE_TRAFFIC=true)
    - Authorization: Bearer <serviceKey> (for kortix-agent:8000)
    - X-Kortix-User-Context: <signed>    (HTTP header; or __kortix_user_context query on WS)
                                             |
  Response inspection in forward/retry.ts:   |
    1. HTTP 403 + AccessDenied (missing/bad e2b-traffic-access-token)
         -> classifyProxyResponse() returns { kind: 'auth-failed', safeToRetryWrite: true }
         -> invalidatePreviewLink() -> refresh trafficAccessToken via GET /sandboxes/{id} -> retry
    2. HTTP 404 + SandboxNotFound
         -> classifyProxyResponse() returns { kind: 'dead', safeToRetryWrite: false }
    3. HTTP 500 + header 'x-fc-error-type' present
         -> calls provider.isNotRunningResponse(res, externalId)
         -> single-flight GET {CN_SANDBOX_API_URL}/sandboxes/{externalId} (3s timeout):
              * state === 'paused'  -> { kind: 'not-running', safeToRetryWrite: true } -> wakeSandbox()
              * HTTP 404 / killed   -> { kind: 'dead',        safeToRetryWrite: false } -> sawDeadSignal
              * state === 'running' -> null (pass genuine app 500 through untouched!)
    4. HTTP 2xx/3xx/4xx/5xx passthrough -> preview-response.ts clientResponseHeaders():
         -> if provider.capabilities?.stripAttachmentDisposition && !isExplicitDownloadRequest(req):
              if (/^\s*attachment\s*;?\s*$/i.test(headers.get('content-disposition') ?? '')) {
                headers.delete('content-disposition');
              }
         -> HTML preview (:3211), Slides (:3210), voxl (:6901), and user web apps render INLINE!
```

**Why bare `attachment` regex matters**: If a user's web app intentionally serves a downloadable file with `Content-Disposition: attachment; filename="report.pdf"`, it does NOT match `/^\s*attachment\s*;?\s*$/i` and passes through untouched. Only the ACS gateway's bare `content-disposition: attachment` is stripped!

---

## 4. 58.0 s Hard WebSocket Cut Mitigation (`ws-proxy.ts` + UI Clients)

PoC proved ACS gateway kills every WebSocket at **58.0 s (code 1006)** even with active 1 msg/s traffic or WS PINGs.

### 4.1 Classification of WS Channels Crossing ACS Gateway

| Channel | URL Pattern | Port | Stateful? | Handover Strategy |
|---|---|---|---|---|
| **Terminal PTY** | `/kortix/pty/:id/connect?cursor=<n>` | `8000` | Resumable by byte cursor | **Tier A: Seamless Proxy Dual-Socket Swap @ 48 s** (fallback to Tier B `4090` if swap fails) |
| **Desktop (`voxl`)** | `/ws` (H.264 stream) | `6901` | Stateful (H.264 SPS/PPS/IDR) | **Tier B: Graceful Proactive Rotation Close `4090` (`upstream-rotate`) @ 48 s + 0 ms Client Reconnect** |
| **Chrome Bridge** | `/kortix/chrome/bridge?ticket=<t>` | `8000` (-> `127.0.0.1:9333`) | JSON-RPC CDP session | **Tier B: Graceful Proactive Rotation Close `4090` (`upstream-rotate`) @ 48 s + 0 ms Reconnect** (extension re-dials bridge with same active ticket; `kortix-agent` keeps `127.0.0.1:9333` listener alive across brief reconnect!) |
| **User App WS (HMR, etc.)** | Arbitrary path | User port | Varies | **Tier B: Graceful Close `4090` (`upstream-rotate`) @ 48 s** (standard HMR clients auto-reconnect immediately) |

### 4.2 Detailed Handover Sequence

```text
=== TIER A: Seamless PTY Upstream Swap (Zero Client Disconnect) ===
Browser (xterm)           apps/api ws-proxy.ts                 ACS Gateway            kortix-agent:8000
     |                             |                                |                         |
     |<==== Client WS (open) =====>|=== Upstream WS #1 (t=0s) =====>|==== /pty/1/connect ====>|
     |                             |  (tracks last PTY seq/cursor   |                         |
     |                             |   or uses live tail reconnect) |                         |
     |                             |                                |                         |
     |                    [t = 48.0s: rotateTimer fires]            |                         |
     |                             |-- dial Upstream WS #2 -------->|==== /pty/1/connect ====>|
     |                             |   (fresh ingress headers +     |    ?cursor=<tail>       |
     |                             |    cursor=-1/tail)             |                         |
     |                             |<-- WS #2 OPEN -----------------|                         |
     |                             |  1. swap state.upstream = WS#2 |                         |
     |                             |  2. detach WS#1 close handler  |                         |
     |                             |  3. close WS#1 (code 1000) --->|                         |
     |                             |  4. arm next 48s rotateTimer   |                         |
     |<==== Client WS (STILL =====>|=== Upstream WS #2 (t=48..96s)=>|========================>|
     |      OPEN, ZERO 1006!)      |                                |                         |

=== TIER B: Stateful Stream Rotation (voxl:6901 / Chrome Bridge / Fallback) ===
Browser / Ext             apps/api ws-proxy.ts                 ACS Gateway              Sandbox
     |                             |                                |                       |
     |<===== Client WS ===========>|==== Upstream WS (t=0..48s) ===>|===> voxl:6901 / 8000  |
     |                    [t = 48.0s: rotateTimer fires]            |                       |
     |                             |-- close Upstream WS (1000) --->|                       |
     |<-- close(4090, "upstream-rotate") ---|                        |                       |
     |                             |                                |                       |
     | (Client sees 4090: NO backoff delay, NO error banner,        |                       |
     |  voxl keeps last canvas frame painted while reconnecting)    |                       |
     |-- immediate reconnect ----->|-- dial new Upstream WS ------->|===> fresh IDR frame   |
     |<===== Client WS (<300ms) ===|==== Upstream WS (t=48..96s) ==>|=======================|
```

**Client-side contracts**:
- `packages/ui/src/terminal/pty-connection.ts`: `classifyPtyClose()` recognizes code `4090` / `reason.includes('upstream-rotate')` (and `4500`/`1006`) -> returns `'reconnect'` with **0 ms immediate delay** on `4090` via `isProactiveRotateClose()` (bypassing failure-counter increment so it never hits `PTY_MAX_ATTACH_FAILURES = 5` after 5 minutes!).
- `packages/ui/src/session/panel/session-desktop.tsx` & `voxl` client: ensure `voxl` reconnect loop treats close code `4090` (`upstream-rotate`) as silent immediate reconnect without flashing "Desktop offline" or resetting user control state (`control === true`).
- `apps/api/src/sandbox-proxy/ws-proxy.ts`: `sanitizePreviewWsCloseCode()` already preserves codes in `3000..4999` (`ws-proxy.ts:330`), so `4090` passes cleanly on the wire.

---

## 5. Gen-2 Custom Image & Template Build Pipeline

```text
+---------------------------------------------------------------------------------------+
| Stage 1: Layered Dockerfile Rendering (CN_MIRROR=1)                                   |
|  packages/shared/src/sandbox/dockerfile-layer.ts + apps/sandbox/Dockerfile            |
|  - Base image: docker.m.daocloud.io/library/ubuntu:24.04                              |
|    (P-1 VERIFIED 2026-12-07: ACS auto-injects /usr/bin/envd:49983 into custom ACR     |
|    images; locked desktop port is 6901 `voxl` — official Desktop 6080 noVNC not used) |
|  - APT mirror: mirrors.aliyun.com/ubuntu                                              |
|  - npm/pnpm:   https://registry.npmmirror.com                                         |
|  - uv/PyPI:    https://mirrors.aliyun.com/pypi/simple/                                |
|  - Bakes: kortix-agent, kortix CLI, managed-skills, Xvfb+XFCE+voxl:6901,              |
|           Chromium+agent-browser, Claude Code, Codex, DeepSeek dsh, Hermes            |
|  - Preserves: /usr/bin/envd (:49983 RESERVED), systemd PID 1 compatibility,           |
|               user (uid 1000) + kortix sudoers NOPASSWD:ALL                           |
+------------------------------------------+--------------------------------------------+
                                           |
                                           v
+---------------------------------------------------------------------------------------+
| Stage 2: OCI Build & Push to Aliyun ACR Enterprise (cn-hangzhou)                      |
|  - Target: <CN_SANDBOX_ACR_REGISTRY>/<CN_SANDBOX_ACR_NAMESPACE>/<snapshotName>:latest |
|  - Platform: linux/amd64 (ACS Gen-2 requirement)                                      |
|  - VPC binding active + security group allows outbound 443/TCP                        |
+------------------------------------------+--------------------------------------------+
                                           |
                                           v
+---------------------------------------------------------------------------------------+
| Stage 3: Aliyun OpenAPI sandbox20260820 CreateTemplate (cn-e2b-aliyun-openapi.ts)     |
|  - image: <ACR image URI> + explicit ACR registry credentials                         |
|  - cpu: max(spec.cpu, CN_SANDBOX_DEFAULT_CPU=4)                                       |
|  - memoryMB: max(spec.memoryGb*1024, CN_SANDBOX_DEFAULT_MEMORY_GB*1024=8192)          |
|  - diskSizeMB: max(spec.diskGb*1024, CN_SANDBOX_DEFAULT_DISK_GB*1024=20480)           |
|  - startCmd (runs as `root` on custom ACR images or uid 1000 `user` on official base; |
|    ENTRYPOINT/CMD ignored by Gen-2):                                                  |
|      if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/kortix-entrypoint --cn-e2b-background; else sudo -n -E /usr/local/bin/kortix-entrypoint --cn-e2b-background; fi |
|  - readyCmd (polled up to 5 min, exit 0 = ready):                                     |
|      "curl -fsS http://127.0.0.1:8000/kortix/health >/dev/null"                       |
|  - Poll GetTemplate / GET /templates until buildStatus === 'ready'                    |
+---------------------------------------------------------------------------------------+
```

### Critical Gen-2 Entrypoint Adaptation (`apps/sandbox/entrypoint.sh`)

In Platinum/Docker, `kortix-entrypoint` runs as PID 1 and `exec`s `kortix-agent`. On ACS Gen-2, **PID 1 is `/usr/sbin/init` (`systemd`)**, `envd` is auto-injected as a systemd service on `:49983`, and live PoC §7 confirmed custom ACR images run as **`root`** by default while official `base` runs as **`user` (uid 1000, passwordless `sudo`)**:

1. `kortix-entrypoint` adds a `--cn-e2b-background` mode invoked via:
   `if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/kortix-entrypoint --cn-e2b-background; else sudo -n -E /usr/local/bin/kortix-entrypoint --cn-e2b-background; fi`
   - Ensures `/dev/shm` is `1777` tmpfs and `/workspace` exists and is writable by `kortix`/`user` (uid 1000).
   - Never conflicts with `user` vs `kortix` at uid 1000 (handles whichever username owns uid 1000 gracefully via `id -un 1000`!).
   - Starts `kortix-desktop start` (`Xvfb :1`, `XFCE`, `PulseAudio`, `voxl --port=6901 --allowed-hosts="${KORTIX_DESKTOP_ALLOWED_HOSTS}"`) detached via `setsid`.
   - Starts `/usr/local/bin/kortix-agent` detached via `setsid` (listening on `:8000`, never touching `:49983`) and exits 0 once `kortix-agent` is spawned so ACS's start command returns cleanly while `readyCmd` polls `http://127.0.0.1:8000/kortix/health`.
2. **Prebuilt Template Fast-Path**: If `CN_SANDBOX_ALIYUN_ACCESS_KEY_ID` is unset (e.g., dev box using a console-built template), `cnE2bProvider.getSnapshotState()` checks `GET /templates` via `CN_SANDBOX_API_KEY`; if `CN_SANDBOX_TEMPLATE` is active, sessions boot immediately without requiring OpenAPI build credentials.

---

## 6. Quota GC, Reliability & Security Guardrails

- **Template Quota GC (`apps/api/src/snapshots/quota-gc.ts`)**: Add `cnE2bSnapshotQuotaIo()` wired into `projects/maintenance.ts` when `config.isProviderEnabled('cn-e2b')`, respecting `CN_SANDBOX_TEMPLATE_QUOTA` (`100` default) and never deleting templates referenced by `sandbox_templates`, `lastReady`, or `projects.metadata.active_sandbox_*`.
- **Secret Redaction**: `envdAccessToken`, `trafficAccessToken`, `mcpToken`, `CN_SANDBOX_API_KEY`, `CN_SANDBOX_ALIYUN_ACCESS_KEY_SECRET`, and `CN_SANDBOX_ACR_PASSWORD` are NEVER written to logs, audit events, or error messages (hardened after the PoC incident note in `poc-aliyun-hangzhou.md` §Incident note).
- **Idempotency & Rate Limits**: `create()` tracks create attempts in `session_sandboxes.metadata`; transient 5xx/429 responses on `GET`/`POST /sandboxes` use bounded exponential backoff (max 3 attempts) without double-creating orphaned boxes.
