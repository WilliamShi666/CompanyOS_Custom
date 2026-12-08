---
title: Upstream origin/dev Sync & CN Feature Preservation Merge (2026-12-08)
status: completed (local dev merged origin/dev 0caa3c1a93; NO push, NO PR)
owner: coordinator + swarm (Hydrogen High coders / Neon High reviewers & QA)
updated: 2026-12-08
---

# Upstream `origin/dev` Sync Plan & Acceptance Spec

## Goal

Merge upstream `origin/dev` (`0caa3c1a933d7adbc7d6da883f10dce0210324e6`, 683 commits ahead of merge-base `1675f13fbd`) into local `dev` (`b3e62bdad0`, 79 commits ahead) while preserving 100% of China-region features and upstream features, verifying via TDD, static/unit gates, and headed browser QA, then re-indexing the repository with GitNexus.

## Hard Constraints

1. **NEVER push to GitHub (`origin`) and NEVER open a pull request.** All commits stay strictly on local `dev`.
2. **Model routing (High reasoning for all team members):**
   - Code-modifying / conflict-resolution workers: `gemini-4-hydrogen-high`.
   - Planning, code review, contract verification, and headed browser acceptance workers: `gemini-4-neon-high` (inherited from coordinator).
3. **Agent Teams (Swarm) discipline:**
   - Workers communicate on the shared message board and park in `waiting` (`swarm_wait`) after delivery so rework goes directly to the owning worker.
   - Disjoint file ownership per worker (zero overlapping edits). Workers never run concurrent `git add` / `git commit`.
4. **Preserve all local CN-region features:**
   - Multi-harness platform (`pi`, `pi-minimal`, `claude-code`, `codex`, `deepseek-harness`, `hermes`), AICodeWith gateway, PG cross-harness search, RBAC/audit, Task DAG, rate limits, composer underbar unification, My Kortix delegation parity.
   - CN Ecosystem connectors & channels (Legacy SSE, declarative `token_exchange`, OAuth2 dialects, dual-mode plaza keys, 26 curated CN & China Enterprise MCP apps, Feishu / DingTalk / WeCom channels).
   - Domestic `cn-e2b` sandbox provider, Aliyun OpenAPI snapshot adapter, `ObjectDriveStorageBackend` (Platinum-free drives/memory), domestic dictation, CN Dockerfile mirrors.
5. **Preserve all upstream `origin/dev` features:**
   - Environments & enforced outbound network policy, Daytona removal (`#13923`), dynamic repository access, spaces instructions/memory/reactions, `commitVolume`, session chat UI rewrite, `replyGuard`, bots/phone/browser accounts/app domains/data boundaries/config volumes/timings.

## Baseline & Conflict Inventory

- Merge-base: `1675f13fbd3dd9bfbcf6e3ad1ba2ef18de2c6cf5`
- Local `dev` pre-merge: `b3e62bdad091472cce52fc53f12f9f9b5069eb5a` (79 commits)
- Upstream `origin/dev`: `0caa3c1a933d7adbc7d6da883f10dce0210324e6` (683 commits)
- Pre-cleanup done: `/mnt/d/suna-cn-ecosystem` worktree removed, `cn-ecosystem` branch deleted, untracked `gitnexus-*` skill dirs excluded in `.git/info/exclude`.
- Read-only `git merge-tree --write-tree` conflict count: **123 files** (121 `CONFLICT (content)` + 2 `CONFLICT (modify/delete)` for upstream Daytona removal: `apps/api/src/platform/providers/daytona.ts` and `apps/api/src/sandbox-proxy/provider-auth.ts`).
- Database migrations: 71 new upstream migrations (`20261127..20261207`) + 9 new local migrations (`20261201..20261206`) = 80 distinct timestamps (zero filename collisions; `_journal.json` idx re-indexing and snapshot/lint verification required).

## Swarm DAG & Disjoint Ownership

```mermaid
flowchart TD
    W0["Wave 0: Cleanup + Fetch + Plan Doc + git merge --no-commit"]
    W1["Wave 1: db-contracts (Hydrogen High) — DB, Contracts, Schema, Shared, LLM-GW, CLI"]
    W2A["Wave 2A: api-infra (Hydrogen High) — Providers, Drives+TDD, Snapshots, Proxy, Config"]
    W2B["Wave 2B: api-projects (Hydrogen High) — Projects, Sessions, Agents, Reaping, GW Res"]
    W2C["Wave 2C: api-connectors-runtime (Hydrogen High) — Connectors, Channels, Kortixd+TDD"]
    W2D["Wave 2D: sdk-ui-web (Hydrogen High) — SDK+TDD, UI, Web, Route Spec"]
    W3A["Wave 3A: neon-reviewer (Neon High) — Diff Audit, Semantic Conflicts, T0 & Unit Gates"]
    W3B["Wave 3B: neon-browser-qa (Neon High) — Local Stack + Headed Browser QA"]
    W4["Wave 4: Coordinator — Commit Merge + GitNexus Index + Final Report"]

    W0 --> W1
    W1 --> W2A
    W1 --> W2B
    W1 --> W2C
    W1 --> W2D
    W2A --> W3A
    W2B --> W3A
    W2C --> W3A
    W2D --> W3A
    W3A --> W3B
    W3B --> W4
```

### Worker Roster & File Shards

1. **`db-contracts` (`gemini-4-hydrogen-high`) — 17 files:**
   - `packages/db/drizzle/meta/_journal.json`, `packages/db/src/index.ts`, `packages/db/src/schema/kortix.ts` (plus audit of `packages/db/migrations/` and `pnpm migrate:lint`)
   - `packages/api-contract/package.json`, `packages/api-contract/src/index.ts`, `packages/api-contract/src/runtime-relay.ts`
   - `packages/manifest-schema/src/index.v3.ts`
   - `packages/shared/src/channel-descriptors.ts`, `packages/shared/src/index.ts`, `packages/shared/src/workspace-settings.test.ts`
   - `packages/llm-gateway/src/index.ts`, `packages/llm-gateway/src/pipeline/chat-response.ts`, `packages/llm-gateway/src/pipeline/dispatch.ts`
   - `apps/llm-gateway/src/server.ts`
   - `apps/cli/src/__tests__/sessions-help.characterization.test.ts`, `apps/cli/src/commands/self-host.ts`
   - `.agents/skills/learnings/work/README.md`

2. **`api-infra` (`gemini-4-hydrogen-high`) — 28 files:**
   - `apps/api/src/config.ts`, `apps/api/src/middleware/rate-limit.ts`, `apps/api/src/shared/pg-broadcast.ts`, `apps/api/src/shared/pg-broadcast-subscribers.test.ts`
   - `apps/api/src/apps/routes.ts`, `apps/api/src/apps/volumes.provider.test.ts`
   - `apps/api/src/billing/services/storage-shared.ts`
   - `apps/api/src/drives/service.ts`, `apps/api/src/drives/volumes.ts` (+ TDD for `commitVolume` across `DriveStorageBackend` / `ObjectDriveStorageBackend`)
   - `apps/api/src/platform/providers/compute-rates.ts`, `contract.ts`, `daytona.ts` (delete per `#13923`), `index.ts`, `provider-parity.test.ts`
   - `apps/api/src/platform/services/session-sandbox.ts`
   - `apps/api/src/sandbox-proxy/forward/retry.ts`, `turn-start.ts`, `ws-upstream.ts`, `provider-auth.ts` (delete per `#13923`), `ws-proxy.ts`
   - `apps/api/src/snapshots/builder.ts`, `provider-coverage.ts`, `provider-coverage.test.ts`, `providers/index.ts`, `quota-gc-select.ts`, `quota-gc.ts`, `runtime-images.ts`
   - `apps/api/src/__tests__/unit-quota-gc-select.test.ts`, `apps/api/src/__tests__/unit-worker-scope-wiring.test.ts`

3. **`api-projects` (`gemini-4-hydrogen-high`) — 29 files:**
   - `apps/api/src/__tests__/unit-my-kortix-agent.test.ts`
   - `apps/api/src/llm-gateway/models/servable-catalog.ts`, `apps/api/src/llm-gateway/resolution/resolve-candidates.ts`, `apps/api/src/llm-gateway/resolution/resolve-candidates.test.ts`
   - `apps/api/src/projects/agents/parse.ts`, `apps/api/src/projects/agents/types.ts`
   - `apps/api/src/projects/lib/feature-flag-env.ts`, `my-kortix-prompt.ts`, `on-behalf-of.ts`, `serializers.ts`, `session-audit.ts`, `session-callback-probe.ts`, `session-create.ts`, `session-event-stream.ts`, `session-initiator.ts`, `session-metadata-keys.ts`, `session-runtime-env.ts`, `session-sandbox-env-build.ts`, `session-visibility.ts`, `sessions.create-characterization.test.ts` (+ fix silent mock drift in `session-create-harness-inheritance.test.ts` and `sandbox-admission-gate.test.ts`)
   - `apps/api/src/projects/maintenance.ts`, `apps/api/src/projects/maintenance.test.ts`
   - `apps/api/src/projects/reaping/box-reaper.ts`, `apps/api/src/projects/reaping/test-support/mock-config.ts`, `apps/api/src/projects/sandbox-reaper.test.ts`
   - `apps/api/src/projects/routes/sandboxes.ts`, `apps/api/src/projects/routes/session-log.ts`
   - `apps/api/src/projects/session-lifecycle/actions.ts`, `apps/api/src/projects/session-lifecycle/types.ts`
   - `apps/api/src/projects/session-log-purge.ts`, `apps/api/src/projects/session-open/session-open-provision.ts`

4. **`api-connectors-runtime` (`gemini-4-hydrogen-high`) — 18 files:**
   - `apps/api/src/channels/question-release.ts`
   - `apps/api/src/connectors/channels.ts`, `connector-catalog.test.ts`, `credentials.ts`, `db-deps-gateway.ts`, `egress.ts`, `gateway.ts`, `mcp-apps.ts`, `mcp-apps.test.ts`, `oauth2-lifecycle.test.ts`, `oauth2-resource-discovery.ts`, `routes/admin.ts`
   - `apps/kortix-sandbox-agent-server/ARCHITECTURE.md`, `src/harness/pi/extensions/follow-through.ts` (+ TDD syncing `REPLY_NOTE_TYPE` into `src/harness/shared/external-turn-guards.ts`), `src/harness/pi/runtime.ts`, `src/main.ts`, `src/routes/kortix/runtime.ts`
   - `apps/sandbox/entrypoint.sh`

5. **`sdk-ui-web` (`gemini-4-hydrogen-high`) — 31 files:**
   - `packages/sdk/src/contract-drift.test.ts`, `core/rest/projects-client/connectors.ts`, `connectors.test.ts`, `sessions.ts`, `public-surface.snapshot.json`, `public-type-surface.snapshot.json`, `react/use-model-store.test.ts`, `react/use-runtime-sessions/agents.test.ts`, `providers.ts`, `react/use-session-model-selection.ts`, `use-session-model-selection.test.ts`
   - `packages/ui/dist/styles.css`, `src/customize/connectors/catalog/connector-browse.tsx`, `detail/app-page.tsx`, `src/session/composer/ComposerCard.tsx`, `composer-toolbar.tsx`, `composer-underbar.tsx`, `composer.tsx`, `src/session/panel/easy/easy-panel.tsx`, `session-detail-panel.tsx`, `session-panel-provider.tsx`, `src/session/tool/tools/image-gen-tool.test.tsx`, `src/session/turn/channel-brand.tsx`, `src/workspace/sidebar/session-source-icons.ts`, `src/workspace/spaces/space-view.tsx`
   - `apps/web/src/app/[locale]/(system)/debug/session-fixture/page.tsx`, `apps/web/src/components/projects/project-access-boundary.tsx`
   - `tests/spec/routes.generated.json`

6. **`neon-reviewer` (`gemini-4-neon-high`) — Review & CLI/TDD Verification:**
   - Reviews all resolved diffs and audits auto-merged files for silent semantic conflicts.
   - Verifies zero unresolved conflict markers (`git diff --check`).
   - Runs T0 typecheck (`tsc --noEmit`) across all touched packages, `pnpm --filter @kortix/db lint`, `@kortix/sdk` gates (`typecheck`, `test`, `smoke:install`), and targeted unit tests for every changed subsystem.
   - Coordinates directly with Hydrogen workers on the board for any rework.

7. **`neon-browser-qa` (`gemini-4-neon-high`) — Headed Browser Acceptance:**
   - Drives the running local stack with `agent-browser --headed` from a human perspective.
   - Verifies core UI flows (workspace load, session chat rewrite + CN harness selector/underbar + right panel, Connectors catalog China Ecosystem section & channels, model selector, zero console/HTTP 5xx errors) and saves screenshots as evidence.

## Acceptance Criteria

- [x] `cn-ecosystem` worktree and branch deleted; `git status` clean of untracked `gitnexus-*` dirs (added to local `.git/info/exclude`).
- [x] Zero conflict markers across repository (`6,229` merge-touched files scanned); all 123 conflicts resolved cleanly preserving both upstream (`0caa3c1a93`) and CN capabilities (`daytona.ts` and `provider-auth.ts` removed per `#13923`).
- [x] TDD tests written and passing for integration seams:
  - `commitVolume` on `DriveStorageBackend` / `ObjectDriveStorageBackend` / `volumes.ts` (`apps/api/src/drives/volumes-commit-volume.test.ts`: RED `0/5` -> GREEN `5/5`).
  - `REPLY_NOTE_TYPE` in `external-turn-guards.ts` (`pi-reply-guard.test.ts` + `pi-follow-through.test.ts` + `external-turn-guards.test.ts`: RED -> GREEN).
  - `use-session-model-selection.ts` combined `useCallback` stability + `SESSION_DELETED` refusal (`6/6` pass) and `use-workspace-access.ts` `refetchInterval` (`9/9` pass).
  - `cn-e2b` outbound network-policy fail-closed guard (`apps/api/src/platform/services/cn-e2b-network-policy.test.ts`: `3/3` pass).
- [x] `bun packages/db/scripts/lint-migrations.ts` snapshot chain passes (`idx: 309` `20261208062627_merged_cn_schema` chained cleanly onto `680f4761`); all 71 pending upstream migrations applied cleanly to local Docker Supabase DB alongside the 9 CN migrations (`exit 0`).
- [x] `tsgo`/`tsc --noEmit` passes (0 errors) across all 12 touched packages (`packages/db`, `packages/manifest-schema`, `packages/api-contract`, `packages/shared`, `packages/llm-gateway`, `packages/sdk` incl. `examples/tsconfig.json`, `packages/ui`, `apps/api`, `apps/kortix-sandbox-agent-server`, `apps/llm-gateway`, `apps/cli`, `apps/web`).
- [x] `@kortix/sdk` gates pass (`typecheck` 0 errors, `smoke:install` passed, 536 test files pass with strictly additive public surface: 0 removals vs `origin/dev`, 0 CN/multi-harness removals vs pre-merge `HEAD`).
- [x] Targeted unit tests pass across CN connectors/channels (`217/217`), multi-harness & projects (`378/378`), `cn-e2b`/drives/snapshots/proxy (`309/309`), kortixd runtime (`326/326`), DB/contracts/shared/gateway/CLI (`348/348`), UI (`95/95`), and web (`59/59`), independently re-verified by `neon-reviewer`.
- [x] Headed browser QA (`agent-browser 0.45.0 --headed`, `1440x900`) passes across auth boot, workspace home, unified CN composer underbar, 6-harness switcher, model selector, session chat + right panel harness meta, upstream transcript rewrite, China Ecosystem 26 apps + Feishu detail, and Feishu/DingTalk/WeCom channel setup dialogs with 0 uncaught page errors, 0 console errors, and 0 HTTP 5xx errors.
- [x] Local merge committed on `dev` (ZERO push, ZERO PR).
- [x] `gitnexus analyze --index-only` completed and `gitnexus status` verified on merge HEAD.
