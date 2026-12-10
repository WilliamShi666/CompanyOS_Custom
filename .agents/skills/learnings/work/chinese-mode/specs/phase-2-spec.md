# Phase 2 Spec: Desktop Electron, API Messaging/Emails, Chrome Extension, Voice & Preview HTML

## 1. Objective

Extend Chinese mode beyond the signed-in web viewport to native desktop chrome, browser extension UI, backend-generated emails/push/default workspace names, voice AI disclosure, and sandbox preview state HTML pages, using consistent 3-tier locale resolution (`user_metadata.locale` → `KORTIX_DEFAULT_LOCALE` → `en`).

## 2. Workstreams & Non-Overlapping File Ownership

### Stream 2A — `p2-electron-ext` (`apps/desktop-electron` & `apps/chrome-extension`)
- **Owns**:
  - `apps/desktop-electron/src/**` & `apps/desktop-electron/assets/*.html`
  - `apps/chrome-extension/src/**` & `apps/chrome-extension/src/_locales/{en,zh_CN}/messages.json`
- **Deliverables — `apps/desktop-electron`**:
  1. Add a lightweight zero-dependency localization module `apps/desktop-electron/src/i18n.js` holding `en` and `zh` catalogs for all ~100–110 native shell strings across `app-menu.js`, `computer.js`, `updater.js`, `computer-tray.js`, `main.js`, `context-menu.js`, `frontend-menu.js`, and 4 HTML views (`basic-auth.html`, `instance-chooser.html`, `quick-entry.html`, `splash.html`).
  2. Resolve desktop shell locale via: explicit persisted preference (synced from web/user selection via IPC or store) → `process.env.KORTIX_DEFAULT_LOCALE` → Electron `app.getLocale()` (`zh*` → `'zh'`, else `'en'`). Rebuild app menu & tray cleanly when locale switches.
  3. Follow [glossary.md](../glossary.md) strictly (`工作区`, `智能体`, `技能 (Skill)`, `沙箱`, `积分`, `云盘`).
  4. **TDD Test**: `apps/desktop-electron/src/__tests__/i18n.test.mjs` verifying 100% `en`/`zh` key parity, placeholder parity, menu/tray string resolution for `zh` and `en`, and fallback behavior.
- **Deliverables — `apps/chrome-extension`**:
  1. Add `"default_locale": "en"` to `apps/chrome-extension/src/manifest.json` (using `__MSG_...__` keys) and create `apps/chrome-extension/src/_locales/en/messages.json` and `apps/chrome-extension/src/_locales/zh_CN/messages.json` covering all ~110 strings (`manifest`, `overlay.ts`, `welcome.{html,ts}`, `options.{html,ts}`, `sidepanel.{html,ts}`, `consent.{html,ts}`, `background/index.ts`).
  2. Add a small helper `apps/chrome-extension/src/lib/i18n.ts` wrapping `chrome.i18n.getMessage` + declarative `data-i18n` hydration for HTML pages, plus a safe fallback when running in unit tests.
  3. Ensure extension build script copies `_locales/` cleanly into `dist/`.
  4. **TDD Test**: `apps/chrome-extension/src/__tests__/i18n.test.ts` verifying 100% key parity between `en` and `zh_CN` `messages.json`, non-empty Chinese values, placeholder parity, and DOM `data-i18n` hydration.

### Stream 2B — `p2-api-messaging` (`apps/api` Emails/Push/Default Workspace + `packages/voice` + `packages/shared` Preview HTML)
- **Owns**:
  - `apps/api/src/shared/locale.ts` (new canonical 3-tier locale resolver)
  - `apps/api/src/auth/send-email-hook/templates.ts` (8 GoTrue auth email templates)
  - `apps/api/src/accounts/email.ts` (workspace invite email)
  - `apps/api/src/accounts/core/account-name.ts` (default workspace name: `{FirstName}的工作区` / `我的工作区`)
  - `apps/api/src/notifications/{notification-email.ts,push-payload.ts}` (11 `KIND_LABELS`, immediate/digest email copy, `FIXED_BODIES` push copy)
  - `apps/api/src/billing/routes/credits.ts` & `apps/api/src/billing/services/{access-notices.ts,account-state.ts}` (user-facing locale formatting; keep legal subprocessor DPA notices in English if legally binding, or localize subject/wrapper only)
  - `packages/voice/src/lang.ts` (add static `zh` entry to `DISCLOSURES`)
  - `packages/shared/src/preview-state-page.ts` (add optional `locale?: string` param rendering Simplified Chinese for the 5 standalone preview error/loading HTML pages when `locale.startsWith('zh')`)
- **3-Tier Locale Resolution Contract (`apps/api/src/shared/locale.ts`)**:
  1. Explicit `locale` parameter or target user's `user_metadata.locale` (for invites to unregistered emails, use inviter's `user_metadata.locale`)
  2. `process.env.KORTIX_DEFAULT_LOCALE` (validated, default `'en'`)
  3. Fallback `'en'`
- **TDD Tests**:
  - `apps/api/src/shared/__tests__/locale.test.ts` (all 3 precedence tiers + normalization of `zh-CN`/`zh_Hans` → `zh`)
  - `apps/api/src/auth/send-email-hook/__tests__/templates-zh.test.ts` (all 8 auth email templates render idiomatic Chinese with intact verification links/OTPs when `locale='zh'`)
  - `apps/api/src/accounts/__tests__/email-and-name-zh.test.ts` (invite email + `{FirstName}的工作区` / `我的工作区`)
  - `apps/api/src/notifications/__tests__/notifications-zh.test.ts` (`KIND_LABELS`, digest, and `pushBodyFor` in `zh`)
  - `packages/voice/src/__tests__/lang-zh.test.ts` (static `DISCLOSURES.zh` present and immediate)
  - `packages/shared/src/__tests__/preview-state-page-zh.test.ts` (all 5 preview state HTML pages render `<html lang="zh">` and Chinese copy when `locale='zh'`, default unchanged in `en`)
