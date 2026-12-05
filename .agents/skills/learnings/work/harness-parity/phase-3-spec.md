# Phase 3 Spec: Shared Cloud Workflow, Managed Skills Projection & Turn Guards

## Goal
Finish full platform parity on external harnesses (`claude-code`, `codex`, `deepseek-harness`, `hermes`):
1. Extract the core cloud `workflow` engine (`RunStore`, QuickJS script orchestrator, `WorkflowRuns`) from `harness/pi/extensions/` into `harness/shared/workflow/`, expose `kortix_workflow` via `HarnessMcpBridge`, and wire `/kortix/runtime/workflows` + `POST /workflows/:runId/control` in `external-service.ts`.
2. Project `/opt/kortix/managed-skills` + `compiled.skills` through `withheldManagedSkills` + `skillGranted` into each external harness's skill directory, implement `HarnessDefinition.resolveSkillDirectories` on all 4 external harnesses, and implement `external-service.ts` `commands()` / `command()`.
3. Extract pure `goal-mode` and `follow-through` logic to `harness/shared/external-turn-guards.ts` and enforce full Tier-1 guards on external harnesses (per-turn `## Goal mode` injection, non-person `kortix goals stop` refusal, and post-turn automatic hidden continuation with hidden-note filtering in `ExternalSessionLogAdapter`).

---

## Parallel Worker File Ownership (Zero Overlap)

| Worker (Hydrogen `flash`) | Exclusive File Ownership | Deliverables |
|---|---|---|
| **W3A: Shared Cloud Workflow Engine** | `apps/kortix-sandbox-agent-server/src/harness/shared/workflow/` (new: `engine.ts`, `quickjs-script.ts`, `external-workflow.ts`, `index.ts`), `apps/kortix-sandbox-agent-server/src/harness/pi/extensions/workflow.ts`, `apps/kortix-sandbox-agent-server/src/harness/pi/codemode.ts`, `apps/kortix-sandbox-agent-server/src/harness/shared/mcp-bridge.ts` (add `kortix_workflow`), `apps/kortix-sandbox-agent-server/src/__tests__/external-workflow.test.ts` (new) | Extract `WorkflowRuns`/`WorkflowRun` + QuickJS script sandbox to `harness/shared/workflow/`; keep `pi/extensions/workflow.ts` delegating to shared engine without behavior regressions; build `createExternalWorkflowAdapter` backed by `cloud-team-bridge` + `ExternalAskBroker(..., { parkable: false })`; expose `kortix_workflow` in `HarnessMcpBridge`. |
| **W3B: Managed Skills Projection & Commands** | `apps/kortix-sandbox-agent-server/src/harness/shared/external-skills.ts` (new), `apps/kortix-sandbox-agent-server/src/harness/shared/external-commands.ts` (new), `apps/kortix-sandbox-agent-server/src/harness/claude-code/service.ts`, `apps/kortix-sandbox-agent-server/src/harness/claude-code/runtime.ts`, `apps/kortix-sandbox-agent-server/src/harness/codex/service.ts`, `apps/kortix-sandbox-agent-server/src/harness/codex/config-gen.ts`, `apps/kortix-sandbox-agent-server/src/harness/deepseek-harness/service.ts`, `apps/kortix-sandbox-agent-server/src/harness/deepseek-harness/profile-config.ts`, `apps/kortix-sandbox-agent-server/src/harness/hermes/service.ts`, `apps/kortix-sandbox-agent-server/src/harness/hermes/runtime.ts`, `apps/kortix-sandbox-agent-server/src/__tests__/external-skills-commands.test.ts` (new) | Implement `withheldManagedSkills` + `skillGranted` filtering and clean projection into per-harness skill dirs; wire `resolveSkillDirectories` on all 4 `HarnessDefinition`s; build `external-commands.ts` (`listExternalCommands`, `expandExternalCommandPrompt`) covering compiled commands, granted skills, and workflows. |
| **W3C: Turn Guards (`goal-mode` + `follow-through`)** | `apps/kortix-sandbox-agent-server/src/harness/shared/external-turn-guards.ts` (new), `apps/kortix-sandbox-agent-server/src/harness/pi/extensions/follow-through.ts`, `apps/kortix-sandbox-agent-server/src/harness/pi/extensions/goal-mode.ts`, `apps/kortix-sandbox-agent-server/src/harness/shared/external-session-log.ts` (hidden-note filtering), `apps/kortix-sandbox-agent-server/src/__tests__/external-turn-guards.test.ts` (new) | Share pure detectors/prompt builders (`openWait`, `followThroughNote`, `isHiddenNote`, `ownGoal`, `goalSection`, `goalSettle`, `goalNote`, `personTurn`, `stopRefusal`); implement `ExternalTurnGuardController` (pre-turn goal injection, non-person `kortix goals stop` check, post-turn hidden auto-nudge up to 1× follow-through / 3× goal-mode with zero-tool early stop); filter `kortix-follow-through`/`kortix-goal` notes from user-visible `ExternalSessionLogAdapter` output. |
| **W3D: Integration Glue (`external-boot.ts` & `external-service.ts`)** | `apps/kortix-sandbox-agent-server/src/harness/shared/external-boot.ts`, `apps/kortix-sandbox-agent-server/src/harness/shared/external-service.ts`, `apps/kortix-sandbox-agent-server/src/harness/shared/external-prompt.ts` | Wire `WorkflowRuns` into `external-service.ts` `workflows()` and `controlWorkflow()`, wire `external-commands.ts` into `commands()` and `command()`, wire `external-skills.ts` into boot + prompt + reload, wire `ExternalTurnGuardController` into `external-service.ts` prompt/turn lifecycle (and `claude-code` `canUseTool` stop refusal). Runs after W3A/W3B/W3C complete. |

---

## Detailed Contracts

### 3.1 Shared Workflow Engine (`W3A`)
- Preserve 100% of `pi/extensions/workflow.ts` behavior and existing Pi workflow unit tests.
- `WorkflowRuns` instance exposed via `ExternalRuntimeHandle.workflows?: ExternalWorkflowController`:
  - `listRuns()`: returns `WorkflowRunView[]` for `GET /kortix/runtime/workflows`.
  - `controlRun(runId, action)`: handles pause/resume/cancel/approval control for `POST /kortix/runtime/workflows/:runId/control` (returns `404` only for genuinely unknown `runId`).
  - `refresh()`: reconciles active runs.
- `kortix_workflow` MCP tool:
  - Gated by `allowedTools` (`'workflow'`) and control-plane availability.
  - Emits card/status updates cleanly through MCP tool responses and `WorkflowRuns` state projection.

### 3.2 Managed Skills Projection & Commands (`W3B`)
- Skill resolution precedence matches `pi/config.ts:159-161`: `managedSkillsDir()` first (so managed `kortix-*` overrides project copies), followed by `Object.values(compiled.skills ?? {}).map(f => join(root, f))`.
- Filter order:
  1. Exclude skill names in `await withheldManagedSkills(env)`.
  2. Exclude skill names where `!skillGranted(policy, name)` (sharing policy helper from `pi/interactions.ts`).
- Projection:
  - Create deterministic directory `<stateDir>/projected-skills/` with symlinks (fallback copy if symlink fails) to each granted skill directory; remove stale entries on reload/agent-switch.
  - Wire projected directory into each adapter:
    - `claude-code`: pass projected skills path / `.claude/skills` integration + `resolveSkillDirectories`.
    - `codex`: project into `$CODEX_HOME/skills` + `resolveSkillDirectories`.
    - `deepseek-harness`: configure projected skills directory in `kortix.patch.yml` + `resolveSkillDirectories`.
    - `hermes`: project into `$HERMES_HOME/skills` + `resolveSkillDirectories`.
  - Also include granted skills summary in `external-prompt.ts` for deterministic discoverability.
- `commands()` returns `{ commands: Array<{ name, description, source: 'command' | 'skill' | 'workflow' }> }` (deduped in priority order: compiled commands → granted skills → saved/bundled workflows).
- `command()` expands template placeholders (`$ARGUMENTS`, `$1..$N`), `<skill name="..." location="...">` body for skills, and workflow trigger prompts before calling `rt.admit()`.

### 3.3 Turn Guards (`W3C` + `W3D`)
- Feature gating matches `pi/runtime.ts`:
  - `goal-mode` active only for top-level sessions (`!isChildSession`) when `goal_mode` or `goals` feature flag is enabled.
  - `follow-through` active only for top-level sessions when `reminders` (Loops) feature flag is enabled.
- Pre-turn:
  - Cache active goal via `GET /workspaces/:id/goals` once per sandbox (and refresh if previous turn ran `kortix goals`).
  - Inject `goalSection(goal)` into `input.system`.
- Post-turn continuation (inside `external-service.ts` turn completion wrapper):
  - Evaluate `goalSettle()` first (up to `MAX_NUDGES = 3`; stop early if nudged turn invoked 0 tools).
  - Otherwise evaluate `openWait()` + `GET /sessions/:id/reminders` (up to 1 nudge per run).
  - Run hidden follow-up prompt on the runtime; mark the hidden user prompt entry in `ExternalSessionLogAdapter` with `hiddenNoteType: 'kortix-goal' | 'kortix-follow-through'` so exported session logs (`toV1` / transcript API) omit the hidden nudge message while preserving assistant replies and tool calls.
- Non-person `kortix goals stop` guard:
  - Detect `!personTurn(promptText)` (`Goal wake: `, loop fire, peer message).
  - Inject refusal rule into per-turn system prompt for all 4 external harnesses, AND enforce active tool-call refusal via `stopRefusal()` in `claude-code` (`canUseTool`).

---

## Verification Gate (Serial Typecheck + Targeted Tests + `@verifier`)

1. `pnpm --filter @kortix/sandbox-agent-server typecheck`
2. `pnpm --filter @kortix/sandbox-agent-server test src/__tests__/external-workflow.test.ts src/__tests__/external-skills-commands.test.ts src/__tests__/external-turn-guards.test.ts`
3. Re-run Pi regression tests covering shared extracted modules (`follow-through`, `goal-mode`, `workflow` test files in `apps/kortix-sandbox-agent-server/src/__tests__/`).
4. Independent read-only `@verifier` (Neon `inherit`) reviews full Phase 3 diff → 0 blockers → commit Phase 3.
