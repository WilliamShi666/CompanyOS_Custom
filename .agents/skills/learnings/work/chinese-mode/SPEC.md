# Master Technical Specification: Chinese Mode (中文模式)

## 1. Core Architectural Decisions

### 1.1 Explicit-Language Policy (Scheme A — Zero Implicit Detection)
- Preserve `scripts/audit-explicit-language.mjs` invariant: **zero** `Accept-Language`, `navigator.language`, auto-cookie, or `localStorage` locale inference.
- Fix the pre-existing stale allowlist path in `scripts/audit-explicit-language.mjs` (`components/auth/…` → `features/auth/phone-verification/phone-input.tsx`) so `pnpm i18n:explicit-language` exits `0`.
- **Signed-in switching**: Calling `setLocale(next)` updates Supabase `user_metadata.locale` (`PATCH /v1/auth/user` / `supabase.auth.updateUser`) and refreshes the router/page without leaking URL prefixes.
- **Signed-out switching**: Language switcher navigates explicitly between unprefixed English path (`/...`) and prefixed Chinese path (`/zh/...`).
- **Auth handoff**: Auth/Sign-in/Sign-up forms read active `useLocale()`; on sign-up (and optionally first sign-in when `user_metadata.locale` is unset), pass explicit `locale` into `user_metadata` so the user stays in Chinese after authentication.

### 1.2 Deployment Default Locale Env (`NEXT_PUBLIC_DEFAULT_LOCALE` / `KORTIX_DEFAULT_LOCALE`)
- **Web (`apps/web/src/i18n/catalog.mjs`)**: Export `defaultLocale` resolved from `process.env.NEXT_PUBLIC_DEFAULT_LOCALE` (validated against `locales`, defaulting to `'en'` when unset or invalid). Keep `catalog.mjs` dependency-free so middleware stays well under Vercel Edge bundle limits (Learning `2026-09-05`).
- **Routing & Middleware**: When `defaultLocale` is `'en'` (default), behavior is 100% identical to upstream. When `NEXT_PUBLIC_DEFAULT_LOCALE=zh`, unprefixed routes without a signed-in `user_metadata.locale` resolve to `'zh'`, and explicit `/en/...` switches back to English cleanly.
- **API (`apps/api/src/shared/locale.ts`)**: Shared pure helper `resolveUserLocale({ userLocale, inviterLocale, explicitLocale })` with strict 3-tier precedence:
  1. Explicit request / user `user_metadata.locale` (or inviter locale for unauthenticated invitee)
  2. `process.env.KORTIX_DEFAULT_LOCALE` (validated, defaults to `'en'`)
  3. Fallback `'en'`

### 1.3 Catalog Integrity & Pre-Commit Hook Compliance
- **Key-Order Preservation**: Every edit to `apps/web/translations/*.json` MUST modify values in place or append new keys at the end of their target namespace object without reordering any existing keys. Verify with `node apps/web/scripts/i18n-catalogs.mjs check --base=8548590257`.
- **9-Locale Parity**: Whenever a new translation key is added to `apps/web/translations/en.json`, it MUST also be added to all 9 catalogs (`en, de, es, fr, it, ja, pt, sr, zh`) — `zh.json` gets idiomatic Simplified Chinese per [glossary.md](./glossary.md), other non-EN catalogs keep parity without empty values or placeholder mismatches.
- **`@kortix/ui` Generated Artifacts**: After adding keys used by `packages/ui`, run `pnpm --filter @kortix/ui gen-i18n-catalog` (and `pnpm --filter @kortix/ui build:styles` if CSS changed) and stage `packages/ui/src/i18n/en.ts`.
- **Primitives Bundle Hygiene**: Lightweight `packages/ui/src/primitives/*` components MUST NOT import `@kortix/ui/i18n` directly (which pulls 653 KB `en.ts`); extend `UiStrings` on `UiProvider` and wire translations in `apps/web/src/components/kortix-ui-provider.tsx`. Heavy/lazy primitives (`mermaid-renderer`, `glyph-picker`, `emoji-picker`, `phone-input`) may use `UiStrings` or `useTranslations` as documented in [specs/phase-1-spec.md](./specs/phase-1-spec.md).
- **`@kortix/sdk` Immutability**: Do NOT bump `packages/sdk/package.json` version, do NOT rename/delete any exported value or type, and do NOT import React/i18n in SDK core.

### 1.4 Automated Chinese Quality Gate (`Build the Lever`)
- Add `apps/web/scripts/audit-zh-quality.mjs` + unit tests verifying:
  1. Zero ICU plural errors in `zh.json` (integrating with `zh-plurals.test.mjs`).
  2. Zero untranslated English UI strings in `zh.json` across product namespaces (catches `<4`-word strings and `{placeholder}` strings missed by `audit-i18n.mjs`, backed by a small explicit technical-allowlist for brands/code/abbreviations).
  3. Glossary enforcement: zero `沙盒`, zero legacy `代理` where EN says `agent` (outside legitimate network-proxy `代理服务器`/`反向代理` contexts), zero `点数` where EN says `credits`, zero `工件` where EN says `artifact`, and exact `技能 (Skill)` format whenever EN refers to the Skill concept.
  4. Exact ICU placeholder parity between `en.json` and `zh.json`.

## 2. Verification Strategy (Zero-Server 4-Layer Pyramid)

Because browser automation is actively running on `/mnt/d/CompanyOS` and RAM is constrained, **no dev server or browser automation is started**. Every phase passes 4 independent layers before moving to the next phase:

1. **Layer 1 — Static & Catalog Contracts**:
   - `node apps/web/scripts/i18n-catalogs.mjs check --base=8548590257`
   - `node apps/web/scripts/zh-plurals.test.mjs`
   - `node apps/web/scripts/audit-i18n.mjs` (0 hardcoded findings in `packages/ui/src` and non-excluded `apps/web/src`)
   - `node apps/web/scripts/audit-zh-quality.mjs`
   - `node scripts/audit-explicit-language.mjs`
   - `node packages/ui/scripts/gen-i18n-catalog.mjs --check`
   - `bun test tests/unit/no-docs-tree.test.ts`
2. **Layer 2 — Targeted TDD Unit & Component Tests (`bun test` / `vitest` + `happy-dom`)**:
   - Written test-first for every behavioral change (language switchers, `NEXT_PUBLIC_DEFAULT_LOCALE`, `settings-search` in `zh`, CN/Harness UI in `zh`, CN IM cards in `zh`, `session-title-generate` prompt, Electron shell i18n, API email/push/default workspace locale resolution, Chrome extension `_locales/zh_CN`, Mobile `t()` rendering & picker, Public Home `zh` rendering).
3. **Layer 3 — Serial T0 Package Typecheck & Lint**:
   - Run `typecheck` serially (never concurrent `tsgo` invocations) only on touched packages.
4. **Layer 4 — Neon Independent Acceptance Audit**:
   - A dedicated Neon verifier inspects real `git diff`, checks Chinese copy quality & glossary compliance, re-runs all phase acceptance commands from scratch, and records explicit `PASS` / `ISSUES` verdict in `acceptance/phase-<n>-acceptance.md`.

## 3. Swarm Execution DAG

```text
[Phase 1: Hydrogen Parallel Workers]
  ├── p1-zh-catalog     : apps/web/translations/zh.json (2 ICU fixes, ~220 untranslated keys, glossary convergence) + audit-zh-quality.mjs
  ├── p1-ui-cn-harness  : packages/ui/src/{customize,session,workspace/admin/settings-search.ts,files/renderers/pptx-i18n.ts} + packages/shared/src/connector-sections.ts
  ├── p1-ui-primitives  : packages/ui/src/{primitives,providers/ui-provider.tsx,workspace/sidebar,workspace/review,internal,changes,apps,access}
  ├── p1-web-switchers  : apps/web/src/{i18n,middleware.ts,hooks/use-language.ts,components/kortix-ui-provider.tsx,features/auth,user-menu,command-palette,6 setError} + audit-explicit-language.mjs
  └── p1-api-cn-im      : apps/api/src/channels/{feishu,dingtalk,wecom} + apps/api/src/projects/session-title-generate.ts
           │
           ▼
  [p1-integrator (Hydrogen)]: reconcile new keys across 9 catalogs + gen-i18n-catalog + verify all Phase 1 tests
           │
           ▼
  [p1-verifier (Neon)]: Phase 1 Acceptance Gate (zero-server 4-layer audit)
           │
           ▼
[Phase 2: Hydrogen Parallel Workers]
  ├── p2-electron-ext   : apps/desktop-electron (~100 shell strings) + apps/chrome-extension (_locales/{en,zh_CN} ~110 strings)
  └── p2-api-messaging  : apps/api/src/{shared/locale.ts,auth/send-email-hook,accounts/email.ts,accounts/core/account-name.ts,notifications,billing} + packages/voice/src/lang.ts + packages/shared/src/preview-state-page.ts
           │
           ▼
  [p2-verifier (Neon)]: Phase 2 Acceptance Gate
           │
           ▼
[Phase 3: Hydrogen Parallel Workers]
  ├── p3-mobile-i18n    : apps/mobile (fix zh.json gaps, wire ~131 TSX files across session/pages/review/kortix/files/schedules/drawer, enable LANGUAGE_PICKER_ENABLED=true)
  └── p3-web-home       : apps/web public Home landing + components/home/{navbar,footer,product-menu} (EXCLUDING /enterprise, /pricing, /legal, /contact, /security, /self-hosted)
           │
           ▼
  [p3-verifier (Neon)]: Phase 3 Acceptance Gate + Final Whole-Branch Sign-Off
```
