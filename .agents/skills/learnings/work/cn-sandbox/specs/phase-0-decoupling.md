---
title: Phase 0 Implementation Spec — Platinum Decoupling Seams & DB Enum Expansion
phase: 0
status: locked-to-contract-lock-7
baseline: dev @ 09b39d6ac0
execution_mode: sequential-base (must merge into cn-sandbox branch BEFORE parallel Stage 1-2 workers fan out)
---

# Phase 0 Implementation Spec: Decoupling Seams & Schema Expansion

## 1. Objective & Invariants

Phase 0 removes every Platinum-only assumption from shared control-plane and data-plane seams while adding `'cn-e2b'` to the database enum and TypeScript provider unions. **Zero behavior changes for existing Platinum or Daytona sessions.**

Hard invariants:
1. **Platinum 100% intact**: When `ALLOWED_SANDBOX_PROVIDERS=platinum` (default), every code path executes the exact same logic, headers, timers, and queries as `dev @ 09b39d6ac0`.
2. **One canonical provider ID**: `'cn-e2b'` (hyphenated) everywhere — DB enum, API contract, config, provider factory, snapshot registry, UI label map. Never `'cn_e2b'`.
3. **Sequential base before parallel fan-out**: Phase 0 lands first on the `cn-sandbox` canonical branch so Stage 1–2 parallel workers (`impl-cne2b`, `impl-drives`, `impl-ui-cli`) build against one frozen contract with zero merge conflict.
4. **Zero real secrets or PII**: Only `<placeholder>` tokens in tests, configs, and fixtures.

```text
Stage 0 (Specs) -> Phase 0 (Sequential Base on cn-sandbox branch)
                      |
                      +---> impl-cne2b  (Phase 1 runtime + snapshot + proxy + sandbox image)
                      +---> impl-drives (Phase 2 DriveStorageBackend + ObjectStore + PG + dictation)
                      +---> impl-ui-cli (Phase 0/2/3 UI labels, app URL, WS UI reconnect, CLI self-host)
```

---

## 2. Database Migration & Drizzle Schema

### 2.1 Drizzle Schema Edit

- File: `packages/db/src/schema/kortix.ts:68-72`
- Change `sandboxProviderEnum` by appending `'cn-e2b'` (append-only; `'opensandbox'` is deferred to future Route B per D1):

```ts
export const sandboxProviderEnum = kortixSchema.enum('sandbox_provider', [
  'daytona',
  'platinum',
  'e2b',
  'cn-e2b',
]);
```

### 2.2 SQL Migration

Generate or create via `pnpm migrate:create add_cn_e2b_sandbox_provider` (17-digit UTC timestamp `YYYYMMDDHHMMSSmmm_add_cn_e2b_sandbox_provider.sql` in `packages/db/migrations/`), and update `packages/db/drizzle/` snapshot via `pnpm migrate:generate` so `schema-sync` and `schema-contract.ts` pass.

Exact SQL content (passes `packages/db/scripts/lint-migrations.ts` and `squawk`):

```sql
-- Migration: add_cn_e2b_sandbox_provider
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md).
SET lock_timeout = '5s';
SET statement_timeout = '30s';

-- enum-value-checked: additive value for cn-e2b domestic provider; existing platinum/daytona/e2b rows unaffected; old API replicas ignore until ALLOWED_SANDBOX_PROVIDERS enables cn-e2b
ALTER TYPE "kortix"."sandbox_provider" ADD VALUE IF NOT EXISTS 'cn-e2b';
```

Verification rules (per `packages/db/MIGRATIONS.md`):
- Must include `-- enum-value-checked: <reason>` (regex `/(?:--|\/\/)\s*enum-value-checked\s*:\s*\S/i` in `packages/db/scripts/lint-migrations.ts:54`).
- Must include `SET lock_timeout` and `SET statement_timeout` (squawk `require-timeout-settings`).
- Must use `ADD VALUE IF NOT EXISTS` so faked/re-baselined environments never fail.
- Never include `-- Down Migration` (forbidden by `lint-migrations.ts:27`).
- Run `pnpm --filter @kortix/db lint` and confirm 0 errors.

---

## 3. Lockstep Provider Type & Registry Updates

Every union/array that enumerates live providers must add `'cn-e2b'` in lockstep:

| File & Location | Symbol | Exact Change |
|---|---|---|
| `packages/api-contract/src/index.ts:157` | `SANDBOX_PROVIDERS` | `export const SANDBOX_PROVIDERS = ['platinum', 'daytona', 'cn-e2b'] as const;` |
| `apps/api/src/config.ts:50` | `SandboxProviderName` | `export type SandboxProviderName = 'platinum' | 'daytona' | 'cn-e2b';` |
| `apps/api/src/config.ts:1199` | `KNOWN_PROVIDERS` | `export const KNOWN_PROVIDERS: readonly SandboxProviderName[] = ['platinum', 'daytona', 'cn-e2b'] as const;` |
| `apps/api/src/config.ts:1923-1935` | `config.isProviderEnabled` | Add `case 'cn-e2b': return !!this.CN_SANDBOX_API_KEY;` (in Phase 0, register `CN_SANDBOX_API_KEY: optStr` in `envSchema` and exported `config` so exhaustive switch compiles; Phase 1 adds remaining `CN_SANDBOX_*` keys) |
| `apps/api/src/platform/providers/contract.ts:6` | `ProviderName` | `export type ProviderName = 'platinum' | 'daytona' | 'cn-e2b';` |
| `apps/api/src/platform/providers/compute-rates.ts:23-26` | `PROVIDER_COMPUTE_RATE_CARDS` | Add `['cn-e2b']: CUSTOMER_COMPUTE_RATE_CARD` (or 0-billed internal override; keeps `Record<ProviderName, ProviderComputeRateCard>` exhaustive) |
| `apps/api/src/platform/providers/index.ts:24-42` | `getProvider` | Add `case 'cn-e2b':` — in Phase 0, throws `'cn-e2b provider not initialized (Phase 1)'` if `CN_SANDBOX_API_KEY` missing or delegates to `CnE2bProvider` stub until Phase 1 lands |
| `apps/api/src/snapshots/provider-coverage.ts:4` | `SANDBOX_TEMPLATE_PROVIDERS` | `export const SANDBOX_TEMPLATE_PROVIDERS = ['platinum', 'daytona', 'cn-e2b'] as const;` |

---

## 4. `SandboxProvider` Contract Extensions

File: `apps/api/src/platform/providers/contract.ts`

### 4.1 New Interfaces & Types

Add these exact exported types to `apps/api/src/platform/providers/contract.ts`:

```ts
export interface SandboxProviderCapabilities {
  workspaceVolumes: boolean;
  nativeDriveMounts: boolean;
  liveVolumeAttach: boolean;
  binaryPatchSwap: boolean;
  appVolumes: boolean;
  /** Interval for proxy WS PING frames on both legs. Omit for default 25_000 ms. */
  wsKeepaliveMs?: number;
  /** Observed hard max upstream WS connection lifetime (e.g. 58_000 ms on ACS Express). */
  wsMaxLifetimeMs?: number;
  /** Proactive server-side upstream WS rotation interval before wsMaxLifetimeMs (e.g. 48_000 ms). */
  wsProactiveRotateMs?: number;
  /** True when provider HTTP gateway injects `content-disposition: attachment` on previews. */
  stripAttachmentDisposition?: boolean;
  /** True when provider natively wakes a paused box on first HTTP ingress request. */
  autoResumeOnHttp?: boolean;
}

export type ProxyResponseClassification = {
  kind: 'edge-refused' | 'port-not-exposed' | 'auth-failed' | 'not-running' | 'dead';
  /** True ONLY when the provider edge answered before forwarding the body to the box. */
  safeToRetryWrite: boolean;
  reason?: string;
};
```

### 4.2 Extensions to `ResolvedSandboxIngress`

Update `ResolvedSandboxIngress.websocket` (`apps/api/src/platform/providers/contract.ts:190-193`):

```ts
  websocket?: {
    userContextQueryParam?: string;
    queryDefaults?: Record<string, string>;
    /** Override proxy WS keepalive ping interval for this ingress. */
    keepaliveMs?: number;
    /** Proactive upstream WS rotation interval in ms (e.g. 48_000 for cn-e2b). */
    proactiveRotateMs?: number;
  };
```

### 4.3 Extensions to `SandboxProvider`

Add these optional members to `export interface SandboxProvider` (`apps/api/src/platform/providers/contract.ts:247-336`):

```ts
  readonly capabilities?: SandboxProviderCapabilities;

  /**
   * Authoritative check when a proxied response suggests the sandbox may not be
   * running. Providers whose gateway returns ambiguous 500s (e.g. cn-e2b ACS
   * Express) MUST query their control plane (`GET /sandboxes/{externalId}`)
   * rather than trusting the proxy status/body alone.
   */
  isNotRunningResponse?(
    res: Response,
    externalId: string,
  ): Promise<'running' | 'paused' | 'dead' | 'unknown'>;

  /**
   * True when a thrown provider/control-plane error confirms the box is not
   * running (e.g. Platinum's `PlatinumSandboxNotRunningError`).
   */
  isNotRunningError?(err: unknown): boolean;

  /**
   * Classify provider-edge HTTP failure responses so `sandbox-proxy/forward/retry.ts`
   * never checks provider-specific headers (`x-pt-edge-verdict`, Daytona 400 text,
   * or ACS `x-fc-error-type`) directly. Returns null for ordinary app responses.
   */
  classifyProxyResponse?(
    res: Response,
    ctx: { externalId: string; port: number },
  ): Promise<ProxyResponseClassification | null>;
```

### 4.4 `PlatinumProvider` Implementation of New Hooks

File: `apps/api/src/platform/providers/platinum.ts`

Add `capabilities` and the three hook methods to `PlatinumProvider` (100% equivalent to current hardcoded behavior):

```ts
  readonly capabilities: SandboxProviderCapabilities = {
    workspaceVolumes: true,
    nativeDriveMounts: true,
    liveVolumeAttach: true,
    binaryPatchSwap: true,
    appVolumes: true,
    wsKeepaliveMs: 25_000,
    stripAttachmentDisposition: false,
    autoResumeOnHttp: false,
  };

  isNotRunningError(err: unknown): boolean {
    return isPlatinumNotRunningVerdict(err);
  }

  async classifyProxyResponse(
    res: Response,
    _ctx: { externalId: string; port: number },
  ): Promise<ProxyResponseClassification | null> {
    const verdict = res.headers.get('x-pt-edge-verdict');
    if (res.status === 404 && verdict === 'port-not-exposed') {
      return { kind: 'port-not-exposed', safeToRetryWrite: true, reason: verdict };
    }
    if ((res.status === 502 || res.status === 503) && verdict !== null) {
      return { kind: 'edge-refused', safeToRetryWrite: true, reason: verdict };
    }
    return null;
  }
```

Also implement `isNotRunningError` / `classifyProxyResponse` on `DaytonaProvider` (`apps/api/src/platform/providers/daytona.ts`) for the existing Daytona 401/302 auth check and 400 `"no IP address found" | "failed to get runner info"` stopped-box check so `retry.ts` and `provider-auth.ts` become fully provider-driven.

---

## 5. Sandbox Proxy Decoupling

### 5.1 `apps/api/src/sandbox-proxy/backend.ts`

- Replace direct import/call `isPlatinumNotRunningVerdict(wakeReason)` at lines 34 and 408 with:
  `const isNotRunning = provider.isNotRunningError?.(wakeReason) ?? isPlatinumNotRunningVerdict(wakeReason);`
- Preserve `isPlatinumNotRunningVerdict` fallback ONLY if a mocked test provider omits `isNotRunningError`.

### 5.2 `apps/api/src/sandbox-proxy/forward/retry.ts`

1. **Provider response classification**:
   - At lines 466–507 (currently checking `upstream.headers.get('x-pt-edge-verdict')` and `upstream.headers.has('x-pt-edge-verdict')`):
     - Resolve `const provider = tryGetProvider(record.provider);`
     - Call `const classification = await provider?.classifyProxyResponse?.(upstream, { externalId: sandboxId, port });`
     - Branch on `classification?.kind`:
       - `'auth-failed'`: invalidate cached ingress, retry once for `GET`/`HEAD` (replaces provider-name switch in `provider-auth.ts`).
       - `'port-not-exposed'`: invalidate cached ingress, backoff and retry (even for writes when `classification.safeToRetryWrite`).
       - `'edge-refused'`: if `upstream.status === 502 && portFailureHop(upstreamPort) === 'daemon'`, trigger `repairDeadDaemonOnEdgeRefusal`; retry if `!nonReplayableWrite || classification.safeToRetryWrite`.
       - `'not-running'`: trigger `wakeSandbox(sandboxId)` once, invalidate ingress, retry within budget; never mark dead unless `kind === 'dead'`.
       - `'dead'`: set `state.sawDeadSignal = true`; release prompt dedupe on final attempt; do not blindly retry against a deleted box.
2. **Error classification**:
   - At lines 674 & 681: replace `isPlatinumNotRunningVerdict(err)` with `tryGetProvider(record.provider)?.isNotRunningError?.(err) ?? isPlatinumNotRunningVerdict(err)`.
3. **500 ambiguous upstream probe (prep for Phase 1 `cn-e2b`)**:
   - If `upstream.status === 500` and `provider?.classifyProxyResponse` returns `'not-running'` or `'dead'` (via `isNotRunningResponse` querying `GET /sandboxes/{id}`), handle wake/retry or dead-signal cleanly instead of passing a gateway `500 InternalServerError` straight to the user. For Platinum (`classifyProxyResponse` returns `null` on 500), zero behavior change and zero extra calls.

### 5.3 `apps/api/src/sandbox-proxy/preview-response.ts` & `forward/upstream.ts`

- Add optional `opts?: { stripAttachmentDisposition?: boolean; upstreamPort?: number; requestPath?: string }` parameter to `clientResponseHeaders(upstreamHeaders, origin, opts)`.
- Behavior when `opts?.stripAttachmentDisposition === true`:
  - Inspect `headers.get('content-disposition')`.
  - If the value is a bare gateway-injected `attachment` (no `filename=` / `filename*=` parameter, matching `/^\s*attachment\s*;?\s*$/i`), **delete** the `content-disposition` header so browsers render HTML/CSS/JS/images inline instead of forcing a file download.
  - If the app itself set `attachment; filename="report.pdf"` (explicit `filename`), preserve it so genuine app file downloads still work.
  - Note: explicit override on `3211` (static HTML preview) and `3210` (slides) always strips bare `attachment`.
- In `apps/api/src/sandbox-proxy/forward/upstream.ts:310`, pass `{ stripAttachmentDisposition: Boolean(tryGetProvider(record.provider)?.capabilities?.stripAttachmentDisposition), upstreamPort }`.

### 5.4 `apps/api/src/sandbox-proxy/ws-proxy.ts` & `forward/ws-upstream.ts`

Extend `PreviewWsData` (`apps/api/src/sandbox-proxy/ws-proxy.ts:49-65`) to prepare the seam for Phase 1's proactive `<50s` WS rotation:

```ts
export interface PreviewWsData {
  type: 'preview-ws';
  url: string;
  headers: Record<string, string>;
  ingress?: { sandboxId: string; port: number };
  upstream?: WebSocket;
  ready?: boolean;
  queue?: Array<string | Buffer | ArrayBuffer | Uint8Array>;
  keepalive?: ReturnType<typeof setInterval>;
  keepaliveMs?: number;
  proactiveRotateMs?: number;
  rotateTimer?: ReturnType<typeof setTimeout>;
  nextUpstream?: WebSocket;
  rotating?: boolean;
  refreshUpstream?: () => Promise<{ url: string; headers: Record<string, string> }>;
  accessCheck?: () => Promise<boolean>;
  stopAccessRecheck?: () => void;
}
```

- In `ws-upstream.ts`: propagate `keepaliveMs: ingress.websocket?.keepaliveMs` and `proactiveRotateMs: ingress.websocket?.proactiveRotateMs` in the returned object from `resolvePreviewWsUpstream`, plus a `refreshUpstream` closure that re-runs ingress resolution (needed if `e2b-traffic-access-token` rotates or box resumed).
- In `ws-proxy.ts:376`: use `state.keepaliveMs ?? PREVIEW_WS_KEEPALIVE_MS` for the `setInterval` keepalive timer.
- Phase 1 implements the actual dual-upstream handover rotation loop inside `ws-proxy.ts` when `proactiveRotateMs && proactiveRotateMs > 0` (leaving `proactiveRotateMs === undefined` for Platinum so Platinum WS behavior is byte-for-byte unchanged).

---

## 6. Apps, UI Domain, Billing & Maintenance Seams

### 6.1 Dynamic Kortix Apps Provider Selection

- Files:
  - `apps/api/src/apps/volumes.ts:42-74`
  - `apps/api/src/apps/routes.ts:916-926`
  - `apps/api/src/apps/deployment-worker.ts:111-118`
- Current problem: `chooseReleaseProvider` forces `provider = 'platinum'` whenever `platinumEnabled === true`, even when `ALLOWED_SANDBOX_PROVIDERS` puts `cn-e2b` first (`platformDefault = 'cn-e2b'`) and `hasMounts === false`!
- Required change in `chooseReleaseProvider`:
  - Add optional `providerSupportsVolumes?: (provider: string) => boolean` (default: `appVolumesSupported`, which checks `tryGetProvider(p)?.capabilities?.appVolumes ?? (p === 'platinum')`).
  - Selection precedence:
    1. `requested` (explicit caller choice) always wins.
    2. If `hasMounts === true`: prefer `previous` if it supports volumes, else `'platinum'` if `platinumEnabled`, else `platformDefault` (which fails closed with `{ ok: false, provider }` if it lacks volume support).
    3. If `hasMounts === false`: if `platformDefault === 'platinum'` and `platinumEnabled`, return `'platinum'` (preserves 100% existing behavior for Platinum-first deployments); otherwise prefer `previous` (if still allowed), else `null` (lets worker pick `platformDefault`, e.g. `'cn-e2b'`).
- Update `apps/api/src/apps/volumes.provider.test.ts` to cover both Platinum-default (unchanged assertions) and `cn-e2b`-default deployments.

### 6.2 Frontend App URL Domain Decoupling

- File: `packages/ui/src/apps/kortix-app-url.ts:7-20`
- Current problem: hardcodes `apps.kortix.com` and `.apps.kortix.com`.
- Required change:
  - Read optional `baseDomain` parameter or `process.env.NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN` (normalized: lowercase, strip scheme/trailing slash/leading dots).
  - Return `true` if `host` matches:
    - `apps.kortix.com` or `.apps.kortix.com` (backwards compatibility), OR
    - `.apps.localhost` (local dev/worktree), OR
    - configured `customBase` or `.${customBase}` when `NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN` (or explicit `baseDomain` option) is non-empty.
- Add `NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN` to `apps/web` env schema / docs and update `packages/ui/src/apps/kortix-app-url.test.ts`.

### 6.3 Billing & Maintenance Isolation

- File: `apps/api/src/billing/services/storage-charges.ts` & `apps/api/src/billing/services/storage-shared.ts:50-56`
  - Guard `storageFeeds()`: return `[]` when `!config.isPlatinumEnabled()` (currently unconditionally returns `[{ name: 'home' }]`, which attempts Platinum `/v1/billing/*` calls if `syncStorageCharges()` is invoked on a domestic deployment without Platinum).
  - `apps/api/src/worker/jobs/storage-billing.ts:22` already checks `!config.PLATINUM_API_KEY`; additionally guard with `!config.isPlatinumEnabled()` so an env with a leftover key but `ALLOWED_SANDBOX_PROVIDERS=cn-e2b` never polls Platinum billing.
- File: `apps/api/src/projects/maintenance.ts:461-462`
  - Gate `reconcilePlatinumTemplateQuota()` behind `config.isPlatinumEnabled()` (returns `emptyQuotaGcPass()` when Platinum is disabled).
  - Gate `reconcileSnapshotQuota()` behind `config.isProviderEnabled('daytona')` (or keep existing `isDaytonaConfigured()` check).
  - Reserve slot for Phase 1 `reconcileCnE2bTemplateQuota()` gated by `config.isProviderEnabled('cn-e2b')`.
- File: `apps/api/src/snapshots/builder.ts:616`
  - Verified: `templateRegionResident()` already has `if (provider !== 'platinum') return true;`. Keep this guard intact and add a unit assertion confirming `'cn-e2b'` short-circuits without invoking `preparePlatinumTemplateRegion`.

---

## 7. Edge Cases & Failure Modes

| Edge Case | Expected Behavior |
|---|---|
| `ALLOWED_SANDBOX_PROVIDERS=platinum` (default) | Zero `cn-e2b` code runs; `classifyProxyResponse` reproduces Platinum's exact `x-pt-edge-verdict` behavior; `storageFeeds()` returns `[{ name: 'home' }, ...away]`. |
| `ALLOWED_SANDBOX_PROVIDERS=cn-e2b` (pure domestic, no `PLATINUM_API_KEY`) | API boots cleanly with zero Platinum warnings/errors; `storageFeeds()` returns `[]`; `reconcilePlatinumTemplateQuota()` is a no-op; `chooseReleaseProvider` routes stateless Apps to `cn-e2b` and rejects stateful App mounts with `400 app_volumes_unsupported`. |
| Mixed deployment `ALLOWED_SANDBOX_PROVIDERS=platinum,cn-e2b` | Both providers enabled; `provider-precedence.ts` routes per request/project pin/weights; Platinum billing/GC still run normally for Platinum resources. |
| App returns `Content-Disposition: attachment; filename="export.csv"` on `cn-e2b` | Preserved intact (only bare gateway-injected `attachment` without `filename` is stripped). |
| Faked / re-baselined DB runs Phase 0 migration | `ADD VALUE IF NOT EXISTS 'cn-e2b'` succeeds idempotently with 0 errors. |
| Old API replica during rolling deploy reads a `cn-e2b` row | `tryGetProvider('cn-e2b')` returns `null` safely on teardown; `cn-e2b` is not enabled in `ALLOWED_SANDBOX_PROVIDERS` until after migration + rollout. |

---

## 8. File Ownership & Execution Checklist (Phase 0)

Phase 0 runs **sequentially** before Stage 1–2 parallel fan-out. Exact files touched:
1. `packages/db/src/schema/kortix.ts`
2. `packages/db/migrations/<ts>_add_cn_e2b_sandbox_provider.sql` + `packages/db/drizzle/*` snapshot
3. `packages/api-contract/src/index.ts`
4. `apps/api/src/config.ts`
5. `apps/api/src/platform/providers/contract.ts`
6. `apps/api/src/platform/providers/index.ts`
7. `apps/api/src/platform/providers/platinum.ts`
8. `apps/api/src/platform/providers/daytona.ts`
9. `apps/api/src/platform/providers/compute-rates.ts`
10. `apps/api/src/snapshots/provider-coverage.ts`
11. `apps/api/src/sandbox-proxy/backend.ts`
12. `apps/api/src/sandbox-proxy/forward/retry.ts`
13. `apps/api/src/sandbox-proxy/forward/upstream.ts`
14. `apps/api/src/sandbox-proxy/forward/ws-upstream.ts`
15. `apps/api/src/sandbox-proxy/preview-response.ts`
16. `apps/api/src/sandbox-proxy/provider-auth.ts`
17. `apps/api/src/sandbox-proxy/ws-proxy.ts`
18. `apps/api/src/apps/volumes.ts` + `apps/api/src/apps/routes.ts` + `apps/api/src/apps/deployment-worker.ts`
19. `apps/api/src/billing/services/storage-shared.ts` + `apps/api/src/worker/jobs/storage-billing.ts`
20. `apps/api/src/projects/maintenance.ts`
21. `packages/ui/src/apps/kortix-app-url.ts`

Targeted T0 verification commands (never full suite):
- `pnpm --filter @kortix/db lint`
- `pnpm --filter @kortix/api-contract typecheck`
- `pnpm --filter kortix-api typecheck`
- `pnpm --filter @kortix/ui typecheck`
- Targeted tests: `apps/api/src/apps/volumes.provider.test.ts`, `packages/ui/src/apps/kortix-app-url.test.ts`, `apps/api/src/sandbox-proxy/ws-proxy-keepalive.test.ts`, `apps/api/src/sandbox-proxy/ws-proxy-ingress-recovery.test.ts`, `apps/api/src/sandbox-proxy/ws-proxy-close-code.test.ts`, `apps/api/src/platform/providers/compute-rates.test.ts`.
