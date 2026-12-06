---
title: Phase 0 Acceptance Criteria — Decoupling Seams & Additive Schema
phase: 0
status: stage-0-spec
baseline: dev @ 09b39d6ac0
owner: qa-spec
updated: 2026-12-06
---

# Phase 0 Acceptance Criteria: Decoupling Seams & Additive Schema

Phase 0 introduces zero user-facing runtime changes for existing Platinum deployments. It establishes the provider capability seam in `SandboxProvider`, removes Platinum-only header and verdict hardcoding from `sandbox-proxy`, adds `'cn-e2b'` to the `kortix.sandbox_provider` PostgreSQL enum, and gates Platinum-only background maintenance and billing jobs behind `config.isPlatinumEnabled()`.

## 1. Acceptance Boundary & Pipeline

```text
+--------------------+     +------------------------+     +-------------------------+     +-------------------------+
| 1. T0 Static Gates | --> | 2. DB Migration Gates  | --> | 3. Targeted Unit Suites | --> | 4. Platinum Zero-Reg    |
| tsgo + eslint      |     | @kortix/db lint +      |     | provider-parity, proxy, |     | Black-Box Smoke (local) |
| per touched pkg    |     | shadow-db + schema     |     | apps, billing, UI       |     | ALLOWED=platinum only   |
+--------------------+     +------------------------+     +-------------------------+     +-------------------------+
```

**Development testing rule**: Never run `pnpm test`, `pnpm test -- --full`, `pnpm test -- --packages-only`, or a bare `pnpm --filter <pkg> test` during development. Run only the T0 commands, DB migration checks, and named test files listed below.

---

## 2. T0 Static Verification Gates

Every command must exit `0` with zero new errors or lint suppressions:

| Package | Command | Pass Condition |
|---|---|---|
| `@kortix/db` | `pnpm --filter @kortix/db typecheck` | Exit `0`; `sandboxProviderEnum` includes `'cn-e2b'`. |
| `@kortix/api-contract` | `pnpm --filter @kortix/api-contract typecheck` | Exit `0`; `SANDBOX_PROVIDERS` includes `'cn-e2b'`. |
| `kortix-api` | `pnpm --filter kortix-api typecheck && pnpm --filter kortix-api lint` | Exit `0`; zero new ESLint warnings/errors. |
| `@kortix/ui` | `pnpm --filter @kortix/ui typecheck && pnpm --filter @kortix/ui lint` | Exit `0`; `kortix-app-url.ts` & `sandbox-providers.ts` clean. |
| Guardrails | `pnpm --filter @kortix/tests test unit/no-docs-tree.test.ts` | Exit `0`; zero forbidden path citations. |

---

## 3. Database Migration Acceptance (`kortix.sandbox_provider`)

**Target schema**: `packages/db/src/schema/kortix.ts:68-72` updates `sandboxProviderEnum` to `['daytona', 'platinum', 'e2b', 'cn-e2b']` (`'opensandbox'` remains out of scope for Stage 1 per Decision D1).

### 3.1 SQL & Annotation Requirements

Verify the new migration file in `packages/db/migrations/<17-digit-ts>_add_cn_e2b_sandbox_provider.sql`:

- [ ] Uses exact hyphenated spelling `'cn-e2b'` (never `'cn_e2b'`).
- [ ] Sets house timeout headers: `SET lock_timeout = '5s';` and `SET statement_timeout = '30s';`.
- [ ] Runs idempotent DDL: `ALTER TYPE kortix.sandbox_provider ADD VALUE IF NOT EXISTS 'cn-e2b';`.
- [ ] Includes a substantive `-- enum-value-checked: ...` annotation stating why additive `'cn-e2b'` is safe across existing/faked environments and mixed-version API replicas.
- [ ] Commits both the `.sql` file and updated `packages/db/drizzle/` snapshot.
- [ ] Never edits any previously merged migration file.

### 3.2 Required Local DB Commands

Run the four migration gates defined in `packages/db/MIGRATIONS.md`:

```bash
# 1. Structure, mixed-version, enum-value-checked annotation, and squawk checks
pnpm --filter @kortix/db lint

# 2. Immutability: must print nothing
git diff --diff-filter=M --name-only origin/HEAD... -- 'packages/db/migrations/*.sql'

# 3. Schema-sync: drizzle-kit generate must report zero drift
( cd packages/db && bun scripts/generate.ts __local_schema_sync ) && \
  git status --porcelain -- packages/db/migrations packages/db/drizzle

# 4. Targeted real-PostgreSQL migration test (new) + schema contract check
pnpm test -- --db-only packages/db/scripts/cn-e2b-provider-migration.integration.test.ts
pnpm --filter @kortix/db test scripts/schema-contract.test.ts scripts/lint-migrations.test.ts
```

### 3.3 Real-PostgreSQL Behavioral Assertions (`cn-e2b-provider-migration.integration.test.ts`)

Patterned after `packages/db/scripts/e2b-provider-migration.integration.test.ts`, against a disposable `postgres:16-alpine` container:

- [ ] Pre-migration rows with `provider = 'platinum'` and `provider = 'daytona'` in `kortix.session_sandboxes`, `kortix.project_sessions`, and `kortix.sandboxes` survive unchanged.
- [ ] Post-migration `INSERT` with `provider = 'cn-e2b'` succeeds in `kortix.session_sandboxes` and `kortix.project_sessions`.
- [ ] Re-running the migration SQL (`IF NOT EXISTS`) is idempotent and exits `0`.
- [ ] Invalid enum value (e.g., `'cn_e2b'` with underscore) is rejected by PostgreSQL with SQLSTATE `22P02`.
- [ ] `DATABASE_URL=<throwaway_url> bun packages/db/scripts/schema-contract.ts` exits `0` after applying the full migration chain from baseline.

---

## 4. Contract Seam & Proxy Decoupling Acceptance

### 4.1 Lockstep Provider Registry & `SandboxProvider` Contract

Verify all lockstep declarations match `'cn-e2b'` identically:

| File | Symbol | Required Contract |
|---|---|---|
| `packages/db/src/schema/kortix.ts:68` | `sandboxProviderEnum` | `['daytona', 'platinum', 'e2b', 'cn-e2b']` |
| `packages/api-contract/src/index.ts:157` | `SANDBOX_PROVIDERS` | Includes `'cn-e2b'` |
| `apps/api/src/config.ts:50,1199` | `SandboxProviderName`, `KNOWN_PROVIDERS` | Includes `'cn-e2b'` |
| `apps/api/src/platform/providers/contract.ts` | `ProviderName`, `SandboxProviderCapabilities`, `ProxyResponseClassification` | All optional capability & proxy classification hooks declared cleanly |
| `packages/ui/src/internal/lib/sandbox-providers.ts` | `PROVIDER_LABEL` | `PROVIDER_LABEL['cn-e2b'] === 'Domestic Cloud (cn-e2b)'` |

Verify `SandboxProviderCapabilities` in `apps/api/src/platform/providers/contract.ts` exposes:
- `workspaceVolumes: boolean`
- `nativeDriveMounts: boolean`
- `liveVolumeAttach: boolean`
- `binaryPatchSwap: boolean`
- `appVolumes: boolean`
- `wsKeepaliveMs?: number`
- `wsMaxLifetimeMs?: number`
- `wsProactiveRotateMs?: number`
- `stripAttachmentDisposition?: boolean`
- `autoResumeOnHttp?: boolean`

Verify optional `SandboxProvider` methods exist and are implemented by `PlatinumProvider`:
- `isNotRunningResponse?(res: Response, externalId: string): Promise<'running' | 'paused' | 'dead' | 'unknown'>`
- `isNotRunningError?(err: unknown): boolean`
- `classifyProxyResponse?(res: Response, ctx: { externalId: string; port: number }): Promise<ProxyResponseClassification | null>`

Verify `ResolvedSandboxIngress.websocket` supports `proactiveRotateMs?: number` and `keepaliveMs?: number`, and `PreviewWsData` in `apps/api/src/sandbox-proxy/ws-proxy.ts` carries `proactiveRotateMs`, `keepaliveMs`, `rotateTimer`, `nextUpstream`, `rotating`, and `refreshUpstream`.

### 4.2 Proxy Decoupling Verification (Zero Direct Platinum Header Hardcoding)

- [ ] `grep -rnE "x-pt-edge-verdict|isPlatinumNotRunningVerdict" apps/api/src/sandbox-proxy/` returns **0 matches** outside provider delegation or comments; all verdict logic lives inside `PlatinumProvider.classifyProxyResponse` / `PlatinumProvider.isNotRunningError`.
- [ ] `apps/api/src/sandbox-proxy/preview-response.ts` (`clientResponseHeaders`) strips/overrides gateway-injected `content-disposition: attachment` **only** when the provider sets `capabilities.stripAttachmentDisposition === true` (Platinum responses pass `content-disposition` through untouched).
- [ ] `apps/api/src/sandbox-proxy/ws-proxy.ts` preserves `PREVIEW_WS_KEEPALIVE_MS` (`25_000` ms) as default when `keepaliveMs` is unset, and arms proactive rotation timer **only** when `proactiveRotateMs > 0` (Platinum leaves `proactiveRotateMs` undefined -> zero change to Platinum WS lifecycle).

### 4.3 Dynamic Apps, App URLs, Billing & Maintenance Guards

- [ ] `apps/api/src/apps/routes.ts:916-926`: `chooseReleaseProvider` no longer forces `'platinum'` when `ALLOWED_SANDBOX_PROVIDERS` does not include `'platinum'` or when another provider is explicitly selected for mountless apps; apps with Platinum volumes still reject non-volume-capable providers with `400 app_volumes_unsupported`.
- [ ] `packages/ui/src/apps/kortix-app-url.ts`: `isKortixAppUrl()` accepts `apps.kortix.com`, `*.apps.kortix.com`, `*.apps.localhost`, AND any custom domain configured via `KORTIX_APPS_BASE_DOMAIN` / `NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN` (exact host and subdomains), while rejecting arbitrary lookalike domains (e.g., `evilapps.example.cn`).
- [ ] `apps/api/src/billing/services/storage-charges.ts` and `apps/api/src/projects/maintenance.ts:462`: `reconcilePlatinumTemplateQuota()` and Platinum storage-charge polling become clean no-ops returning zero errors when `config.isPlatinumEnabled() === false` (zero outbound `platinumFetch` calls).

### 4.4 Targeted Unit Tests (All Must Run < 10s Each, Fake Timers Only)

```bash
# Provider contract, boundary, and parity
pnpm --filter kortix-api test \
  src/platform/providers/provider-parity.test.ts \
  src/platform/providers/provider-boundary.test.ts \
  src/platform/providers/platinum.test.ts \
  src/platform/providers/platinum-expose-not-running.test.ts \
  src/platform/providers/try-get-provider.test.ts

# Sandbox-proxy decoupling, response headers, retry verdicts, and WS hooks
pnpm --filter kortix-api test \
  src/sandbox-proxy/forward/retry.test.ts \
  src/sandbox-proxy/preview-response-contract.test.ts \
  src/sandbox-proxy/provider-auth.test.ts \
  src/sandbox-proxy/ws-proxy-keepalive.test.ts \
  src/sandbox-proxy/ws-proxy-ingress-recovery.test.ts \
  src/sandbox-proxy/ws-proxy-close-code.test.ts \
  src/sandbox-proxy/module-graph.test.ts

# Apps, billing, and UI guards
pnpm --filter kortix-api test \
  src/apps/hosting.test.ts \
  src/apps/volumes.provider.test.ts \
  src/billing/services/storage-charges.test.ts

pnpm --filter @kortix/ui test \
  src/apps/kortix-app-url.test.ts \
  src/internal/lib/sandbox-providers.test.ts # (new)
```

Note: Any new unit tests for `ws-proxy.ts` proactive rotation hooks must inject short timer values (1-50 ms) or use `jest.useFakeTimers()` with `jest.useRealTimers()` in `afterEach` (verified by `tests/unit/fake-timers-restored.test.ts`).

---

## 5. Platinum 100% Zero-Regression Check (Phase 0)

With `ALLOWED_SANDBOX_PROVIDERS=platinum` (default behavior, `CN_SANDBOX_API_KEY` unset):

- [ ] `config.getDefaultProvider()` returns `'platinum'`.
- [ ] `PlatinumProvider.capabilities` reports `{ workspaceVolumes: true, nativeDriveMounts: true, liveVolumeAttach: true, binaryPatchSwap: true, appVolumes: true, wsKeepaliveMs: 25_000 }` and `stripAttachmentDisposition` falsy, `wsProactiveRotateMs` undefined.
- [ ] `PlatinumProvider.classifyProxyResponse` produces byte-for-byte identical retry decisions for `404` + `x-pt-edge-verdict: port-not-exposed`, `502`/`503` + `x-pt-edge-verdict`, and `409 sandbox_not_running` as pre-Phase-0 baseline.
- [ ] `apps/api` boots cleanly on the local worktree stack with `ALLOWED_SANDBOX_PROVIDERS=platinum`, `GET /health` returns `200`, and an existing Platinum session (or mocked Platinum proxy flow) forwards HTTP + WS requests with zero errors and unchanged headers.
- [ ] `ALLOWED_SANDBOX_PROVIDERS=cn-e2b` with `PLATINUM_API_KEY=""` boots `apps/api` without throwing missing-Platinum-config errors and logs zero Platinum maintenance/billing fetch failures over one maintenance tick.

---

## 6. Phase 0 Sign-Off Evidence Template

Record in the Phase 0 verification note before unlocking parallel Phase 1 / Phase 2 implementation workers:

- Branch & HEAD SHA
- Migration filename + `pnpm --filter @kortix/db lint` exit code and output summary
- Schema-sync diff output (must be empty)
- Exact commands, pass/fail counts, and durations for all targeted tests in Section 4.4
- `grep` output confirming zero direct `x-pt-edge-verdict` / `isPlatinumNotRunningVerdict` leaks in `apps/api/src/sandbox-proxy/`
- Confirmation that Platinum-only boot and non-Platinum boot both pass
