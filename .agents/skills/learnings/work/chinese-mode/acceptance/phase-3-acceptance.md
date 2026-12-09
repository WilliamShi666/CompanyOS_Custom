# Phase 3 Acceptance Checklist (Zero-Server TDD & Neon Audit)

**Verifier Model**: Neon (`Gemini 4 Neon (High)`) — independent review on worktree `/mnt/d/suna-chinese-mode` (branch `chinese-mode`).
**Hard Safety Rule**: Do NOT start dev servers, Expo metro, or browser automation; do NOT kill any process on the host.

## 1. Layer 1 — Static & Catalog Contracts

- [ ] `node apps/web/scripts/i18n-catalogs.mjs check --base=8548590257` → exit `0`
- [ ] `node apps/web/scripts/zh-plurals.test.mjs` → exit `0`
- [ ] `node apps/web/scripts/audit-i18n.mjs` → `0` hardcoded findings in `packages/ui/src` and non-excluded `apps/web/src` (now including localized Home/Navbar/Footer/ProductMenu!)
- [ ] `node apps/web/scripts/audit-zh-quality.mjs` → exit `0`
- [ ] `node scripts/audit-explicit-language.mjs` → exit `0`
- [ ] `apps/mobile/lib/utils/locale-config.ts` has `LANGUAGE_PICKER_ENABLED = true`
- [ ] `bun test tests/unit/no-docs-tree.test.ts` → exit `0`

## 2. Layer 2 — Targeted TDD Unit & Component Tests

- [ ] All 13 existing `apps/mobile/locales/*-keys.test.ts` tests → pass
- [ ] `apps/mobile/locales/zh-completeness.test.ts` → pass (0 missing keys, 0 untranslated EN product keys, `LANGUAGE_PICKER_ENABLED === true`, glossary compliance including `技能 (Skill)`)
- [ ] `apps/mobile` targeted component i18n render tests → pass
- [ ] `pnpm --filter @kortix/web test src/components/home/public-nav-zh.test.tsx src/app/[locale]/(public)/home-zh.test.tsx src/i18n/marketing-release.test.ts` → pass

## 3. Layer 3 — Serial T0 Typecheck & Scope Boundary Verification

Run strictly serially:
- [ ] `pnpm --filter @kortix/web typecheck` → exit `0`
- [ ] `pnpm --filter @kortix/mobile typecheck` (or `tsc --noEmit` in `apps/mobile`) → exit `0`
- [ ] **Strict Exclusion Verification**: confirm `git diff 8548590257..HEAD --stat` did NOT translate `/enterprise`, `/pricing`, `/legal/*`, `/contact`, `/security`, `/self-hosted` content or `packages/shared/src/audit-{route,event}-labels.ts`.

## 4. Layer 4 — Neon Final Whole-Branch Sign-Off

- [ ] Mobile core screens (`session`, `pages`, `review`, `kortix`, `files`, `schedules`, `drawer`, `language`) wired to `t()` with zero broken interpolation or missing keys.
- [ ] Public Home landing (`/zh`) + Navbar + ProductMenu + Footer render idiomatic Chinese with explicit switcher (`中文 / English`), while Enterprise / Pricing / Legal / Contact stay untouched in English.
- [ ] Full branch diff (`git diff 8548590257..HEAD --stat`) reviewed: clean commit history, zero stray temp files, zero PII/customer data, zero SDK public surface drift.
- [ ] Update `README.md` status table with final commit SHAs and verdicts across Phase 1, Phase 2, and Phase 3.

## 5. Verdict Record

- **Date**: _Pending_
- **Commit SHA**: _Pending_
- **Verdict**: _Pending (`PASS` / `ISSUES`)_
- **Notes**: _Pending_
