---
title: "Phase 0 Architecture: Provider Decoupling Seams & Zero-Regression Guardrails"
status: stage-0-design
owner: platform
baseline: "dev @ 09b39d6ac0"
updated: 2026-12-06
---

# Phase 0 Architecture: Provider Decoupling Seams & Zero-Regression Guardrails

> **Objective**: Remove every Platinum-specific assumption outside `platinum.ts` and `platinum-*.ts` by moving provider semantics behind `SandboxProvider` and `config.ts`, and extend the DB enum with `'cn-e2b'`. **Zero runtime behavior change for Platinum or Daytona.**

---

## 1. Audited Platinum Leak Inventory (`dev` @ `09b39d6ac0`)

Every leak below was verified on disk:

| # | Source File & Line | Hardcoded Leak Today | Phase 0 Target Seam |
|---|---|---|---|
| **L1** | `packages/db/src/schema/kortix.ts:68-72` | `sandboxProviderEnum` only lists `['daytona', 'platinum', 'e2b']`. | Append `'cn-e2b'` via zero-downtime migration with `-- enum-value-checked:`. |
| **L2** | `packages/api-contract/src/index.ts:157` (+ `SANDBOX_TEMPLATE_PROVIDERS`, `PROVIDER_COMPUTE_RATE_CARDS`) | `SANDBOX_PROVIDERS = ['platinum', 'daytona'] as const` and related provider unions/rate cards exclude `'cn-e2b'`. | Add `'cn-e2b'` in lockstep across `SANDBOX_PROVIDERS`, `SANDBOX_TEMPLATE_PROVIDERS`, and `PROVIDER_COMPUTE_RATE_CARDS`. |
| **L3** | `apps/api/src/config.ts:50,1199,1923-1935` | `SandboxProviderName`, `KNOWN_PROVIDERS`, and `isProviderEnabled()` switch only cover `platinum`/`daytona`. | Add `'cn-e2b'` union member + `CN_SANDBOX_*` Zod schema + conditional key check (`error` if billing on, `warn` on self-host). |
| **L4** | `apps/api/src/platform/providers/contract.ts:6,247-336` | `SandboxProvider` lacks capability flags (`workspaceVolumes`, `nativeDriveMounts`, `wsProactiveRotateMs`, `stripAttachmentDisposition`) and response/error classifiers (`isNotRunningResponse`, `isNotRunningError`, `classifyProxyResponse`). | Add optional `capabilities`, `isNotRunningResponse()`, `isNotRunningError()`, `classifyProxyResponse()` with safe defaults. |
| **L5** | `apps/api/src/sandbox-proxy/forward/retry.ts:468,491,560-562,674,681` | Directly reads `x-pt-edge-verdict === 'port-not-exposed'`, `headers.has('x-pt-edge-verdict')`, Daytona 400 body strings, and `isPlatinumNotRunningVerdict(err)`. | Delegate to `provider.classifyProxyResponse(upstream, { externalId, port })` and `provider.isNotRunningError?.(err)`. |
| **L6** | `apps/api/src/sandbox-proxy/backend.ts:34,408` | Directly imports `isPlatinumNotRunningVerdict(wakeReason)` in `wakeSandbox()`. | Replace with `provider.isNotRunningError?.(wakeReason) ?? false`. |
| **L7** | `apps/api/src/sandbox-proxy/provider-auth.ts:2-18` | Branches on `if (provider !== 'daytona') return false;`. | Delegate auth-failure detection to `provider.classifyProxyResponse()` returning `kind: 'auth-failed'`. |
| **L8** | `apps/api/src/sandbox-proxy/ws-proxy.ts:46,376` | Uses global constant `PREVIEW_WS_KEEPALIVE_MS` (`25_000`) and has no provider-driven proactive rotation hook. | Read `keepaliveMs` and `proactiveRotateMs` from `PreviewWsData` (populated from `ResolvedSandboxIngress.websocket`). |
| **L9** | `apps/api/src/sandbox-proxy/preview-response.ts:74-121` | `clientResponseHeaders()` does not support stripping provider-injected `content-disposition: attachment`. | Accept optional `{ stripAttachmentDisposition?: boolean }` option driven by `provider.capabilities`. |
| **L10** | `apps/api/src/apps/volumes.ts:43-74`, `apps/api/src/apps/routes.ts:916-926` | `chooseReleaseProvider()` forces `'platinum'` whenever `platinumEnabled === true`, even if `platformDefault` is `'cn-e2b'`; `appVolumesSupported()` hardcodes `provider === 'platinum'`. | Respect `platformDefault` for stateless releases when `requested` is unset (`platformDefault` wins unless `hasMounts` requires a volume-capable provider); gate mounts via `getProvider(p).capabilities?.appVolumes`. |
| **L11** | `packages/ui/src/apps/kortix-app-url.ts:13-15` | Hardcodes `apps.kortix.com` and `.apps.kortix.com`. | Read configurable `NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN` (while preserving `.apps.kortix.com` and `.apps.localhost` defaults). |
| **L12** | `apps/api/src/projects/maintenance.ts:462`, `apps/api/src/billing/services/storage-charges.ts`, `apps/api/src/snapshots/builder.ts:46` | Maintenance calls `reconcilePlatinumTemplateQuota()` unconditionally; builder imports `preparePlatinumTemplateRegion`; storage charges assume Platinum feeds. | Guard Platinum maintenance/billing ticks with `config.isPlatinumEnabled()` / `isPlatinumConfigured()` so CN-only mode emits 0 Platinum calls and 0 noise warnings. |

---

## 2. Before vs After: `sandbox-proxy` Decoupling Architecture

```text
BEFORE (Phase 0 Baseline — Provider Logic Leaked into Proxy)
------------------------------------------------------------
forward/retry.ts
  |-- if (provider === 'daytona' && 401/302)         --> provider-auth.ts
  |-- if (headers.get('x-pt-edge-verdict') === ...)  --> Platinum header hardcoded
  |-- if (status === 400 && body.includes('no IP'))  --> Daytona text hardcoded
  |-- if (isPlatinumNotRunningVerdict(err))          --> Platinum error hardcoded
  v
backend.ts: wakeSandbox()
  |-- if (before === 'stopped' || isPlatinumNotRunningVerdict(wakeReason))

AFTER (Phase 0 Decoupled — Proxy Is 100% Provider-Agnostic)
-----------------------------------------------------------
forward/retry.ts
  |-- const cls = await provider.classifyProxyResponse?.(upstream, { externalId, port })
  |     * 'auth-failed'      -> invalidatePreviewLink + refresh once on GET/HEAD
  |     * 'port-not-exposed' -> invalidatePreviewLink + backoff retry (safeToRetryWrite)
  |     * 'edge-refused'     -> repairDeadDaemon (if daemon port) + retry (safeToRetryWrite)
  |     * 'not-running'      -> wakeSandbox(externalId) + retry
  |     * 'dead'             -> state.sawDeadSignal = true + wakeSandbox / fail fast
  |     * null               -> normal passthrough (genuine app response)
  |-- catch (err):
  |     if (provider.isNotRunningError?.(err)) -> state.sawDeadSignal = true + wakeSandbox
  v
backend.ts: wakeSandbox()
  |-- if (before === 'stopped' || provider.isNotRunningError?.(wakeReason))
```

### Exact Behavior Preservation Mapping

| Provider | `classifyProxyResponse()` Mapping | `isNotRunningError()` | `capabilities` |
|---|---|---|---|
| **Platinum** | `404` + `x-pt-edge-verdict: port-not-exposed` -> `'port-not-exposed'` (`safeToRetryWrite: true`); `502/503` + `x-pt-edge-verdict` -> `'edge-refused'` (`safeToRetryWrite: true`); else `null`. | `isPlatinumNotRunningVerdict(err)` | `workspaceVolumes: true`, `nativeDriveMounts: true`, `liveVolumeAttach: true`, `binaryPatchSwap: true`, `appVolumes: true`, `wsKeepaliveMs: 25_000`, `stripAttachmentDisposition: false` |
| **Daytona** | `3xx` -> `api.auth.daytona.io` or `401 UNAUTHORIZED` -> `'auth-failed'` (`safeToRetryWrite: false`); `400` `"no IP address found"` / `"failed to get runner info"` -> `'not-running'` (`safeToRetryWrite: true`); else `null`. | `false` | All volume/patch flags `false`, `wsKeepaliveMs: 25_000`, `stripAttachmentDisposition: false` |
| **`cn-e2b`** (Phase 1) | `403` missing/wrong `e2b-traffic-access-token` -> `'auth-failed'`; `404 SandboxNotFound` -> `'dead'`; `500` + `x-fc-error-type` -> calls `isNotRunningResponse()` (`GET /sandboxes/{id}`) -> `'paused'`=`'not-running'`, `404`=`'dead'`, `'running'`=`null`. | `isCnE2bNotRunningError(err)` | All volume/patch flags `false`, `wsKeepaliveMs: 25_000`, `wsMaxLifetimeMs: 58_000`, `wsProactiveRotateMs: config.CN_SANDBOX_WS_ROTATE_MS`, `stripAttachmentDisposition: true`, `autoResumeOnHttp: config.CN_SANDBOX_AUTO_RESUME` |

---

## 3. Phase 0 Database Migration Architecture

Follows `.agents/skills/migration/SKILL.md` and `packages/db/MIGRATIONS.md` strictly:

- **Schema edit**: `packages/db/src/schema/kortix.ts:68`:
  ```ts
  export const sandboxProviderEnum = kortixSchema.enum('sandbox_provider', [
    'daytona',
    'platinum',
    'e2b',
    'cn-e2b',
  ]);
  ```
- **SQL migration** (`packages/db/migrations/<YYYYMMDDHHMMSSmmm>_add_cn_e2b_sandbox_provider.sql`):
  ```sql
  -- enum-value-checked: additive enum value 'cn-e2b' for domestic E2B-compatible sandbox provider; existing platinum/daytona/e2b rows are unaffected and old API replicas ignore unknown enum values until ALLOWED_SANDBOX_PROVIDERS enables cn-e2b.
  SET lock_timeout = '5s';
  SET statement_timeout = '30s';

  ALTER TYPE kortix.sandbox_provider ADD VALUE IF NOT EXISTS 'cn-e2b';
  ```
- **Zero-downtime & mixed-version guarantees**:
  1. `ALTER TYPE ... ADD VALUE IF NOT EXISTS` takes no table rewrite lock and is idempotent across dev/staging/prod/local worktrees.
  2. Migrations deploy BEFORE new API containers (`deploy-dev.yml` / `deploy-prod.yml`). Old replicas continue reading/writing `'platinum'` and `'daytona'` untouched.
  3. `packages/db/src/schema/kortix.test.ts:103` is updated in the same change to assert `['daytona', 'platinum', 'e2b', 'cn-e2b']`.
  4. `pnpm --filter @kortix/db lint` (squawk + `-- enum-value-checked:` + filename checks) MUST pass with zero warnings.

---

## 4. `chooseReleaseProvider` & Dynamic App Routing Cleanup

Current `apps/api/src/apps/volumes.ts:59-74` forces `if (!provider && platinumEnabled) provider = 'platinum'`. That breaks mixed deployments where `ALLOWED_SANDBOX_PROVIDERS=cn-e2b,platinum` (operator set `cn-e2b` as default) by silently routing stateless Apps to Platinum.

**Phase 0 Resolution Precedence**:
1. Explicit `requested` provider wins (validated for `hasMounts` against `appVolumesSupported(provider)`).
2. If `hasMounts === true` and `platformDefault` does not support App volumes, fall back to `'platinum'` if `platinumEnabled`, else return `{ ok: false, provider: platformDefault }`.
3. If `hasMounts === false`: use `previous` if still in `ALLOWED_SANDBOX_PROVIDERS` and not deprecated, else `platformDefault` (which is `'platinum'` on Platinum-first envs — 100% backward compatible — and `'cn-e2b'` on CN-first envs!).

---

## 5. Platinum Zero-Regression & Rollback Boundary

- **Platinum unit & integration parity**: `PlatinumProvider` retains identical HTTP request bodies, headers (`x-pt-preview-token`, `?t=`), `Idempotency-Key` dedup, `stop()` confirm polling, `recoverInPlace()`, and `resolveIngress()`.
- **Config default unchanged**: `ALLOWED_SANDBOX_PROVIDERS` default remains `'platinum'`.
- **Compile-time safety**: Exhaustive `never` switches in `config.ts:isProviderEnabled()` and `platform/providers/index.ts:getProvider()` ensure `'cn-e2b'` is wired cleanly (in Phase 0 before Phase 1 lands, `getProvider('cn-e2b')` throws a clear `'cn-e2b provider is not yet initialized'` or Phase 0+1 land together behind `ALLOWED_SANDBOX_PROVIDERS`).
- **Rollback**: Revert Phase 0 commit. Leaving `'cn-e2b'` in Postgres `kortix.sandbox_provider` is completely benign and zero-risk.
