# ACCEPTANCE: End-to-End Verification Criteria & Test Matrix

## 1. Hard Gates (Must Pass Before Completion)

### 1.1 Zero Redlines Violated
- [ ] No top-level `docs/` directory or `docs/` path citation (`tests/unit/no-docs-tree.test.ts` passes).
- [ ] Zero `Roys Alpha` matches in `packages/` and `apps/` (`git grep "Roys Alpha" packages/ apps/` returns exit 1 / empty).
- [ ] Zero PII, API keys, tokens, emails, or real prod IDs in diffs, docs, tests, or commit messages (`scripts/check-blocked-terms.sh` / pre-commit passes without `--no-verify`).
- [ ] `packages/sdk/package.json` `version` untouched; zero renamed/deleted SDK exports or types.
- [ ] All `typecheck` runs executed **serially** (zero concurrent `tsgo` invocations).

### 1.2 `@kortix/sdk` Release Gate (Mandatory Output Pasted)
- [ ] `pnpm --filter @kortix/sdk typecheck` → exit 0
- [ ] `pnpm --filter @kortix/sdk test` → 0 fail (full suite including `public-surface.test.ts`, `public-type-surface.test.ts`, `index.isomorphic.test.ts`, `harness-registry.test.ts`)
- [ ] `pnpm --filter @kortix/sdk run smoke:install` → exit 0
- [ ] Explicit verdict recorded: `Shippable to production: YES`

### 1.3 Serial T0 Typecheck Gate (All Touched Packages)
1. `pnpm --filter @kortix/api-contract typecheck`
2. `pnpm --filter @kortix/sdk typecheck`
3. `pnpm --filter @kortix/ui typecheck`
4. `pnpm --filter @kortix/sandbox-agent-server typecheck`
5. `pnpm --filter @kortix/web typecheck` (if `apps/web` files edited)

---

## 2. Targeted Automated Test Matrix

| Area | Command | What It Proves |
|---|---|---|
| Harness Registry Contract | `pnpm --filter @kortix/api-contract test src/__tests__/harness-registry.test.ts` | `pi` → `'PI'`, `pi-minimal` → `'PI Minimal'`, schemas intact |
| SDK Surface & Isomorphic Tripwire | `pnpm --filter @kortix/sdk test` | Registry parity with api-contract, unchanged export/type snapshots, framework-free core |
| Composer Layout & Harness Selector | `pnpm --filter @kortix/ui test src/session/composer/composer-toolbar.test.tsx src/session/composer/composer-underbar.test.tsx src/session/composer/harness-selector.test.tsx` | Inside bottom-left empty in `below` mode; underbar renders `Attach → Agent → Harness → Model`; `chat_input` ON suppresses duplicate Model/Effort; `TokenProgress` always visible on mobile; locked/unlocked labels show `PI` & `PI Minimal` |
| Web Composer Callers | `pnpm --filter @kortix/web test src/features/workspace/project-layout/project-home-send.test.tsx src/features/session/composer/composer-agent-menu.test.tsx` | Project Home & session composer use `below` placement cleanly |
| Unified External Prompt & `input.system` | `pnpm --filter @kortix/sandbox-agent-server test src/__tests__/external-prompt.test.ts` | `compiled.agent[name].prompt` (`MY_KORTIX_PROMPT`), `kortix.agent.instructions`, project instructions, behavioral sections injected into all 4 external harnesses; `codex` `turn/start` & `hermes` `session/prompt` preserve `input.system` |
| `My Kortix` Delegation & MCP Bridge | `pnpm --filter @kortix/sandbox-agent-server test src/__tests__/cloud-team-bridge-parity.test.ts src/__tests__/mcp-bridge-parity.test.ts` | Zero `400 META_AGENT_RECURSION`; inline `agent` spec; `409 COLLEAGUE_ACCESS_APPROVAL_REQUIRED` approval card; live `parentModel`; child harness omitted when unspecified; `allowedTools` filtering; `reconfigure()` hot reload; `kortix_question` MCP round-trip |
| Child Session Cards (4 Mappers) | `pnpm --filter @kortix/sandbox-agent-server test src/__tests__/external-mappers-child-session.test.ts` | `claude-code`, `codex`, `deepseek-harness`, `hermes` extract `kortix_agent` `session_id` into `details.sessionId` and `multi_agent` `child_session_id`; `mcp__kortix__kortix_agent` classified as `'task'` |
| Mid-Session Agent Switch & Env Reload | `pnpm --filter @kortix/sandbox-agent-server test src/__tests__/external-agent-switch.test.ts` | `agents()` reads compiled agents; `input.agent` switches prompt, default model, `allowedTools`, and `stateDoc().agents`; `applyEnvironment()` handles gzipped >128 KiB config via `setCompiledAgentConfigEnv` |
| `PI Minimal` Parity | `pnpm --filter @kortix/sandbox-agent-server test src/__tests__/pi-minimal.test.ts src/__tests__/session-search-tools.test.ts` | Standard `pi-minimal` keeps 0 heavy extensions; `My Kortix` `pi-minimal` mounts `MY_KORTIX_TOOLS` + lightweight cloud delegation tools |
| Shared Cloud Workflow | `pnpm --filter @kortix/sandbox-agent-server test src/__tests__/external-workflow.test.ts` | `kortix_workflow` MCP creates & drives runs; `/kortix/runtime/workflows` lists live runs and `/workflows/:runId/control` pauses/resumes/cancels without `404` |
| Managed Skills & Commands | `pnpm --filter @kortix/sandbox-agent-server test src/__tests__/external-skills-commands.test.ts` | `withheldManagedSkills` + `skillGranted` applied; all 4 `resolveSkillDirectories` return real directories; `commands()` & `command()` expand compiled commands, skills, and workflows |
| Turn Guards (`goal-mode` & `follow-through`) | `pnpm --filter @kortix/sandbox-agent-server test src/__tests__/external-turn-guards.test.ts` | `## Goal mode` injected; follow-through nudges max 1×; goal-mode nudges max 3× (stops early on 0 tools); non-person `kortix goals stop` refused; hidden notes filtered from session log |
| No Docs Tree Guard | `bun test tests/unit/no-docs-tree.test.ts` | Zero top-level `docs/` files or citations |

---

## 3. Real Surface Verification (Local Live Stack)

After merging/building in local environment (respecting `KORTIX_SANDBOX_DEFAULT_MEMORY_GB=4` and ext4 4-core `next build --turbopack` on `/home/williamshi666/suna-dev-live/apps/web` if rebuilding live prod stack):

1. **Web UI Visual & Functional Check (Desktop + Mobile via `agent-browser`)**:
   - Open Project Home and Session Thread: confirm composer card inside bottom-left is completely empty.
   - Confirm external bottom-left order: `[Attach]` `[AgentSelector]` `[HarnessSelector]` `[ModelSelector]`.
   - Click `HarnessSelector`: confirm popover opens upward above trigger showing `PI`, `PI Minimal`, `Claude Code`, `Codex`, `DeepSeek Harness`, `Hermes` (zero `Roys Alpha`).
   - Verify mobile viewport (`375×812`): confirm controls stay accessible and `TokenProgress` context ring remains visible.
2. **External Harness Runtime E2E**:
   - Start a `My Kortix` session on an external harness (`codex` or `claude-code`):
     - Confirm identity matches `My Kortix` and per-turn workspace context is seen;
     - Confirm `kortix_agent` delegation succeeds without `400 META_AGENT_RECURSION` and renders clickable child session card;
     - Confirm `GET /kortix/runtime/commands` returns granted skills/commands and `GET /kortix/runtime/workflows` responds cleanly (`200`).
   - Start a `PI Minimal` + `My Kortix` session and confirm platform tools are available without heavy Pi extensions.
