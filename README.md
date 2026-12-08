<div align="center">

<p><a href="README.md">English</a> &nbsp;·&nbsp; <a href="README.zh-CN.md">简体中文</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/brandkit/Logo/Logomark/SVG/Logomark%20White.svg">
  <img src="apps/web/public/brandkit/Logo/Logomark/SVG/Logomark%20Black.svg" alt="Kortix" width="240" />
</picture>

# Kortix CompanyOS — Custom Edition

**An additive, upstream-synced extension of [`kortix-ai/CompanyOS`](https://github.com/kortix-ai/CompanyOS): the open-source operating system for the AI-native company.**

Open Source &nbsp;·&nbsp; Dual-Cloud Sandboxes &nbsp;·&nbsp; 6 Agent Harnesses &nbsp;·&nbsp; China Enterprise Channels &nbsp;·&nbsp; Sovereign

Built directly on top of upstream [`kortix-ai/CompanyOS`](https://github.com/kortix-ai/CompanyOS) (`dev` branch) with full upstream git history and Elastic License 2.0 (`LICENSE`) preserved intact. Every custom capability is strictly additive — the default **Platinum** compute and volume architecture remains 100% untouched alongside new **Alibaba Cloud (`cn-e2b`)** sandboxes, **OSS/S3 + PostgreSQL** Drives & Memory, a **6-harness agent matrix**, and native **Feishu / DingTalk / WeCom** channels.

[![Custom Repo Stars](https://img.shields.io/github/stars/WilliamShi666/CompanyOS_Custom?style=flat&color=111111&label=Stars)](https://github.com/WilliamShi666/CompanyOS_Custom/stargazers)
[![Upstream kortix-ai/CompanyOS](https://img.shields.io/badge/Upstream-kortix--ai%2FCompanyOS-111111.svg)](https://github.com/kortix-ai/CompanyOS)
[![License: ELv2](https://img.shields.io/badge/License-ELv2-111111.svg)](LICENSE)
[![Guide](https://img.shields.io/badge/Guide-kortix.com%2Fdocs-111111.svg)](https://kortix.com/docs/guide)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-111111.svg)](#contributing)

[Upstream Repo](https://github.com/kortix-ai/CompanyOS) · [Website](https://kortix.com) · [Guide](https://kortix.com/docs/guide) · [Manifesto](MANIFESTO.md) · [License](LICENSE)

<br />

<img src="apps/web/public/media/showcase/kortix-readme.gif" alt="The Kortix CompanyOS home page: the sovereign CompanyOS, and an agent building a revenue dashboard for a sample company in its own session" width="880" />

</div>

---

## Additive Custom Extensions

This repository tracks upstream [`kortix-ai/CompanyOS`](https://github.com/kortix-ai/CompanyOS) on `dev` without breaking or removing any upstream capability. Platinum remains the unchanged default backend, while four major additive extensions expand agent harness choice, cloud compute and storage portability, and China enterprise connectivity.

### 1. Multi-Harness Agent Matrix (6 Harnesses + Full Parity)

Run six agent harnesses side by side inside the same cloud-native CompanyOS workflow, with uniform permissions, delegation, and auditability:

| Harness | Role & Strengths | Key Parity Capabilities |
| --- | --- | --- |
| **`PI` (Roys Alpha)** | Full built-in Kortix cloud harness and default My Kortix orchestrator | Native tool loop, skills, loops, outcomes, and multi-agent swarms |
| **`PI Minimal`** | Lightweight in-process PI runtime for streamlined tasks | Full session, file output, and tool parity with lower overhead |
| **`Claude Code`** | Anthropic's coding harness inside isolated cloud sandboxes | Managed skills projection, external commands, and turn guards |
| **`Codex`** | OpenAI's coding harness inside isolated cloud sandboxes | Unified external prompt, workspace file outputs, and turn streams |
| **`DeepSeek Harness`** | DeepSeek ACP v1 coding harness (`dsh`) with plugin controls | Cordis profile alignment, SSE buffering, and model matrix routing |
| **`Hermes`** | ACP/MCP-enabled autonomous agent harness (`hermes-agent[acp,mcp]`) | Native Kortix MCP tool mounting and cloud delegation workflows |

- **Unified cloud workflow & delegation parity**: My Kortix delegates seamlessly to any of the six harnesses in isolated child sessions, with child-session cards, `kortix_question` MCP interaction, and mid-session harness switching.
- **`HarnessMcpBridge`**: Persistent Streamable HTTP MCP bridge keeping external harnesses connected to the cloud team bridge (`send_message`, `session_tasks`, `agent_teams`) across runtime restarts while keeping real API keys isolated inside `llm-proxy:4319` and `egress-shim:4321`.
- **Cross-harness search & UI polish**: PostgreSQL full-text search across all harnesses governed by 3-tier RBAC, unified composer underbar layout, Task DAG UI, and official brand harness icons across workspace surfaces and delegated colleague views.

### 2. Dual Cloud Sandbox & Storage Architecture (`Platinum` + `cn-e2b`)

Choose the compute and storage stack that fits each deployment or project — or run both side by side in a single CompanyOS instance via `ALLOWED_SANDBOX_PROVIDERS` and project-level routing:

| Execution Path | Compute Sandboxes | Drives & My Kortix Memory | Typical Deployment |
| --- | --- | --- | --- |
| **Platinum Path (Default, Unchanged)** | **Platinum** microVM compute (`PlatinumProvider` + `PlatinumAdapter`) | **Platinum Volumes** (`PlatinumDriveStorageBackend`) | Kortix Cloud, global VPCs, or white-label deployments |
| **Alibaba Cloud Path (`cn-e2b`, Additive)** | **Alibaba Cloud Agent Sandbox Express (`cn-hangzhou`)** and E2B-compatible cloud presets (`tencent-ags`, `ppio`, `huawei-agentsphere`, `baidu-ax`, `ucloud`, `cubesandbox`, `custom`) | **Alibaba Cloud OSS / S3-compatible object storage + PostgreSQL** (`ObjectDriveStorageBackend` + `KORTIX_DRIVE_SYNC=1`) | China mainland VPCs, self-hosted domestic clouds, and hybrid multi-region teams |

- **Zero regression on Platinum**: All Platinum compute, volume, snapshot, and cache paths remain 100% intact. Storage backend selection is controlled cleanly via `KORTIX_DRIVE_STORAGE_BACKEND=auto|platinum|object`.
- **Production-hardened `cn-e2b` runtime**:
  - **Tier A/B 48s proactive WebSocket rotation** (`CN_SANDBOX_WS_ROTATE_MS=48000`) with silent client reconnect prevents silent drops against the 58s cloud gateway idle cutoff for both `voxl:6901` live desktop streaming and `:8000` PTY terminals.
  - **`:3211` HTML preview & private ingress**: Proper preview header handling and `allowPublicTraffic: false` (`CN_SANDBOX_PRIVATE_TRAFFIC=true`) keep sandbox ingress private behind `apps/api/src/sandbox-proxy/`.
  - **Lifecycle & Gen-2 image builds**: Top-level `autoPause`/`autoResume` (`CN_SANDBOX_AUTO_RESUME=true`), Aliyun OpenAPI template lookup & quota GC, and `CN_MIRROR=1` Gen-2 sandbox builds using domestic APT, npm, PyPI, and Docker registry mirrors.

### 3. China Enterprise Ecosystem & Bidirectional Channels

- **Native bidirectional enterprise channels**: Full-stack integrations for **Feishu**, **DingTalk Stream**, and **WeCom** (HTTP AES-CBC) across shared schemas, SDK, web UI, and API — allowing teams to trigger sessions, chat with agents, and receive replies directly inside their daily messaging tools.
- **Protocol & authentication extensions**: **MCP Legacy SSE** transport support alongside Streamable HTTP, declarative `token_exchange`, vendor-specific **OAuth2 dialects**, and dual-mode shared/BYOK connector credentials.
- **Curated China enterprise MCP suites**: Dedicated China Ecosystem catalog section with guided setup modals, `instance_url` private-deployment support, and curated MCP suites spanning R&D, ERP, finance, CRM, contracts, HR, and e-commerce.

### 4. Full Upstream Commit History

- Preserves the complete **24,945+ commit history** synchronized with upstream `kortix-ai/CompanyOS` `dev` (latest upstream merge base `0caa3c1a93`).
- Every architectural phase, security hardening fix, and upstream sync merge commit stays transparently inspectable in git history for code reviewers and downstream adopters.

---

## A new kind of system

An agent today is one chat session on one machine. It waits for a person to type. It blocks while a long job runs. Every task it takes on shares one context. It stops when the laptop sleeps. A person can follow only a few such sessions at once, so human attention runs out long before the model does.

Kortix CompanyOS takes the session out of the person's hands. It is a **cloud-native agent harness**: you deploy custom agents across isolated cloud computers, and CompanyOS supplies everything around the agent loop that a single local session cannot.

| | |
| --- | --- |
| **Always on** | Compute and state are separate. Every session runs on its own cloud computer. The computer sleeps when idle and wakes on the next message or event with its full history. State persists in the git repo, in Drive, in `/workspace`, and in the session record. |
| **Event-driven** | Triggers start agents from schedules, signed webhooks, connector events, App events, and merged change requests. A filter in code drops noise before any model runs. |
| **One agent to talk to** | You talk to **My Kortix**. It answers at once, delegates writing, research, code, and app work to the specialist agent and harness made for it in its own session, and reports the result without blocking the conversation. |
| **Swarms** | A session delegates work in the background, runs workflows coordinating many agents, and exchanges messages between sessions. Every child reports back autonomously. |
| **Long horizon** | When a context window fills, the agent continues in a fresh context and searches the session's full record word for word. Nothing is silently dropped. |
| **Scales out** | Compute is disposable and state persists, so capacity grows by adding cloud computers across Platinum or `cn-e2b` rather than scaling one machine. |

```text
  Web · Desktop · Mobile        Slack · Teams · Email          Events
  Feishu · DingTalk · WeCom     threads & direct chats         schedules · webhooks
              │                           │                    app + connector events
              ▼                           │                    change requests · loops
       ┌─────────────┐                    │                           │
       │  My Kortix  │ answers at once,   │                    ┌──────┴──────┐
       │             │ never blocks       │                    │  Triggers   │ filter in code,
       └──────┬──────┘                    │                    └──────┬──────┘ start or wake
              │ delegates in background   │                           │
              ▼                           ▼                           ▼
 ┌──────────────────────────────────────────────────────────────────────────────────┐
 │  Agent sessions: PI · PI Minimal · Claude Code · Codex · DeepSeek · Hermes       │
 │  Each session runs on its own cloud computer (Platinum or cn-e2b Alibaba Cloud)  │
 └──────────────────────────────────────────────────────────────────────────────────┘
                                          │
                                          │ sleeps when idle, wakes with full history
                                          ▼
  Persistent state: git repo · Drive (Platinum Volumes or OSS/S3 + PG) · session log
  Every change reaching main goes through a human-approved change request
```

---

## What is a CompanyOS?

An operating system is the layer everything on a computer runs on. A CompanyOS is that layer for a company: the environment where AI agents execute work, and the permissions and governance they operate under.

| A computer's OS | Kortix CompanyOS |
| --- | --- |
| Shell | **My Kortix**: the one agent you talk to; routes work across specialist agents |
| Programs | **Agents**: custom agents running on `PI`, `PI Minimal`, `Claude Code`, `Codex`, `DeepSeek Harness`, or `Hermes` |
| Libraries | **Skills**: versioned playbooks shared across agents and harnesses |
| File system | **Drive**: shared folders and company memory on Platinum Volumes or OSS/S3 + PostgreSQL |
| Drivers | **Connectors**: 3,000+ apps, curated China enterprise MCP suites, OpenAPI, GraphQL, and raw HTTP |
| Processes | **Sessions**: isolated cloud computers on Platinum or `cn-e2b` that sleep when idle |
| Interrupts & scheduler | **Triggers**: schedules, webhooks, app events, and enterprise channel messages, 24/7 |
| Users & permissions | **Roles, groups, and approvals**: RBAC and human-approved change requests for `main` |

`kortix.yaml` declares the whole system, and every agent, skill, and rule lives as files in one git repository you own.

---

## Quickstart

Three commands to initialize a company repository and bring it live:

```bash
# 1 · Install the CLI
curl -fsSL https://kortix.com/install | bash

# 2 · Scaffold a project: kortix.yaml plus agents, skills, and runtime config
kortix init

# 3 · Ship it: push the repo and bring the whole system live
kortix ship
```

Run sessions and review proposals from the terminal:

```bash
kortix sessions new --prompt "Summarize this week's commits and open a change request"
kortix cr ls          # review what an agent proposes, merge to keep it
kortix chat           # talk to a session's agent from your terminal
```

Prefer zero setup? Try upstream cloud at **[kortix.com](https://kortix.com)** or read the **[Guide](https://kortix.com/docs/guide)**.

---

## Self-host

Kortix CompanyOS is self-hosting native: one Docker Compose stack in your cloud account, VPC, or on-prem servers.

```bash
curl -fsSL https://kortix.com/install | bash
kortix self-host start
kortix hosts use selfhost  # ↔  kortix hosts use cloud
```

### Selecting Your Sandbox & Storage Backend

**Option A — Platinum (Default, Unchanged)**

Use Platinum compute and Platinum Volumes out of the box, matching upstream `kortix-ai/CompanyOS`:

```bash
ALLOWED_SANDBOX_PROVIDERS=platinum
KORTIX_DRIVE_STORAGE_BACKEND=auto   # resolves to platinum when Platinum is configured
```

**Option B — Alibaba Cloud (`cn-e2b`) + OSS / S3 + PostgreSQL**

Run on Alibaba Cloud Agent Sandbox Express (`cn-hangzhou`) — or switch `CN_SANDBOX_PRESET` to `tencent-ags`, `ppio`, `huawei-agentsphere`, `baidu-ax`, `ucloud`, `cubesandbox`, or `custom` — paired with OSS/S3-compatible object storage and PostgreSQL for Drives and My Kortix Memory:

```bash
ALLOWED_SANDBOX_PROVIDERS=cn-e2b           # or platinum,cn-e2b for hybrid routing
CN_SANDBOX_PRESET=aliyun-acs               # default: cn-hangzhou
CN_SANDBOX_API_KEY=<your-sandbox-api-key>
CN_SANDBOX_PRIVATE_TRAFFIC=true            # sends allowPublicTraffic: false
CN_SANDBOX_AUTO_RESUME=true                # sends top-level autoPause / autoResume
CN_SANDBOX_WS_ROTATE_MS=48000              # proactive WS rotation before 58s cutoff

KORTIX_DRIVE_STORAGE_BACKEND=object        # ObjectDriveStorageBackend + KORTIX_DRIVE_SYNC=1
KORTIX_DRIVE_S3_BUCKET=<your-oss-bucket>
KORTIX_DRIVE_S3_REGION=cn-hangzhou
KORTIX_DRIVE_S3_ENDPOINT=https://oss-cn-hangzhou.aliyuncs.com
KORTIX_DRIVE_S3_ACCESS_KEY_ID=<your-access-key-id>
KORTIX_DRIVE_S3_SECRET_ACCESS_KEY=<your-access-key-secret>
```

When building Gen-2 sandbox images inside China mainland, pass `--build-arg CN_MIRROR=1` to accelerate APT, npm, PyPI, and base-image downloads. See the **[Self-hosting guide](https://kortix.com/docs/host)** for full infrastructure prerequisites.

---

## Security

One isolated cloud computer per session · private sandbox ingress (`allowPublicTraffic: false`) behind `sandbox-proxy` · per-resource RBAC for people and agents · roles, groups, and audit logs · SAML 2.0 SSO and SCIM 2.0 · server-side connector credentials and isolated `llm-proxy` / `egress-shim` boundaries for external harnesses · secrets encrypted at rest with a key per project · merge deny-by-default for agents · approval rules you control · deployable on Kortix Cloud, your VPC, or on-prem. **[Security →](https://kortix.com/security)**

---

## License & White-label

- **Source license**: This repository preserves upstream [`kortix-ai/CompanyOS`](https://github.com/kortix-ai/CompanyOS)'s **Elastic License 2.0 (ELv2)** — see **[LICENSE](LICENSE)** for full terms and attribution.
- **White-label program**: Upstream Kortix offers a free white-label license for hosted third-party services that use **[Platinum](https://www.platinum.dev)** as their exclusive compute provider — see **[WHITE-LABEL-LICENSE.md](WHITE-LABEL-LICENSE.md)** for exact terms. Internal self-hosted deployments on either Platinum or `cn-e2b` operate under ELv2; commercial hosted multi-tenant offerings using non-Platinum compute require a separate commercial agreement with Kortix.

---

## Contributing

```bash
pnpm install
pnpm dev            # web + API (scripts/dev-local.sh)
pnpm dev:web        # web app only
pnpm dev:api        # API only
pnpm dev:sandbox    # build the local sandbox image
pnpm build          # build all packages
pnpm nuke           # tear down the local Docker environment
```

Apps live under `apps/` (`web`, `api`, `cli`, `desktop-electron`, `mobile`, `sandbox`). The Guide and developer reference live under `apps/web/content/docs`. The platform ships under one root `VERSION`.

See **[CONTRIBUTING.md](CONTRIBUTING.md)** for local secrets, test lanes, and the pull request workflow. Issues and pull requests are welcome.

---

<div align="center">
<br />
<strong>Built on open-source <a href="https://github.com/kortix-ai/CompanyOS">Kortix CompanyOS</a> — dual-cloud, multi-harness, and enterprise-ready.</strong>
<br /><br />
<a href="https://github.com/WilliamShi666/CompanyOS_Custom">WilliamShi666/CompanyOS_Custom</a> &nbsp;·&nbsp; <a href="https://github.com/kortix-ai/CompanyOS">kortix-ai/CompanyOS</a> &nbsp;·&nbsp; <a href="https://kortix.com">kortix.com</a>
</div>
