# Phase 1 Spec: Core Signed-In Web, `@kortix/ui`, Switchers, `zh.json` & CN IM

## 1. Objective

Make the core signed-in Kortix web experience, authentication flow, CN IM cards, and Chinese session titles 100% cohesive in Simplified Chinese (`zh`), with zero English UI leaks in `packages/ui` and `apps/web` product surfaces, prominent explicit language switching, `NEXT_PUBLIC_DEFAULT_LOCALE` deployment default support, locked terminology (`技能 (Skill)`, `智能体`, `沙箱`, `积分`, `产物`, `云盘`, `机器人`, `渠道`), and an automated `zh` quality gate.

## 2. Workstreams & Non-Overlapping File Ownership

### Stream 1A — `p1-zh-catalog` (`zh.json` Cleanup, Glossary Convergence & `zh` Quality Gate)
- **Owns**:
  - `apps/web/translations/zh.json` (in-place edits ONLY; preserve exact key order of `8548590257`)
  - `apps/web/scripts/audit-zh-quality.mjs` + `apps/web/scripts/audit-zh-quality.test.mjs`
- **Deliverables**:
  1. Fix the 2 broken ICU plural strings so `node apps/web/scripts/zh-plurals.test.mjs` and `audit-i18n.mjs` pass:
     - `multiAgent.board.splitPeekCount` → `{count, plural, other {分屏预览 · # 个窗格}}`
     - `multiAgent.dag.taskCount` → `{count, plural, other {# 个任务}}`
  2. Translate all ~220+ genuinely untranslated English product UI strings in `zh.json` across `agentEditor` (~103), `agentMounts` (~20), `spaces` (~25), `drives` (~9), `subscriptionUsage` (~8), `agentScope` (~7), `agentCapabilities` (~4), `settings` (`featureFlags.flags.evals.description`, `preferences.quickEntryTitle`, `library.name`), `projectAdmin`, `sidebar`, `workspaces`, `capture`, `hardcodedUi.appHomePage`, and genuine UI labels in `hardcodedUi.i18nComplete` (keep code/YAML/CLI/brand technical strings untouched).
  3. Run scripted, context-aware glossary convergence across `zh.json` per [glossary.md](../glossary.md):
     - `Skill` concept → `技能 (Skill)` (exact format: half-width space + capitalized `Skill`)
     - `Agent` → `智能体` (replace legacy `代理` where EN has `agent`, never touching `proxy` → `代理`)
     - `Sandbox` → `沙箱` (replace `沙盒`)
     - `Credits` → `积分` (replace `点数` / credit-currency `额度`, keeping `额度` for `quota`/`limit`)
     - `Artifact` → `产物` (replace `工件`)
     - `Drive` → `云盘` (replace stray `Drive`/`驱动器`)
     - Respect `workspace-vocabulary.test.ts` (never use `项目` where EN says `workspace`).
  4. Build `apps/web/scripts/audit-zh-quality.mjs` (+ unit tests) to enforce: ICU placeholder parity, CLDR `zh` plural validity, zero untranslated short English UI values (with explicit small technical allowlist), and glossary rules (including `技能 (Skill)`).

### Stream 1B — `p1-ui-cn-harness` (`@kortix/ui` CN / Multi-Harness / Settings Search / PPTX + `packages/shared` Connector Sections)
- **Owns**:
  - `packages/ui/src/customize/**` (`plaza-key-mode-selector.tsx`, `cn-byo-app-form.tsx`, `add-mcp-server-dialog.tsx`, `install-dialog.tsx`, `connector-browse.tsx`, `connectors-page.tsx`, `feishu-channel-row.tsx`, `settings/rail.ts`, `sections/view/agent-config-sections.ts`, `settings/tabs/experimental-tab.tsx`, `sections/gateway-view.tsx`, etc.)
  - `packages/ui/src/session/**` (`composer/harness-selector.tsx`, `agents/liveness-badge.tsx`, `actions/session-label.ts`, `panel/mobile-tool-drawer.tsx`, `tool/shared/patch-helpers.tsx`)
  - `packages/ui/src/workspace/admin/settings-search.ts` (+ target card `data-settings-search-id` attributes in settings tabs so clicking a search result scrolls accurately in `zh` and `en`!)
  - `packages/ui/src/files/renderers/pptx-i18n.ts` (wire `useLocale()` + Simplified Chinese dictionary for `pptx-react-viewer`)
  - `packages/shared/src/connector-sections.ts` (localize 11 section titles cleanly via locale param or stable section IDs; replace hardcoded `'中国生态 (China Ecosystem)'` with `'中国生态'` in `zh` and `'China Ecosystem'` in `en`)
  - Temporary patch file of new translation keys needed (JSON snippet in `.agents/skills/learnings/work/chinese-mode/tmp-keys-1b.json`, merged into all 9 catalogs by `p1-integrator` and deleted before commit).
- **TDD Tests**:
  - `packages/ui/src/session/composer/harness-selector.test.tsx` (assert Chinese labels/subtitles/options under `zh` locale while preserving English brand names `PI`, `PI Minimal`, `Claude Code`, `Codex`, `DeepSeek Harness`, `Hermes`)
  - `packages/ui/src/customize/connectors/cn/cn-i18n.test.tsx` (assert `PlazaKeyModeSelector`, `CnByoAppForm`, `InstallDialog` render Chinese under `zh`)
  - `packages/ui/src/workspace/admin/settings-search.test.ts` (assert Chinese query matching + `data-settings-search-id` DOM scroll target lookup)
  - `packages/shared/src/__tests__/connector-sections.test.ts` (assert `zh` returns pure `'中国生态'` & Chinese section labels, `en` returns `'China Ecosystem'`)

### Stream 1C — `p1-ui-primitives` (`@kortix/ui` Primitives, `UiStrings`, & Static Registries)
- **Owns**:
  - `packages/ui/src/providers/ui-provider.tsx` (extend `UiStrings` cleanly with optional defaults so zero bundle bloat in `primitives/`!)
  - `packages/ui/src/primitives/**` (all 15 files / 49 strings: `type-to-confirm-dialog.tsx`, `sidebar-panel.tsx`, `emoji-picker.tsx`, `glyph-picker.tsx`, `mermaid-renderer.tsx`, `phone-input.tsx`, `preview-image.tsx`, `project-icon-picker.tsx`, `breadcrumb.tsx`, `card.tsx`, `command-core.tsx`, `data-grid.tsx`, `input-group.tsx`, `page-search-bar.tsx`, `toast.tsx`)
  - `packages/ui/src/workspace/sidebar/session-grouping.ts`
  - `packages/ui/src/workspace/review/{review-meta,review-center}*`
  - `packages/ui/src/internal/{account-hub/sections.ts,lib/capability-tab-routes.ts}`
  - `packages/ui/src/changes/change-vocabulary.ts`
  - `packages/ui/src/apps/app-shared.tsx`
  - `packages/ui/src/access/role-select.tsx`
  - Temporary key patch `.agents/skills/learnings/work/chinese-mode/tmp-keys-1c.json` for `p1-integrator`.
- **Constraint**: Do NOT import `@kortix/ui/i18n` into lightweight `primitives/*`; use `useUiStrings()` (with English fallbacks). Check `packages/ui/src/module-cycles.test.ts` passes.
- **TDD Tests**:
  - `packages/ui/src/primitives/ui-strings-zh.test.tsx` (verify `TypeToConfirmDialog`, `SidebarPanel`, `DataGrid`, `PageSearchBar`, `EmojiPicker`, `MermaidRenderer` render Chinese when `UiStrings` / `i18n` are provided in `zh`)
  - `packages/ui/src/workspace/sidebar/session-grouping.test.ts` (verify Chinese date bucket headings)

### Stream 1D — `p1-web-switchers` (`apps/web` Language Switchers, Explicit Routing, `NEXT_PUBLIC_DEFAULT_LOCALE`, `setError`, `audit-explicit-language`)
- **Owns**:
  - `apps/web/src/i18n/catalog.mjs`, `routing.ts`, `locale.ts`, `request.ts`, `apps/web/src/middleware.ts` (`NEXT_PUBLIC_DEFAULT_LOCALE` support — defaults to `'en'`, validated against `locales`, zero Edge bundle regression)
  - `apps/web/src/hooks/use-language.ts` (signed-in writes `user_metadata.locale`; signed-out explicitly switches URL prefix between `/` and `/zh/...` with zero implicit detection)
  - `apps/web/src/components/language-switcher.tsx` (reusable compact explicit language toggle `中文 / English` + full locale selector)
  - Wire switcher into:
    1. Auth/Login page header (`apps/web/src/app/[locale]/(auth)/auth/...`) + propagate active explicit locale on sign-up/sign-in into `user_metadata.locale`
    2. Workspace User Menu (`user-menu-shared.tsx`)
    3. Command Palette (`command-palette.tsx` — add explicit `"Switch language / 切换语言"` actions)
    4. Existing `preferences-tab.tsx` (ensure parity)
  - `apps/web/src/components/kortix-ui-provider.tsx` (pass newly extended `UiStrings` from `next-intl` into `<UiProvider>`)
  - Fix 6 hardcoded `setError()` strings in `app/[locale]/(app)/checkout/page.tsx`, `(auth)/oauth/authorize/page.tsx`, `(public)/share/session/[token]/page.tsx`
  - Fix stale allowlist path in `scripts/audit-explicit-language.mjs` (`features/auth/phone-verification/phone-input.tsx`)
  - Temporary key patch `.agents/skills/learnings/work/chinese-mode/tmp-keys-1d.json` for `p1-integrator`.
- **TDD Tests**:
  - `apps/web/src/i18n/default-locale-env.test.ts` (verify `NEXT_PUBLIC_DEFAULT_LOCALE=zh` vs unset/`en` vs invalid fallback)
  - `apps/web/src/middleware-locale-routing.test.ts` (extend for explicit `/zh/auth` & `NEXT_PUBLIC_DEFAULT_LOCALE=zh` + `/en/...` override)
  - `apps/web/src/components/language-switcher.test.tsx` (signed-in updates `user_metadata.locale`; signed-out navigates explicitly to `/zh/...` without reading browser/cookie)

### Stream 1E — `p1-api-cn-im` (CN IM Cards & Session Auto-Title)
- **Owns**:
  - `apps/api/src/channels/feishu/{render.ts,session.ts}`
  - `apps/api/src/channels/dingtalk/{render.ts,session.ts}`
  - `apps/api/src/channels/wecom/{render.ts,session.ts}`
  - `apps/api/src/projects/session-title-generate.ts`
- **Deliverables**:
  1. Localize Feishu, DingTalk, and WeCom approval cards (`允许` / `拒绝` / `已批准` / `已拒绝` / `运行中…` / `执行失败。`) and interactive question footers (`请选择一个选项，或直接在此对话中回复您的答案。`), respecting channel/user locale (defaulting CN IM channels Feishu/DingTalk/WeCom to `zh` unless explicitly `en`).
  2. Update `TITLE_SYSTEM_PROMPT` in `apps/api/src/projects/session-title-generate.ts` so the generated session title ALWAYS matches the language of the user's message (concise 4–14 Chinese characters for Chinese messages; 3–6 words Title Case for English messages).
- **TDD Tests**:
  - `apps/api/src/channels/__tests__/cn-im-localization.test.ts`
  - `apps/api/src/projects/__tests__/session-title-generate.test.ts`

### Stream 1F — `p1-integrator` (DAG Barrier after 1A–1E)
- Merge `tmp-keys-{1b,1c,1d}.json` cleanly into all 9 `apps/web/translations/*.json` catalogs preserving exact key order, then delete `tmp-keys-*.json`.
- Run `pnpm --filter @kortix/ui gen-i18n-catalog` (and `build:styles` if needed).
- Ensure `node apps/web/scripts/i18n-catalogs.mjs check --base=8548590257`, `zh-plurals.test.mjs`, `audit-i18n.mjs` (0 `packages/ui` & non-excluded `apps/web` findings!), `audit-zh-quality.mjs`, and `audit-explicit-language.mjs` all exit `0`.
- Commit Phase 1 cleanly on branch `chinese-mode`.
