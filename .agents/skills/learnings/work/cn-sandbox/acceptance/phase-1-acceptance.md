---
title: Phase 1 Acceptance Criteria — cn-e2b Adapter, Gen-2 Templates & All 7 PoC Constraints
phase: 1
status: stage-0-spec
baseline: dev @ 09b39d6ac0
owner: qa-spec
updated: 2026-12-06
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
| C5 | Deep sleep + autoResume: true        | create() lifecycle opt & | Pause 5-7s; resume <2s;    |
|    |                                      | start() -> connect()     | autoResume HTTP -> 200 <2s |
+----+--------------------------------------+--------------------------+----------------------------+
| C6 | Gen-2 systemd, envd:49983 reserved,  | OpenAPI CreateTemplate   | Build via OpenAPI/console, |
|    | ENTRYPOINT ignored, user uid 1000    | + entrypoint/Dockerfile  | :8000/kortix/health 200    |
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
- [ ] **`voxl:6901` desktop stream (Tier B)**: Connect through `/v1/p/<externalId>/6901` (or preview origin) for **>= 70s**. Proxy triggers proactive `4090` (`upstream-rotate`) around `48s`; client silently reconnects in `< 500 ms` with fresh IDR keyframe while keeping last canvas frame & `control` state intact, zero `1006` or offline overlay past `65s`.
- [ ] **PTY `:8000` (`/kortix/pty/<id>/connect`, Tier A)**: Open interactive shell, set `TEST_VAR=alive_across_rotation`, stay connected for **>= 70s**, run `echo $TEST_VAR` at `t=68s`. Output prints `alive_across_rotation` across the `48s` handover with zero `Connection closed (1006)` banner.
- [ ] **Chrome CDP bridge (`:8000` `/kortix/chrome/bridge` -> `127.0.0.1:9333`, Tier B)**: Keep CDP bridge WS active across **>= 70s** (`4090` silent reconnect preserves in-box `127.0.0.1:9333` listener) and run a CDP ping/command after `t=65s`. Command succeeds with zero manual re-pair.

### Constraint C2 — `content-disposition: attachment` Stripped on HTML Preview (`:3211`)

**Unit assertions (`preview-response-contract.test.ts`)**:
- [ ] When `stripAttachmentDisposition` is `true` and upstream returns `content-disposition: attachment` (bare gateway header with no `filename=`), `clientResponseHeaders` removes it so browsers render `text/html` inline.
- [ ] Explicit app download responses (`content-disposition: attachment; filename="report.csv"`) remain preserved when the app explicitly intends a download (or follow the exact policy defined in `specs/phase-1-cn-e2b-adapter.md`).
- [ ] When `stripAttachmentDisposition` is `false`/undefined (Platinum), `content-disposition` is untouched.

**Live black-box assertions**:
- [ ] Serve a real `index.html` (`Content-Type: text/html; charset=utf-8`) on sandbox port `3211` (and a test web app port, e.g., `3000`).
- [ ] Direct `curl -sI -H "e2b-traffic-access-token: <token>" https://3211-<sandbox_id>.cn-hangzhou.sandbox.aliyuncs.com/` records whether ACS gateway injects `content-disposition: attachment` on real `text/html` (closes open PoC item).
- [ ] Proxied `curl -sI` through `apps/api` preview origin returns `HTTP/1.1 200`, `Content-Type: text/html`, and **no** `content-disposition: attachment` header.

### Constraint C3 — `allowPublicTraffic: false` Private Preview Enforcement

**Unit assertions (`cn-e2b.test.ts`, `provider-auth.test.ts`)**:
- [ ] When `CN_SANDBOX_PRIVATE_TRAFFIC=true` (default), `CnE2bProvider.create()` sends `network: { allowPublicTraffic: false }`.
- [ ] `CnE2bProvider` stores `trafficAccessToken` securely in sandbox metadata/cache (never logged in plaintext, redacted in error logs) and `resolveIngress()` attaches `e2b-traffic-access-token` to upstream headers.
- [ ] When `CN_SANDBOX_PRIVATE_TRAFFIC=false`, `allowPublicTraffic` is not forced false and no bogus token header breaks public mode.

**Live black-box assertions**:
- [ ] Direct `curl -s -o /dev/null -w "%{http_code}" https://8000-<sandbox_id>.cn-hangzhou.sandbox.aliyuncs.com/kortix/health` (no header) returns **`403`**.
- [ ] Direct request with wrong `e2b-traffic-access-token: invalid` returns **`403`**.
- [ ] Request through `apps/api` `sandbox-proxy` (which injects the sandbox's `e2b-traffic-access-token` + `Authorization: Bearer <serviceKey>`) returns **`200`**.

### Constraint C4 — `isNotRunningResponse()` Queries `GET /sandboxes/{id}`

**Unit assertions (`cn-e2b.test.ts`, `forward/retry.test.ts`)**:
- [ ] On proxy upstream `500 InternalServerError` (`x-fc-error-type: FCCommonError` or `InvocationError`), `CnE2bProvider.isNotRunningResponse(res, externalId)` does **not** guess from the 500 body; it queries `GET {CN_SANDBOX_API_URL}/sandboxes/{externalId}`.
- [ ] Mapping assertions:
  - `GET /sandboxes/{id}` returns `200` with `state: 'paused'` -> returns `'paused'` (triggers wake/resume path, never marks box `'error'`).
  - `GET /sandboxes/{id}` returns `200` with `state: 'running'` -> returns `'running'` (treated as genuine app 500, no spurious wake).
  - `GET /sandboxes/{id}` returns `404` -> returns `'dead'` (sets `sawDeadSignal`, flips box to `'error'`).
  - Upstream proxy `404` with `Code: 'SandboxNotFound'` -> returns `'dead'` directly without extra round-trip.

**Live black-box assertions**:
- [ ] Create sandbox with `CN_SANDBOX_AUTO_RESUME=false`, pause it, hit preview proxy -> proxy detects `'paused'` via `GET /sandboxes/{id}`, resumes via `start()`, and retries to `200`.
- [ ] Kill sandbox (`DELETE /sandboxes/{id}`), hit preview proxy -> `GET /sandboxes/{id}` returns `404` -> proxy classifies `'dead'` and marks sandbox row terminal cleanly instead of retrying 500 for 50s.

### Constraint C5 — Deep Sleep & `autoResume: true` Wake in `< 2s`

**Unit assertions (`cn-e2b.test.ts`)**:
- [ ] When `CN_SANDBOX_AUTO_RESUME=true` (default), `create()` sends `lifecycle: { onTimeout: 'pause', autoResume: true }`.
- [ ] `stop()` calls `POST /sandboxes/{id}/pause` (or SDK `betaPause()`), tolerating 5-10s pause latency without premature timeout.
- [ ] `start()` calls resume/connect endpoint and confirms `state === 'running'`.
- [ ] `renewLifecycle()` extends sandbox timeout without waking a paused sandbox.

**Live black-box assertions**:
- [ ] Write `/tmp/cn-e2b-persist.txt` and start a background marker process via `commands.run(cmd, { background: true })` (verifying `commands.run` does NOT hang as `nohup ... &` did in PoC).
- [ ] Call `stop()` -> completes in `< 15s` (PoC baseline `5.4-6.5s`); `GET /sandboxes/{id}` shows `state: 'paused'`.
- [ ] Path A (explicit resume): Call `start()` -> completes in **`< 2s`** (PoC baseline `521ms`); `/tmp/cn-e2b-persist.txt` and background process survive intact.
- [ ] Path B (`autoResume: true` HTTP wake): Pause again, send HTTP request through `sandbox-proxy` -> first request wakes sandbox in **`< 2s`** (PoC baseline `345ms`), returns `200`, and `GET /sandboxes/{id}` shows `state: 'running'`.

### Constraint C6 — Gen-2 Image Build, `systemd`, `envd:49983`, `user` UID 1000 & Domestic Mirrors

**Unit & static assertions**:
- [ ] `apps/api/src/snapshots/providers/cn-e2b-aliyun-openapi.ts` implements Aliyun ROA/RPC signing for `sandbox20260820` (`CreateTemplate`, `GetTemplate`, `DeleteTemplate`, `ListTemplates`) — never calls broken E2B SDK `Template.build` on `aliyun-acs` preset.
- [ ] `apps/sandbox/Dockerfile` and `packages/shared/src/sandbox/dockerfile-layer.ts` support domestic mirror build args (`CN_MIRROR=1` / `CN_SANDBOX_DOCKER_MIRROR=docker.m.daocloud.io`) for base image, `apt` (Aliyun/Tsinghua), `npm`/`pnpm` (npmmirror), `uv`/`pip`, and Playwright/Chromium.
- [ ] `apps/sandbox/Dockerfile` and `entrypoint.sh` never bind port `49983` (reserved for `envd`).
- [ ] `apps/sandbox/entrypoint.sh:78` includes `.${CN_SANDBOX_DOMAIN}` in `KORTIX_DESKTOP_ALLOWED_HOSTS` (defaulting safely alongside `.aec.local,.daytonaproxy01.net`) so `voxl:6901` accepts `6901-<sandbox_id>.cn-hangzhou.sandbox.aliyuncs.com` Host headers.
- [ ] Resource defaults in `config.ts` / `CnE2bProvider`: `CN_SANDBOX_DEFAULT_CPU=4`, `CN_SANDBOX_DEFAULT_MEMORY_GB=8`, `CN_SANDBOX_DEFAULT_DISK_GB=20` (exceeding ACS base template 2C/2G/15G ceiling).

**Live Gen-2 template assertions**:
- [ ] Build or register CompanyOS Ubuntu 24.04 Gen-2 template (and `kortix-mykortix` template) via `AliyunSandboxOpenApiClient` (`CreateTemplate`) or console from ACR image (`linux/amd64`), with start command `sudo -n -E /usr/local/bin/kortix-entrypoint --cn-e2b-background` and ready command `curl -sf http://127.0.0.1:8000/kortix/health` running as `user` (uid `1000`, passwordless `sudo`).
- [ ] Template `buildStatus` reaches `ready` within the 5-minute readiness window.
- [ ] Boot sandbox from the built template -> verify inside sandbox via `exec()`:
  - PID 1 is `/usr/sbin/init` (`systemd`).
  - `/usr/bin/envd` is running and listening on `49983` (no port clash).
  - `kortix-agent` is listening on `8000` and `/kortix/health` returns `200` with `hasDesktop: true`.
  - `voxl` is listening on `6901` with `--allowed-hosts` containing `.cn-hangzhou.sandbox.aliyuncs.com`.
  - `/dev/shm/kortix/agent-env.sh` is writable (`SHM_WRITABLE`) and process groups (`-pgid`) work for external Harnesses.
  - Allocated resources match `>= 4 vCPU / 8 GiB RAM / 20 GiB disk`.

### Constraint C7 — Open PoC Items Closure & Zero-Leak Cleanup

Before closing Phase 1, run and record results for every open item from `poc-aliyun-hangzhou.md`:

- [ ] **Open Item 1 (`poc_custom_plain` non-official `envd` injection)**: Build a minimal non-official Ubuntu 24.04 image from ACR without pre-installed `envd`; verify whether ACS auto-injects `/usr/bin/envd` on `49983` or whether our Dockerfile must include/bake `envd` compatibility. Record verified answer in `poc-aliyun-hangzhou.md`.
- [ ] **Open Item 2 (`desktop` market template `6901`)**: Record whether official `desktop` exposes `6901` (informational; primary path uses CompanyOS Ubuntu 24.04 custom template with `voxl:6901`).
- [ ] **Open Item 3 (58.0s WS lifetime re-check)**: Confirm whether 58.0s cut reproduces on custom Gen-2 template and whether any gateway/template setting extends it; verify proactive rotation handles 58.0s unconditionally regardless.
- [ ] **Open Item 4 (HTML body `content-disposition`)**: Verify header on real `text/html` body from `:3211` (see C2).
- [ ] **Open Item 5 (ACR Enterprise status in `cn-hangzhou`)**: Confirm whether an ACR Enterprise instance with effective VPC binding is provisioned (or record Personal-edition dev-only caveat if still pending account-owner upgrade).
- [ ] **Mandatory Cleanup**: Kill all temporary test sandboxes and delete temporary PoC templates; verify `GET {CN_SANDBOX_API_URL}/sandboxes` returns `200 []` (or zero leaked test boxes) and no secrets (`CN_SANDBOX_API_KEY`, `envdAccessToken`, `trafficAccessToken`, `mcpToken`, `CN_SANDBOX_ACR_PASSWORD`) appear in logs, stdout, or tracked files.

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
