---
title: Phase 3 Implementation Spec — UI/CLI Polish, Worktree Rollout & Browser E2E Verification
phase: 3
status: locked-to-contract-lock-7
baseline: dev @ 09b39d6ac0
---

# Phase 3 Implementation Spec: UI/CLI Polish, Worktree Rollout & Browser E2E

## 1. Objective & Scope

Phase 3 completes operator/user surfaces (`packages/ui`, `apps/cli`) and defines the exact worktree isolation, memory-queue gating, CN-network pause protocol, and human-perspective browser E2E rollout sequence to prove the domestic `cn-e2b` + `ObjectDriveStorageBackend` path end-to-end without regressing Platinum or `suna-harness-parity`.

---

## 2. UI & CLI Surface Changes (`impl-ui-cli`)

### 2.1 Sandbox Provider Registry (`packages/ui/src/internal/lib/sandbox-providers.ts`)

Current disk file (`packages/ui/src/internal/lib/sandbox-providers.ts:3-16`) only lists `platinum` and `daytona`. Update to:

```ts
const PROVIDER_LABEL: Record<string, string> = {
  platinum: 'Platinum',
  'cn-e2b': 'Domestic Cloud (cn-e2b)',
  daytona: 'Daytona',
};
```

- `isLegacySandboxProvider(provider)` remains `provider === 'daytona'` (`cn-e2b` is a first-class provider, NOT legacy).
- `sandboxProviderRank(provider)` keeps Platinum at `0`, `'cn-e2b'` at `1`, and Daytona at `2`.
- Update `packages/ui/src/internal/lib/sandbox-providers.test.ts` (or add if absent) to assert `formatSandboxProvider('cn-e2b') === 'Domestic Cloud (cn-e2b)'` and `sortSandboxProviders(['daytona', 'cn-e2b', 'platinum'])` yields `['platinum', 'cn-e2b', 'daytona']`.

### 2.2 Dynamic App Base Domain (`packages/ui/src/apps/kortix-app-url.ts`)

- Already specified in Phase 0 (§6.2); owned by `impl-ui-cli` in Stages 1–2 if deferred from Phase 0 or refined alongside `apps/web` env wiring.
- Supports `NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN` so domestic self-hosted App URLs (e.g. `https://prod-demo-<key>.apps.company-ai.cn`) stay on their direct origin instead of routing through the generic preview forwarder.

### 2.3 Seamless WS Reconnect Polish (`packages/ui/src/terminal/pty-connection.ts` & `packages/ui/src/session/panel/session-desktop.tsx`)

1. **`packages/ui/src/terminal/pty-connection.ts`**:
   - Add close code `4090` (`upstream-rotate`) handling in `classifyPtyClose`: returns `'reconnect'`.
   - Export helper `isProactiveRotateClose(code: number, reason: string): boolean` (`code === 4090 || reason.toLowerCase().includes('upstream-rotate')`).
   - In `packages/ui/src/terminal/use-pty-connection.ts`: when `isProactiveRotateClose(ev.code, ev.reason)` is true, reconnect immediately (`0 ms` delay), keep current overlay phase `null` (no `"Reconnecting..."` flash), and do NOT increment `failuresRef`.
2. **`packages/ui/src/session/panel/session-desktop.tsx`**:
   - Keep `control` state (`user` vs `agent`) intact across background `voxl:6901` WS rotations; never remount the iframe unless `probe` transitions from `'unreachable'` back to `'reachable'`.

### 2.4 CLI Self-Host Wizard (`apps/cli/src/commands/self-host.ts`)

Current disk lines `2598-2624` and `2749-2785` hardcode `platinum` as the only offered provider. Update:

1. **Provider key map (`apps/cli/src/commands/self-host.ts:2749-2757`)**:
   ```ts
   const SANDBOX_PROVIDER_KEY: Record<string, string> = {
     platinum: 'PLATINUM_API_KEY',
     'cn-e2b': 'CN_SANDBOX_API_KEY',
     daytona: 'DAYTONA_API_KEY',
   };
   ```
   - Add `'CN_SANDBOX_API_KEY'` to `GIT_AND_SANDBOX_SECRET_KEYS` (`apps/cli/src/commands/self-host.ts:2779`) so doctor/status reports one composite sandbox check.
2. **Guided runtime wizard (`configureConnections`, lines `2598-2624`)**:
   - Offer provider selection via `selectFrom`: `['platinum', 'cn-e2b'] as const`, defaulting to current configured provider (or `'platinum'` for new installs to keep existing UX unchanged).
   - When `'cn-e2b'` is selected:
     - Prompt `CN_SANDBOX_PRESET` (`aliyun-acs`, `tencent-ags`, `ppio`, `huawei-agentsphere`, `baidu-ax`, `ucloud`, `cubesandbox`, `custom`; default `aliyun-acs`).
     - Prompt secret `CN_SANDBOX_API_KEY` (`e2b_...`).
     - Prompt `CN_SANDBOX_ALIYUN_REGION` (default `cn-hangzhou`), deriving default `CN_SANDBOX_API_URL` and `CN_SANDBOX_DOMAIN` with editable override.
     - Prompt optional `CN_SANDBOX_TEMPLATE` (pre-built template ID/alias).
     - Set `env.ALLOWED_SANDBOX_PROVIDERS = 'cn-e2b'`.
     - Prompt Drives object storage setup (`KORTIX_DRIVE_STORAGE_BACKEND=object`, `KORTIX_DRIVE_S3_BUCKET`, `KORTIX_DRIVE_S3_ENDPOINT`, `KORTIX_DRIVE_S3_REGION`, `KORTIX_DRIVE_S3_ACCESS_KEY_ID`, `KORTIX_DRIVE_S3_SECRET_ACCESS_KEY`) with clear domestic OSS/COS/MinIO hints.
     - Print domestic wildcard preview TLS guidance (`KORTIX_PREVIEW_BASE_DOMAIN` with AliDNS/DNSPod DNS-01 or Caddy HTTP-01 on ICP-filed domain).
3. **`selfHostDoctor` (`apps/cli/src/commands/self-host.ts:2924-2930`)**:
   - Report `cn-e2b` readiness accurately (`CN_SANDBOX_API_KEY` present; warn if `KORTIX_DRIVE_STORAGE_BACKEND=object` without `KORTIX_DRIVE_S3_BUCKET`; warn if `KORTIX_PREVIEW_BASE_DOMAIN` unset in domain mode).

---

## 3. Parallel Worker Ownership Matrix (Zero Write Collision)

Once Phase 0 merges to `cn-sandbox`, all 3 implementation workers run in parallel with strictly disjoint file sets:

| Worker | Exclusive File Ownership | Forbidden Files |
|---|---|---|
| `impl-cne2b` | `apps/api/src/platform/providers/{cn-e2b,cn-e2b-presets}.ts`, `apps/api/src/snapshots/providers/{cn-e2b,cn-e2b-aliyun-openapi,index}.ts`, `apps/api/src/snapshots/quota-gc.ts`, `apps/api/src/sandbox-proxy/{ws-proxy,preview-response,provider-auth,forward/*}.ts` (except `turn-start.ts`), `apps/sandbox/{Dockerfile,entrypoint.sh}`, `packages/shared/src/sandbox/*` | `drives/*`, `memory/*`, `turn-start.ts`, `packages/ui/*`, `apps/cli/*`, `packages/db/*` |
| `impl-drives` | `packages/db/src/schema/kortix.ts` (Phase 2 tables), `packages/db/migrations/<phase2>_*.sql`, `apps/api/src/drives/{storage-backend,platinum-storage-backend,object-storage-backend,volumes,service,sync}.ts`, `apps/api/src/memory/volume-ops.ts`, `apps/api/src/sandbox-proxy/forward/turn-start.ts`, `apps/api/src/projects/dictation/transcribe.ts`, `apps/api/src/platform/services/session-sandbox.ts` | `platform/providers/cn-e2b*`, `snapshots/*`, `packages/ui/*`, `apps/cli/*` |
| `impl-ui-cli` | `packages/ui/src/internal/lib/sandbox-providers.ts`, `packages/ui/src/apps/kortix-app-url.ts`, `packages/ui/src/session/panel/session-desktop.tsx`, `packages/ui/src/terminal/{pty-connection,use-pty-connection}.ts`, `apps/cli/src/commands/self-host.ts`, `apps/api/src/apps/{routes,volumes}.ts`, `apps/api/src/billing/services/storage-charges.ts`, `apps/api/src/projects/maintenance.ts` | `platform/providers/cn-e2b*`, `drives/*`, `memory/*`, `apps/sandbox/*`, `packages/db/*` |

Shared config note: `apps/api/src/config.ts` env keys for Phases 0, 1, and 2 are pre-registered during **Phase 0** (or merged cleanly on integration) so none of the 3 parallel workers conflict on `config.ts`.

---

## 4. Worktree & Memory-Queue Rollout Protocol

### 4.1 Canonical Branch & Worktree Creation

Per `AGENTS.md` and `.agents/skills/worktree/SKILL.md`:
1. Never park feature work on primary `/mnt/d/CompanyOS`.
2. Create one canonical branch + worktree with isolated DB (because Phase 0 & Phase 2 add DB migrations):
   ```bash
   pnpm worktree create --name cn-sandbox --db --yes --no-start
   ```
   - All edits, migrations, targeted tests, and stack runs happen inside `../suna-cn-sandbox` (which owns `.kortix-worktree.json` and isolated port block + `kortix_wt_cn_sandbox` DB).
3. Local secrets stay strictly in gitignored `../suna-cn-sandbox/apps/api/.env.local` (or dotenvx-encrypted when shared); **never** commit plaintext `CN_SANDBOX_API_KEY`, `CN_SANDBOX_ALIYUN_ACCESS_KEY_*`, `CN_SANDBOX_ACR_PASSWORD`, or `KORTIX_DRIVE_S3_SECRET_ACCESS_KEY`.

### 4.2 Mandatory Pre-Flight Memory-Queue Gate (`suna-harness-parity`)

Host baseline measured on `2026-12-06`: **15 GiB total RAM** (8.3 GiB used, 7.1 GiB available, 8.0 GiB swap). Running two full production-like stacks + headless Chromium (`agent-browser`) concurrently on 15 GiB RAM causes OOM / swap thrashing!

**Mandatory gate before starting `pnpm worktree start cn-sandbox` or running browser E2E**:
```text
[1] Check parallel worktree /mnt/d/suna-harness-parity status:
      - Inspect running processes (`ps aux | grep -E "suna-harness-parity|chromium|next-server|bun.*apps/api"`)
      - Check free host memory (`free -m`: require >= 6,144 MiB available RAM)
      |
      +--> If suna-harness-parity browser E2E / stack is STILL running OR available RAM < 6,144 MiB:
      |      WAIT / QUEUE. Do NOT kill processes started by suna-harness-parity!
      |      Confirm suna-harness-parity finished browser E2E and freed RAM.
      |
      +--> Once suna-harness-parity stack is stopped AND available RAM >= 6,144 MiB:
             Proceed to `pnpm worktree start cn-sandbox` and execute browser E2E.
```

### 4.3 CN-Network Pause Protocol (Local Proxy / TUN Blocking Domestic Endpoints)

Development workstations often run overseas VPN/TUN proxies that disrupt or time out domestic Alibaba Cloud endpoints (`api.cn-hangzhou.sandbox.aliyuncs.com`, `*.cn-hangzhou.sandbox.aliyuncs.com`, `oss-cn-hangzhou.aliyuncs.com`, `*.cr.aliyuncs.com`).

**Pre-flight probe** before live `cn-e2b` or browser E2E steps:
```bash
curl -fsS --max-time 8 -o /dev/null -w "%{http_code}\n" \
  https://api.cn-hangzhou.sandbox.aliyuncs.com/sandboxes
```
- Expected: `401` (reachable without key) or `200` (with key).
- If the probe times out, resets, or returns TLS/proxy errors:
  1. **PAUSE live cloud execution immediately** — do NOT fabricate results or fall back silently to mocks for live acceptance.
  2. Report the exact blocked endpoint, curl exit code/error, and pause for the operator to bypass `*.sandbox.aliyuncs.com`, `*.aliyuncs.com`, and `*.cr.aliyuncs.com` from the local proxy/TUN (or disable global VPN) and confirm resume.
  3. Resume live verification only after the probe succeeds.

---

## 5. Browser E2E Rollout Sequence (`agent-browser` on `cn-sandbox` Worktree)

Once all targeted T0 + unit/integration checks pass and both pre-flight gates (§4.2 memory + §4.3 CN network) are green:

1. **Boot isolated local stack** inside `../suna-cn-sandbox`:
   - Start local MinIO (or point `.env.local` at Hangzhou OSS test bucket) with `KORTIX_DRIVE_STORAGE_BACKEND=object`.
   - Set `ALLOWED_SANDBOX_PROVIDERS=cn-e2b` (plus a second pass with `ALLOWED_SANDBOX_PROVIDERS=platinum,cn-e2b` to verify hybrid coexistence).
   - Start worktree stack: `pnpm worktree start cn-sandbox`.
2. **Drive real user journeys via `agent-browser`** (read `.agents/skills/agent-browser/SKILL.md` first):
   - **Journey 1 — Login & Project Creation**: Log in, verify provider selector displays `Domestic Cloud (cn-e2b)`, create a session pinned to `cn-e2b`, verify `GET /kortix/health` returns 200 through `sandbox-proxy`.
   - **Journey 2 — `voxl:6901` Desktop Longevity (>65 s)**: Open Session Desktop panel, click `Take over`, interact with XFCE terminal/browser, keep open for **>65 s** to prove proactive `<50 s` WS rotation crosses the 58.0 s ACS hard cut without losing desktop video or `user` control state.
   - **Journey 3 — HTML / Web Preview (`:3211` & custom port)**: Ask agent to generate an HTML page on `:3211`, open preview pane on preview origin, verify browser **renders inline** (HTTP response has NO `content-disposition: attachment` header; direct unauthenticated request to ACS host returns `403`).
   - **Journey 4 — Terminal PTY Longevity (>65 s)**: Open xterm terminal, run a continuous command (`for i in $(seq 1 70); do echo tick-$i; sleep 1; done`), verify unbroken output past 65 s with zero `"Connection closed (1006)"` error banner.
   - **Journey 5 — File Explorer & Paused Git Mirror Fallback**: Edit/view files in live session, pause the sandbox (`stop()`), verify `GET /sandboxes/{id}` reports `paused`, verify File Explorer still browses files via bare Git mirror (`packages/ui/src/files/runtime/sandbox-explorer-source.ts:39-66`) without waking the box, then send a prompt and verify `autoResume: true` wakes in `<2 s` with files & processes intact.
   - **Journey 6 — Drives + My Kortix Memory (Zero Platinum)**: Upload a file in Files UI (and a >2 MiB multi-block upload), verify `/drives/...` appears in sandbox via `KORTIX_DRIVE_SYNC=1`, write a file inside `/drives/...` from sandbox and confirm it syncs back to UI; tell My Kortix a personal preference, start a second My Kortix session, verify preference is recalled from `ObjectDriveStorageBackend` with **zero** outbound calls to `api.platinum.dev`.
   - **Journey 7 — My Kortix Delegating to External Harness (`suna-harness-parity`)**: In My Kortix, delegate a coding task to an external Harness (`claude-code` / `codex` / `deepseek-harness` / `hermes`), verify cross-sandbox `HarnessMcpBridge` + `llm-proxy:4319` + `cloud-team-bridge` complete cleanly and report back.
3. **Record demo video** (per `contributing` skill) and **clean up all live ACS sandboxes** (`GET /sandboxes` -> `[]`).
4. **Verify Platinum zero-regression** in hybrid mode (`ALLOWED_SANDBOX_PROVIDERS=platinum,cn-e2b`): existing Platinum targeted unit/integration checks pass untouched.

---

## 6. Compatibility Boundary with `suna-harness-parity`

The 6 invariants guaranteed across Phases 0–3 so `suna-harness-parity` requires zero rework:
1. Full Ubuntu 24.04 `apps/sandbox` image with `entrypoint.sh`, `kortix-agent:8000`, `-pgid` child process groups, and `/dev/shm/kortix/agent-env.sh`.
2. Full multi-port HTTP + WS proxy routing (`8000`, `6901`, `6902`, `3211`, `3210`, custom ports) with proactive `<50 s` WS rotation.
3. Outbound HTTPS reachability from `cn-e2b` sandbox to `KORTIX_API_URL` and `KORTIX_LLM_BASE_URL` (supporting `turn-stream`, WAL logs, ADR-9 `cloud-team-bridge`, `git-proxy`, `drive-sync`, `llm-proxy:4319`).
4. Sized-up default template spec (`4 vCPU / 8 GiB RAM / 20 GiB disk`) supporting concurrent `Xvfb + XFCE + Chromium + kortix-agent + external Harness + builds`.
5. Wildcard preview origin (`KORTIX_PREVIEW_BASE_DOMAIN`) with stripped bare `content-disposition: attachment`.
6. Zero edits to `apps/kortix-sandbox-agent-server/src/harness/*` or `packages/api-contract/src/harness-registry.ts` (strictly owned by `suna-harness-parity`).
