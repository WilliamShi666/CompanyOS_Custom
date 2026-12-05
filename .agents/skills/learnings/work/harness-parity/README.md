---
title: External Harness Parity, Composer Underbar Layout, and PI Naming
status: in-progress (branch `harness-parity`, base `09b39d6ac0`)
owner: CompanyOS Engineering
updated: 2026-12-06
---

# Harness Parity, Composer Layout, and PI Naming

## Problem

1. External harnesses (`claude-code`, `codex`, `deepseek-harness`, `hermes`) and `pi-minimal` lack platform parity with full `pi` when running `My Kortix` or custom `kortix.yaml` agents:
   - `external-boot.ts` discards `compiled.agent[name].prompt` (including `MY_KORTIX_PROMPT`), skills, commands, `KORTIX_META_AGENT`, and Kortix behavioral sections.
   - `codex/runtime.ts` (`turn/start`) and `hermes/runtime.ts` (`session/prompt`) drop per-turn `input.system`.
   - `cloud-team-bridge.ts` sends `agent_name: 'mykortix'` without inline colleague instructions (`400 META_AGENT_RECURSION`), hardcodes `harness` to the parent harness, misses `409 COLLEAGUE_ACCESS_APPROVAL_REQUIRED`, inline `agent` spec, live `parentModel`, `allowedTools` enforcement, and `reconfigure()` hot reload.
   - External harnesses lack `kortix_question`, shared cloud `kortix_workflow` + `/kortix/runtime/workflows`, managed skills projection (`resolveSkillDirectories`, `commands()`), mid-session agent switching, `kortix_agent` child-session cards in `mapper.ts`, and `goal-mode` / `follow-through` guards.
2. In the composer UI, `AgentSelector` sits outside bottom-left (`ComposerUnderbar`) while `HarnessSelector` and `ModelSelector` sit inside bottom-left (`ComposerToolbar`), splitting related controls and leaving controls inside the composer card.
3. Canonical display names still read `Roys Alpha` (`pi`) and `Pi` (`pi-minimal`) instead of `PI` and `PI Minimal`.

## Documents

| Document | Purpose |
|---|---|
| [SPEC.md](SPEC.md) | Master specification: goals, scope, non-goals, locked decisions (D1–D5), compatibility and migration rules |
| [PRD.md](PRD.md) | Product requirements: user journeys, ASCII wireframes, interaction rules, desktop/mobile/locked states |
| [ARCHITECTURE.md](ARCHITECTURE.md) | System architecture: shared prompt, cloud-team-bridge, MCP bridge, shared workflow engine, managed skills projection, turn guards, and composer UI data flow |
| [phase-1-spec.md](phase-1-spec.md) | Phase 1 executable spec: PI naming + SDK gates, Composer underbar layout, unified external prompt + `codex`/`hermes` `input.system` |
| [phase-2-spec.md](phase-2-spec.md) | Phase 2 executable spec: `My Kortix` delegation loop, 4 `mapper.ts` cards, `allowedTools`/`reconfigure()`, `kortix_question`, mid-session agent switch, `PI Minimal` boundary |
| [phase-3-spec.md](phase-3-spec.md) | Phase 3 executable spec: shared cloud `workflow` engine, managed skills projection & `commands()`, `goal-mode` & `follow-through` guards |
| [ACCEPTANCE.md](ACCEPTANCE.md) | End-to-end acceptance criteria, serial T0 typecheck gates, targeted test matrix, `@kortix/sdk` release gates, and local live verification |
