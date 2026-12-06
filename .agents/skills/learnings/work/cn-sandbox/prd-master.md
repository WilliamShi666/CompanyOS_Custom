---
title: "Master PRD: CompanyOS Domestic Sandbox & Cloud Computer Dual Execution Path"
status: stage-0-design
owner: platform
baseline: "dev @ 09b39d6ac0"
updated: 2026-12-07
---

# Master PRD: Domestic Sandbox & Cloud Computer Dual Execution Path (`cn-e2b` + Platinum-Free Drives)

> **Baseline**: Repository `/mnt/d/CompanyOS`, branch `dev` @ `09b39d6ac0` (disk source verified; stale `.gitnexus` at `1675f13` not used).
> **Compliance**: Decisions D1–D4 locked on 2026-12-06. Internal company self-use only under base `LICENSE` (ELv2); zero reliance on `WHITE-LABEL-LICENSE.md` Exclusive Compute Agreement. Zero customer data, real secrets, tokens, or real IDs appear in this document.

---

## 1. Problem Statement & Locked Decisions

CompanyOS currently runs every cloud computer session, project Files drive, My Kortix personal memory store, and dynamic App volume on Platinum (`apps/api/src/platform/providers/platinum.ts`, `apps/api/src/drives/volumes.ts`). For domestic China internal deployment, Platinum presents three blocking gaps:

1. **Cross-border latency and network instability**: Browser previews, `voxl:6901` desktop streams, terminal PTYs, and Docker image builds suffer high RTT and intermittent drops across international links.
2. **Cross-border data residency**: Project Files (`kortix.drives`), My Kortix personal memory (`apps/api/src/memory/volume-ops.ts`), and session workspaces currently route to Platinum `/v1/volumes/*`.
3. **Hardcoded Platinum leaks outside the provider abstraction**: `sandbox-proxy`, `drives`, `memory`, `apps`, `snapshots`, `billing`, `dictation`, `cli`, and `ui` contain direct Platinum checks (`isPlatinumConfigured()`, `x-pt-edge-verdict`, `.apps.kortix.com`, `PLATINUM_INFERENCE_URL`).

### Locked Decisions (D1–D4)

| ID | Decision | Locked Scope |
|---|---|---|
| **D1** | Execution path priority | Route A (`cn-e2b` domestic E2B-compatible cloud adapter) first, targeting **Alibaba Cloud Agent Sandbox Express (`cn-hangzhou`)** as Phase 1 primary. Route B (`opensandbox` K8s/private/ARM64) deferred to post-Phase 3. |
| **D2** | Drives & My Kortix Memory decoupling | **Full decoupling from Platinum** (zero cross-border data). Abstract `DriveStorageBackend` backed by domestic S3-compatible object storage (Aliyun OSS / MinIO) + PostgreSQL metadata/version tables, paired with in-sandbox `KORTIX_DRIVE_SYNC=1`. |
| **D3** | Desktop OS scope | **Ubuntu 24.04 + `voxl:6901` only**. No Windows/Android desktop (AgentBay excluded from primary path). |
| **D4** | License boundary | **Internal company self-use only** under ELv2 (`LICENSE`). Platinum path stays 100% intact for non-CN or mixed deployments. |

---

## 2. Goals, Non-Goals & Hard Invariants

### Goals

1. **Dual Execution Path with Zero Platinum Regression**: Keep `PlatinumProvider`, `PlatinumAdapter`, and `PlatinumDriveStorageBackend` 100% functional. Support simultaneous `ALLOWED_SANDBOX_PROVIDERS=platinum,cn-e2b` or CN-only `ALLOWED_SANDBOX_PROVIDERS=cn-e2b`.
2. **Feature Parity for Non-Technical and Technical Users**: Deliver identical UX on `cn-e2b` for live desktop (`voxl:6901`), subdomain HTML/web preview (`3211`, `3210`, user ports), xterm PTY terminal (`8000`), file explorer + paused Git fallback, Chrome extension CDP bridge (`8000` -> `127.0.0.1:9333`), Drives, and My Kortix personal memory.
3. **Full 6-Harness & `suna-harness-parity` Compatibility**: Run standard Ubuntu 24.04 `apps/sandbox` image with `kortix-agent:8000` and all 6 Harnesses (`Roys Alpha`, `Pi`, `Claude Code`, `Codex`, `DeepSeek Harness`, `Hermes`) without diverging from `suna-harness-parity`.
4. **Zero Cross-Border Data in CN-Only Mode**: When `ALLOWED_SANDBOX_PROVIDERS=cn-e2b` and `KORTIX_DRIVE_STORAGE_BACKEND=object`, `apps/api` makes zero outbound requests to `api.platinum.dev` or any Platinum volume/billing/inference endpoint.
5. **Zero Vendor Lock-In Inside Route A**: Support multi-vendor presets (`aliyun-acs`, `tencent-ags`, `ppio`, `huawei-agentsphere`, `baidu-ax`, `ucloud`, `cubesandbox`, `custom`) through `CN_SANDBOX_PRESET` + `CN_SANDBOX_API_URL` + `CN_SANDBOX_DOMAIN`.

### Non-Goals (Out of Scope for Phases 0–3)

- Implementing Route B (`opensandbox` K8s/Kata/Kuasar/ARM64 private deployment).
- Integrating Alibaba Cloud Wuying AgentBay or Windows/Android desktop streams.
- Rewriting `packages/agent-tunnel` as a cloud sandbox reverse transport.
- Modifying `suna-harness-parity` agent-loop or team-bridge semantics.
- Migrating existing Platinum drive bytes automatically into OSS (both backends coexist per drive via `kortix.drives.storage_backend`).

---

## 3. User Personas & End-to-End Journeys

| Persona | Core Journey on `cn-e2b` | Must-Have Visible Outcome |
|---|---|---|
| **P1: Non-Technical Employee** | Logs into web app -> chats with My Kortix -> opens live Desktop panel -> views generated HTML report on `:3211` -> uploads files to Project Files -> recalls preferences in next session. | Desktop streams continuously > 65 s without manual reload; HTML preview renders inline (never downloads); Drives upload/read/version work with zero Platinum keys; My Kortix recalls personal memory. |
| **P2: Software Engineer** | Creates project pinned to `cn-e2b` -> delegates task to `Claude Code`, `Codex`, `DeepSeek Harness`, or `Hermes` -> uses PTY terminal > 65 s -> connects Chrome extension -> pauses session -> resumes next day. | All 6 Harnesses execute via `llm-proxy:4319` + `HarnessMcpBridge`; PTY survives 58 s gateway cut seamlessly; Chrome CDP bridge stays usable; paused sandbox wakes on HTTP/session open with files and background processes intact. |
| **P3: Platform Operator** | Configures `cn-e2b` + OSS/MinIO via env vars or `kortix self-host` -> builds domestic Ubuntu 24.04 template -> switches a project between `platinum` and `cn-e2b` via `provider_transitions`. | Zero-downtime DB migration; clear config validation errors/warnings; template builds succeed using domestic mirrors (`docker.m.daocloud.io`, mirrors.aliyun.com, npmmirror); rollback to `platinum` is a single config toggle. |

---

## 4. Functional Requirements

### Phase 0: Provider Decoupling Seams (Zero Feature Change)

| ID | Requirement | Primary Codebase Touchpoints |
|---|---|---|
| **FR-01** | Add `'cn-e2b'` to `kortix.sandbox_provider` DB enum, `SANDBOX_PROVIDERS`, `SandboxProviderName`, `KNOWN_PROVIDERS`, and `ProviderName`. | `packages/db/src/schema/kortix.ts`, Phase 0 migration, `packages/api-contract/src/index.ts`, `apps/api/src/config.ts`, `apps/api/src/platform/providers/contract.ts` |
| **FR-02** | Extend `SandboxProvider` with `capabilities`, `isNotRunningResponse()`, `isNotRunningError()`, and `classifyProxyResponse()` so `sandbox-proxy` has zero provider-name branches or Platinum-specific header checks. | `apps/api/src/platform/providers/contract.ts`, `platinum.ts`, `apps/api/src/sandbox-proxy/{backend,provider-auth,preview-response,forward/retry}.ts` |
| **FR-03** | Decouple dynamic App release routing (`chooseReleaseProvider`), frontend App URL host check (`KORTIX_APPS_BASE_DOMAIN`), Platinum billing ticks, and Platinum snapshot maintenance passes when Platinum is disabled. | `apps/api/src/apps/{routes,volumes}.ts`, `packages/ui/src/apps/kortix-app-url.ts`, `apps/api/src/billing/services/storage-charges.ts`, `apps/api/src/projects/maintenance.ts`, `apps/api/src/snapshots/builder.ts` |

### Phase 1: `cn-e2b` Adapter, Gen-2 Templates & Proxy Resilience

| ID | Requirement | Primary Codebase Touchpoints |
|---|---|---|
| **FR-04** | Implement `CnE2bProvider` (`name = 'cn-e2b'`) covering full `SandboxProvider` lifecycle (`create`, `start`, `stop`, `remove`, `getStatus`, `ensureRunning`, `renewLifecycle`, `exec`, `resolveIngress`, `routeIngress`, `resolveEndpoint`, `ensureAppRuntimeStarted`, `listManagedRunningSandboxes`). | `apps/api/src/platform/providers/cn-e2b.ts`, `cn-e2b-presets.ts`, `index.ts` |
| **FR-05** | Enforce opt-in private ingress: pass `network: { allowPublicTraffic: false }` on create (default ON via `CN_SANDBOX_PRIVATE_TRAFFIC`), store/refresh per-sandbox `trafficAccessToken`, and inject `e2b-traffic-access-token` in `resolveIngress()`. | `apps/api/src/platform/providers/cn-e2b.ts`, `sandbox-proxy/provider-auth.ts` |
| **FR-06** | Enable deep sleep lifecycle: send top-level E2B REST fields `autoPause: true` and `autoResume: { enabled: true \| false }` (default `true` via `CN_SANDBOX_AUTO_RESUME`; never nested `lifecycle`, which is JS SDK constructor input only and silently ignored with `201` by REST `POST /sandboxes`), map `stop()` -> `POST /sandboxes/{id}/pause`, `start()` -> `POST /sandboxes/{id}/resume` (or SDK `connect`), `remove()` -> `DELETE /sandboxes/{id}`. | `apps/api/src/platform/providers/cn-e2b.ts` |
| **FR-07** | Implement reliable `isNotRunningResponse()` for `cn-e2b`: never classify from bare gateway `500 InternalServerError`; query `GET /sandboxes/{id}` to distinguish `running`, `paused`, and `404` (`dead`). | `apps/api/src/platform/providers/cn-e2b.ts`, `sandbox-proxy/forward/retry.ts` |
| **FR-08** | Mitigate the **58.0 s hard WebSocket disconnect** (code 1006, unextendable by heartbeats) via proactive rotation (`CN_SANDBOX_WS_ROTATE_MS`, default `48000` ms) in `sandbox-proxy/ws-proxy.ts` + transparent client reconnect for `voxl:6901`, PTY `:8000`, and Chrome Bridge `/kortix/chrome/bridge`. | `apps/api/src/sandbox-proxy/ws-proxy.ts`, `forward/ws-upstream.ts`, `packages/ui/src/session/panel/session-desktop.tsx`, `packages/ui/src/terminal/pty-connection.ts` |
| **FR-09** | Strip gateway-injected `content-disposition: attachment` in `sandbox-proxy` on `cn-e2b` inline preview responses (especially `:3211` HTML preview and web app ports) while preserving explicit app-requested `attachment; filename=...` downloads. | `apps/api/src/sandbox-proxy/preview-response.ts`, `forward/upstream.ts` |
| **FR-10** | Inject `KORTIX_DESKTOP_ALLOWED_HOSTS` containing `.${CN_SANDBOX_DOMAIN}` (plus `.aec.local,.daytonaproxy01.net`) into `cn-e2b` sandboxes so `voxl:6901` accepts ACS preview Host headers (`6901-<id>.cn-hangzhou.sandbox.aliyuncs.com`). | `apps/api/src/platform/providers/cn-e2b.ts`, `apps/sandbox/entrypoint.sh` |
| **FR-11** | Implement `cnE2bProvider` (`SandboxProviderAdapter`) supporting Gen-2 templates (`systemd` PID 1, port `49983` reserved for `envd`, ignored `ENTRYPOINT`/`CMD`, start/ready commands as `user` uid 1000 with passwordless `sudo`, >= 4C/8G/20G+), Aliyun OpenAPI `sandbox20260820` (`CreateTemplate`) + ACR push, and domestic mirror support (`CN_MIRROR=1`, `docker.m.daocloud.io`). | `apps/api/src/snapshots/providers/cn-e2b.ts`, `cn-e2b-aliyun-openapi.ts`, `apps/sandbox/Dockerfile`, `packages/shared/src/sandbox/dockerfile-layer.ts` |

### Phase 2: Platinum-Free Drives, My Kortix Memory & Supporting Surfaces

| ID | Requirement | Primary Codebase Touchpoints |
|---|---|---|
| **FR-12** | Introduce `DriveStorageBackend` strategy interface with `PlatinumDriveStorageBackend` (100% existing behavior) and `ObjectDriveStorageBackend` reusing existing `ObjectStore` (`apps/api/src/object-store/s3.ts`, `@aws-sdk/client-s3`) + Postgres metadata/version tables (`kortix.drive_entries`, `kortix.drive_commits`, `kortix.drive_entry_versions`, `kortix.drive_uploads`). | `apps/api/src/drives/{storage-backend,platinum-storage-backend,object-storage-backend,volumes,service}.ts`, `packages/db/src/schema/kortix.ts` |
| **FR-13** | Support full Drive semantics on `ObjectDriveStorageBackend`: O(folder) non-recursive listing, recursive/paginated listing, `Range` reads (`416` on empty), `If-Match` etag CAS writes, atomic multi-file commits, 1 MiB SHA-256 block upload (`planUpload`/`putUploadBlock`/`commitUpload`), point-in-time reads (`at`), commit history, and `restoreVolume`. | `apps/api/src/drives/object-storage-backend.ts` |
| **FR-14** | Auto-enable `KORTIX_DRIVE_SYNC=1` bidirectional sandbox sync for non-Platinum sandboxes when `ObjectDriveStorageBackend` is active; zero S3/OSS credentials enter the sandbox. | `apps/api/src/drives/sync.ts`, `apps/api/src/platform/services/session-sandbox.ts`, `apps/kortix-sandbox-agent-server/src/services/drive-sync/drive-sync.ts` |
| **FR-15** | Decouple My Kortix personal memory from `isPlatinumConfigured()` by gating on `driveStorageAvailable()`. | `apps/api/src/sandbox-proxy/forward/turn-start.ts:415`, `apps/api/src/memory/volume-ops.ts` |
| **FR-16** | Support domestic/OpenAI-compatible dictation endpoint (`KORTIX_DICTATION_PROVIDER`) and configurable Apps base domain (`KORTIX_APPS_BASE_DOMAIN`). | `apps/api/src/projects/dictation/transcribe.ts`, `packages/ui/src/apps/kortix-app-url.ts` |

### Phase 3: CLI, UI, E2E Verification & Rollout

| ID | Requirement | Primary Codebase Touchpoints |
|---|---|---|
| **FR-17** | Update UI provider registry and `kortix self-host` wizard to display and configure `'cn-e2b'` and `KORTIX_DRIVE_STORAGE_BACKEND=object`. | `packages/ui/src/internal/lib/sandbox-providers.ts`, `apps/cli/src/commands/self-host.ts` |
| **FR-18** | Complete full human-perspective browser E2E verification (`agent-browser`) on an isolated `cn-sandbox` worktree stack after confirming `/mnt/d/suna-harness-parity` finished its browser E2E run and released host RAM. | See `acceptance/phase-3-browser-e2e-acceptance.md` |

---

## 5. Non-Functional Requirements & Quantified SLOs

| Category | Metric / Requirement | Target | Source / Proof Basis |
|---|---|---|---|
| **Startup Latency** | Warm/official template cold start (`Sandbox.create`) | <= 2.5 s P95 (PoC measured 594 ms SDK, 2.1 s raw REST) | `poc-aliyun-hangzhou.md` §2 |
| **Deep Sleep Pause** | `stop()` -> `POST /sandboxes/{id}/pause` | <= 10 s P95 (PoC measured 5.4–6.5 s) | `poc-aliyun-hangzhou.md` §4 |
| **Deep Sleep Resume** | Explicit `start()` (`connect`) or `autoResume` HTTP | <= 2.0 s P95 (PoC measured 521 ms connect, 345–399 ms HTTP autoResume) | `poc-aliyun-hangzhou.md` §4, §7 |
| **WS Continuity** | Continuous `voxl:6901` desktop & `:8000` PTY session duration across 58.0 s gateway cut | >= 65 s continuous with zero user-facing fatal error / zero lost PTY cursor bytes | Proactive rotation @ 48 s |
| **Drives Performance** | Non-recursive folder listing on `ObjectDriveStorageBackend` | O(folder entries) via `(drive_id, parent_dir)` index; P95 < 100 ms | Postgres indexed query |
| **Data Residency** | Outbound Platinum API calls in CN-only mode (`ALLOWED_SANDBOX_PROVIDERS=cn-e2b`, `KORTIX_DRIVE_STORAGE_BACKEND=object`) | **0 calls** | Mock/network audit test |
| **Security** | Direct unauthenticated hit to `https://<port>-<id>.<domain>/` when `CN_SANDBOX_PRIVATE_TRAFFIC=true` | **HTTP 403** `AccessDenied` | `poc-aliyun-hangzhou.md` §3 |
| **Resource Floor** | Default `cn-e2b` workstation spec | **>= 4 vCPU, 8 GiB RAM, 20 GiB disk** (up from ACS 2C/2G/15G default) | Multi-harness + Chromium + XFCE headroom |
| **Platinum Safety** | Existing Platinum unit/integration/proxy/drives tests | **100% pass, zero behavior delta** | Per-phase regression checks |

---

## 6. PoC Hard Constraints & Open PoC Closure Tracker

All 7 findings from `poc-aliyun-hangzhou.md` are mandatory design inputs (see `architecture-master.md` §4 for detailed engineering designs):

1. **58.0 s hard WS disconnect (`1006`)**: Heartbeats do not extend lifetime. Handled by proxy proactive rotation (`48 s`) + protocol-aware client reconnect.
2. **`content-disposition: attachment` injection**: Gateway adds this header on HTTP responses. Proxy strips bare gateway `attachment` on inline previews (`3211` and web ports).
3. **Opt-in private preview auth**: Default sandboxes are public (`200`). Adapter passes `network: { allowPublicTraffic: false }` and proxy injects `e2b-traffic-access-token`.
4. **`isNotRunningResponse()` ambiguity**: Paused (without `autoResume`) and killed sandboxes both return `500 InternalServerError`. Adapter queries `GET /sandboxes/{id}` for authoritative `state`.
5. **Deep sleep enabled**: Pause takes 5.4–6.5 s; `connect()` resumes in 521 ms with files and background processes intact; top-level REST fields `autoPause: true` and `autoResume: { enabled: true }` wake on first HTTP request in 345–399 ms (`poc-aliyun-hangzhou.md` §4, §7). Note: `lifecycle: { onTimeout: 'pause', autoResume: ... }` is JS SDK constructor input only — the REST gateway returns `201` and silently ignores nested `lifecycle`.
6. **Gen-2 template & image rules**: E2B SDK `Template.build` fails (`400`/`412`) -> build via Aliyun OpenAPI `sandbox20260820` (`CreateTemplate`) or console + ACR Enterprise; PID 1 is `systemd`; `envd` is auto-injected on port `49983` (reserved); `ENTRYPOINT`/`CMD` ignored; custom ACR images default to `root` whereas official `base` runs as `user` (uid 1000, passwordless `sudo`), so `startCmd` branches on `$(id -u)`; background commands use `commands.run(cmd, { background: true })`; domestic mirror `docker.m.daocloud.io`.
7. **Open PoC Closure Items (tracked to closure before Phase 1 production cutover)**:

| # | PoC Item | Status & Findings (`poc-aliyun-hangzhou.md` §7) | Blocking Phase | Notes / Contingency |
|---|---|---|---|---|
| **P-1** | `poc_custom_plain`: Non-official image `envd:49983` auto-injection | **CLOSED / VERIFIED (2026-12-07)**: Custom ACR image (plain Debian 12) boots with PID 1 `systemd`, `/usr/bin/envd` auto-injected listening on `49983`, default user `root`. | Resolved | Standard `apps/sandbox/Dockerfile` (`ubuntu:24.04`) builds directly to ACR without needing official `runtime-v2/base`. |
| **P-2** | Official `desktop` market template & desktop port decision | **CLOSED / DECISION LOCKED (2026-12-07)**: Keep **`6901` (`voxl`)** on self-built `apps/sandbox` image. Official Desktop image uses `x11vnc + noVNC` on `6080` (starts only via `stream.start`), does not open `6901`, and lacks `kortix-agent:8000` + 6 Harnesses. | Resolved | Never depend on official Desktop template; CompanyOS custom image owns `voxl:6901`. |
| **P-3** | Re-test 58.0 s WS limit on another day/template & confirm configurability | **OPEN (optimization)**: 130 s live run verified 48 s proactive `4090` rotation with 0 `1006` errors (25/25 messages). | Post-Phase 1 | Proactive 48 s rotation stays enabled (`CN_SANDBOX_WS_ROTATE_MS=48000`); Tier A live PTY swap remains to be re-run on live gateway. |
| **P-4** | HTML body (`Content-Type: text/html`) test for gateway `content-disposition: attachment` | **CLOSED / VERIFIED (2026-12-07)**: Gateway injects `content-disposition: attachment` on `text/html` (`:3211`); `clientResponseHeaders(..., { stripAttachmentDisposition: true })` strips it cleanly and preserves `content-type`. | Resolved | Bare `attachment` stripped on inline previews; explicit `filename=` downloads preserved. |
| **P-5** | Provision **ACR Enterprise** instance in `cn-hangzhou` with effective VPC binding + outbound 443 SG | **OPEN**: Hangzhou has ACR Personal only (flagged unstable for production builds). | Phase 1 Prod Cutover | Use ACR Personal for dev/staging PoC only; require ACR Enterprise before production rollout. |
| **P-6** | PoC resource cleanup verification | **VERIFIED (2026-12-07)**: `GET /sandboxes` = `200 []`; `poc_console_base`, `poc_custom_plain`, and generated Desktop template deleted. | Every PoC run | Re-run cleanup assertion after every live test session. |

---

## 7. Cross-Stream Boundary: `suna-harness-parity` & 6 Harnesses

Parallel worktree `/mnt/d/suna-harness-parity` brings `Claude Code`, `Codex`, `DeepSeek Harness` (`dsh`), and `Hermes` to full collaboration parity with `Roys Alpha` (`pi`) and `Pi` (`pi-minimal`) across Loops, Goals, `on-idle`, background `agent()`, `send_message`, `session_tasks`, `agent_teams`, and My Kortix delegation.

**Strict Isolation Contract**:
- **Zero shared file writes**: `cn-sandbox` touches ONLY provider, snapshot, proxy, drives, memory-storage, apps-routing, dictation, UI provider/WS-client, and self-host CLI layers. `cn-sandbox` NEVER modifies `apps/kortix-sandbox-agent-server/src/harness/**`, `apps/api/src/projects/teams/**`, or harness prompts/bridges.
- **6 Runtime Invariants preserved for all 6 Harnesses**:
  1. Full Ubuntu 24.04 `apps/sandbox` image with `/usr/local/bin/kortix-agent`, `/usr/local/bin/kortix`, `/opt/kortix/{claude,codex,dsh,hermes}`, `-pgid` process-group signaling, and `/dev/shm/kortix/agent-env.sh`.
  2. Multi-port HTTP/WS ingress via `sandbox-proxy` to `8000`, `6901`, `6902`, `3211`, `3210`, and user ports.
  3. Outbound HTTPS reachability from sandbox to `KORTIX_API_URL` and `KORTIX_LLM_BASE_URL` (supporting `turn-stream`, `cloud-team-bridge`, `git-proxy`, `drive-sync`, `llm-proxy:4319`).
  4. Default compute >= 4 vCPU / 8 GiB RAM / 20 GiB disk.
  5. Wildcard preview subdomain (`KORTIX_PREVIEW_BASE_DOMAIN`) with TLS for isolated browser origins.
  6. Sequential host-memory gate for Phase 3 browser E2E: confirm `/mnt/d/suna-harness-parity` completed browser E2E and freed RAM before launching the `cn-sandbox` browser stack.

---

## 8. Phased Delivery Plan, Rollback & Risk Register

```text
Phase 0 (Sequential Base)        Phase 1 & Phase 2 (Parallel Fan-Out)          Phase 3 (Integration & E2E)
+-------------------------+      +--------------------------------------+      +----------------------------+
| Decoupling Seams        |----->| Phase 1: cn-e2b Provider + Templates |----->| UI/CLI + Full Browser E2E  |
| - DB enum 'cn-e2b'      |      |   + WS 48s Rotation + Header Strip   |      | - Memory-queue gate check  |
| - SandboxProvider ext   |      |   (Worker: impl-cne2b)               |      | - CN-network pause check   |
| - Proxy/Apps/Maint      |      +--------------------------------------+      | - Multi-harness + Desktop  |
|   Platinum leak cleanup |      +--------------------------------------+      |   + Drives + Memory E2E    |
| (Zero feature change)   |----->| Phase 2: ObjectDriveStorageBackend   |----->| - Rollout & Demo Video     |
+-------------------------+      |   + OSS/MinIO + PG + DriveSync +     |      +----------------------------+
                                 |   My Kortix Memory + Dictation       |
                                 |   (Worker: impl-drives)              |
                                 +--------------------------------------+
```

### Rollback Strategy

- **Phase 0**: Additive enum + optional interface methods. Rollback by reverting commit; DB enum value `'cn-e2b'` is inert and requires no downward DDL.
- **Phase 1**: Controlled by `ALLOWED_SANDBOX_PROVIDERS`. Removing `cn-e2b` from the env var immediately routes all new sessions back to `platinum` while existing `cn-e2b` rows remain readable via `tryGetProvider()`.
- **Phase 2**: Controlled by `KORTIX_DRIVE_STORAGE_BACKEND=platinum|object|auto` and per-drive `kortix.drives.storage_backend`. Existing Platinum drives are never mutated or migrated; switching back to `platinum` requires zero DB rollback.

### Top Risks & Mitigations

| Risk | Severity | Mitigation |
|---|---|---|
| Non-official custom image `envd` injection (`P-1`) | Closed | Live-verified 2026-12-07 (`poc_custom_plain`): ACS auto-injects `/usr/bin/envd` on `:49983` with PID 1 `systemd` and default user `root`. |
| 58 s WS cut causes visible desktop black-frame flicker | High | Proactive rotation at 48 s (`CN_SANDBOX_WS_ROTATE_MS`); PTY uses cursor-resumable seamless dual-socket swap; `voxl:6901` uses fast reconnect with last-frame canvas hold until next IDR keyframe. |
| Local dev machine proxy/TUN blocks domestic Aliyun endpoints during E2E | Medium | Enforce CN-network pause protocol: pre-flight `curl` probe to `api.cn-hangzhou.sandbox.aliyuncs.com`; if blocked, pause and prompt operator to adjust proxy bypass. |
| Large Ubuntu 24.04 image (~4–6 GB) hits ACS build timeout (5 min ready wait) or ACR Personal flakiness | Medium | Pre-bake heavy toolchain layers into ACR image via CI (`CN_MIRROR=1` + `docker.m.daocloud.io`); keep ACS template start command minimal (< 15 s to `kortix-agent:8000` health); require ACR Enterprise for prod (`P-5`). |
| `voxl:6901` rejects ACS preview `Host` header | High | Inject `KORTIX_DESKTOP_ALLOWED_HOSTS` including `.${CN_SANDBOX_DOMAIN}` in `CnE2bProvider.create()` (verified at `apps/sandbox/entrypoint.sh:78`). |
