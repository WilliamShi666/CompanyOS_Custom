---
title: Phase 1 Acceptance Criteria — cn-e2b Adapter, Gen-2 Templates & All 7 PoC Constraints
phase: 1
status: stage-0-spec (synced post-live-PoC & post-live-verification)
baseline: dev @ 6aa122ac53
owner: qa-spec
updated: 2026-12-07
---

# Phase 1 Acceptance Criteria: `cn-e2b` Adapter & PoC Hard-Constraint Proof

Phase 1 delivers `CnE2bProvider` (`apps/api/src/platform/providers/cn-e2b.ts`), vendor preset resolution (`cn-e2b-presets.ts`), snapshot building (`apps/api/src/snapshots/providers/cn-e2b.ts` + `cn-e2b-aliyun-openapi.ts`), transparent `<50s` WebSocket rotation in `ws-proxy.ts`, domestic mirror acceleration in `apps/sandbox/Dockerfile`, and Gen-2 startup compatibility (`entrypoint.sh`).

Every PoC hard constraint observed in `.agents/skills/learnings/work/cn-sandbox/poc-aliyun-hangzhou.md` must be verified at both the fast isolated unit layer (fake timers / mocked HTTP) and the real live Alibaba Cloud ACS `cn-hangzhou` data plane.

---

## 1. T0 Static Verification Gates

| Package | Command | Pass Condition |
|---|---|---|
| `kortix-api` | `pnpm --filter kortix-api typecheck && pnpm --filter kortix-api lint` | Exit `0` |
| `@kortix/shared` | `pnpm --filter @kortix/shared typecheck` | Exit `0` |
| `@kortix/ui` | `pnpm --filter @kortix/ui typecheck && pnpm --filter @kortix/ui lint` | Exit `0` |
| `kortixd` (if touched) | `( cd apps/kortix-sandbox-agent-server && bun run typecheck && bun run lint && bun run test:architecture )` | Exit `0` |
| Guardrails | `pnpm --filter @kortix/tests test unit/no-docs-tree.test.ts unit/fake-timers-restored.test.ts` | Exit `0` |

---

## 2. Targeted Unit & Contract Test Suite (Hermetic, < 10s per File)

Every unit test runs offline with mocked HTTP/WS endpoints and injected delays or fake timers (never real `sleep(58_000)`):

```bash
# cn-e2b provider, presets, OpenAPI client, and snapshot adapter
# Note: cn-e2b.test.ts, cn-e2b-presets.test.ts, snapshots/providers/cn-e2b.test.ts,
#       cn-e2b-aliyun-openapi.test.ts, and ws-proxy-rotation.test.ts are new files added in Phase 1.
pnpm --filter kortix-api test \
  src/platform/providers/cn-e2b.test.ts \
  src/platform/providers/cn-e2b-presets.test.ts \
  src/platform/providers/provider-parity.test.ts \
  src/platform/providers/provider-boundary.test.ts \
  src/platform/providers/compute-rates.test.ts \
  src/snapshots/providers/cn-e2b.test.ts \
  src/snapshots/providers/cn-e2b-aliyun-openapi.test.ts

# Proxy WS proactive rotation, attachment header stripping, and retry verdicts
pnpm --filter kortix-api test \
  src/sandbox-proxy/ws-proxy-rotation.test.ts \
  src/sandbox-proxy/ws-proxy-keepalive.test.ts \
  src/sandbox-proxy/ws-proxy-close-code.test.ts \
  src/sandbox-proxy/preview-response-contract.test.ts \
  src/sandbox-proxy/forward/retry.test.ts \
  src/sandbox-proxy/provider-auth.test.ts

# Provider routing precedence & sandbox Dockerfile layer generation
pnpm --filter kortix-api test \
  src/projects/lib/sessions.provider.test.ts \
  src/projects/lib/sessions.provider-failover-wiring.test.ts
pnpm --filter @kortix/shared test \
  src/sandbox/__tests__/layer-render.test.ts \
  src/sandbox/__tests__/layer-split.test.ts \
  src/sandbox/__tests__/defaults.test.ts \
  src/sandbox/__tests__/desktop.test.ts

# Frontend WS reconnect resilience (voxl desktop & PTY terminal)
pnpm --filter @kortix/ui test \
  src/terminal/pty-connection.test.ts \
  src/terminal/use-pty-connection.test.ts
```

---

## 3. Acceptance Matrix for All 7 PoC Hard Constraints

```text
+---------------------------------------------------------------------------------------------------+
|                           7 PoC Hard Constraints -> Verification Gates                            |
+----+--------------------------------------+--------------------------+----------------------------+
| #  | Aliyun ACS Express Constraint        | Hermetic Unit Proof      | Live cn-hangzhou Proof     |
+----+--------------------------------------+--------------------------+----------------------------+
| C1 | 58.0s hard WS cut (code 1006)        | Fake-timer rotation at   | >65s continuous voxl:6901, |
|    | Heartbeats do not extend             | CN_SANDBOX_WS_ROTATE_MS  | PTY:8000, Chrome:9333      |
+----+--------------------------------------+--------------------------+----------------------------+
| C2 | content-disposition: attachment      | clientResponseHeaders    | curl -I on :3211 HTML      |
|    | injected by ACS HTTP gateway         | strips gateway header    | renders inline (no dl)     |
+----+--------------------------------------+--------------------------+----------------------------+
| C3 | allowPublicTraffic: false opt-in     | create() payload &       | Direct -> 403; Proxy w/    |
|    | + e2b-traffic-access-token           | resolveIngress headers   | token -> 200               |
+----+--------------------------------------+--------------------------+----------------------------+
| C4 | Paused & killed BOTH return HTTP 500 | isNotRunningResponse()   | Paused -> 'paused',        |
|    | on gateway; body is identical        | calls GET /sandboxes/:id | Killed -> 'dead' (404)     |
+----+--------------------------------------+--------------------------+----------------------------+
| C5 | Deep sleep + autoResume: true        | create() top-level       | Pause 6.3-6.5s; resume <2s |
|    | (top-level autoPause + autoResume)   | autoPause/autoResume     | autoResume HTTP 200 399ms  |
+----+--------------------------------------+--------------------------+----------------------------+
| C6 | Gen-2 systemd, envd:49983 reserved,  | OpenAPI CreateTemplate   | Build via OpenAPI/console, |
|    | ENTRYPOINT ignored, root / user 1000 | + entrypoint/Dockerfile  | :8000/kortix/health 200    |
+----+--------------------------------------+--------------------------+----------------------------+
| C7 | Open PoC items & strict cleanup      | Config/quota unit guards | Execute open probes +      |
|    |                                      |                          | GET /sandboxes == 200 []   |
+----+--------------------------------------+--------------------------+----------------------------+
```

### Constraint C1 — 58.0s Hard WebSocket Cut & Tier A / Tier B Proactive Rotation (>65s Continuous Session)

**Unit assertions (`ws-proxy-rotation.test.ts`, `pty-connection.test.ts`)**:
- [ ] `CnE2bProvider.capabilities.wsMaxLifetimeMs === 58_000` and `wsProactiveRotateMs` defaults to `48_000` (configurable via `CN_SANDBOX_WS_ROTATE_MS`, disabled when `0`).
- [ ] **Tier A — Terminal PTY (`:8000` `/kortix/pty/:id/connect`)**: With fake timers at `proactiveRotateMs` (`48_000 ms`), `ws-proxy.ts` performs either a seamless proxy dual-socket swap (opening `nextUpstream` with fresh ingress headers and `?cursor=<tail>`, swapping `ws.data.upstream`, draining buffered frames, and closing the old upstream cleanly without disconnecting the browser leg) OR falls back to close code `4090` (`upstream-rotate`). In `packages/ui/src/terminal/pty-connection.ts`, close code `4090` triggers an immediate `0 ms` silent cursor-resumed reconnect with zero failure-counter increment and zero `"Reconnecting..."` overlay flash.
- [ ] **Tier B — Stateful Streams (`voxl:6901` H.264 stream, Chrome Bridge `:8000` -> `127.0.0.1:9333`, user app WS)**: Because raw mid-stream H.264 splicing corrupts the decoder, `ws-proxy.ts` proactively closes the socket at `proactiveRotateMs` (`48_000 ms`) with code `4090` (`upstream-rotate`) before the `58.0s` ACS `1006` cut. The client executes an immediate `0 ms` silent reconnect (receiving a fresh H.264 IDR keyframe in `< 500 ms` while preserving the last painted canvas frame and `SessionDesktop` `control` state, with zero `1006` / offline overlay).
- [ ] On unexpected `1006` close fallback, `refreshUpstream` invalidates stale ingress and client reconnects cleanly without unrecoverable failure.
- [ ] On access revocation (`armPreviewWsAccessRecheck`), both active and pending `nextUpstream` sockets close with code `4403` and `rotateTimer` is cleared (zero timer/socket leaks).

**Live black-box assertions (against `cn-hangzhou` through local `apps/api` `sandbox-proxy`)**:
- [x] **WS `6901` Tier B proactive rotation — LIVE-VERIFIED (`2026-12-06`..`2026-12-07`, `poc-aliyun-hangzhou.md` §7)**: Ran 130 s WS echo on `6901` through real `CnE2bProvider.resolveIngress` + `previewWsHandlers`; observed 2 proactive `4090 upstream-rotate` closes at `48.2 s` and `96.4 s`, client re-dialed each time, `25/25` messages echoed, `0` `1006` disconnects. (Full `voxl:6901` H.264 canvas frame preservation through full API route remains verified in Phase 3 browser E2E.)
- [x] **PTY `:8000` (`/kortix/pty/<id>/connect`, Tier A) — LIVE-VERIFIED on `cn-hangzhou` (`2026-12-07`)**: `open 117ms; t=65999ms readyState=1 (OPEN); T0_alive & T70_alive both received (same shell PID across 58s hard cut); 0 1006`.
- [ ] **Chrome CDP bridge (`:8000` `/kortix/chrome/bridge` -> `127.0.0.1:9333`, Tier B)**: Keep CDP bridge WS active across **>= 70s** (`4090` silent reconnect preserves in-box `127.0.0.1:9333` listener) and run a CDP ping/command after `t=65s`. Command succeeds with zero manual re-pair.

### Constraint C2 — `content-disposition: attachment` Stripped on HTML Preview (`:3211`)

**Unit assertions (`preview-response-contract.test.ts`)**:
- [ ] When `stripAttachmentDisposition` is `true` and upstream returns `content-disposition: attachment` (bare gateway header with no `filename=`), `clientResponseHeaders` removes it so browsers render `text/html` inline.
- [ ] Explicit app download responses (`content-disposition: attachment; filename="report.csv"`) remain preserved when the app explicitly intends a download (or follow the exact policy defined in `specs/phase-1-cn-e2b-adapter.md`).
- [ ] When `stripAttachmentDisposition` is `false`/undefined (Platinum), `content-disposition` is untouched.

**Live black-box assertions — LIVE-VERIFIED (`2026-12-06`..`2026-12-07`, `poc-aliyun-hangzhou.md` §7)**:
- [x] Real HTML (`text/html; charset=utf-8`, `<h1>cn-e2b-ok</h1>`) served on sandbox port `3211`: confirmed ACS gateway injects `content-disposition: attachment` alongside `content-type: text/html; charset=utf-8`.
- [x] `clientResponseHeaders(..., { stripAttachmentDisposition: true })` strips `content-disposition: attachment` while preserving `content-type: text/html; charset=utf-8`; without the option, the header remains untouched (Platinum zero-regression).
- [x] **End-to-end preview origin HTML render — LIVE-VERIFIED on `cn-hangzhou` (`2026-12-07`)**: `GET :3211/` returned `content-disposition: absent`, `content-type` preserved, inline HTML render.

### Constraint C3 — `allowPublicTraffic: false` Private Preview Enforcement

**Unit assertions (`cn-e2b.test.ts`, `provider-auth.test.ts`)**:
- [ ] When `CN_SANDBOX_PRIVATE_TRAFFIC=true` (default), `CnE2bProvider.create()` sends `network: { allowPublicTraffic: false }`.
- [ ] `CnE2bProvider` stores `trafficAccessToken` securely in sandbox metadata/cache (never logged in plaintext, redacted in error logs) and `resolveIngress()` attaches `e2b-traffic-access-token` to upstream headers.
- [ ] When `CN_SANDBOX_PRIVATE_TRAFFIC=false`, `allowPublicTraffic` is not forced false and no bogus token header breaks public mode.

**Live black-box assertions — LIVE-VERIFIED (`2026-12-06`..`2026-12-07`, `poc-aliyun-hangzhou.md` §7)**:
- [x] Direct request to `https://3211-<sandbox_id>.cn-hangzhou.sandbox.aliyuncs.com/` without `e2b-traffic-access-token` returned **`403`** (`215 ms`).
- [x] Direct request with wrong `e2b-traffic-access-token` returned **`403`** (PoC §3).
- [x] Request with correct `e2b-traffic-access-token` resolved by `CnE2bProvider.resolveIngress` returned **`200`** (`25 ms`).

### Constraint C4 — `isNotRunningResponse()` Queries `GET /sandboxes/{id}`

**Unit assertions (`cn-e2b.test.ts`, `forward/retry.test.ts`)**:
- [ ] On proxy upstream `500 InternalServerError` (`x-fc-error-type: FCCommonError` or `InvocationError`), `CnE2bProvider.isNotRunningResponse(res, externalId)` does **not** guess from the 500 body; it queries `GET {CN_SANDBOX_API_URL}/sandboxes/{externalId}`.
- [ ] Mapping assertions:
  - `GET /sandboxes/{id}` returns `200` with `state: 'paused'` -> returns `'paused'` (triggers wake/resume path, never marks box `'error'`).
  - `GET /sandboxes/{id}` returns `200` with `state: 'running'` -> returns `'running'` (treated as genuine app 500, no spurious wake).
  - `GET /sandboxes/{id}` returns `404` -> returns `'dead'` (sets `sawDeadSignal`, flips box to `'error'`).
  - Upstream proxy `404` with `Code: 'SandboxNotFound'` -> returns `'dead'` directly without extra round-trip.

**Live black-box assertions**:
- [x] **Killed -> `'dead'` LIVE-VERIFIED (`2026-12-06`..`2026-12-07`, `poc-aliyun-hangzhou.md` §7)**: `remove()` (`DELETE /sandboxes/{id}`, `207-320 ms`) -> gateway returns `500` with `x-fc-error-type: InvocationError` -> `GET /sandboxes/{id}` returns `404` -> `CnE2bProvider.isNotRunningResponse()` returns `'dead'` (`classifyProxyResponse()` returns `{ kind: 'dead', safeToRetryWrite: false }`).
- [ ] Create sandbox with `CN_SANDBOX_AUTO_RESUME=false` (`autoResume: { enabled: false }`), pause it, hit full `apps/api` preview proxy -> proxy detects `'paused'` via `GET /sandboxes/{id}`, resumes via `start()`, and retries to `200`.

### Constraint C5 — Deep Sleep & Top-Level `autoPause` / `autoResume` Wake in `< 2s`

**Unit assertions (`apps/api/src/platform/providers/cn-e2b.test.ts` at `e02a248c98`)**:
- [x] When `CN_SANDBOX_AUTO_RESUME=true` (default), `create()` sends top-level `autoPause: true`, `autoResume: { enabled: true }`, and **`lifecycle === undefined`** (the E2B REST gateway returns `201` and silently ignores nested `lifecycle: { onTimeout, autoResume }`; `lifecycle` is JS SDK constructor sugar only).
- [x] When `CN_SANDBOX_AUTO_RESUME=false`, `create()` sends top-level `autoPause: true`, `autoResume: { enabled: false }`, and `lifecycle === undefined`.
- [x] `stop()` calls `POST /sandboxes/{id}/pause` (or SDK `betaPause()`), tolerating 5-10s pause latency without premature timeout.
- [x] `start()` calls resume/connect endpoint and confirms `state === 'running'`.
- [x] `renewLifecycle()` extends sandbox timeout without waking a paused sandbox.

**Live black-box assertions — LIVE-VERIFIED (`2026-12-06`..`2026-12-07`, `poc-aliyun-hangzhou.md` §4 & §7)**:
- [x] Background processes & filesystem survive pause/resume (`commands.run(cmd, { background: true })` does not hang as `nohup ... &` did in PoC §2/§4).
- [x] `stop()` pauses to `state: 'paused'` in `6.3-6.5 s` (`< 15 s`).
- [x] Path A (explicit resume): `Sandbox.connect` / `start()` resumes in `521 ms` (`< 2 s`) with files and background process surviving (PoC §4).
- [x] Path B (top-level `autoPause: true`, `autoResume: { enabled: true }` HTTP wake): After `stop()` (`state: 'paused'`), HTTP request with `e2b-traffic-access-token` returned **`200` in `399 ms`** (`< 2 s`) and transitioned sandbox to `state: 'running'` (`poc-aliyun-hangzhou.md` §7).
- [ ] Verify non-Aliyun presets (`tencent-ags`, `ppio`, etc.) against the top-level `autoPause`/`autoResume` wire format when those presets are exercised live.

### Constraint C6 — Gen-2 Image Build, `systemd`, `envd:49983`, `root`/`user` Startup & Domestic Mirrors

**Unit & static assertions**:
- [ ] `apps/api/src/snapshots/providers/cn-e2b-aliyun-openapi.ts` implements Aliyun ROA/RPC signing for `sandbox20260820` (`CreateTemplate`, `GetTemplate`, `DeleteTemplate`, `ListTemplates`) — never calls broken E2B SDK `Template.build` on `aliyun-acs` preset.
- [ ] `apps/api/src/snapshots/providers/cn-e2b.ts` sets Gen-2 `startCmd` to handle both `root` (verified default user in custom ACR images, `poc-aliyun-hangzhou.md` §7) and non-`root` `user` (`uid 1000`, default in official `base`):
  `if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/kortix-entrypoint --cn-e2b-background; else sudo -n -E /usr/local/bin/kortix-entrypoint --cn-e2b-background; fi`
  and `readyCmd` to `curl -sf http://127.0.0.1:8000/kortix/health` (verified in `apps/api/src/snapshots/providers/cn-e2b.test.ts`).
- [ ] `apps/sandbox/Dockerfile` and `packages/shared/src/sandbox/dockerfile-layer.ts` support domestic mirror build args (`CN_MIRROR=1` / `CN_SANDBOX_DOCKER_MIRROR=docker.m.daocloud.io`) for base image, `apt` (Aliyun/Tsinghua), `npm`/`pnpm` (npmmirror), `uv`/`pip`, and Playwright/Chromium.
- [ ] `apps/sandbox/Dockerfile` and `entrypoint.sh` never bind port `49983` (reserved for `envd`).
- [ ] `apps/sandbox/entrypoint.sh:78` includes `.${CN_SANDBOX_DOMAIN}` in `KORTIX_DESKTOP_ALLOWED_HOSTS` (defaulting safely alongside `.aec.local,.daytonaproxy01.net`) so `voxl:6901` accepts `6901-<sandbox_id>.cn-hangzhou.sandbox.aliyuncs.com` Host headers.
- [ ] Resource defaults in `config.ts` / `CnE2bProvider`: `CN_SANDBOX_DEFAULT_CPU=4`, `CN_SANDBOX_DEFAULT_MEMORY_GB=8`, `CN_SANDBOX_DEFAULT_DISK_GB=20` (exceeding ACS base template 2C/2G/15G ceiling).

**Live Gen-2 template assertions**:
- [x] **P-1 Custom ACR non-official image `systemd` + `envd:49983` auto-injection — LIVE-VERIFIED (`2026-12-07`, `poc-aliyun-hangzhou.md` §7)**: Built plain Debian 12 custom image from Personal ACR (`poc_custom_plain`, ready in `< 75 s`, created sandbox in `1568 ms`). Confirmed PID 1 is `/usr/sbin/init` (`systemd`), `/usr/bin/envd` is platform-injected and listens on `49983`, default user is `root`, and shell exec + file read/write work.
- [x] **`cn-e2b-env-inject.ts` desktop allowlist & restart (`6aa122ac53`) — LIVE-VERIFIED on `cn-hangzhou` (`2026-12-07`)**: Bug A (preserve full `KORTIX_DESKTOP_ALLOWED_HOSTS` allowlist in `buildCnE2bBootEnv`) + Bug B (stop and restart `kortix-desktop` with injected env in `buildInjectScript`) flipped `GET /p/<ext>/6901/` from `403` to `200`, with `voxl` argv containing `.cn-hangzhou.sandbox.aliyuncs.com`.
- [ ] Build or register full CompanyOS Ubuntu 24.04 Gen-2 template (and `kortix-mykortix` template) via `AliyunSandboxOpenApiClient` (`CreateTemplate`) or console from ACR image (`linux/amd64`), with root/non-root `startCmd` (`if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/kortix-entrypoint --cn-e2b-background; else sudo -n -E /usr/local/bin/kortix-entrypoint --cn-e2b-background; fi`) and ready command `curl -sf http://127.0.0.1:8000/kortix/health`.
- [ ] Template `buildStatus` reaches `ready` within the 5-minute readiness window.
- [ ] Boot sandbox from the built CompanyOS template -> verify inside sandbox via `exec()`:
  - PID 1 is `/usr/sbin/init` (`systemd`).
  - `/usr/bin/envd` is running and listening on `49983` (no port clash).
  - `kortix-agent` is listening on `8000` and `/kortix/health` returns `200` with `hasDesktop: true`.
  - `voxl` is listening on `6901` with `--allowed-hosts` containing `.cn-hangzhou.sandbox.aliyuncs.com`.
  - `/dev/shm/kortix/agent-env.sh` is writable (`SHM_WRITABLE`) and process groups (`-pgid`) work for external Harnesses.
  - Allocated resources match `>= 4 vCPU / 8 GiB RAM / 20 GiB disk`. *(Note — Defect 7, live-confirmed on `cn-hangzhou` `2026-12-07`: `POST /sandboxes` returns `201` while ignoring `cpuCount`/`memoryMB`/`diskSizeMB` — requested `cpuCount=2, memoryMB=4096, diskSizeMB=30720` booted template-baked `cpuCount=4, memoryMB=8192, diskSizeMB=15360`. Per-app sizing follow-up: build one template per resource spec.)*

### Constraint C7 — Open PoC Items Closure, Locked Desktop Decision & Zero-Leak Cleanup

Track every item from `poc-aliyun-hangzhou.md` §7:

- [x] **P-1 (`poc_custom_plain` non-official `envd` injection) — CLOSED / LIVE-VERIFIED (`2026-12-07`)**: Platform auto-injects `/usr/bin/envd` on `49983` with PID 1 `systemd` into non-official ACR images; default user is `root` (handled by root/non-root `startCmd` in C6).
- [x] **P-2 (`desktop` market template `6901`) — CLOSED / DECISION LOCKED (`2026-12-07`)**: Verified official Desktop market image serves `x11vnc + noVNC` on port `6080` only after `stream.start` (not `6901`) and lacks `kortix-agent:8000` and the 6 Harnesses. **Locked decision**: keep `voxl` on port `6901` inside our self-built CompanyOS Ubuntu 24.04 `apps/sandbox` image; do NOT use the official Desktop `6080` `noVNC` image.
- [x] **P-4 (HTML body `content-disposition`) — CLOSED / LIVE-VERIFIED (`2026-12-06`..`2026-12-07`)**: Confirmed ACS injects `content-disposition: attachment` on real `text/html` from `:3211` and `clientResponseHeaders` strips it cleanly (see C2).
- [x] **Live Tier A PTY seamless dual-socket swap — CLOSED / LIVE-VERIFIED (`2026-12-07`)**: Verified on `cn-hangzhou` (`open 117ms; t=65999ms readyState=1 (OPEN); T0_alive & T70_alive both received (same shell PID across 58s hard cut); 0 1006`, see C1).
- [x] **Defect 7 (`resourceSpec` on `POST /sandboxes`) — CLOSED / LIVE-CONFIRMED IGNORED (`2026-12-07`)**: `POST /sandboxes` returns `201` but ignores `cpuCount`/`memoryMB`/`diskSizeMB` (requested `2C/4096MB/30720MB` -> actual `4C/8192MB/15360MB`). Fields stay forwarded in `create()` with a comment; per-app sizing requires one template per spec (tracked below).
- [x] **Cleanup (`2026-12-07`) — LIVE-VERIFIED**: All PoC sandboxes killed (`GET {CN_SANDBOX_API_URL}/sandboxes` returned `200 []`), temporary console templates (`poc_console_base`, `poc_custom_plain`, generated Desktop template) deleted, test ACR image version `1` deleted, and zero secrets (`CN_SANDBOX_API_KEY`, `envdAccessToken`, `trafficAccessToken`, `mcpToken`, `CN_SANDBOX_ACR_PASSWORD`) leaked in tracked files.
- [ ] **Remaining open items (tracked for production readiness / follow-up)**:
  1. **ACR Enterprise in `cn-hangzhou`**: Currently only a Personal edition ACR instance exists (`poc-aliyun-hangzhou.md` §7); production builds require an ACR Enterprise instance with effective VPC binding (and rotating/securing the temporary ACR fixed password).
  2. **Per-spec templates for `resourceSpec` (Defect 7 follow-up)**: Because Aliyun `POST /sandboxes` ignores `cpuCount`/`memoryMB`/`diskSizeMB` on `201`, build one template per resource tier when per-app sizing is required.
  3. **SDK `files.write/read` on custom-image sandbox**: Confirm E2B SDK file RPC works alongside shell exec on custom ACR image.
  4. **Other presets (`tencent-ags`, `ppio`, etc.)**: Verify top-level `autoPause`/`autoResume` wire format when targeting non-Aliyun presets.
  5. **58.0 s WS limit configurability**: Confirm on a future day whether any template/gateway setting changes the 58.0 s cut (proactive `48 s` rotation remains mandatory regardless).

---

## 4. Multi-Preset & Provider Routing Acceptance

- [ ] `resolveCnE2bConfig()` resolves valid defaults for all presets: `'aliyun-acs'`, `'tencent-ags'`, `'ppio'`, `'huawei-agentsphere'`, `'baidu-ax'`, `'ucloud'`, `'cubesandbox'`, and `'custom'`.
- [ ] Project routing precedence (`provider-precedence.ts`) works identically with `ALLOWED_SANDBOX_PROVIDERS=platinum,cn-e2b`:
  1. Explicit `body.provider: 'cn-e2b'` selects `cn-e2b`.
  2. Project pin `projects.metadata.default_sandbox_provider = 'cn-e2b'` selects `cn-e2b` even when `cn-e2b` balancer weight is `0`.
  3. Weighted balancer selects between `platinum` and `cn-e2b`.
  4. `body.provider: 'cn-e2b'` when `ALLOWED_SANDBOX_PROVIDERS=platinum` returns `400`.

---

## 5. `suna-harness-parity` & 6-Harness Invariant Check (Phase 1)

Inside a running `cn-e2b` Ubuntu 24.04 sandbox (with outbound reachability to `KORTIX_API_URL` and `KORTIX_LLM_BASE_URL`):

- [ ] `kortix-mykortix` template boots with `KORTIX_PROJECT_AUTO_CLONE=0`, `workspaceVolume: null`, locked to `pi` (`Roys Alpha`).
- [ ] External Harness binaries (`claude-code`, `codex`, `dsh`, `hermes`) are present and executable in the project image.
- [ ] `buildExternalHarnessEnv()` strips `KORTIX_TOKEN` and raw provider API keys; external Harness requests route through `llm-proxy:4319` and `egress-shim:4321`.
- [ ] `HarnessMcpBridge` starts on ephemeral localhost port and reaches `KORTIX_API_URL` (`cloud-team-bridge` ADR-9) for cross-sandbox coordination.
- [ ] Zero conflicts with `suna-harness-parity` files (parallel worker ownership strictly observed).

---

## 6. Platinum 100% Zero-Regression Check (Phase 1)

- [ ] `pnpm --filter kortix-api test src/platform/providers/platinum.test.ts src/platform/providers/platinum-private-ingress.test.ts src/platform/providers/platinum-start-restore.test.ts src/platform/providers/platinum-status.test.ts src/platform/providers/platinum-stop-confirm.test.ts src/platform/providers/platinum-app-runtime.test.ts` all pass (`0` failures).
- [ ] `provider-parity.test.ts` passes with `KNOWN_PROVIDERS` containing `['platinum', 'daytona', 'cn-e2b']` and confirms no provider-specific network-boundary special-casing regressed.
- [ ] With `ALLOWED_SANDBOX_PROVIDERS=platinum,cn-e2b`, a project pinned to `platinum` continues creating, proxying (`:8000`, `:6901`, `:3211`), pausing, and resuming on Platinum with zero `cn-e2b` code paths executed.
