# ARCHITECTURE: External Harness Parity & Composer Layout

## 1. High-Level Architecture

```mermaid
flowchart TD
  subgraph ControlPlane["Control Plane (apps/api)"]
    ENV["KORTIX_COMPILED_AGENT_CONFIG\nKORTIX_META_AGENT\nKORTIX_SESSION_CONTEXT\nKORTIX_MODEL / KORTIX_AGENT_NAME"]
    API["POST /sessions\n(session-create.ts)"]
    ASKS["Asks / Questions / Approvals"]
  end

  subgraph Shared["harness/shared/ (Single Source for All External Harnesses)"]
    BOOT["external-boot.ts"]
    SVC["external-service.ts\n(prompts, commands, workflows, agents, env)"]
    PROMPT["external-prompt.ts\n(identity, skills, rules, goal section)"]
    SKILLS["external-skills.ts\n(managed-skills filter + dir projection)"]
    MCP["mcp-bridge.ts\n(MY_KORTIX_TOOLS, allowedTools, reconfigure,\nkortix_question, kortix_workflow)"]
    TEAM["cloud-team-bridge.ts\n(coordinator, inline agent, 409 approval,\nlive parentModel, child harness)"]
    WF["external-workflow.ts\n(RunStore, WorkflowRuns, QuickJS runner)"]
    GUARD["external-turn-guards.ts\n(goal-mode + follow-through auto-nudge)"]
    LOG["external-session-log.ts\n(hidden notes, child_session_id, task kind)"]
  end

  subgraph Adapters["External Harness Adapters"]
    CC["claude-code\nsystemPrompt.append"]
    CX["codex\ndeveloperInstructions + turn/start input"]
    DS["deepseek-harness\nkortix.patch.yml personaPrefix + prompt"]
    HM["hermes\ndeveloperInstructions + session/prompt"]
  end

  ENV --> BOOT
  BOOT --> PROMPT & SKILLS & MCP & WF & GUARD
  MCP --> TEAM & WF & ASKS
  SVC --> PROMPT & SKILLS & MCP & WF & GUARD
  SVC --> CC & CX & DS & HM
  TEAM --> API
  CC & CX & DS & HM --> LOG
```

---

## 2. Subsystem Designs

### 2.1 Unified External Prompt & Identity (`harness/shared/external-prompt.ts`)
Replaces ad-hoc `subagentIsolationInstruction`-only prompts across all 4 external harnesses.

- **Inputs**:
  - `compiled: CompiledAgentSet | null` (parsed via `compiledAgentConfigFromEnv`)
  - `agentName: string` (resolved active agent; defaults to first primary agent or `mykortix` when `KORTIX_META_AGENT=1`)
  - `workspace: string`, `env: NodeJS.ProcessEnv`
  - `subagentIsolation?: SubagentIsolation`
  - `skills: ProjectedSkill[]` (from `external-skills.ts`)
  - `registeredToolNames: string[]`
  - `isChildSession: boolean`, `sessionId: string`, `parentSessionId?: string`
- **Assembled sections** (aligned with `pi/runtime.ts:2905-2966`, excluding Pi-only `codemode`):
  1. Base identity: `KORTIX_SESSION_CONTEXT['kortix.agent.instructions']` (inline colleague) → `compiled.agent[agentName].prompt` (includes `MY_KORTIX_PROMPT`) → default Kortix agent prompt.
  2. Project instructions: root `AGENTS.md` or `CLAUDE.md` (skipped for `claude-code` which natively loads `CLAUDE.md` via `settingSources: ['project', 'local']`, avoiding duplication).
  3. Environment & date line (`Working directory`, `Today is YYYY-MM-DD`), secret capabilities file (`SECRET_CAPABILITIES_INSTRUCTION_PATH`), workspace setup note (`WORKSPACE_SETUP_NOTE_PATH`).
  4. Granted skills summary (name + description + path) when a harness cannot natively auto-index projected skills, plus projected skill directories for native discovery.
  5. Session IDs & subagent reporting rule (`REPORT_RULE`) + `subagentIsolationInstruction(mode)`.
  6. Runtime capabilities (available Kortix MCP tools, `kortix_question`, `kortix_workflow`) + Kortix common behavior sections (`HOW_YOU_WRITE`, `ACT_BEFORE_YOU_ASK`, `PROMPT_AUTHOR_SECTION` for root sessions).
- **Per-adapter injection**:
  - **`claude-code`**: `systemPrompt: { type: 'preset', preset: 'claude_code', append: [baseExternalPrompt, perTurnSystem] }` on every `query()`.
  - **`codex`**: `thread/start` sets `developerInstructions: baseExternalPrompt`. On `turn/start` (`codex/runtime.ts`), when `input.system` (or dynamic agent/goal delta) is non-empty, inject it explicitly into the turn input payload (`[System instructions]\n<system>\n\n<prompt>` or Codex `developerInstructions` override when supported by the app-server protocol) so per-turn context (`## Where you are`, memories, thread files, board, `## Goal mode`) is NEVER dropped.
  - **`deepseek-harness`**: `writeDshConfigYaml()` writes `baseExternalPrompt` into `kortix.patch.yml` (`system-prompt` → `personaPrefix`). Per-turn `input.system` continues prepending `[System instructions]\n...` in `session/prompt`, and mid-session agent switches refresh `kortix.patch.yml` or inject the switched agent identity delta cleanly.
  - **`hermes`**: `session/new` sets `developerInstructions: baseExternalPrompt`. On `session/prompt` (`hermes/runtime.ts`), when `input.system` is non-empty, inject `[System instructions]\n<system>\n\n<prompt>` before user text so per-turn context is NEVER dropped.

### 2.2 Cloud Team Bridge & `My Kortix` Delegation (`harness/shared/cloud-team-bridge.ts`)
Brings `kortix_agent` to full parity with `pi/extensions/subagents.ts` + `pi/cloud-subagent.ts`:

1. **Meta-agent / Coordinator mode**:
   - `CloudTeamBridgeOptions` gains `coordinator?: boolean`, `anyProjectAgent?: boolean`, `getParentModel?: () => string | undefined`, `getAllowedTools?: () => readonly string[] | undefined`, `getAgentName?: () => string`.
   - When `KORTIX_META_AGENT === '1'`, `coordinator = true` and `anyProjectAgent = true`.
   - Fix `400 META_AGENT_RECURSION`:
     - Never default `agent_name` to `'default'` or `'mykortix'` without inline colleague instructions.
     - If `anyProjectAgent` is true and neither `subagent_type` nor inline `agent` is supplied, return a structured validation error guiding the model to pick a project agent or pass `agent: { instructions, ... }`.
     - When `agent: { instructions, description?, model?, tools?, connectors?, secrets? }` is supplied (mutually exclusive with `subagent_type`), validate `instructions` (non-empty, ≤ 4,096 chars), intersect `agent.tools` with parent's `allowedTools`, set `runtime_context['kortix.agent.instructions'] = instructions` (satisfying `isInlineColleagueContext()` in `apps/api/src/projects/lib/inline-colleague.ts:16`), and omit `agent_name` (or pass `'mykortix'` only as coordinator inline colleague matching `pi/cloud-subagent.ts:535-585`).
2. **Access escalation (`409 COLLEAGUE_ACCESS_APPROVAL_REQUIRED`)**:
   - Pass `colleague_access: { connectors, secrets }` on `POST /sessions` when inline `agent` requests connectors/secrets (only permitted when `anyProjectAgent === true`).
   - On HTTP `409` with `code === 'COLLEAGUE_ACCESS_APPROVAL_REQUIRED'`, return a non-error tool result (`ok: true`, `data: { status: 'awaiting_approval', ask_id, connectors, secrets }`) with `<task_awaiting_approval>` text matching `pi/cloud-subagent.ts:517-525`.
3. **Live `parentModel` propagation**:
   - Replace boot-time static `parentModel` snapshot with a live getter (`() => runtime.selectedModel() ?? process.env.KORTIX_MODEL`) so mid-session model switches flow into `runtime_context['kortix.parent_model']`.
4. **Child `harness` inheritance fix**:
   - In `executeCloudAgent`, include `harness: targetHarness` in `POST /sessions` **only** when `params.harness` was explicitly provided by the tool caller. When omitted, omit `harness` from the request body so `apps/api/src/projects/lib/session-create.ts:2227-2306` resolves `agentSpec?.harness ?? parentHarnessSource?.harness`.

### 2.3 MCP Bridge (`harness/shared/mcp-bridge.ts`)
- **Tool filtering (`allowedTools`)**:
  - Derive effective tool allowlist from `compiled.agent[agentName]` (`tools` / `permission` rules) intersected with `KORTIX_SESSION_CONTEXT['kortix.subagent.tools']` (when running as a child session).
  - Filter `KORTIX_TOOLS`, `PLATFORM_TOOLS` (`MY_KORTIX_TOOLS`), `project_tools`, `cloudTeam` tools, and `extraTools` uniformly (always preserving `kortix_question` for root sessions and `kortix_session_search`/`kortix_session_read` when allowed).
- **Hot reload (`reconfigure(patch)`)**:
  - Mutable runtime configuration on `HarnessMcpBridge`: `agentName`, `compiledConfig`, `allowedTools`, `cloudTeam` options, `asks` broker, `workflows` runner.
  - `reconfigure()` updates config, calls `reloadTools()`, and broadcasts JSON-RPC `notifications/tools/list_changed` to all connected MCP SSE/HTTP sessions so external harnesses refresh their tool catalog without killing the bridge.
- **`kortix_question` tool**:
  - Registered when an `ExternalAskBroker` is attached (root sessions).
  - Input schema matches Pi's `question` tool (`questions: Array<{ question, header, options: Array<{ label, description }>, multiple?, custom? }>`).
  - Calls `asks.askQuestions(input, relayFn)` and returns formatted user answers (or rejection notice).
  - Update `ExternalAskBroker.askQuestions` to accept `{ parkable?: boolean }` (default `true`; workflow approvals pass `false`).
- **`kortix_workflow` tool**:
  - Registered when a shared `ExternalWorkflowRunner` is attached and `'workflow'` is permitted by `allowedTools`.
  - Input schema and actions match `pi/extensions/workflow.ts` (`run`, `saved`, `status`, `control` / script execution).

### 2.4 Child Session Cards & `mapper.ts` Normalization
- Add a shared helper in `harness/shared/external-session-log.ts` (e.g. `parseKortixAgentToolResult(rawOutput)` + `recordKortixAgentResult(...)`):
  - Unwraps direct JSON or MCP `{ content: [{ type: 'text', text }] }` wrappers.
  - Detects `kortix_agent` (including prefixed `mcp__kortix__kortix_agent`) results containing `data.session_id` / `data.task_id`.
  - Populates `completeToolResult(..., { details: { sessionId, taskId, status, agentName, harness, card } })` so `toV1` emits `state.metadata.sessionId` for the clickable UI `TaskTool` jump card.
  - Calls `updateAgentActivity({ id: childSessionId, childSessionId, executionKind: 'separate_session', name, status, harness })` so the multi-agent panel tracks cloud child sessions live.
  - Fixes `inferToolKind()` (`external-session-log.ts:1102`) so `mcp__kortix__kortix_agent` classifies as `'task'` (not `'mcp'`) before the generic `mcp__` fallback.
- Wire all 4 mappers (`claude-code/mapper.ts`, `codex/mapper.ts`, `deepseek-harness/mapper.ts`, `hermes/mapper.ts`) to invoke this shared helper on tool result completion.

### 2.5 Mid-Session Agent Switching & `applyEnvironment` Fix
- **`external-service.ts`**:
  - `agents()` reads `KORTIX_COMPILED_AGENT_CONFIG.agent` (filtering `!disable && mode !== 'subagent'`) instead of returning hardcoded `[{ name: 'default' }]`. Falls back to `[{ name: 'default', ... }]` only when no compiled agents exist.
  - `applyEnvironment()` uses `setCompiledAgentConfigEnv()` (`services/config-provider/compiled-agent-config.ts`) so chunked/gzipped configs never break, updates `mcpBridge.reconfigure(...)`, re-projects skills if needed, and avoids destructive subprocess restarts mid-turn (defers restart to idle or applies hot prompt update).
- **Per-turn `input.agent` handling in all 4 external runtimes**:
  - When `POST /kortix/runtime/sessions/:id/prompt` supplies `input.agent` and it differs from `this.activeAgentName`:
    1. Validate against compiled primary agents.
    2. Update `this.activeAgentName`, resolve the new agent's default model (when `input.model` is omitted), recompute `allowedTools`, rebuild the external system prompt, and call `mcpBridge.reconfigure({ agentName, allowedTools, ... })`.
    3. Apply the new prompt immediately (`claude-code`: next `query()` `systemPrompt.append`; `codex`/`hermes`: prepend agent-switch system block or refresh thread instructions; `deepseek-harness`: update `kortix.patch.yml` + prepend system block).
    4. Reflect active agent in `stateDoc().agents`.

### 2.6 `PI Minimal` (`pi-minimal`) Boundary (D4)
- In `apps/kortix-sandbox-agent-server/src/harness/pi/runtime.ts`:
  - Keep `minimal` profile skipping `prefetchProjectBundle()`, `codemode`, `projectPackages`, `skipSystemPackages`, `context-record`, `workflow`, `goal-mode`, `follow-through`, `voice`, `presentation`, `localExtensions`.
  - When `this.profile === 'minimal'` AND (`this.env.KORTIX_META_AGENT === '1'` OR `Array.isArray(this.compiled?.kortix_tools)`):
    - Load filtered `loadTools(root, this.compiled)` (which provides `MY_KORTIX_TOOLS` for `My Kortix`, or the explicitly configured `kortix_tools`), plus `sessionSearchTools()` if not already included.
    - Register lightweight shared cloud delegation tools (`createCloudTeamBridgeTools` adapted as Pi `AgentTool`s, reusing `cloud-team-bridge.ts` directly — zero heavy Pi subagent/in-process extension overhead) when `controlPlane() !== null`.
  - When `this.profile === 'minimal'` and neither `KORTIX_META_AGENT=1` nor `compiled.kortix_tools` is set (standard lightweight coding agent): keep exact existing behavior (only `bash`/`read`/`write`/`edit`/`glob`/`grep`/`question` + `sessionSearchTools`, 0 loaded extensions).

### 2.7 Shared Cloud Workflow Engine (`harness/shared/workflow/`)
- Extract harness-agnostic workflow pieces from `harness/pi/extensions/`:
  - Move or re-export `workflow-script.ts`, `workflow-store.ts`, `bundled-workflows.ts`, and core `WorkflowRuns` / `WorkflowRun` orchestrator into `harness/shared/workflow/` (keeping `pi/extensions/workflow.ts` as a thin Pi `InlineExtension` adapter over the shared engine so zero logic is duplicated).
  - Decouple QuickJS script execution behind a `ScriptSandbox` interface (reusing the existing QuickJS WASI runner from `pi/codemode.ts` helper extracted to `harness/shared/quickjs-script.ts`, which has zero Pi session loop dependency).
  - Construct a `KortixHost` adapter in `harness/shared/external-workflow.ts` backed by `cloud-team-bridge.ts` (`executeCloudAgent` / `executeCloudTaskStop`), `ExternalAskBroker.askQuestions(..., { parkable: false })`, and control-plane workspace API.
  - Expose `kortix_workflow` in `HarnessMcpBridge` and wire `external-service.ts` `workflows()` and `controlWorkflow(runId, body)` to the shared `WorkflowRuns` instance (replacing `[]` / `404` stubs).

### 2.8 Managed Skills Projection & Commands (`harness/shared/external-skills.ts`)
- Scan `managedSkillsDir()` (`/opt/kortix/managed-skills`) and `compiled.skills` directories.
- Filter using existing `withheldManagedSkills(env)` (`services/skills/managed-skills.ts`) and `skillGranted(policy, name)` (`pi/interactions.ts` helper moved or shared).
- Project granted skills (symlinks or clean copy into a deterministic per-harness skill dir under `stateDir/skills/`):
  - `claude-code`: pass projected dir (and `<workspace>/.claude/skills` symlink/setting) so Claude Code discovers skills natively.
  - `codex`: project into `$CODEX_HOME/skills/` (or harness-specific skill dir).
  - `deepseek-harness`: configure projected skill dir in `kortix.patch.yml` / workspace config.
  - `hermes`: project into `$HERMES_HOME/skills/` (or ACP skill search dir).
- Implement `HarnessDefinition.resolveSkillDirectories` on all 4 external harnesses to return the real managed + compiled skill directories (no longer `async () => []`).
- Implement `external-service.ts` `commands()` and `command()` by sharing `commandList()` / `expandCommandTemplate()` / `<skill name="..." location="...">` expansion from `pi/runtime.ts`, including compiled commands, granted skills, and workflow commands.

### 2.9 Turn Guards (`harness/shared/external-turn-guards.ts`)
- Extract pure decision logic from `pi/extensions/follow-through.ts` (`openWait`, `followThroughNote`, `setWakeUp`, `outwardActions`, `isHiddenNote`, `HIDDEN_NOTE_TYPES`) and `pi/extensions/goal-mode.ts` (`ownGoal`, `goalSection`, `goalSettle`, `goalNote`, `personTurn`, `stopRefusal`, `recorded`, `touchedGoals`, `MAX_NUDGES`).
- Wire into `external-service.ts` turn lifecycle (or shared turn wrapper used by all 4 adapters):
  1. **Before turn**: fetch/cache active goal (once per sandbox when `goal_mode` / `goals` flag enabled, refreshed after any `kortix goals` command); append `goalSection(goal)` to per-turn `input.system`.
  2. **During turn (non-person turn guard)**:
     - Inject explicit refusal rule in system prompt for wake/loop/peer turns.
     - On `claude-code` (which supports `PreToolUse` / `canUseTool`), actively block `kortix goals stop` via `stopRefusal()` when `!personTurn`.
  3. **After turn completes (before settling session to idle)**:
     - Convert the completed turn's `ExternalSessionLogAdapter` transcript blocks into the shared neutral `GuardMessage[]` shape.
     - Run `goalSettle()` (when goal active, up to `MAX_NUDGES = 3`, stopping early if a nudged turn used zero tools) and `openWait()` (when `reminders` flag active, up to 1 nudge per run, checking `GET /sessions/:id/reminders` when needed).
     - When a nudge is required, trigger an automatic hidden continuation turn on the runtime and tag the injected prompt/note with `kortix-goal` or `kortix-follow-through` so `ExternalSessionLogAdapter` hides it from user-facing transcript logs (matching `isHiddenNote`).

### 2.10 Composer UI Architecture (`packages/ui/src/session/composer/`)
- **Component responsibility after refactor**:
  - `ComposerToolbar`: keeps `leading` (only rendered when `underbarPlacement === 'inline'`), and right cluster (`rewind`, `toolbarSlot` when inline, `dictation`, `SendStopControl`). Removes `HarnessSelector`, `ModelSelector`, and `ReasoningEffortSelector` completely from `ComposerToolbar`.
  - `ComposerUnderbar`: receives `noModel` (`programAgent`), `harness`, `onHarnessChange`, `harnessOptions`, `onHarnessOptionsChange`, `harnessLocked`, `onStartNewWithHarness`, `disabled`, `modelsLoading`, `onModelChange`, `modelDefaultControls`, `providers`, `modelRequired`, `modelMenuOpen`, `onModelMenuOpenChange`, `reasoningMenuOpen`, `onReasoningMenuOpenChange`, `variants`, `selectedVariant`, `onVariantChange`, `projectId`.
  - Rendering order inside `ComposerUnderbar` left cluster:
    1. Attach (`Paperclip`)
    2. If `!hideAgentPicker`: `chatInput ? <ChatInputControl .../> : <AgentSelector .../>`
    3. If `!noModel && (harness !== undefined || onHarnessChange !== undefined || harnessLocked)`: `<HarnessSelector .../>`
    4. If `!noModel && !chatInput && modelPickerEnabled && (models.length > 0 || modelRequired) && !!onModelChange`: `<ModelSelector .../>`
    5. Else if `!noModel && !chatInput && modelPickerEnabled && variants.length > 0`: `<ReasoningEffortSelector .../>`
    6. `{agentsSlot}`
  - All primary callers (`project-home.tsx`, `session-chat.tsx`, `thread-boot-rows.tsx`, `space-view.tsx`, `space-detail-page.tsx`, `goal-starter.tsx`) pass `underbarPlacement="below"` (or omit it to use default `'below'`).
