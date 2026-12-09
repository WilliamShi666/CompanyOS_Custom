# Phase 2 Acceptance Checklist (Zero-Server TDD & Neon Audit)

**Verifier Model**: Neon (`Gemini 4 Neon (High)`) — independent review on worktree `/mnt/d/suna-chinese-mode` (branch `chinese-mode`).
**Hard Safety Rule**: Do NOT start dev servers, do NOT launch Electron/Chrome UI or browser automation, do NOT kill any process on the host.

## 1. Layer 1 — Static & Integrity Checks

- [ ] `apps/desktop-electron` `en` & `zh` shell dictionaries have 100% key and placeholder parity.
- [ ] `apps/chrome-extension/src/manifest.json` has `"default_locale": "en"`, valid `__MSG_...__` keys, and `_locales/{en,zh_CN}/messages.json` pass JSON + parity validation.
- [ ] `node scripts/audit-explicit-language.mjs` → exit `0` (still passes after Phase 2 edits).
- [ ] `bun test tests/unit/no-docs-tree.test.ts` → exit `0`.

## 2. Layer 2 — Targeted TDD Unit Tests

- [ ] `apps/desktop-electron` i18n test (`bun test apps/desktop-electron/src/__tests__/i18n.test.mjs`) → pass (menu, tray, updater, computer dialogs, context menu, 4 HTML shells in `zh` & `en`)
- [ ] `apps/chrome-extension` i18n test (`pnpm --filter @kortix/chrome-extension test src/__tests__/i18n.test.ts` or `bun test`) → pass (`_locales/zh_CN`, `data-i18n` hydration, build copies `_locales`)
- [ ] `pnpm --filter @kortix/api test src/shared/__tests__/locale.test.ts src/auth/send-email-hook/__tests__/templates-zh.test.ts src/accounts/__tests__/email-and-name-zh.test.ts src/notifications/__tests__/notifications-zh.test.ts` → pass
- [ ] `pnpm --filter @kortix/voice test src/__tests__/lang-zh.test.ts` → pass
- [ ] `pnpm --filter @kortix/shared test src/__tests__/preview-state-page-zh.test.ts` → pass

## 3. Layer 3 — Serial T0 Typecheck & Build Sanity (Touched Packages Only)

Run strictly serially:
- [ ] `pnpm --filter @kortix/shared typecheck` → exit `0`
- [ ] `pnpm --filter @kortix/voice typecheck` → exit `0`
- [ ] `pnpm --filter @kortix/api typecheck` → exit `0`
- [ ] `apps/chrome-extension` typecheck/build verifies `_locales/zh_CN/messages.json` exists in build output
- [ ] `apps/desktop-electron` syntax check (`node --check` on modified JS files) → exit `0`

## 4. Layer 4 — Neon Semantic & Diff Audit

- [ ] 3-tier locale precedence verified in `apps/api/src/shared/locale.ts`: explicit/user `user_metadata.locale` → `KORTIX_DEFAULT_LOCALE` → `'en'`.
- [ ] All 8 Auth email templates preserve verification URLs, OTP codes, expiry times, and brand names verbatim in Chinese.
- [ ] Workspace invite email & default workspace name (`{FirstName}的工作区` / `我的工作区`) follow locked glossary.
- [ ] Notification email `KIND_LABELS`, digest, and `push-payload` `FIXED_BODIES` render natural Chinese with intact placeholders.
- [ ] Desktop Electron & Chrome Extension strings follow locked glossary (`技能 (Skill)`, `智能体`, `沙箱`, `工作区`, `会话`).
- [ ] `packages/voice/src/lang.ts` static `DISCLOSURES.zh` is idiomatic and avoids LLM translation round-trip.

## 5. Verdict Record

- **Date**: _Pending_
- **Commit SHA**: _Pending_
- **Verdict**: _Pending (`PASS` / `ISSUES`)_
- **Notes**: _Pending_
