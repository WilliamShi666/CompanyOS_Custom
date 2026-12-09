# Phase 2 Acceptance Checklist (Zero-Server TDD & Neon Audit)

**Verifier Model**: Neon (`Gemini 4 Neon (High)`) — independent review on worktree `/mnt/d/suna-chinese-mode` (branch `chinese-mode`).
**Hard Safety Rule**: Do NOT start dev servers, do NOT launch Electron/Chrome UI or browser automation, do NOT kill any process on the host.

## 1. Layer 1 — Static & Integrity Checks

- [x] `apps/desktop-electron` `en` & `zh` shell dictionaries have 100% key and placeholder parity (240 keys checked).
- [x] `apps/chrome-extension/src/manifest.json` has `"default_locale": "en"`, all 5 `__MSG_...__` keys resolve, and `_locales/{en,zh_CN}/messages.json` pass JSON + parity validation (129 keys, non-empty `zh_CN` values, placeholder parity).
- [x] `node scripts/audit-explicit-language.mjs` → exit `0` (`Explicit-language audit passed: no implicit language inference found.`).
- [x] `bun test tests/unit/no-docs-tree.test.ts` → exit `0` (`3 pass, 0 fail`).

## 2. Layer 2 — Targeted TDD Unit Tests

- [x] `bun test apps/desktop-electron/src/` → pass (`270 pass, 0 fail` across 24 files, incl. `src/__tests__/i18n.test.mjs`).
- [x] `bun test apps/chrome-extension/src/` → pass (`89 pass, 0 fail` across 8 files, incl. `src/__tests__/i18n.test.ts`).
- [x] `pnpm --filter kortix-api test src/shared/__tests__/locale.test.ts src/auth/send-email-hook/__tests__/templates-zh.test.ts src/accounts/__tests__/email-and-name-zh.test.ts src/notifications/__tests__/notifications-zh.test.ts src/billing/__tests__/billing-zh.test.ts` → pass (`31 pass, 0 fail` across 5 files).
- [x] `pnpm --filter @kortix/voice test src/__tests__/lang-zh.test.ts src/lang-greeting.test.ts` → pass (`5 pass, 0 fail` across 2 files).
- [x] `pnpm --filter @kortix/shared test src/__tests__/preview-state-page-zh.test.ts` → pass (`9 pass, 0 fail` across 1 file).

## 3. Layer 3 — Serial T0 Typecheck & Build Sanity (Touched Packages Only)

Run strictly serially:
- [x] `pnpm --filter @kortix/shared typecheck` → exit `0`
- [x] `pnpm exec tsgo --noEmit -p packages/voice/tsconfig.json` → `0` errors in touched files (`src/lang.ts`, `src/__tests__/lang-zh.test.ts`); 1 pre-existing base error in untouched `packages/voice/src/speech-api.test.ts:23` (`TS18046: 'json' is of type 'unknown'`).
- [x] `pnpm --filter kortix-api typecheck` → exit `0`
- [x] `pnpm --filter @kortix/chrome-extension typecheck` → exit `0`; `pnpm --filter @kortix/chrome-extension build` → exit `0`, verified `dist/_locales/en/messages.json` (17,655 B) and `dist/_locales/zh_CN/messages.json` (17,977 B).
- [x] `apps/desktop-electron` syntax check (`for f in apps/desktop-electron/src/*.js; do node --check "$f"; done`) → exit `0`

## 4. Layer 4 — Neon Semantic & Diff Audit

- [x] 3-tier locale precedence verified in `apps/api/src/shared/locale.ts`: `explicitLocale` → `userLocale` → `inviterLocale` → `KORTIX_DEFAULT_LOCALE` → `'en'`, normalizing `zh-CN`/`zh_Hans`/`zho` → `'zh'`.
- [x] All 8 Auth email templates (`signup`, `invite`, `magiclink`, `recovery`, `email_change`, `email_change_current`, `email_change_new`, `reauthentication`) preserve verification URLs, OTP codes, expiry times, and brand names verbatim in Chinese; `payload.ts` reads `user_metadata.locale`.
- [x] Workspace invite email (`apps/api/src/accounts/email.ts`), project-added/access-request emails, and default workspace name (`{FirstName}的工作区` / `我的工作区`) follow locked glossary (`工作区`, `管理员`, `成员`).
- [x] Notification email `KIND_LABELS_ZH` (all 11 kinds), immediate/digest emails, `push-payload` `FIXED_BODIES` / `pushBodyFor`, and billing copy (`积分`, `zh-CN` dates, localized plan labels) render natural Simplified Chinese with intact placeholders.
- [x] Desktop Electron (`i18n.js`, `main.js` `set_locale`/`get_locale` IPC + menu/tray rebuild, 4 HTML assets) & Chrome Extension (`_locales/zh_CN/messages.json`, `lib/i18n.ts`, `overlay.ts`, 4 HTML pages) follow locked glossary (`智能体`, `工作区`, `会话`, `连接器`) with zero Traditional Chinese and zero forbidden terms (`沙盒`/`工件`/`点数`/`驱动器`).
- [x] `packages/voice/src/lang.ts` static `DISCLOSURES.zh` (`你好，我是 {name}，AI 语音助手。有什么可以帮你？`) is idiomatic, avoids LLM translation round-trip, normalizes `zh-*` tags in `disclose()`, and handles Chinese punctuation in `greeted()`.
- [x] `packages/shared/src/preview-state-page.ts` renders `<html lang="zh">` and Simplified Chinese (`沙箱`, `会话`, `Kortix`) for all preview states when `locale` starts with `zh`, defaulting unchanged to `en`.

## 5. Verdict Record

- **Date**: 2026-12-09
- **Commit SHA**: `f7cb524a31`
- **Verdict**: `PASS`
- **Notes**: Independent Neon verification on `f7cb524a31` (69 files changed) passed all 4 layers. Layer 1: `desktop-electron` 240-key parity + `node --check` exit `0`, `chrome-extension` manifest (`default_locale: "en"`, 5 `__MSG_` refs) + 129-key `_locales/{en,zh_CN}` parity, `audit-explicit-language.mjs` exit `0`, `no-docs-tree.test.ts` 3/3 pass. Layer 2: 404/404 targeted tests passing (`desktop-electron` 270, `chrome-extension` 89, `kortix-api` 31, `@kortix/shared` 9, `@kortix/voice` 5). Layer 3: serial typecheck exit `0` for `@kortix/shared`, `kortix-api`, `@kortix/chrome-extension`, plus `chrome-extension` build verified `dist/_locales/{en,zh_CN}/messages.json`; `@kortix/voice` `tsgo` confirmed 0 errors in Phase 2 files (1 pre-existing base error in untouched `packages/voice/src/speech-api.test.ts:23`). Layer 4: 3-tier locale resolution, copy quality, placeholder integrity, and locked glossary compliance verified across all surfaces.
