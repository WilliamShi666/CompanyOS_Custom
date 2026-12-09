# Chinese Mode (中文模式) — Work Plan & Index

- **Canonical Branch**: `chinese-mode` (branched from `dev` @ `8548590257`)
- **Worktree**: `/mnt/d/suna-chinese-mode` (Slot 3, shared DB, `--no-start --no-web`)
- **Objective**: Deliver a complete, idiomatic, explicit-language Simplified Chinese (`zh`) experience across Kortix (`CompanyOS_Custom`), covering Phase 1 (Core Signed-in Web + `@kortix/ui` + CN IM + Session Title + Audit Gate), Phase 2 (Desktop Electron + Backend Emails/Notifications/Default Workspace + Chrome Extension + Voice + Preview HTML), and Phase 3 (`apps/mobile` + Public Landing/Home Chrome, excluding Enterprise/Pricing/Legal/Contact & Audit Logs).
- **Architecture Doc**: Omitted by design (this initiative reuses existing `next-intl`, `@kortix/ui` `use-intl` / `UiStrings`, `i18next`, and Supabase `user_metadata.locale` infrastructure).
- **Verification Mode**: Zero-server TDD + static/catalog/unit gates (no dev-server or browser automation launched locally so concurrent browser tests on primary checkout remain undisturbed).

## Document Index

| Document | Purpose |
|---|---|
| [glossary.md](./glossary.md) | Locked Chinese terminology table (`技能 (Skill)`, `智能体`, `沙箱`, `积分`, `产物`, `云盘`, `机器人`, `渠道`) & Do-Not-Translate boundary |
| [PRD.md](./PRD.md) | Master Product Requirements Document (user journeys, scope matrix, out-of-scope rules, acceptance principles) |
| [SPEC.md](./SPEC.md) | Master Technical Specification (explicit-language scheme, deployment default env, catalog/hook invariants, DAG execution plan) |
| [specs/phase-1-spec.md](./specs/phase-1-spec.md) | Phase 1 Spec: Core Signed-in Web, `@kortix/ui`, Switchers, `zh.json` Gaps & Glossary, CN IM, Session Titles, `zh` Audit Gate |
| [specs/phase-2-spec.md](./specs/phase-2-spec.md) | Phase 2 Spec: Desktop Electron, API Emails/Push/Default Workspace, Chrome Extension, Voice Disclosure, Preview HTML |
| [specs/phase-3-spec.md](./specs/phase-3-spec.md) | Phase 3 Spec: Mobile (`apps/mobile`) full i18n + Language Picker Enablement, Core Public Landing/Home Chrome |
| [acceptance/phase-1-acceptance.md](./acceptance/phase-1-acceptance.md) | Phase 1 Zero-Server TDD & Neon Acceptance Checklist |
| [acceptance/phase-2-acceptance.md](./acceptance/phase-2-acceptance.md) | Phase 2 Zero-Server TDD & Neon Acceptance Checklist |
| [acceptance/phase-3-acceptance.md](./acceptance/phase-3-acceptance.md) | Phase 3 Zero-Server TDD & Neon Acceptance Checklist |

## Swarm DAG & Model Routing

- **Coordinator / Planning / Docs / Acceptance**: Neon (`Gemini 4 Neon (High)`)
- **Code Implementation / Translation / Tests**: Hydrogen (`Gemini 4 Hydrogen (High)`)
- **Stage Gate DAG**:
  1. `Phase 1 Workers (Hydrogen, parallel file slices)` → `Phase 1 Catalog & Integration (Hydrogen)` → `Phase 1 Acceptance (Neon)`
  2. `Phase 2 Workers (Hydrogen, parallel by app/package)` → `Phase 2 Acceptance (Neon)`
  3. `Phase 3 Workers (Hydrogen, parallel mobile + web landing)` → `Phase 3 Acceptance (Neon)`

## Execution Status

| Phase | Status | Delivery & Fix SHAs | Acceptance Verdict |
|---|---|---|---|
| Phase 1 | Accepted (PASS) | `06c5a5f71a`, `7faec6cdd7` (sign-off `8bcdd1e67b`) | PASS (`7faec6cdd7`) |
| Phase 2 | Accepted (PASS) | `f7cb524a31` (sign-off `3540d4b45a`) | PASS (`f7cb524a31`) |
| Phase 3 | Accepted (PASS) | `3836065bf0`, `d40f5fdbdd` | PASS (`d40f5fdbdd`) |
