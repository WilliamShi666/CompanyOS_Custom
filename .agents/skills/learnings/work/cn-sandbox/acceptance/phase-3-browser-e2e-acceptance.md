---
title: Phase 3 Acceptance Criteria — Human-Perspective Browser E2E & Rollout Verification
phase: 3
status: stage-0-spec
baseline: dev @ 09b39d6ac0
owner: qa-spec
updated: 2026-12-06
---

# Phase 3 Acceptance Criteria: Human-Perspective Browser E2E (`agent-browser`)

Phase 3 proves the complete end-to-end user experience on the `cn-sandbox` worktree stack from a real human's perspective using `agent-browser` (no mocked product boundaries). Every journey must assert both **visible DOM / visual behavior** and **underlying HTTP/WebSocket network evidence**.

---

## 1. Mandatory Pre-Flight Gates (DO NOT SKIP)

```text
+----------------------------------+     +-----------------------------------+     +----------------------------+
| Gate A: Memory-Queue Gate        | --> | Gate B: CN-Network Reachability   | --> | Gate C: cn-sandbox Stack   |
| Verify /mnt/d/suna-harness-parity|     | Probe api.cn-hangzhou.sandbox...  |     | Start isolated worktree    |
| finished E2E & freed RAM         |     | If proxy/TUN blocks -> PAUSE      |     | stack + dedicated browser  |
+----------------------------------+     +-----------------------------------+     +----------------------------+
```

### 1.1 Gate A — Mandatory Memory-Queue Gate (`suna-harness-parity` RAM Release)

Two full CompanyOS local stacks + Chromium browsers on one host cause OOM / swap thrash. Before running `pnpm worktree start cn-sandbox` or opening `agent-browser`, execute and record ALL four checks:

```bash
# 1. Confirm no active dev/web/api/browser processes belong to /mnt/d/suna-harness-parity
ps -ef | grep -i '[s]una-harness-parity' || echo "NO_PARITY_PROCESSES"

# 2. Check available RAM & swap (require >= 6144 MiB available before starting cn-sandbox stack + Chromium)
free -m

# 3. Check running Docker containers (confirm no leftover heavy browser/test containers)
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'

# 4. Verify worktree registry & ports (confirm cn-sandbox has .kortix-worktree.json)
git worktree list
test -f ../suna-cn-sandbox/.kortix-worktree.json && echo "WORKTREE_MARKER_OK"
```

**Gate A Pass Criteria**:
- [ ] Zero running API/Next.js/Playwright/`agent-browser` processes under `/mnt/d/suna-harness-parity` (never kill another session's processes — wait or coordinate with the operator until `suna-harness-parity` completes and exits cleanly).
- [ ] `free -m` reports `available >= 6144` MiB (6 GiB minimum headroom for API + Next.js + Postgres/MinIO + Chromium).
- [ ] `../suna-cn-sandbox/.kortix-worktree.json` exists so ports never collide with primary checkout (`3000`/`8008`).

### 1.2 Gate B — CN-Network Reachability & Pause Protocol

Before launching browser E2E, probe Alibaba Cloud domestic endpoints from the host:

```bash
# 1. Inspect ambient proxy / TUN environment (never print secrets)
env | grep -iE '^(http_proxy|https_proxy|all_proxy|no_proxy)=' || echo "NO_PROXY_ENV"
ip route show | head -n 10

# 2. DNS + TLS reachability to Aliyun ACS Express & OSS (cn-hangzhou)
getent hosts api.cn-hangzhou.sandbox.aliyuncs.com
curl -sS -o /dev/null -w "ACS_API status=%{http_code} total=%{time_total}s\n" \
  --max-time 8 https://api.cn-hangzhou.sandbox.aliyuncs.com/sandboxes
curl -sS -o /dev/null -w "OSS_HZ status=%{http_code} total=%{time_total}s\n" \
  --max-time 8 https://oss-cn-hangzhou.aliyuncs.com/
```

**Gate B Pass Criteria**:
- [ ] `api.cn-hangzhou.sandbox.aliyuncs.com` resolves and responds in `< 3s` (expect `401`/`403` without key, NOT timeout/TLS reset/502 proxy error).
- [ ] `oss-cn-hangzhou.aliyuncs.com` responds in `< 3s` (if testing live OSS; skip if using local MinIO).

#### Mandatory CN-Network Pause Protocol Prompt Template

If Gate B fails (timeout, TLS handshake failure, `502`/`503` from local proxy, or routing hijacked through an overseas TUN/VPN causing `> 5s` latency or WS drops), **STOP browser E2E immediately**, do not fake or skip results, and send this exact structured pause prompt to the operator:

```text
[CN-NETWORK PAUSE — ACTION REQUIRED]

Phase 3 browser E2E is paused at Gate B because domestic Alibaba Cloud endpoints are unreachable or degraded through the current local proxy/TUN configuration.

Observed probe output:
- Endpoint: <https://api.cn-hangzhou.sandbox.aliyuncs.com | https://oss-cn-hangzhou.aliyuncs.com | ACR>
- Error / Latency: <exact curl exit code, HTTP status, or time_total>
- Active proxy/TUN detected: <HTTP_PROXY/HTTPS_PROXY value or TUN interface, zero secrets>

Requested operator action (choose one):
1. Add direct-bypass rules (NO_PROXY / TUN split-tunnel) for:
   - *.sandbox.aliyuncs.com
   - *.aliyuncs.com
   - *.cr.aliyuncs.com
2. Temporarily pause/switch local TUN/proxy to direct CN routing for this verification window.

Safe state confirmed:
- Zero orphaned sandboxes created on Aliyun ACS.
- cn-sandbox worktree stack is idle/stopped.

Reply "network ready" once adjusted; I will re-run the Gate B probe and resume Phase 3 E2E from Journey 1.
```

---

## 2. Isolated `agent-browser` Session Setup

Follow `.agents/skills/agent-browser/SKILL.md` (`agent-browser skills get core`):

```bash
# 1. Start the cn-sandbox worktree stack with pure domestic config:
#    ALLOWED_SANDBOX_PROVIDERS=cn-e2b
#    PLATINUM_API_KEY=""
#    KORTIX_DRIVE_STORAGE_BACKEND=object
#    CN_SANDBOX_PRESET=aliyun-acs
#    CN_SANDBOX_PRIVATE_TRAFFIC=true
#    CN_SANDBOX_AUTO_RESUME=true
#    CN_SANDBOX_WS_ROTATE_MS=48000
pnpm worktree start cn-sandbox

# 2. Allocate a worktree-scoped browser session (never use the default shared session)
SESSION_NAME=$(agent-browser session id --scope worktree --prefix cn-e2b-e2e)

# 3. Pass --session "$SESSION_NAME" on every command; save video/screenshots under gitignored output/
mkdir -p output/cn-e2b-e2e
```

**Evidence rule**: Keep all screenshots, HAR logs, and demo recordings under gitignored `output/cn-e2b-e2e/` (never commit screenshots or logs containing real user data or tokens).

---

## 3. Human-Perspective Browser E2E Checklist (Journeys J1–J10)

Every journey requires BOTH a **visible UI assertion** (`agent-browser snapshot -i`, `get text`, or canvas screenshot for `voxl`) AND a **network/API/DB assertion**.

### J1 — Real Login & Environment Identity

- [ ] Open worktree web URL (`http://localhost:<web_port>`), log in with a synthetic local test user (no bypassed auth).
- [ ] Confirm authenticated home/workspace loads with zero uncaught page errors or `5xx` API responses.
- [ ] Confirm `GET /health` on worktree API returns `200` and reports current worktree commit SHA.

### J2 — Create `cn-e2b` Project & Session

- [ ] Create a new project/session selecting (or defaulting to) the domestic provider.
- [ ] **UI assertion**: Provider label displays `'Domestic Cloud (cn-e2b)'` (from `packages/ui/src/internal/lib/sandbox-providers.ts`); session transitions cleanly from provisioning to active with zero error banners.
- [ ] **DB/API assertion**: `kortix.session_sandboxes` row has `provider = 'cn-e2b'`, `status = 'active'`, non-null `external_id`.
- [ ] **Privacy assertion**: Direct `curl` to `https://8000-<external_id>.cn-hangzhou.sandbox.aliyuncs.com/kortix/health` without `e2b-traffic-access-token` returns `403`.

### J3 — Live `voxl:6901` Cloud Computer Desktop (>65s Continuous Session)

- [ ] Open the Computer / Desktop panel (`SessionDesktop` framing `http://localhost:6901/` through `sandbox-proxy`).
- [ ] **Initial render**: Desktop probe reaches `reachable`, loader clears, and live XFCE desktop renders inside the frame (capture screenshot `output/cn-e2b-e2e/j3-desktop-t0.png`).
- [ ] **Interactive takeover**: Click `"Take over"`, move/click inside the desktop or open an XFCE terminal/window, verify visual pixel change (capture `output/cn-e2b-e2e/j3-desktop-t10.png`).
- [ ] **>65s WS rotation proof**: Keep the desktop panel visible and interactive for **>= 70s** (crossing the `48s` proactive rotation AND the `58.0s` Aliyun ACS hard cut).
- [ ] **Post-65s interaction**: At `t >= 68s`, send another keyboard/mouse action on the desktop and capture `output/cn-e2b-e2e/j3-desktop-t70.png`.
- [ ] **Pass criteria (Tier B `4090` proactive rotation)**:
  - Visual output updates after `t=68s` (stream did not freeze or go black).
  - Proxy logs proactive `4090` (`upstream-rotate`) around `48s`; `voxl` silently reconnects in `< 500 ms` with a fresh H.264 IDR keyframe while keeping the last painted canvas frame and `"Take over"` `control` state intact.
  - Zero `Connection closed (1006)` or `"not answering"` offline error overlay shown to the user.
  - Click `"Return control"` and verify control shield re-engages.

### J4 — HTML (`:3211`) & Web App Preview on Isolated Subdomain

- [ ] Inside the session, create an HTML page served on static preview port `3211` (e.g., `<h1>CN-E2B Preview OK</h1>`) and a simple dynamic web app on an arbitrary port (e.g., `3000` with a fetch call to its own `/api/ping`).
- [ ] Open both in the Kortix Preview panel.
- [ ] **Subdomain isolation assertion**: Frame URL uses `KORTIX_PREVIEW_BASE_DOMAIN` (isolated preview origin, not broken path-mode `/v1/p/...` fallback when subdomain is configured).
- [ ] **`content-disposition` strip assertion**: HTML renders inline inside the iframe (`CN-E2B Preview OK` visible in DOM/snapshot) and **does not** trigger a browser file download; network response headers on `:3211` contain `content-type: text/html` and **no** `content-disposition: attachment`.
- [ ] **App fetch assertion**: User web app's `/api/ping` returns `200` on its own origin with zero CORS or cookie-domain errors.

### J5 — Interactive PTY Terminal (`:8000`, >65s Continuous Session)

- [ ] Open the Terminal panel (`xterm.js` connected to `/kortix/pty/<id>/connect`).
- [ ] Run `export CN_ROTATE_PROOF="survived_65s" && echo "T0:$CN_ROTATE_PROOF"` and confirm `T0:survived_65s` renders in terminal output.
- [ ] Leave the terminal open (idle and/or typing) for **>= 70s** (past both `48s` rotation and `58.0s` ACS hard cut).
- [ ] At `t >= 68s`, type `echo "T70:$CN_ROTATE_PROOF"` and press Enter.
- [ ] **Pass criteria (Tier A dual-socket swap or `4090` 0 ms cursor-resumed reconnect)**:
  - Terminal prints `T70:survived_65s` (proving same shell PID/PTY survived).
  - Zero `"Connection closed (1006)"` or `"Reconnecting in ..."` error ladder displayed.

### J6 — File Explorer Live Mode + Paused Git Bare-Mirror Fallback + Fast Resume

- [ ] Open the File Explorer panel while the `cn-e2b` sandbox is running -> create/edit a workspace file and commit it; confirm live file list and editor save succeed.
- [ ] Pause/stop the sandbox (`stop()` -> ACS deep sleep, verify `GET /sandboxes/{id}` returns `state: 'paused'`).
- [ ] Reload/browse the File Explorer while the sandbox is **paused**:
  - **UI assertion**: File tree and file viewer load cleanly via bare Git mirror (`packages/ui/src/files/runtime/sandbox-explorer-source.ts:39-66`) within `< 1s` (no infinite spinner, no `503` crash).
  - **No-accidental-wake assertion**: `GET /sandboxes/{id}` remains `state: 'paused'` after read-only file browsing.
- [ ] Resume the sandbox (send a prompt or click resume):
  - **Wake assertion**: Sandbox resumes in **`< 2s`** (via `autoResume: true` or `start()`), file explorer switches back to live writable mode, and prior workspace state survives.

### J7 — Drives Upload, Bidirectional `KORTIX_DRIVE_SYNC=1` & My Kortix Memory Recall (Zero Platinum)

With `PLATINUM_API_KEY=""` and `KORTIX_DRIVE_STORAGE_BACKEND=object`:

- [ ] **Web -> Sandbox sync**: Upload a file (`cn-sync-in.txt`) through the Drives UI -> verify in session terminal/agent that `/drives/<drive>/cn-sync-in.txt` arrives with identical content within `<= 10s`.
- [ ] **Sandbox -> Web sync**: Have the agent/terminal write `/drives/<drive>/cn-sync-out.txt` -> refresh Drives UI and open/download `cn-sync-out.txt` -> verify exact content and version history entry visible in UI.
- [ ] **My Kortix Personal Memory**:
  1. Open a My Kortix session (`kortix-mykortix` on `cn-e2b`).
  2. Instruct My Kortix to remember a unique synthetic fact (e.g., `"Project codename is Jade-Lotus-42"`).
  3. Confirm the memory file is written to `ObjectDriveStorageBackend` (`kortix.drive_entries` + MinIO/OSS blob).
  4. Start a **new** My Kortix session and ask for the project codename -> My Kortix recalls `"Jade-Lotus-42"` accurately from injected turn memory (`turn-start.ts:415`).
- [ ] **Zero Platinum proof**: Confirm API logs show zero Platinum requests or Platinum-missing warnings during the entire journey.

### J8 — My Kortix Delegating to External Harness (`suna-harness-parity` Boundary)

- [ ] From a My Kortix session on `cn-e2b`, delegate a small coding task (e.g., create a function + unit test in a project repo) to at least one external Harness (`Claude Code`, `Codex`, `DeepSeek Harness`, or `Hermes`).
- [ ] **UI assertion**: Child session spawns on `cn-e2b`, streams progress/messages back to My Kortix, and completes with visible output/diff.
- [ ] **Security & parity assertion**:
  - Child sandbox runs `kortix-agent:8000`, `llm-proxy:4319`, `egress-shim:4321`, and `HarnessMcpBridge`.
  - Raw `KORTIX_TOKEN` and upstream LLM API keys are absent from the external Harness child process environment (`buildExternalHarnessEnv()`).
  - Cross-sandbox `cloud-team-bridge` (ADR-9) status/result message reaches My Kortix cleanly.

### J9 — Chrome CDP Bridge (`:8000` -> `127.0.0.1:9333`) Long-Lived Check

- [ ] Verify Chrome bridge WebSocket path (`/kortix/chrome/bridge` on `:8000` -> in-box `127.0.0.1:9333`) maintains connectivity across **>= 65s** (either via Kortix Chrome extension if loaded in the test browser, or via authenticated WS client on the worktree proxy endpoint).
- [ ] Confirm Tier B `4090` (`upstream-rotate`) silent `0 ms` reconnect keeps the in-box `127.0.0.1:9333` listener alive and usable past `58.0s` without manual re-pair.

### J10 — Platinum Dual-Mode Smoke & Post-Run Cleanup

- [ ] **Dual-provider sanity** (if Platinum credentials are configured for a dual-mode check): With `ALLOWED_SANDBOX_PROVIDERS=platinum,cn-e2b`, verify a Platinum-pinned project still displays `'Platinum'` and does not regress; if running in pure-CN mode without Platinum credentials, explicitly mark Platinum live smoke as `not-run (pure-CN env)` and rely on Phase 0-2 unit/contract zero-regression proofs (never mark unrun checks as passed).
- [ ] **Browser & stack cleanup**:
  ```bash
  agent-browser --session "$SESSION_NAME" close
  pnpm worktree stop cn-sandbox
  ```
- [ ] **Aliyun resource cleanup**: Kill every test sandbox created during E2E and confirm `GET https://api.cn-hangzhou.sandbox.aliyuncs.com/sandboxes` returns `200 []` (zero leaked billable sandboxes).
- [ ] **RAM release verification**: Run `free -m` and confirm host RAM is released back to baseline.

---

## 4. Phase 3 Rollout Sign-Off Artifact Checklist

Before opening or self-merging the PR to `dev` (following `contributing` and `create-pr` skills):

- [ ] All Journeys J1–J9 passed with real DOM + network evidence (and J10 cleanup confirmed `200 []`).
- [ ] Demo video recorded with `agent-browser` on the `cn-sandbox` worktree stack showing: `cn-e2b` session creation, live `voxl:6901` desktop across `> 65s`, inline `:3211` HTML preview, PTY across `> 65s`, Drives sync + My Kortix memory recall, and external Harness delegation (redacted of any sensitive values).
- [ ] Local T0 checks + targeted tests from Phases 0, 1, and 2 all green on the final commit SHA.
- [ ] `pnpm --filter @kortix/tests test unit/no-docs-tree.test.ts` green.
- [ ] `scripts/check-blocked-terms.sh` / pre-commit hooks pass with zero `--no-verify` bypasses and zero leaked secrets or PII.
