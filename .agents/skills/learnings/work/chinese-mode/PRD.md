# PRD: Chinese Mode (中文模式)

## 1. Problem Statement

Native Chinese speakers using Kortix (`CompanyOS_Custom`) currently face a fragmented, English-first experience even though `next-intl`, `i18next`, and `apps/web/translations/zh.json` (27,098 keys) already exist:

1. **Discoverability & Signed-Out Wall**: The only web language switcher is buried inside `Settings → Preferences`. Auth/Login, User Menu, Command Palette, and public home navigation offer no way to switch to Chinese, and signed-out visitors cannot switch via `useLanguage()`.
2. **English Leaks Inside Signed-In Chinese Mode**:
   - `packages/ui` has 75 files / ~435 hardcoded English strings (115 flagged by `audit-i18n.mjs`), concentrated in recently added CN & multi-harness surfaces (`HarnessSelector`, `PlazaKeyModeSelector`, `CnByoAppForm`, `AddMcpServerDialog`, `InstallDialog`, `LivenessBadge`), `settings-search.ts` (54 entries, where clicking a search result fails to scroll in non-EN locales), 15 core primitives (`TypeToConfirmDialog`, `EmojiPicker`, `GlyphPicker`, `MermaidRenderer`, `SidebarPanel`, etc.), static registries, and `pptx-i18n.ts`.
   - `apps/web/translations/zh.json` contains ~220+ genuinely untranslated English strings (`agentEditor` 103 keys, `agentMounts` 20 keys, `spaces` 25 keys, `drives` 9 keys, `subscriptionUsage` 8 keys, `agentScope` 7 keys, `settings`, `sidebar`, `hardcodedUi.*`), 2 broken ICU plural strings, and 5 high-frequency terminology splits.
   - `apps/web/src` contains 6 hardcoded `setError()` calls.
3. **CN IM & Agent Title Friction**: Feishu/DingTalk/WeCom approval cards and question prompts are hardcoded English, and `session-title-generate.ts` prompts `"3 to 6 words, Title Case"` without preserving Chinese input language.
4. **Peripheral Client & Backend Gaps**: Desktop Electron native menus/tray (~100 strings), Chrome extension (~110 strings), API auth/invite/notification emails & default workspace names, Voice AI disclosure, Preview HTML error pages, and `apps/mobile` (~131 unlocalized TSX files + `LANGUAGE_PICKER_ENABLED = false`) remain English-only.

## 2. Solution & Product Goals

Deliver a cohesive, zero-leak Simplified Chinese (`zh`) mode across 3 verifiable phases while preserving upstream compatibility and explicit-language invariants:

1. **Effortless, Explicit Switching**: Users can switch between `中文` and `English` from Login/Auth, Public Home Navbar/Footer, Workspace User Menu, Command Palette (`Cmd+K`), Settings → Preferences, and Mobile Settings — strictly via explicit user action (Scheme A: `user_metadata.locale` when signed in; explicit `/zh/...` URL when signed out, carried into `user_metadata.locale` on sign-in/sign-up).
2. **CN Deployment Default Option**: Support an opt-in deployment-level environment variable (`NEXT_PUBLIC_DEFAULT_LOCALE` on web + `KORTIX_DEFAULT_LOCALE` on API, default `en`) so self-hosted CN deployments can open in Chinese out of the box without violating `audit-explicit-language.mjs` or breaking existing English-default tests.
3. **Idiomatic, Terminology-Locked Chinese**: Enforce the single canonical glossary ([glossary.md](./glossary.md)) across all UI, catalogs, IM cards, and emails — including `技能 (Skill)`, `智能体`, `沙箱`, `积分`, `产物`, `云盘`, `机器人`, and `渠道`.
4. **Regression-Proof Automation**: Encode Chinese completeness and glossary checks into automated scripts/tests so future English leaks cannot silently regress.

## 3. User Journeys

1. **First-Time Chinese Visitor (Signed Out)**: Lands on `/` (or `/zh` directly when `NEXT_PUBLIC_DEFAULT_LOCALE=zh`), sees a clean Chinese landing page and a visible language switcher in the header/footer; clicks Sign In → stays on `/zh/auth` with a language switcher at top-right; completes sign-in/sign-up → `user_metadata.locale = 'zh'` is saved automatically.
2. **Signed-In Daily Workspace User**: Opens Project Home, Sidebar, Chat Composer (`HarnessSelector`, `AgentSelector`, `ModelSelector`), Agent Editor (`Overview`, `Instructions`, `Access`, `Runtime`, `Triggers`, `People`, `Mounts`), Drives, Spaces, Connectors (`中国生态`, `托管 MCP 广场`, `国内连接器` forms), `技能 (Skill)` pages, Settings (including Chinese Settings Search jumping accurately to the target card), PPTX/Mermaid/Image viewers, and confirmation dialogs — zero stray English UI chrome. Switches language anytime from User Menu, Command Palette (`切换语言 / Switch Language`), or Settings → Preferences.
3. **Chinese User Collaborating via CN IM & AI Agents**: Starts a Chinese session → auto-generated session title is concise natural Chinese (not English Title Case). Receives an approval request or interactive question in Feishu / DingTalk / WeCom → sees Chinese buttons and status text (`允许` / `拒绝` / `已批准` / `运行中…` / `请选择一个选项，或直接在此对话中回复您的答案。`).
4. **Desktop & Chrome Extension User**: Launches Kortix Desktop (Electron) or Kortix Chrome extension in Chinese mode → native app menus, tray, updater dialogs, context menus, and extension welcome/options/sidepanel/consent screens render in Chinese.
5. **Email, Push & Onboarding Recipient**: Signs up, receives a workspace invite, or receives trigger/notification emails and push notifications → copy matches recipient's `user_metadata.locale` (fallback `KORTIX_DEFAULT_LOCALE` → `en`), and newly created workspaces default to `{FirstName}的工作区` / `我的工作区`.
6. **Mobile App User**: Opens Settings → Language in `apps/mobile` (`LANGUAGE_PICKER_ENABLED = true`), picks `中文`, and navigates Home, Drawer, Sessions, Pages, Review, Files, Schedules, and Settings with unified Chinese UI.

## 4. Phased Scope Matrix

| Phase | Scope | Primary Value |
|---|---|---|
| **Phase 1** | Core Signed-in Web (`apps/web`), `@kortix/ui` (all 75 files / CN / Harness / primitives / `settings-search` / `pptx-i18n`), `packages/shared` connector sections, `zh.json` gaps + 2 ICU fixes + glossary convergence (`技能 (Skill)` etc.), Language Switchers (Auth / User Menu / Cmd+K / Settings), `NEXT_PUBLIC_DEFAULT_LOCALE`, 6 `setError` fixes, CN IM cards (Feishu/DingTalk/WeCom), `session-title-generate.ts`, `zh` automated quality audit gate | Daily Chinese product workflow reaches 100% coherence and discoverability |
| **Phase 2** | `apps/desktop-electron` (~100 native shell strings), `apps/api` Auth/Invite/Notification emails & Push & default workspace name (`KORTIX_DEFAULT_LOCALE` 3-tier resolution), `apps/chrome-extension` (`_locales/zh_CN` ~110 strings), `packages/voice` static `zh` AI disclosure, `packages/shared/src/preview-state-page.ts` | Seamless Chinese experience across desktop shell, browser extension, emails, push, voice, and preview states |
| **Phase 3** | `apps/mobile` (wire ~131 TSX files to `i18next`, fix 1 missing + 34 untranslated `zh.json` keys, enable `LANGUAGE_PICKER_ENABLED = true`), `apps/web` core public Home landing page & shared public Navbar/Footer/ProductMenu (with language switcher) | Full Chinese coverage from public entry through mobile companion |

## 5. Explicitly Out of Scope

- **Enterprise / Pricing / Legal / Contact Marketing Surfaces**: `/enterprise`, `/pricing`, `/legal/*`, `/contact`, `/security`, `/self-hosted` remain English.
- **Enterprise Audit Logs**: `packages/shared/src/audit-route-labels.ts` (1,216) and `audit-event-labels.ts` (115).
- **Developer / Standalone / Reference Apps**: `apps/cli`, `apps/tui`, `apps/capture`, `apps/white-label`, `packages/white-label-shared`, `packages/starter`.
- **Internal / Debug / Presentation Surfaces**: `apps/web/src/app/[locale]/(system)/debug/`, `audit-lab/`, `presentations/`, `film/`, `design-system/`, `launch/`, `loopmaxxing/`.
- **Non-Translatable Technical Entities**: Brands, model/provider names, CLI commands, code samples, schema/wire enums (see [glossary.md](./glossary.md)).
- **Live Browser Automation / Starting Local Dev Servers**: Strictly deferred to avoid contending with concurrent browser tests and memory limits on the host machine.
