# Phase 2 Spec: `My Kortix` Delegation Loop, `kortix_question`, Mappers, Agent Switch & `PI Minimal`

## Goal
Complete interactive `My Kortix` and multi-agent parity across all external harnesses and `PI Minimal`:
1. Fix `cloud-team-bridge.ts` (`400 META_AGENT_RECURSION`, `coordinator: true`, `anyProjectAgent`, inline `agent` spec, `409 COLLEAGUE_ACCESS_APPROVAL_REQUIRED`, live `parentModel`, child `harness` respect).
2. Add `allowedTools` filtering, `reconfigure()` hot reload (with MCP `notifications/tools/list_changed`), and `kortix_question` MCP tool to `HarnessMcpBridge` + `{ parkable?: boolean }` on `ExternalAskBroker`.
3. Parse `kortix_agent` results across all 4 external `mapper.ts` files (`claude-code`, `codex`, `deepseek-harness`, `hermes`) to populate clickable child-session jump cards (`details.sessionId`) and `multi_agent` `child_session_id` nodes, and classify `mcp__kortix__kortix_agent` as `'task'`.
4. Enable mid-session agent switching (`AgentSelector` → `input.agent`) and safe `applyEnvironment()` (`setCompiledAgentConfigEnv`) across `external-service.ts` and all 4 external runtimes.
5. Align `PI Minimal` (`pi-minimal`) with Decision D4 (mount lightweight `MY_KORTIX_TOOLS` + shared cloud delegation tools when `KORTIX_META_AGENT=1` or `compiled.kortix_tools` is configured; preserve zero-extension lightweight coding loop otherwise).

---

## Parallel Worker File Ownership (Zero Overlap)

| Worker (Hydrogen `flash`) | Exclusive File Ownership | Deliverables |
|---|---|---|
| **W2A: `cloud-team-bridge.ts`, `mcp-bridge.ts`, `external-asks.ts`, `external-boot.ts`** | `apps/kortix-sandbox-agent-server/src/harness/shared/cloud-team-bridge.ts`, `apps/kortix-sandbox-agent-server/src/harness/shared/mcp-bridge.ts`, `apps/kortix-sandbox-agent-server/src/harness/shared/external-asks.ts`, `apps/kortix-sandbox-agent-server/src/harness/shared/external-boot.ts`, `apps/kortix-sandbox-agent-server/src/__tests__/cloud-team-bridge-parity.test.ts` (new), `apps/kortix-sandbox-agent-server/src/__tests__/mcp-bridge-parity.test.ts` (new) | Fix `META_AGENT_RECURSION`, inline `agent` spec, `409` approval, live `parentModel`, child harness omission; add `allowedTools` + `reconfigure()` + `kortix_question` MCP tool; wire `external-boot.ts` with live getters, `coordinator`/`anyProjectAgent`, `asks` broker, and agent-resolved `allowedTools`. |
| **W2B: Mappers & `external-session-log.ts`** | `apps/kortix-sandbox-agent-server/src/harness/shared/external-session-log.ts`, `apps/kortix-sandbox-agent-server/src/harness/claude-code/mapper.ts`, `apps/kortix-sandbox-agent-server/src/harness/codex/mapper.ts`, `apps/kortix-sandbox-agent-server/src/harness/deepseek-harness/mapper.ts`, `apps/kortix-sandbox-agent-server/src/harness/hermes/mapper.ts`, `apps/kortix-sandbox-agent-server/src/__tests__/external-mappers-child-session.test.ts` (new) | Add `parseKortixAgentToolResult()` + `applyKortixAgentToolResult()` helper in `external-session-log.ts`, fix `inferToolKind()` for `mcp__kortix__kortix_agent` → `'task'`, and wire all 4 mappers to emit `details: { sessionId, ... }` + `updateAgentActivity({ childSessionId, executionKind: 'separate_session' })`. |
| **W2C: Mid-Session Agent Switch (`external-service.ts` + 4 Runtimes)** | `apps/kortix-sandbox-agent-server/src/harness/shared/external-service.ts`, `apps/kortix-sandbox-agent-server/src/harness/claude-code/runtime.ts`, `apps/kortix-sandbox-agent-server/src/harness/codex/runtime.ts`, `apps/kortix-sandbox-agent-server/src/harness/deepseek-harness/runtime.ts`, `apps/kortix-sandbox-agent-server/src/harness/hermes/runtime.ts`, `apps/kortix-sandbox-agent-server/src/__tests__/external-agent-switch.test.ts` (new) | Populate `agents()` from `KORTIX_COMPILED_AGENT_CONFIG.agent`, fix `applyEnvironment()` to use `setCompiledAgentConfigEnv()` + `mcpBridge.reconfigure()` without mid-turn subprocess kills, and implement per-turn `input.agent` switching (prompt + default model + tool allowlist + `stateDoc().agents`) in all 4 external runtimes. |
| **W2D: `PI Minimal` + `My Kortix` Parity** | `apps/kortix-sandbox-agent-server/src/harness/pi/runtime.ts`, `apps/kortix-sandbox-agent-server/src/__tests__/pi-minimal.test.ts` | Implement Decision D4 in `PiRuntime`: when `profile === 'minimal'` and (`KORTIX_META_AGENT === '1'` or `compiled?.kortix_tools`), load filtered `loadTools()` + lightweight `createCloudTeamBridgeTools` Pi tool wrappers while keeping heavy Pi extensions disabled. Add unit tests for both standard coding `pi-minimal` and `My Kortix` `pi-minimal`. |

> Note: `W2A` exposes `mcpBridge.reconfigure()` and `ExternalRuntimeHandle` additions; define the exact interface contract before launching `W2C` or run `W2A` + `W2B` + `W2D` in wave 1 and `W2C` in wave 2 if `external-service.ts` depends on `mcpBridge.reconfigure()`'s signature.

---

## Detailed Contracts

### 2.1 `cloud-team-bridge.ts` Parity Contract
- `CloudTeamBridgeOptions`:
  - `coordinator?: boolean`
  - `anyProjectAgent?: boolean`
  - `getAgentName?: () => string`
  - `getParentModel?: () => string | undefined`
  - `getAllowedTools?: () => readonly string[] | undefined`
- `kortix_agent` tool schema adds:
  ```ts
  agent?: {
    instructions: string;       // required, non-empty, <= 4096 chars
    description?: string;
    model?: string;
    tools?: string[];           // intersected with parent allowedTools
    connectors?: string[];      // allowed only when anyProjectAgent === true
    secrets?: string[];         // allowed only when anyProjectAgent === true
  }
  ```
- Mutual exclusion: supplying both `subagent_type` and `agent` returns a clear validation error.
- `anyProjectAgent === true` (i.e. `KORTIX_META_AGENT=1`) with neither `subagent_type` nor `agent` returns an explicit guidance error before calling `POST /sessions` (never sends `agent_name: 'mykortix'` bare).
- Inline `agent`:
  - Sets `runtime_context['kortix.agent.instructions'] = agent.instructions`.
  - Sets `colleague_access: { connectors, secrets }` when requested.
  - Passes `agent_name: 'mykortix'` (only when coordinator inline colleague) or omits `'default'` sentinel.
- `409 COLLEAGUE_ACCESS_APPROVAL_REQUIRED`:
  - Recognized by `res.status === 409 && body?.code === 'COLLEAGUE_ACCESS_APPROVAL_REQUIRED'`.
  - Returns `{ ok: true, tool: 'kortix_agent', action: 'spawn', data: { status: 'awaiting_approval', ask_id: body.ask_id, connectors: body.connectors, secrets: body.secrets }, card: ... }` with `<task_awaiting_approval ask_id="...">...</task_awaiting_approval>` text.
- Child `harness`:
  - Include `harness: params.harness` ONLY if caller explicitly passed `params.harness`. Omit otherwise so `session-create.ts` respects `agentSpec?.harness ?? parentHarness`.
- Live `parentModel`:
  - Read `opts.getParentModel?.() ?? ctx.parentModel` on every call.

### 2.2 `mcp-bridge.ts` & `kortix_question`
- `HarnessMcpBridge.reconfigure(patch: Partial<HarnessMcpBridgeReconfigurePatch>): Promise<void>`:
  - Updates mutable fields (`agentName`, `compiledConfig`, `allowedTools`, `cloudTeam`, `asks`, `workflows`).
  - Rebuilds tool registry via `reloadTools()`.
  - Sends `notifications/tools/list_changed` to every open SSE/streamable MCP client session.
- `allowedTools`:
  - Computed from `compiled.agent[agentName]` (`tools` map + `permission` denies) intersected with `KORTIX_SESSION_CONTEXT['kortix.subagent.tools']`.
  - Enforced across hosted `KORTIX_TOOLS`, `PLATFORM_TOOLS` (`MY_KORTIX_TOOLS`), `project_tools`, cloud team tools, and `extraTools`.
- `kortix_question`:
  - Registered when `options.asks` is present (and not denied).
  - Delegates to `asks.askQuestions(input, relayQuestionFn)` and formats answers identically to Pi's `question` tool.
- `ExternalAskBroker.askQuestions(input, relayFn?, opts?: { parkable?: boolean })`:
  - Default `parkable = true`; allows `parkable: false` for workflow approvals in Phase 3.

### 2.3 Shared Mapper Helper (`external-session-log.ts`)
- `parseKortixAgentToolResult(toolName: string, rawText: string)`:
  - Matches `kortix_agent` or `mcp__<server>__kortix_agent` (case-insensitive).
  - Unwraps JSON (including nested MCP `content[0].text` JSON).
  - Extracts `{ sessionId, taskId, status, agentName, harness, card, awaitingApproval }`.
- When `sessionId` is present:
  - Attaches `details: { sessionId, taskId, status, agentName, harness, card }` to `completeToolResult`.
  - Calls `sessionLog.updateAgentActivity({ id: sessionId, name: agentName || 'subagent', status: mappedStatus, childSessionId: sessionId, executionKind: 'separate_session', harness })`.

---

## Verification Gate (Serial Typecheck + Targeted Tests + `@verifier`)

1. `pnpm --filter @kortix/sandbox-agent-server typecheck`
2. `pnpm --filter @kortix/sandbox-agent-server test src/__tests__/cloud-team-bridge-parity.test.ts src/__tests__/mcp-bridge-parity.test.ts src/__tests__/external-mappers-child-session.test.ts src/__tests__/external-agent-switch.test.ts src/__tests__/pi-minimal.test.ts`
3. Re-run existing external adapter tests (`claude-code`, `codex`, `deepseek-harness`, `hermes`, `mcp-bridge`, `cloud-team-bridge` test files).
4. Independent read-only `@verifier` (Neon `inherit`) reviews full Phase 2 diff → 0 blockers → commit Phase 2.
