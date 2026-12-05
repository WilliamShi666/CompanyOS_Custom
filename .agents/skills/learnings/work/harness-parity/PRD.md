# PRD: External Harness Parity, Composer Layout & PI Naming

## 1. User Journeys

### Journey 1 — Selecting Harness, Agent, and Model in the Composer
- **Actor**: Any workspace user on Project Home, Session Thread, Space, Goal Starter, or Mobile.
- **Flow**:
  1. User sees a clean composer card whose inside bottom-left is completely empty; only `[Restore]` (when rewound), `[Mic]`, and `[Send/Stop]` sit inside bottom-right.
  2. Directly below the card on the left (`ComposerUnderbar`), user sees `[Attach]` → `[AgentSelector]` → `[HarnessSelector]` → `[ModelSelector (+ effort)]` (plus `[agentsSlot]` if present).
  3. Clicking `[HarnessSelector]` opens a popover anchored directly above the trigger (`side="top" align="start" sideOffset={8}`), displaying all 6 harnesses in canonical order: `PI`, `PI Minimal`, `Claude Code`, `Codex`, `DeepSeek Harness`, `Hermes`, plus collapsible `Harness options`.
  4. Switching harness filters `ModelSelector` to compatible models (`?harness=<id>`).
  5. After a session starts, `[HarnessSelector]` transitions to a locked pill `[Icon] <DisplayName> 🔒`. Clicking it opens the quick-launch popover (`Start new session with ...`) at the same anchor.

### Journey 2 — Running `My Kortix` on Any External Harness (`Claude Code`, `Codex`, `DeepSeek Harness`, `Hermes`)
- **Actor**: User selecting `My Kortix` + any external harness (e.g. `Codex` or `Claude Code`).
- **Expected Experience**:
  1. The agent speaks and acts with `My Kortix`'s exact identity (`MY_KORTIX_PROMPT`), workspace context (`## Where you are`, memories, board, thread files on every turn), and granted managed skills.
  2. Asking `My Kortix` to delegate to a project agent or an ad-hoc inline colleague spawns a child session without `400 META_AGENT_RECURSION`, respects the target agent's configured `harness` (unless overridden), propagates live model changes, triggers `409 COLLEAGUE_ACCESS_APPROVAL_REQUIRED` approval cards when connectors/secrets need approval, and renders a clickable child-session card (`child_session_id`) in the transcript and multi-agent panel.
  3. If the agent needs user input, `kortix_question` opens the native interactive question card (matching `PI`).
  4. If the agent launches a structured multi-step workflow (`kortix_workflow`), live workflow runs appear in `/kortix/runtime/workflows` and respond to user pause/resume/cancel controls.
  5. Mid-session, switching the agent in `AgentSelector` updates the active agent's prompt, model default, tool allowlist, and permissions on the next turn without restarting the sandbox.
  6. Slash commands (`/command`, `/skill`) appear in the `/` palette and expand identically to `PI`.
  7. In Goal Mode or Loops-enabled sessions, the runtime injects `## Goal mode` and automatically nudges the agent if it tries to end a turn with an unscheduled promise/outward wait or without recording goal progress.

### Journey 3 — Using `PI Minimal` with `My Kortix` vs Coding Agents
- **Actor**: User choosing `PI Minimal`.
- **Expected Experience**:
  - With a standard coding agent (no `KORTIX_META_AGENT`, no `kortix_tools`): zero heavy Pi extensions load; fast native loop (`bash`, `read`, `write`, `edit`, `glob`, `grep`, `question`, `kortix_session_search`, `kortix_session_read`).
  - With `My Kortix` (or explicit `kortix_tools`): lightweight platform tools (`MY_KORTIX_TOOLS`) and shared cloud delegation tools (`kortix_agent`, `kortix_task_*`, `kortix_send_message`, `kortix_list_agents`) are mounted while still skipping `codemode`, `context-record`, `pi_packages`, and heavy Pi extensions.

---

## 2. UI Wireframes & State Specification

### 2.1 Standard Layout (`chat_input` OFF — All Primary Surfaces)

```text
+------------------------------------------------------------------------------+
|  [Attachment tiles / pasted chips (when present)]                            |
|                                                                              |
|  Ask My Kortix anything...                                                   |
|                                                                              |
|  (EMPTY: inside bottom-left has NO controls)          [Restore] [Mic] [Send] |
+------------------------------------------------------------------------------+
  [Clip] [Agent: My Kortix v] [Harness: PI v] [Model: GPT-5.4 Med v]   [O] [Gear]
```

### 2.2 Locked Existing Session State

```text
  [Clip] [Agent: My Kortix v] [Harness: Codex (lock)] [Model: GPT-5.4 Med v]   [O] [Gear]
```

### 2.3 `chat_input` Feature Flag ON State

```text
+------------------------------------------------------------------------------+
|  Ask My Kortix anything...                                                   |
|                                                                              |
|  (EMPTY: inside bottom-left has NO controls)                    [Mic] [Send] |
+------------------------------------------------------------------------------+
  [Clip] [My Kortix · GPT-5.4 · Med v] [Harness: PI v]                     [O]
```

### 2.4 `HarnessSelector` Popover (Unlocked vs Locked)

- **Anchor**: `side="top" align="start" sideOffset={8}` directly above the `HarnessSelector` trigger. Radix collision flipping handles near-top placements automatically.
- **Unlocked Popover (`w-[min(22rem,calc(100vw-1.5rem))]`)**:
  1. `PI` — `Full-stack cloud agent with tools`
  2. `PI Minimal` — `Lightweight coding loop`
  3. `Claude Code` — `Anthropic agentic coding CLI`
  4. `Codex` — `OpenAI reasoning and sandbox CLI`
  5. `DeepSeek Harness` — `DeepSeek chat and reasoner loop`
  6. `Hermes` — `Open-weight generalist runtime`
  - Footer toggle: `Harness options` (`Default` / `N set`), expanding `Subagent isolation` + harness-specific options.
- **Locked Popover (`w-64`)**:
  - Header: `Start a new session to switch harness`
  - List: `Start new session with` + all 6 harnesses (`PI`, `PI Minimal`, `Claude Code`, `Codex`, `DeepSeek Harness`, `Hermes`) with `ArrowSquareOutIcon`.

### 2.5 Surface Matrix

| Surface | File | Placement | Notes |
|---|---|---|---|
| Project Home (desktop & mobile) | `packages/ui/src/workspace/layout/project-home.tsx` | `below` | Previously `inline` on desktop; now unified to `below` |
| Session Thread (desktop & mobile) | `packages/ui/src/session/thread/session-chat.tsx` | `below` | Previously `inline` when `transcriptRows && !isPhone`; now `below` |
| Thread Boot Rows | `packages/ui/src/session/thread/thread-boot-rows.tsx` | `below` | Unified to `below` |
| Space View | `packages/ui/src/workspace/spaces/space-view.tsx` | `below` | Unified to `below` |
| Space Detail Page | `packages/ui/src/workspace/session-spaces/space-detail-page.tsx` | `below` | Unified to `below` |
| Goal Starter | `apps/web/src/features/workspace/goals/goal-starter.tsx` | `below` | Unified to `below` |
| Ask Agent Sheet | `apps/web/src/features/artifacts/ask-agent-sheet.tsx` | `below` | Already `below` |
| Instant Session Shell | `packages/ui/src/workspace/instant-session-shell.tsx` | `below` | Default `below` |
| Subagent Dialog Quick Reply | `packages/ui/src/session/agents/subagent-dialog-content.tsx` | `inline` (`collapsed`) | Single-row reply with `hideAgentPicker`, no harness/model props |

### 2.6 Responsive & Accessibility Requirements
- Left cluster in `ComposerUnderbar` uses `min-w-0 flex-1 flex-wrap items-center gap-1` (or tight `truncate` caps `max-w-[7rem]` on Agent/Model and `max-w-28` on Harness) so narrow mobile viewports (`320px`–`375px`) never clip or hide `TokenProgress`.
- No `hidden`/`sm:flex` display class between `ComposerUnderbar` root and `TokenProgress` (enforced by `composer-underbar.test.tsx`).
- Touch targets inherit `.kortix-composer-underbar button` 40×40 coarse-pointer sizing (`packages/ui/src/styles/components.css`).
- Program agents (`run` in `kortix.yaml`, `programAgent === true`) hide `HarnessSelector`, `ModelSelector`, and `ReasoningEffortSelector`.
- Slash palette actions ("Switch agent", "Switch model", "Set reasoning effort") continue to open their respective popovers via controlled open props routed to `ComposerUnderbar`.

---

## 3. Canonical Harness Display Names

| `HarnessId` | Old Display Name | New Display Name | Sidebar Badge (`HARNESS_BADGE_LABELS`) |
|---|---|---|---|
| `pi` | `Roys Alpha` | **`PI`** | **`PI`** |
| `pi-minimal` | `Pi` | **`PI Minimal`** | **`PI Minimal`** |
| `claude-code` | `Claude Code` | `Claude Code` | `Claude Code` |
| `codex` | `Codex` | `Codex` | `Codex` |
| `deepseek-harness` | `DeepSeek Harness` | `DeepSeek Harness` | `DeepSeek` |
| `hermes` | `Hermes` | `Hermes` | `Hermes` |
