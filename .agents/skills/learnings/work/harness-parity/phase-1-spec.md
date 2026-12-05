# Phase 1 Spec: PI Naming, Composer Underbar Layout & Unified External Prompt

## Goal
Deliver three foundational upgrades with strict file-ownership isolation across parallel implementation workers:
1. Rename `pi` (`Roys Alpha` → `PI`) and `pi-minimal` (`Pi` → `PI Minimal`) across `@kortix/api-contract`, `@kortix/sdk`, `@kortix/ui`, and `kortixd` (passing all `@kortix/sdk` release gates via TDD).
2. Move `HarnessSelector`, `ModelSelector`, and fallback `ReasoningEffortSelector` out of `ComposerToolbar` into `ComposerUnderbar` below the composer card, and unify primary desktop/mobile callers to `underbarPlacement="below"` so the inside bottom-left is completely empty.
3. Introduce `harness/shared/external-prompt.ts` to inject full Kortix identity (`compiled.agent[name].prompt` / `MY_KORTIX_PROMPT`, project instructions, session IDs, common behavioral sections) into all 4 external harnesses and fix per-turn `input.system` dropping in `codex/runtime.ts` and `hermes/runtime.ts`.

---

## Parallel Worker File Ownership (Zero Overlap)

| Worker (Hydrogen `flash`) | Exclusive File Ownership | Deliverables |
|---|---|---|
| **W1A: Contract & SDK Rename (TDD)** | `packages/api-contract/src/harness-registry.ts`, `packages/api-contract/src/__tests__/harness-registry.test.ts`, `packages/sdk/src/core/harness-registry.ts`, `packages/sdk/src/core/harness-registry.test.ts` | TDD RED→GREEN rename `'Roys Alpha'` → `'PI'` and `'Pi'` → `'PI Minimal'`. Zero `version` bump. Zero exported symbol/type changes. |
| **W1B: UI Composer Layout & Badge Rename** | `packages/ui/src/session/actions/session-label.ts`, `packages/ui/src/session/composer/ComposerCard.tsx`, `packages/ui/src/session/composer/composer-toolbar.tsx`, `packages/ui/src/session/composer/composer-underbar.tsx`, `packages/ui/src/session/composer/composer-toolbar.test.tsx`, `packages/ui/src/session/composer/composer-underbar.test.tsx`, `packages/ui/src/session/composer/harness-selector.test.tsx`, `packages/ui/src/session/thread/session-chat.tsx`, `packages/ui/src/session/thread/thread-boot-rows.tsx`, `packages/ui/src/workspace/layout/project-home.tsx`, `packages/ui/src/workspace/session-spaces/space-detail-page.tsx`, `packages/ui/src/workspace/spaces/space-view.tsx`, `apps/web/src/features/workspace/goals/goal-starter.tsx`, `apps/web/src/features/workspace/project-layout/project-home-send.test.tsx` | Update `HARNESS_BADGE_LABELS` (`PI`, `PI Minimal`); move `HarnessSelector`/`ModelSelector`/`ReasoningEffortSelector` to `ComposerUnderbar` in order `[Attach] [Agent/ChatInput] [Harness] [Model/Effort] [agentsSlot]`; empty inside bottom-left in `below` mode; unify primary callers to `below`; migrate/update composer unit tests. |
| **W1C: External Prompt & `codex`/`hermes` `input.system` Fix** | `apps/kortix-sandbox-agent-server/src/harness/shared/external-prompt.ts` (new), `apps/kortix-sandbox-agent-server/src/harness/shared/external-boot.ts`, `apps/kortix-sandbox-agent-server/src/harness/claude-code/runtime.ts`, `apps/kortix-sandbox-agent-server/src/harness/codex/runtime.ts`, `apps/kortix-sandbox-agent-server/src/harness/deepseek-harness/profile-config.ts`, `apps/kortix-sandbox-agent-server/src/harness/deepseek-harness/runtime.ts`, `apps/kortix-sandbox-agent-server/src/harness/hermes/runtime.ts`, `apps/kortix-sandbox-agent-server/src/harness/pi/service.ts`, `apps/kortix-sandbox-agent-server/ARCHITECTURE.md`, `apps/kortix-sandbox-agent-server/src/__tests__/pi-minimal.test.ts`, `apps/kortix-sandbox-agent-server/src/__tests__/session-search-tools.test.ts`, `apps/kortix-sandbox-agent-server/src/__tests__/external-prompt.test.ts` (new) | Create `external-prompt.ts` assembling compiled agent prompt (`MY_KORTIX_PROMPT`), inline colleague `kortix.agent.instructions`, project `AGENTS.md`/`CLAUDE.md`, secret/workspace notices, session IDs, subagent isolation, and Kortix behavior rules. Wire into `claude-code` (`systemPrompt.append`), `codex` (`thread/start` `developerInstructions` + `turn/start` `input.system`), `deepseek-harness` (`kortix.patch.yml` `personaPrefix`), `hermes` (`session/new` `developerInstructions` + `session/prompt` `input.system`). Clean `Roys Alpha` comments/test titles in `kortixd`. |

---

## Detailed Requirements

### 1.1 Harness Naming (`W1A` + `W1B` + `W1C`)
- `packages/api-contract/src/harness-registry.ts`:
  - `pi.displayName = 'PI'`
  - `'pi-minimal'.displayName = 'PI Minimal'`
- `packages/sdk/src/core/harness-registry.ts`:
  - `pi.displayName = 'PI'`
  - `'pi-minimal'.displayName = 'PI Minimal'`
- `packages/ui/src/session/actions/session-label.ts`:
  - `HARNESS_BADGE_LABELS.pi = 'PI'`
  - `HARNESS_BADGE_LABELS['pi-minimal'] = 'PI Minimal'`
- Verify `git grep "Roys Alpha" packages/ apps/` returns **0** matches.

### 1.2 Composer Underbar Layout (`W1B`)
- `ComposerToolbar`:
  - Remove `HarnessSelector`, `ModelSelector`, and `ReasoningEffortSelector` rendering and their props.
  - Left cluster renders only `{leading}` (which is `null` in `below` mode, leaving inside bottom-left completely empty).
  - Keep right cluster (`rewind`, `toolbarSlot` when inline, `dictation`, `SendStopControl`) untouched.
- `ComposerUnderbar`:
  - Accept optional harness, model, reasoning, `noModel`, and `disabled` props.
  - Render order in left cluster (`flex min-w-0 flex-1 flex-wrap items-center gap-1`):
    1. Attach `Paperclip` button
    2. `!hideAgentPicker`: `chatInput ? <ChatInputControl .../> : <AgentSelector .../>`
    3. `!noModel && (harness !== undefined || onHarnessChange !== undefined || harnessLocked)`: `<HarnessSelector .../>`
    4. `!noModel && !chatInput && modelPickerEnabled && (models.length > 0 || modelRequired) && !!onModelChange`: `<ModelSelector .../>`
    5. `!showModel && !noModel && !chatInput && modelPickerEnabled && variants.length > 0`: `<ReasoningEffortSelector .../>`
    6. `{agentsSlot}`
  - Preserve `TokenProgress` unconditionally visible on mobile (no `hidden`/`sm:` classes) and keep `composer-underbar.test.tsx`'s minimal render path clean when optional props are omitted.
  - Move model/effort unit assertions from `composer-toolbar.test.tsx` to `composer-underbar.test.tsx`, and add assertions verifying:
    - Inside bottom-left of `ComposerToolbar` renders zero controls in `below` mode;
    - `ComposerUnderbar` renders `AgentSelector` → `HarnessSelector` → `ModelSelector` in exact DOM order;
    - `chatInput` ON suppresses duplicate `ModelSelector` / `ReasoningEffortSelector` while keeping `HarnessSelector`.
- Unify primary callers to `underbarPlacement="below"`:
  - `project-home.tsx`, `session-chat.tsx`, `thread-boot-rows.tsx`, `space-view.tsx`, `space-detail-page.tsx`, `goal-starter.tsx`.
  - Update `apps/web/src/features/workspace/project-layout/project-home-send.test.tsx` expectation for desktop `underbarPlacement` to `'below'`.
  - Keep `subagent-dialog-content.tsx` (`inline` + `hideAgentPicker`, no harness/model) working cleanly.

### 1.3 Unified External Prompt & `input.system` Fix (`W1C`)
- `harness/shared/external-prompt.ts`:
  - Export `buildExternalSystemPrompt(options)` and `resolveCompiledAgentConfig(env)` / `resolveActiveAgentName(compiled, env, override?)`.
  - Read full `CompiledAgentSet` (not just `project_tools` / `kortix_tools`) via `compiledAgentConfigFromEnv(env)`.
  - Include:
    - Inline colleague prompt (`KORTIX_SESSION_CONTEXT['kortix.agent.instructions']`) if set, else `compiled.agent[agentName].prompt` (includes `MY_KORTIX_PROMPT`), else default Kortix agent prompt;
    - Project instructions (`AGENTS.md` or `CLAUDE.md`) unless `skipProjectInstructions: true` (set for `claude-code`);
    - Working directory, current UTC date, `SECRET_CAPABILITIES_INSTRUCTION_PATH`, `WORKSPACE_SETUP_NOTE_PATH`;
    - Session IDs & child `REPORT_RULE` + `subagentIsolationInstruction(mode)`;
    - Kortix behavioral guidelines (`HOW_YOU_WRITE`, `ACT_BEFORE_YOU_ASK`, and root `PROMPT_AUTHOR_SECTION`).
- Fix `codex/runtime.ts`:
  - Pass `buildExternalSystemPrompt(...)` to `thread/start` `developerInstructions`.
  - In `executeTurn` (`turn/start`), when `input.system?.trim()` is non-empty, prepend `[System instructions]\n${input.system.trim()}\n\n` to the turn text (and pass through cleanly when empty).
- Fix `hermes/runtime.ts`:
  - Pass `buildExternalSystemPrompt(...)` to `session/new` `developerInstructions`.
  - In `executeTurn` (`session/prompt`), when `input.system?.trim()` is non-empty, prepend `[System instructions]\n${input.system.trim()}\n\n` to the prompt text.
- Wire `claude-code/runtime.ts`:
  - Inject `buildExternalSystemPrompt(..., { skipProjectInstructions: true })` ahead of `input.system` in `systemPrompt.append`.
- Wire `deepseek-harness/profile-config.ts` & `runtime.ts`:
  - Inject `buildExternalSystemPrompt(...)` into `kortix.patch.yml` `system-prompt.personaPrefix`.

---

## Verification Gate (Serial Typecheck + Targeted Tests + `@verifier`)

Run **serially** (never concurrent `tsgo`):
1. `pnpm --filter @kortix/api-contract typecheck`
2. `pnpm --filter @kortix/api-contract test src/__tests__/harness-registry.test.ts`
3. `pnpm --filter @kortix/sdk typecheck`
4. `pnpm --filter @kortix/sdk test` (full SDK suite including `public-surface.test.ts`, `public-type-surface.test.ts`, `index.isomorphic.test.ts`, `harness-registry.test.ts`)
5. `pnpm --filter @kortix/sdk run smoke:install` → record explicit `Shippable to production: YES/NO`
6. `pnpm --filter @kortix/ui typecheck`
7. `pnpm --filter @kortix/ui test src/session/composer/composer-toolbar.test.tsx src/session/composer/composer-underbar.test.tsx src/session/composer/harness-selector.test.tsx`
8. `pnpm --filter @kortix/web test src/features/workspace/project-layout/project-home-send.test.tsx src/features/session/composer/composer-agent-menu.test.tsx`
9. `pnpm --filter @kortix/sandbox-agent-server typecheck`
10. `pnpm --filter @kortix/sandbox-agent-server test src/__tests__/external-prompt.test.ts src/__tests__/pi-minimal.test.ts src/__tests__/session-search-tools.test.ts`
11. Independent read-only `@verifier` (Neon `inherit`) reviews full Phase 1 diff → 0 blockers → commit Phase 1.
