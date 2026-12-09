# Phase 1 Acceptance Checklist (Zero-Server TDD & Neon Audit)

**Verifier Model**: Neon (`Gemini 4 Neon (High)`) — independent review on worktree `/mnt/d/suna-chinese-mode` (branch `chinese-mode`).
**Hard Safety Rule**: Do NOT start dev servers, do NOT run browser automation, do NOT kill any process on the host.

## 1. Layer 1 — Static & Catalog Contracts

- [ ] `node apps/web/scripts/i18n-catalogs.mjs check --base=8548590257` → exit `0` (all 9 catalogs canonical, zero reordered keys)
- [ ] `node apps/web/scripts/zh-plurals.test.mjs` → exit `0` (`splitPeekCount` & `taskCount` ICU plurals fixed)
- [ ] `node apps/web/scripts/audit-i18n.mjs` → `0` hardcoded findings in `packages/ui/src` and non-excluded `apps/web/src` (down from 115)
- [ ] `node apps/web/scripts/audit-zh-quality.mjs` → exit `0` (0 untranslated English UI strings, 0 glossary violations, `技能 (Skill)` format verified, 0 placeholder mismatches)
- [ ] `node scripts/audit-explicit-language.mjs` → exit `0` (zero implicit locale detection; stale allowlist fixed)
- [ ] `node packages/ui/scripts/gen-i18n-catalog.mjs --check` → exit `0` (`packages/ui/src/i18n/en.ts` synced)
- [ ] `node packages/ui/scripts/build-styles.mjs --check` → exit `0`
- [ ] `bun test tests/unit/no-docs-tree.test.ts` → exit `0`

## 2. Layer 2 — Targeted TDD Unit & Component Tests

- [ ] `pnpm --filter @kortix/shared test src/__tests__/connector-sections.test.ts` → pass
- [ ] `pnpm --filter @kortix/ui test src/i18n/i18n.test.tsx src/module-cycles.test.ts src/session/composer/harness-selector.test.tsx src/customize/connectors/cn/cn-i18n.test.tsx src/workspace/admin/settings-search.test.ts src/primitives/ui-strings-zh.test.tsx src/workspace/sidebar/session-grouping.test.ts` → pass
- [ ] `pnpm --filter @kortix/web test src/i18n/locale.test.ts src/i18n/routing.test.ts src/i18n/workspace-vocabulary.test.ts src/i18n/default-locale-env.test.ts src/middleware-locale-routing.test.ts src/components/language-switcher.test.tsx` → pass
- [ ] `node --test apps/web/scripts/audit-zh-quality.test.mjs` (or `bun test`) → pass
- [ ] `pnpm --filter @kortix/api test src/channels/__tests__/cn-im-localization.test.ts src/projects/__tests__/session-title-generate.test.ts` → pass

## 3. Layer 3 — Serial T0 Typecheck & Lint (Touched Packages Only)

Run strictly serially (never concurrent `tsgo`):
- [ ] `pnpm --filter @kortix/shared typecheck` → exit `0`
- [ ] `pnpm --filter @kortix/ui typecheck` → exit `0`
- [ ] `pnpm --filter @kortix/web typecheck` → exit `0`
- [ ] `pnpm --filter @kortix/api typecheck` → exit `0`
- [ ] `packages/sdk/package.json` version and exports completely untouched

## 4. Layer 4 — Neon Semantic & Diff Audit

- [ ] Diff spot-check of `apps/web/translations/zh.json`: natural Simplified Chinese, zero Traditional chars, zero broken `{placeholders}` or `<tags>`, `技能 (Skill)` exact spacing/casing, no `沙盒`/`工件`/`点数` regressions.
- [ ] Language switchers verified in code at: Auth/Login, User Menu, Command Palette, Settings → Preferences; signed-out path uses explicit `/zh/...` (Scheme A) and passes locale into `user_metadata.locale` on sign-in/sign-up.
- [ ] `NEXT_PUBLIC_DEFAULT_LOCALE` defaults cleanly to `'en'`, switches default to `'zh'` when set to `'zh'`, and keeps `catalog.mjs` dependency-free for Edge bundle safety.
- [ ] `settings-search.ts` matches Chinese queries and lands on cards via locale-independent `data-settings-search-id`.
- [ ] `pptx-i18n.ts` switches dynamically to `zh` under Chinese locale.
- [ ] Zero temporary files (`tmp-keys-*.json`) left in tree; zero PII or blocked terms (`scripts/check-blocked-terms.sh`).

## 5. Verdict Record

- **Date**: _Pending_
- **Commit SHA**: _Pending_
- **Verdict**: _Pending (`PASS` / `ISSUES`)_
- **Notes**: _Pending_
