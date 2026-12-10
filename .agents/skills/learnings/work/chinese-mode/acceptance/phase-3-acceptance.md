# Phase 3 Acceptance Checklist (Zero-Server TDD & Neon Audit)

**Verifier Model**: Neon (`Gemini 4 Neon (High)`) — independent review on worktree `/mnt/d/suna-chinese-mode` (branch `chinese-mode`).
**Hard Safety Rule**: Do NOT start dev servers, Expo metro, or browser automation; do NOT kill any process on the host.

## 1. Layer 1 — Static & Catalog Contracts

- [x] `node apps/web/scripts/i18n-catalogs.mjs check --base=8548590257` → exit `0` (all 9 web catalogs `ok`)
- [x] `node --test apps/web/scripts/zh-plurals.test.mjs` → exit `0` (`4 pass, 0 fail`)
- [x] `cd apps/web && node scripts/audit-i18n.mjs` → `zh: 27801 leaf keys, 0 missing, 0 extra, 0 invalid`, `hardcoded UI text audit: findings: 0` (including newly non-exempted Home/Navbar/Footer/ProductMenu), `unresolved: 0`, `non-linguistic: 0 mismatches`
- [x] `node apps/web/scripts/audit-zh-quality.mjs` → exit `0` (`27801/27801 leaf keys, 0 issues`)
- [x] `node scripts/audit-explicit-language.mjs` → exit `0` (`Explicit-language audit passed: no implicit language inference found.`)
- [x] `node packages/ui/scripts/gen-i18n-catalog.mjs --check` → exit `0` (`no drift`)
- [x] `apps/mobile/lib/utils/locale-config.ts` has `LANGUAGE_PICKER_ENABLED = true`
- [x] `bun test --timeout 120000 tests/unit/no-docs-tree.test.ts` → exit `0` (`3 pass, 0 fail`)

## 2. Layer 2 — Targeted TDD Unit & Component Tests

- [x] All 13 existing `apps/mobile/locales/*-keys.test.ts` + `zh-completeness.test.ts` + `mobile-zh-render.test.ts` + `lib/utils/locale-config.test.ts` + `components/notifications/inbox-page.test.tsx` + `lib/notifications/inbox.test.ts` (`bun test --isolate`) → pass (`141 pass, 0 fail, 4377 expect()` across 18 files)
- [x] `apps/mobile/locales/zh-completeness.test.ts` → pass (`12/12`: 0 missing keys, 0 untranslated EN product keys, `LANGUAGE_PICKER_ENABLED === true`, zero Traditional Chinese, glossary compliance)
- [x] `node scripts/audit-translations.mjs` → `mobile translations`: `2619 keys, 0 missing, 0 extra, 0 empty, 0 placeholder mismatches` across all 8 locales (`en`, `de`, `it`, `zh`, `ja`, `pt`, `fr`, `es`)
- [x] `pnpm --filter ./apps/web test src/components/home/public-nav-zh.test.tsx "src/app/[locale]/(public)/home-zh.test.tsx" src/i18n/marketing-release.test.ts src/i18n/workspace-vocabulary.test.ts src/components/home/navbar.test.tsx` → pass (`35 pass, 0 fail, 233 expect()` across 5 files)

## 3. Layer 3 — Serial T0 Typecheck & Scope Boundary Verification

Run strictly serially:
- [x] `pnpm --filter ./apps/web typecheck` → exit `0`; `eslint` on all 24 Phase 3 web TSX/TS files → exit `0` (`0 errors`, 8 pre-existing warnings)
- [x] `pnpm --filter ./apps/mobile typecheck` → `0` errors in Phase 3 / branch-touched files (only 3 pre-existing base `8548590257` errors remain: `ProjectScreen.tsx:1021` `openSpringConfig` due to unapplied `patch-package`, and `components/session/turn/user-message.tsx:134,142` missing `DingTalk`/`Feishu`/`WeCom`)
- [x] **Strict Exclusion Verification**: confirmed `git diff --name-only 8548590257..d40f5fdbdd` made `0` edits to `/enterprise`, `/pricing`, `/legal/*`, `/contact`, `/security`, `/self-hosted` pages, `packages/shared/src/audit-{route,event}-labels.ts`, or `packages/sdk/*`

## 4. Layer 4 — Neon Final Whole-Branch Sign-Off

- [x] Mobile core screens (`session`, `pages`, `review`, `kortix`, `files`, `schedules`, `drawer`, `notifications`, `language`) wired to `t()` with `0` hook-order violations (199 TS/TSX files audited) and `0` missing keys in `zh.json` (176 TS/TSX files audited).
- [x] Public Home landing (`/zh`) + Navbar + ProductMenu + Footer render idiomatic Simplified Chinese with explicit `<LanguageSwitcher />` (`中文 / English`), locked glossary (`技能 (Skill)`, `智能体`, `云盘`, `连接器`, `工作区`, `会话`, `触发器`, `变更请求`, `审批`), and zero Traditional Chinese while Enterprise / Pricing / Legal / Contact / Security / Self-Hosted stay untouched in English.
- [x] Full branch diff (`8548590257..d40f5fdbdd`, 469 files) reviewed: clean commit history, zero stray temp files, no top-level documentation tree files, zero PII/customer data, zero `@kortix/sdk` public surface drift.
- [x] Updated `README.md` status table with final commit SHAs and verdicts across Phase 1, Phase 2, and Phase 3.

## 5. Verdict Record

- **Date**: 2026-12-10
- **Commit SHA**: `d40f5fdbdd` (Phase 3 delivery `3836065bf0` + rework fix `d40f5fdbdd`)
- **Verdict**: `PASS`
- **Notes**: Initial Neon audit on `3836065bf0` passed Stream 3B (`apps/web`) cleanly and surfaced 6 mobile defects in Stream 3A (2 runtime `TS2304` missing `t` calls in `ProjectScreen.tsx` and `ReviewSwipeDeck.tsx`, deleted `ReviewPageProps` in `ReviewPage.tsx`, 3× `TS2345` `t` signature mismatches in `lib/notifications/inbox.ts`, 2× `TS2345` in `mobile-zh-render.test.ts`, and 3 missing mobile catalog keys `apps.openDenied`, `sessions.untitled`, `notifications.unread`). Commit `d40f5fdbdd` resolved all 6 defects; independent re-verification confirmed 0 new `apps/mobile` typecheck errors, `141/141` mobile tests passing (`--isolate`), `2619`-key 8-locale mobile parity with 0 errors, 0 AST missing keys across 176 mobile files, and `audit-explicit-language.mjs` exit `0`. Whole branch (`8548590257..d40f5fdbdd`) signed off `PASS`.
