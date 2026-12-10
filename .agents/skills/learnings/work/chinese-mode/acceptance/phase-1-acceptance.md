# Phase 1 Acceptance Checklist (Zero-Server TDD & Neon Audit)

**Verifier Model**: Neon (`Gemini 4 Neon (High)`) — independent review on worktree `/mnt/d/suna-chinese-mode` (branch `chinese-mode`).
**Hard Safety Rule**: Do NOT start dev servers, do NOT run browser automation, do NOT kill any process on the host.

## 1. Layer 1 — Static & Catalog Contracts

- [x] `node apps/web/scripts/i18n-catalogs.mjs check --base=8548590257` → exit `0` (all 9 catalogs canonical, zero reordered keys)
- [x] `node --test apps/web/scripts/zh-plurals.test.mjs` → exit `0` (4/4 pass; `splitPeekCount` & `taskCount` ICU plurals fixed)
- [x] `cd apps/web && node scripts/audit-i18n.mjs` → `0` hardcoded findings in `packages/ui/src` and non-excluded `apps/web/src` (down from 115), `0` unresolved references, `zh` `27439` keys / `0` invalid (pre-existing base `8548590257` note: `de/it/pt/fr/es/sr` 55 & `ja` 57 untranslated `connectorPages.feishu*/dingtalk*` strings)
- [x] `node apps/web/scripts/audit-zh-quality.mjs` → exit `0` (`27439` leaf keys checked, `0` issues)
- [x] `node scripts/audit-explicit-language.mjs` → exit `0` (zero implicit locale detection; stale allowlist fixed)
- [x] `node packages/ui/scripts/gen-i18n-catalog.mjs --check` → exit `0` (`packages/ui/src/i18n/en.ts` synced, no drift)
- [x] `node packages/ui/scripts/build-styles.mjs --check` → exit `0` (no drift)
- [x] `bun test tests/unit/no-docs-tree.test.ts` → exit `0` (3/3 pass)

## 2. Layer 2 — Targeted TDD Unit & Component Tests

- [x] `pnpm --filter @kortix/shared test src/__tests__/connector-sections.test.ts` → pass (4/4)
- [x] `pnpm --filter @kortix/ui test src/i18n/i18n.test.tsx src/module-cycles.test.ts src/session/composer/harness-selector.test.tsx src/customize/connectors/cn/cn-i18n.test.tsx src/workspace/admin/settings-search.test.ts src/primitives/ui-strings-zh.test.tsx src/workspace/sidebar/session-grouping.test.ts src/files/renderers/pptx-i18n.test.ts` → pass (85/85; `i18n.test.tsx` ran with `--timeout 180000` on slow WSL `/mnt/d` IO, 9/9 pass)
- [x] `pnpm --filter ./apps/web test src/i18n/locale.test.ts src/i18n/routing.test.ts src/i18n/workspace-vocabulary.test.ts src/i18n/default-locale-env.test.ts src/middleware-locale-routing.test.ts src/components/language-switcher.test.tsx` → pass (58/58)
- [x] `node --test apps/web/scripts/audit-zh-quality.test.mjs` → pass (6/6)
- [x] `pnpm --filter kortix-api test src/channels/__tests__/cn-im-localization.test.ts src/projects/__tests__/session-title-generate.test.ts src/channels/feishu/render.test.ts src/channels/dingtalk/render.test.ts src/channels/wecom/render.test.ts src/channels/feishu/approval.test.ts src/channels/dingtalk/approval.test.ts src/channels/wecom/webhook.test.ts` → pass (57/57)

## 3. Layer 3 — Serial T0 Typecheck & Lint (Touched Packages Only)

Run strictly serially (never concurrent `tsgo`):
- [x] `pnpm --filter @kortix/shared typecheck` → exit `0`
- [x] `pnpm --filter @kortix/ui typecheck` → exit `0`
- [x] `pnpm --filter ./apps/web typecheck` → exit `0`
- [x] `pnpm --filter kortix-api typecheck` → exit `0`
- [x] `pnpm --filter ./apps/web exec eslint` on touched `apps/web` TSX/TS files (including `src/features/auth/google-signin.tsx` after rework `7faec6cdd7`) → `0` errors
- [x] `packages/sdk/package.json` version and exports completely untouched (`git diff 8548590257..7faec6cdd7 -- packages/sdk` empty)

## 4. Layer 4 — Neon Semantic & Diff Audit

- [x] Diff spot-check of `apps/web/translations/zh.json` (`+341` added, `1564` updated keys): natural Simplified Chinese, zero Traditional chars, zero broken `{placeholders}` or `<tags>`, `技能 (Skill)` exact spacing/casing, zero `沙盒`/`工件`/`点数` regressions.
- [x] Language switchers verified in code at: Auth/Login (`/auth` + SignupWizard), User Menu (`workspace-switcher.tsx` & `capture-area-shell.tsx`), Command Palette (`switch-language`), Settings → Preferences (`preferences-tab.tsx`); signed-out path uses explicit `/zh/...` (Scheme A) and seeds `user_metadata.locale` on OTP/password/OAuth sign-in/sign-up.
- [x] `NEXT_PUBLIC_DEFAULT_LOCALE` defaults cleanly to `'en'`, switches default to `'zh'` when set to `'zh'`, and keeps `catalog.mjs` dependency-free for Edge bundle safety.
- [x] `settings-search.ts` / `settings-search-landing.ts` match Chinese & English queries and land on cards via locale-independent `data-settings-search-id` (36 targets wired).
- [x] `pptx-i18n.ts` switches dynamically via `useLocale()` to 2,578-key Simplified Chinese `pptx-translations-zh.json` (0 Traditional chars).
- [x] Zero temporary files (`tmp-keys-*.json`) left in tree; zero PII or customer terms found on diff review (`scripts/check-blocked-terms.sh` skipped locally due to absent decryption key in worktree).

## 5. Verdict Record

- **Date**: 2026-12-09
- **Commit SHA**: `7faec6cdd7` (rework over `06c5a5f71a`)
- **Verdict**: `PASS`
- **Notes**: Initial audit on `06c5a5f71a` caught one blocking defect (`apps/web/src/features/auth/google-signin.tsx:33` conditional `useLocale()` violating `react-hooks/rules-of-hooks`). Rework commit `7faec6cdd7` fixed it; independent re-verification confirmed `eslint` exit `0`, serial `typecheck` exit `0` across all 4 touched packages, all Layer 1 contracts green, and 210/210 targeted Layer 2 unit/component tests passing (`@kortix/shared` 4, `@kortix/ui` 85, `apps/web` 58, `audit-zh-quality` 6, `kortix-api` 57).
