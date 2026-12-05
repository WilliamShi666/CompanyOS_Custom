# SPEC: External Harness Parity, Composer Layout & PI Naming

- **Branch**: `harness-parity` (base `09b39d6ac0`)
- **Worktree**: `/mnt/d/suna-harness-parity` (Slot 1: web `13100` / api `13108`, shared local Supabase `:54321/:54322`)
- **Status**: Decisions D1–D5 locked (2026-12-06)

---

## 1. Objectives

1. **External Harness & `PI Minimal` Parity with Full `PI`**: Bring `claude-code`, `codex`, `deepseek-harness`, `hermes`, and `pi-minimal` to maximum practical platform parity with `pi` when paired with `My Kortix` (`KORTIX_META_AGENT=1`) or any custom `kortix.yaml` agent. Skip only engine-specific primitives impossible outside Pi (`codemode` QuickJS sandbox tool, Pi JS plugin API, `pi_packages`, `context-record`).
2. **Composer Control Unification**: Move all configuration controls (`HarnessSelector`, `ModelSelector`, and fallback `ReasoningEffortSelector`) out of the composer card bottom-left into `ComposerUnderbar` below the card alongside Attach and `AgentSelector`. Keep inside bottom-left completely empty across primary desktop and mobile surfaces.
3. **Canonical Harness Naming**: Rename display names repo-wide from `Roys Alpha` → `PI` (`pi`) and `Pi` → `PI Minimal` (`pi-minimal`).

---

## 2. Locked Decisions (Stage 1 Alignment)

| ID | Decision | Rule |
|---|---|---|
| **D1** | Exact naming & scope | Use exact uppercase `PI` (`pi`) and `PI Minimal` (`pi-minimal`) across `@kortix/api-contract`, `@kortix/sdk`, `@kortix/ui` (selector, `HARNESS_BADGE_LABELS`, filters), `kortixd`, and all tests. Do not localize brand names. Leave historical archive docs (`work/multi-harness/`, `work/cn-ecosystem/`) unchanged. |
| **D2** | Composer control placement | Inside bottom-left (`ComposerToolbar` left cluster): **empty** in `below` mode. Inside bottom-right: `[Rewind] [Dictation] [Send/Stop]`. Outside bottom-left (`ComposerUnderbar` left): `[Attach] [AgentSelector] [HarnessSelector] [ModelSelector (+ effort)] [agentsSlot]`. When `chat_input` flag is ON: `[Attach] [ChatInputControl] [HarnessSelector] [agentsSlot]` (no duplicate `ModelSelector`/`ReasoningEffortSelector`). Outside bottom-right: `[TokenProgress] [toolbarSlot]`. |
| **D3** | `inline` vs `below` unification | Unify all primary desktop and mobile composer surfaces (`project-home`, `session-chat`, `space-view`, `goal-starter`, `space-detail-page`, `thread-boot-rows`) to `underbarPlacement="below"`. Keep `underbarPlacement="inline"` supported in `ComposerCard`/`ComposerUnderbar` for minimal single-row dialogs (`subagent-dialog-content`) without duplicate pickers. Mobile keeps `TokenProgress` always visible. |
| **D4** | `PI Minimal` + `My Kortix` boundary | `pi-minimal` continues skipping heavy Pi extensions (`codemode`, `context-record`, `pi_packages`, `workflow` Pi extension, local extensions, `goal-mode`, `follow-through`). When `KORTIX_META_AGENT=1` or `compiled.kortix_tools` is explicitly configured, `pi-minimal` mounts lightweight platform tools (`MY_KORTIX_TOOLS` / filtered `kortix_tools`) and shared cloud delegation tools (`kortix_agent`, `kortix_task_*`, `kortix_send_message`, `kortix_list_agents`) so `My Kortix` prompts and tools stay aligned. |
| **D5** | Guard depth & Phase sequence | Implement full Tier-1 `goal-mode` + `follow-through` guards on external harnesses (per-turn prompt injection + post-turn automatic hidden continuation up to 1× for `follow-through` and 3× for `goal-mode`, plus non-person `kortix goals stop` refusal). Execute in 3 phases: Phase 1 (Rename + Composer UI + External Prompt/`input.system`) → Phase 2 (`My Kortix` delegation + Mappers + `allowedTools`/`reconfigure` + `kortix_question` + Mid-session agent switch + `PI Minimal`) → Phase 3 (Shared `workflow` + Managed skills/commands + `goal-mode`/`follow-through`). |

---

## 3. Scope & Non-Goals

### In Scope
- `packages/api-contract/src/harness-registry.ts` + tests
- `packages/sdk/src/core/harness-registry.ts` + tests (strict SDK TDD & release gates)
- `packages/ui/src/session/composer/*`, `packages/ui/src/session/actions/session-label.ts`, and desktop/mobile caller files in `packages/ui` & `apps/web`
- `apps/kortix-sandbox-agent-server/src/harness/shared/*` (new `external-prompt.ts`, `external-skills.ts`, `external-workflow.ts`, `external-turn-guards.ts`; updates to `external-boot.ts`, `external-service.ts`, `mcp-bridge.ts`, `cloud-team-bridge.ts`, `external-asks.ts`, `external-session-log.ts`)
- All 4 external adapters (`claude-code/`, `codex/`, `deepseek-harness/`, `hermes/`)
- `apps/kortix-sandbox-agent-server/src/harness/pi/` (`runtime.ts`, `service.ts`, `extensions/workflow.ts`, `extensions/follow-through.ts`, `extensions/goal-mode.ts`, `pi-minimal` tests)

### Explicit Non-Goals
- No Pi-native `codemode` QuickJS tool or Pi JS extension API (`@earendil-works/pi-coding-agent` extensions) on external harnesses.
- No database migrations (`packages/db/migrations` untouched; existing `project_sessions.harness` enum values `'pi'`, `'pi-minimal'`, `'claude-code'`, `'codex'`, `'deepseek-harness'`, `'hermes'` are unchanged).
- No breaking changes to `@kortix/sdk` exported symbol names, exported types, or `packages/sdk/package.json` `version`.
- No changes to historical archived design docs in `.agents/skills/learnings/work/multi-harness/` or `work/cn-ecosystem/`.
- No new top-level `docs/` directory (enforced by `tests/unit/no-docs-tree.test.ts`).

---

## 4. Compatibility & Migration Constraints

1. **Wire IDs unchanged**: `HarnessId` values remain `'pi' | 'pi-minimal' | 'claude-code' | 'codex' | 'deepseek-harness' | 'hermes'`. Only `displayName` and `HARNESS_BADGE_LABELS` change.
2. **Existing sessions**: Sessions created before this change keep their stored `harness` column (`'pi'` renders as `PI`; `'pi-minimal'` renders as `PI Minimal`).
3. **`@kortix/sdk` contract**: Value-only `displayName` updates do not break `public-surface.snapshot.json` or `public-type-surface.snapshot.json`. All SDK gates (`typecheck`, full `test`, `smoke:install`) must pass.
4. **Session log compatibility**: Hidden guard notes on external harnesses use the same `HIDDEN_NOTE_TYPES` (`'kortix-follow-through'`, `'kortix-goal'`) semantics and are excluded from user-visible transcript output.
5. **Backward compatibility for `ComposerCard`/`ComposerUnderbar` callers**: `underbarPlacement` prop stays optional (default `'below'`). Passing `models=[]` and `harness=undefined` renders zero extra pickers, preserving existing unit test isolation.
6. **Env payload compatibility**: `external-service.ts` `applyEnvironment()` must use `setCompiledAgentConfigEnv()` so >128 KiB gzipped `KORTIX_COMPILED_AGENT_CONFIG` payloads survive hot reload without truncation.
7. **Memory & build safety**: Never run concurrent `tsgo` processes; run targeted test files only (never full-repo or full-package test suites except `@kortix/sdk`'s required gate).
