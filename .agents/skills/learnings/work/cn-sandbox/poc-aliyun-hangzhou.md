# PoC: Alibaba Cloud Agent Sandbox (Express edition), cn-hangzhou

- Date: 2026-12-06 (tests ran 2026-12-05 19:40-19:50 UTC)
- Scope: read-only / light PoC for the `cn-e2b` sandbox adapter design.
- SDK: `e2b@2.67.1` (installed from `^2.31.0`), Node v22.20.0.
- Endpoint: `E2B_API_URL=https://api.cn-hangzhou.sandbox.aliyuncs.com`, `E2B_DOMAIN=cn-hangzhou.sandbox.aliyuncs.com`.
- No API key, account ID, sandbox ID or token appears in this file. IDs are `<sandbox_id>`.
- Cleanup: every test sandbox was killed. Final `GET /sandboxes` returned `200 []`.

## Summary table

| # | Check | Result |
|---|---|---|
| 1 | `GET /templates`, `GET /sandboxes` | `200 []` and `200 []`. The `default` team has no templates. |
| 1 | Official template names without copying | Works. `base` and `code-interpreter-v1` create sandboxes (`201`). No console copy was needed. |
| 2 | Cold start | 594 ms (SDK), 2078-2152 ms (raw REST, first two creates). |
| 2 | Arch / user / sudo | `x86_64`, `uid=1000(user)`, passwordless `sudo` works (`SUDO_OK`). |
| 2 | Resources | 2 vCPU, 1.9 GiB RAM, 15 GiB disk (`/dev/root`), no swap. `/dev/shm` is `drwxrwxrwt` and writable. |
| 2 | Egress | `mirrors.aliyun.com` returns `HTTP/2 301`. `github.com` returns `HTTP/2 200`. `npm i` works inside the sandbox. |
| 3 | Public HTTP on `getHost(port)` | Default is public. No auth header needed (`200`). |
| 3 | WebSocket | Handshake 266 ms, echo RTT 15 ms. **Gateway closes every connection at 58.0 s with code 1006.** |
| 4 | Pause | `betaPause()` returns `true` in 5.4-6.5 s. Deep sleep is enabled for this account. |
| 4 | Resume | `Sandbox.connect(id)` resumes in 521 ms. File and background process survive. |
| 4 | Paused sandbox, plain | HTTP to its host returns `500`. |
| 4 | Paused sandbox, `autoResume:true` | HTTP to its host returns `200` and the sandbox becomes `running`. |
| 4 | Killed sandbox | HTTP to its host returns `500 InvocationError`. Unknown ID returns `404 SandboxNotFound`. |
| 5 | envd | Present at `/usr/bin/envd`, listens on `49983`. PID 1 is `/usr/sbin/init` (systemd). |
| 5 | ACR status | No Enterprise instance in `cn-hangzhou`. One Personal instance runs. Confirmed in the console on 2026-12-07 (see section 7). |

## 1. Data plane and templates

| Request | Status | Body |
|---|---|---|
| `GET {API_URL}/templates` (`X-API-Key`) | 200 (313 ms) | `[]` |
| `GET {API_URL}/sandboxes` (`X-API-Key`) | 200 (88 ms) | `[]` |
| `GET templattry-prod-...fcapp.run/api/v1/templates?...region=cn-hangzhou` | 200 (326 ms) | `{items,total,page,size,pages}`, 16 items |

Market templates (all `supportedGenerations:[2]`):
`base`, `code-interpreter-v1`, `browser`, `all-in-one`, `desktop`, `claude-code`, `codex`, `opencode`, `pi`, `hermes`, `openclaw`, `grok` are prewarmed.
`swe-bench-verified`, `winserver2025-...`, `qwen-code`, `docker-in-docker` are not prewarmed.

`POST /sandboxes {templateID:"base"}` and `{templateID:"code-interpreter-v1"}` both returned `201` while `GET /templates` was `[]`. **No copy to the `default` team is required for official templates.**

Create response fields (token values omitted):
`templateID, sandboxID, alias, clientID, accountID, userID, envdVersion ("0.6.1"), envdAccessToken, domain`.

`GET /sandboxes/{id}` adds: `startedAt, endAt, cpuCount (2), memoryMB (2048), diskSizeMB (15360), state, metadata`.
`metadata` carries `fc.sandbox.resource-tags` and `fcSessionDetails` (a JSON string with `containerId`).

## 2. SDK lifecycle and environment

`Sandbox.create('base', {apiKey, apiUrl, domain, timeoutMs})` took 594 ms.

SDK instance fields: `sandboxId, sandboxDomain, envdPort, mcpPort, envdApiUrl, envdDirectUrl, envdAccessToken, trafficAccessToken, mcpToken, connectionConfig`.
`envdAccessToken` is present on every sandbox. `trafficAccessToken` is `false` by default and `true` only with `network:{allowPublicTraffic:false}`.

```
Linux aliyun.local 5.10.134-013.10.1.kangaroo.al8.x86_64 #1 SMP Wed Apr 29 02:11:19 UTC 2026 x86_64 GNU/Linux
uid=1000(user) gid=1000(user) groups=1000(user),27(sudo)
drwxrwxrwt 2 root root 40 /dev/shm
/dev/root        15G  802M   14G   6% /
Mem:  1.9Gi total, 112Mi used, 1.8Gi free; Swap: 0B
SUDO_OK
```

- OS: Debian GNU/Linux 13 (trixie). `node`, `python3`, `pip3`, `npm`, `curl`, `wget` are installed. `bun` is not.
- `files.write` / `files.read` round trip: OK.
- `/dev/shm` write test: `SHM_WRITABLE`.

Behavior note for the adapter: `commands.run('cmd &')` with `nohup ... &` blocks until the SDK timeout (`deadline_exceeded`). Use `commands.run(cmd, {background:true})`.

## 3. Multi-port HTTP and WebSocket preview

Setup: Python `http.server` on `8000` (JSON `200`), Node `ws` echo server on `6901`. Both listened on `0.0.0.0` (`ss -tlnp` confirmed).

Host format from `sandbox.getHost(port)`:

```
8000-<sandbox_id>.cn-hangzhou.sandbox.aliyuncs.com
6901-<sandbox_id>.cn-hangzhou.sandbox.aliyuncs.com
```

### HTTP (`https://<host-8000>/`)

| Sandbox mode | Request header | Status |
|---|---|---|
| default | none | 200 |
| default | bogus `e2b-traffic-access-token` | 200 (ignored) |
| `allowPublicTraffic:false` | none | **403** `AccessDenied`: `session ingress denied: missing e2b-traffic-access-token header` |
| `allowPublicTraffic:false` | wrong token | **403** `AccessDenied`: `...does not match this sandbox` |
| `allowPublicTraffic:false` | correct token | 200 |

Response headers on the default path: `content-disposition: attachment`, `x-fc-request-id`, `access-control-expose-headers: Date,x-fc-request-id`.
**`content-disposition: attachment` is added by the gateway.** A browser downloads an HTML page instead of rendering it. The `3211` HTML preview must strip or override this header in `sandbox-proxy`. This was not tested with an HTML body.

### WebSocket (`wss://<host-6901>/`)

- Handshake: 266 ms. Echo RTT: 15 ms.
- Four parallel connections ran for 130 s with different traffic patterns:

| Pattern | Closed at |
|---|---|
| fully idle | 58.0 s, code 1006 |
| WS ping frame every 20 s | 58.0 s, code 1006 |
| WS ping frame every 45 s | 58.0 s, code 1006 |
| app message every 30 s | 58.0 s, code 1006 |

- A separate run sent one message per second (57 messages). It closed at 58.0 s, code 1006.
- The first single-connection run closed at 56.9 s.

**Conclusion: this is a hard maximum connection lifetime of about 58 s, not an idle timeout. Heartbeats do not extend it.** `PREVIEW_WS_KEEPALIVE_MS` cannot fix it. `sandbox-proxy` needs a reconnect path for `voxl:6901` and the `kortix-agent:8000` PTY. A reconnect interval must be below 58 s, with a margin (for example 50 s) if the client wants a seamless handover.

This limit is not in the Aliyun docs I fetched. It is an observation from one sandbox on one day. It is not confirmed whether the limit is configurable or applies to the Express edition only.

## 4. Pause, resume, killed-state responses

### Deep sleep permission

`betaPause()` returned `true`. Raw `POST /sandboxes/{id}/pause` returned `204`. `Sandbox.create(..., {lifecycle:{onTimeout:'pause', autoResume:true}})` succeeded. **This account has deep sleep enabled.** No whitelist error occurred.

### Timings

| Operation | Time |
|---|---|
| `betaPause()` | 5392 ms, 5545 ms, 6534 ms |
| `Sandbox.connect(id)` (resume) | 521 ms |
| autoResume first HTTP request | 345 ms (`200`) |

### State survival (plain sandbox, pause then `connect`)

- `/tmp/test-persist.txt` content survived.
- Background `python3` HTTP server survived. `curl localhost:8000` returned `{"ok":true}`.
- A background `sleep 20 && echo x >/tmp/bg-alive` finished after resume, and `/tmp/bg-alive` existed.
- `GET {host-8000}/` after resume: `200`.

### Gateway response while paused

| Sandbox | `GET https://<host-8000>/` |
|---|---|
| paused, no `autoResume` | **500**, `x-fc-error-type: FCCommonError`, body `{"RequestId":"...","Code":"InternalServerError","Message":"an internal error has occurred. Please retry."}` (about 700 ms) |
| paused, `autoResume:true` | **200**, and `GET /sandboxes/{id}` then shows `state: running` |

`GET /sandboxes/{id}` on a paused sandbox returns `200` with `"state":"paused"`.

### Gateway response after `kill()`

| Request | Status | Key header | Body |
|---|---|---|---|
| `GET https://<host-8000>/` (+0, +5, +15, +30 s) | **500** | `x-fc-error-type: InvocationError`, `x-fc-instance-id` present | `{"Code":"InternalServerError","Message":"an internal error has occurred. Please retry."}` |
| `HEAD https://<host-8000>/` | 500 | `x-fc-error-type: InvocationError` | empty |
| host of a never-existing sandbox ID | **404** | `x-fc-error-type: FCCommonError` | `{"Code":"SandboxNotFound","Message":"sandbox '<id>' not found"}` |
| `GET {API_URL}/sandboxes/{id}` after kill | 404 | none | `{"code":404,"message":"not found"}` |

The killed-sandbox response took about 5 s per request (SDK/gateway retry).

**Consequence for `SandboxProvider.isNotRunningResponse()`:** a killed sandbox and a paused sandbox without `autoResume` both return a bare `500 InternalServerError` with the same body. Only `x-fc-error-type` differs (`InvocationError` for killed, `FCCommonError` for paused). This is not a reliable signal. The adapter should call `GET /sandboxes/{id}` to read `state` (`paused`, `running`, or `404`) instead of parsing the proxy response. `404 SandboxNotFound` (never-existing ID) is the only clean signal.

## 5. envd and custom images

### Observed in a running `base` sandbox

- PID 1: `/usr/sbin/init` (systemd). Children: `systemd-journald`, `systemd-networkd`, `rpcbind`, `chronyd`, `sshd`, `agetty`, `aliyun-alinas-mount-watchdog`, and **`/usr/bin/envd --verbose` (PID 233, root)**.
- `envd --version`: `package=microsandbox version=v1.4.0-61a425c7e`. The API reports `envdVersion` `0.6.1`.
- Listening ports (`ss -tlnp`): `111` (rpcbind), `22` (sshd), **`49983` (envd)**. Nothing else.
- Kernel: `5.10.134-013.10.1.kangaroo.al8` (Alibaba Cloud Linux 8 kernel under a Debian 13 userland).
- `sshd` listens on `22`. Reachability from outside was not tested.

### From Aliyun docs (fetched with `curl`, public pages)

Sources: `help.aliyun.com/zh/agent-sandbox/user-guide/build-and-manage-custom-templates-with-code` and `help.aliyun.com/zh/agent-sandbox/access-a-sandbox-tcp-port`.

- Gen-2 templates run **systemd as PID 1**. The image `ENTRYPOINT` is not executed. Long-running services go in the template start command (run once at build; the snapshot keeps them running). Services already `enabled` in systemd start automatically. Do not start them again in the start command (port clash). Matches the PID 1 observation above.
- Official base image: `fc-e2b-registry.<region>.cr.aliyuncs.com/runtime-v2/base:v0.1.5`. Official templates are gen 2 only here.
- `internalPort 49983 is reserved for envd` (TCP endpoint doc). A custom image must not use `49983`.
- Build requirements mentioned in the docs and search results: `linux/amd64`; `/bin/bash` present; standard `/etc/passwd` and `/etc/group`.
- A readiness command is required for a start command. The build waits up to 5 min.
- Build-time `steps` can reach the public internet only. VPC access at build time is not supported.
- ACR: an ACR **Enterprise** instance in the same account and region, with a VPC binding in "effective" state and a self-built security group allowing outbound 443/TCP. ACR **Personal** edition is accepted but flagged as not stable for production builds. Third-party registries need explicit credentials. Public unauthenticated registries are not supported. Mainland access to GHCR may time out, so mirror images into ACR.
- Template build API: OpenAPI SDK `alibabacloud_sandbox20260820` (Python), plus `e2b@2.31.0` `Template().from_image(...)`.

### Template build attempt with the sandbox API key (2026-12-06)

I called `Template.build(Template().fromImage('fc-e2b-registry.cn-hangzhou.cr.aliyuncs.com/runtime-v2/base:v0.1.5'), name, {apiKey, apiUrl, domain})` from `e2b@2.67.1`. The E2B-compatible build endpoint accepts the sandbox API key. Results:

| Build | Result |
|---|---|
| `fromImage(official runtime-v2/base)` + `runCmd(...)` | `400 steps are not supported without steps-to-start-command` |
| same + `setStartCmd(cmd, readyCmd)` | same `400` |
| `fromImage(official runtime-v2/base)`, no steps | Accepted. "image conversion completed". Then failed: `fc function create failed: code: 412, public accelerated image is not available for fc-e2b-registry.cn-hangzhou.cr.aliyuncs.com/runtime-v2/base:v0.1.5; an administrator must build it first` |

Conclusions:

- The E2B SDK build path cannot build a template on this account. Steps are rejected, and the plain build fails on the accelerated-image step.
- The docs build templates through the Alibaba Cloud OpenAPI (`alibabacloud_sandbox20260820`, `CreateTemplate`), which needs an Alibaba Cloud AccessKey and the `SANDBOX_TEAM_ID`. Neither exists on this machine.
- The `fromImage` build does reach "image conversion", but I did not test a non-official image, so envd injection is still unconfirmed.
- Cleanup: the three `poc-official-*` templates this test created were deleted (`204`). `GET /templates` lists only `base` and `code-interpreter-v1`, which appeared after the first sandbox creates. Active sandboxes: `[]`.

### Template build through the web console (2026-12-06)

The console (`console.aliyun.com/sandbox/cn-hangzhou/sandbox-templates`) builds a template where the E2B SDK path failed.

- Form: "自定义创建", "公共镜像" = official `base:v0.1.5`, 2 vCPU / 2 GB / 15 GB, warm-up off (warm-up is billed), start and ready commands left empty.
- Result: `buildStatus` went `building` → `ready` in about 45 s (polled through `GET /templates`).
- Sandbox from that template: `Sandbox.create(<template name>)` took 992 ms. `uid=user`, Debian 13, `envd` at PID 237, one listener on `49983`.
- The start and ready command boxes are `<pre>` elements. Typing through CDP did not fill them. I did not test them by hand.
- "公共镜像" lists official images only. Testing a non-official image needs "自定义镜像" with an ACR image address and, per the docs, explicit registry credentials.
- Console facts: the create form states "镜像入口：系统不会执行镜像的 ENTRYPOINT/CMD" and runs start and ready commands as `user`, not root.
- ACR in `cn-hangzhou`: **no Enterprise instance**. A **Personal edition** instance is running. The docs flag Personal edition as not suitable for stable production builds.
- The template `poc_console_base` was created by this test. It is deleted at the end of the PoC (see cleanup below).

### Status of the 2026-12-06 open questions

Both questions that were open on 2026-12-06 are answered in section 7: envd is auto-injected into a non-official image, and `cn-hangzhou` has no ACR Enterprise instance.

## 6. Cleanup

- All test sandboxes were killed (`sandbox.kill()` or `DELETE /sandboxes/{id}`; `204`).
- Final `GET {API_URL}/sandboxes`: `200 []`.
- Scripts are in `/tmp/aliyun-acs-poc/` (outside the repo). No CompanyOS source file was changed. No commit or push was made.

## Findings for the `cn-e2b` adapter design

1. **WebSocket max lifetime of 58 s.** Build a reconnect path in `sandbox-proxy` and the client. Heartbeats do not help.
2. **`content-disposition: attachment` on the HTTP gateway.** Strip it for the `3211` HTML preview. Confirmed with an HTML body on 2026-12-07 (section 7, C2).
3. **Preview auth is opt-in.** Default sandboxes are public on every port. Use `network:{allowPublicTraffic:false}` and send `e2b-traffic-access-token` from the proxy for private previews.
4. **Not-running detection.** Do not rely on the gateway response. Query `GET /sandboxes/{id}` for `state`.
5. **Enable auto-resume with the top-level body fields `autoPause:true` and `autoResume:{enabled:true}`.** `lifecycle:{onTimeout:'pause', autoResume:true}` is the E2B SDK option name, not the wire format. A raw `POST /sandboxes` with a nested `lifecycle` object returns `201` and the gateway ignores it. A plain paused sandbox returns `500` to preview traffic. With the top-level fields the first request resumes it in 345-399 ms.
6. **`base` and `code-interpreter-v1` need no console copy. `desktop` does.** `POST /sandboxes` with `templateID:"desktop"` returns `404 template not found`, and `desktop` is a reserved name that the copy dialog refuses. Create it from the console ("创建模板", market route) under a different name. `pi`, `claude-code` and `opencode` were not created in this PoC.
7. **Run services in the template start command or systemd, not `ENTRYPOINT`.** Reserve `49983` for envd.
8. **Resource ceiling of the default template:** 2 vCPU, 2 GiB, 15 GiB disk. Whether CompanyOS images fit is untested.

## 7. Live verification of `CnE2bProvider` (2026-12-06 to 2026-12-07)

- Scope: the real `CnE2bProvider` (`apps/api/src/platform/providers/cn-e2b.ts`) against `https://api.cn-hangzhou.sandbox.aliyuncs.com`. DB lookups were stubbed. Scripts were in a temp directory outside the repo and are deleted.
- Preset: `aliyun-acs`. Config: `privateTraffic:true`, `autoResume:true`, `wsProactiveRotateMs:48000`, `wsMaxLifetimeMs:58000`, `stripAttachmentDisposition:true`.

| ID | Check | Result |
|---|---|---|
| - | `create()` of `base` | `201` in 703 ms. Body has `network.allowPublicTraffic:false`. |
| C3 | Preview on `3211` | No `e2b-traffic-access-token`: `403` (215 ms). Correct token: `200` (25 ms). |
| C2 | HTML on `3211` (`text/html`, `<h1>cn-e2b-ok</h1>`) | Gateway headers: `content-type: text/html; charset=utf-8`, `content-disposition: attachment`. `clientResponseHeaders(..., {stripAttachmentDisposition:true})` removes `content-disposition` and keeps `content-type`. Without the option the header stays. |
| C1 | WS echo on `6901` through `CnE2bProvider.resolveIngress` and the real `previewWsHandlers`, 130 s | 2 closes with `4090 upstream-rotate` at 48.2 s and 96.4 s. The client re-dialed each time. 25 of 25 messages echoed. `1006`: 0. |
| C5 | `stop()` then HTTP with token | `state: paused` after 6.3-6.5 s. HTTP returns `200` in 399 ms. State is `running`. |
| C4 | `remove()` | `DELETE` in 207-320 ms. `GET /sandboxes/<sandbox_id>` returns `404`. Gateway returns `500` with `x-fc-error-type: InvocationError`. `isNotRunningResponse()` returns `'dead'`. |

C1 limits: the handlers ran on a local `Bun.serve`, not through the full API route. The PTY path (Tier A, seamless swap) was not run on the live gateway.

### Defect found: nested `lifecycle` is ignored

`create()` sent `lifecycle:{onTimeout:'pause', autoResume:true}`. The first C5 run returned `500` on every request to a paused sandbox, and the state stayed `paused`. The same result held for private, public, and 3 s settle variants. `e2b@2.67.1` builds the body with top-level `autoPause:true` and `autoResume:{enabled:true}`. With that shape the paused sandbox resumes (`200`, 399 ms). `create()` now sends the top-level fields. Only the `aliyun-acs` preset ran live. Every other preset shares this code path and is untested.

### `desktop` official template

- `POST /sandboxes` with `templateID:"desktop"` returns `404 template not found`.
- The console copy dialog refuses `desktop`: `must not be a system reserved name`.
- "创建模板" with "通过模板市场快速创建" and Desktop selected builds a template with a generated name. State was `ready` in under 20 s. Resources: 4 vCPU, 8 GB, 15 GB.
- Sandbox from it: created in 725 ms, PID 1 `systemd`, `ss -tlnp` shows `49983` (envd), `22`, `111`, `6566`. **`6901` is not open.**
- The image contains `/usr/bin/x11vnc`, `/usr/bin/Xvfb`, `/opt/noVNC`. The Aliyun doc says the live stream is x11vnc plus noVNC on **`6080`**, and it starts only after the SDK calls `stream.start`. `GET` on `6080` before that returns `500`. `stream.start` was not run.
- The Aliyun doc says the Desktop template is not a ready-made built-in. Build it from the official Desktop image under your own name.

### Custom image from a Personal ACR repository

- Console form: "自定义创建", "自定义镜像", "公网访问", image from a Personal ACR repository, registry user and password set, start and ready commands empty. The form defaults to "VPC 内网访问", which needs a switch and security group.
- Build reached `ready` in under 75 s (polled every 24 s).
- Sandbox from it: created in 1568 ms. **PID 1 is `systemd`. `/usr/bin/envd` exists and runs. `49983` listens.** Other listeners: `22`, `111`. The image was a plain Debian 12 with no envd added by us, so the platform injects envd.
- Default user in the custom image is `root`. The official `base` runs as `user`.
- `commands.run`-equivalent shell exec works. A file written with `echo` and read back with `cat` matches. The SDK `files.write/read` calls were not run.

### ACR in `cn-hangzhou`

- Enterprise instances: none.
- Personal instances: one, running.
- Personal edition: the Aliyun doc flags it as not stable for production builds. VPC binding of the Personal instance was not checked.
- Production builds need an Enterprise instance with an effective VPC binding. That prerequisite is not met.

### Cleanup on 2026-12-07

- Sandboxes: `GET /sandboxes` returned `200 []` after all runs.
- Templates deleted in the console: `poc_console_base`, `poc_custom_plain`, and the generated Desktop template. `base` and `code-interpreter-v1` remain. They were created automatically by the first sandbox creates.
- ACR: image version `1` of the test repository was deleted. The empty repository remains.
- The ACR fixed password set for the test is still active.

## Open items

- Decide the desktop port. Code assumes `6901` (`voxl`). The official Desktop image serves noVNC on `6080` after `stream.start`. Change the port, call `stream.start`, or build an own image.
- Run the other presets (`tencent-ags`, `ppio`, and so on) against the top-level `autoPause` and `autoResume` shape. They share `create()`.
- Run the PTY path (Tier A seamless swap at 48 s) on the live gateway.
- Call the SDK `files.write/read` against a custom-image sandbox.
- Check VPC binding of the Personal ACR instance, and obtain an ACR Enterprise instance for production builds.
- WebSocket 58 s limit: reproduce on another day, and check whether a template or gateway option changes it. The 130 s run on 2026-12-06 is the only second observation.

## Incident note

During testing, the raw `GET /sandboxes/{id}` response printed a live `envdAccessToken` to the terminal before redaction was extended to that field. That sandbox was already killed, so the token is invalid. Redaction for `envdAccessToken`, `trafficAccessToken` and `mcpToken` was added to the scripts afterwards. The API key never appeared in any output.

