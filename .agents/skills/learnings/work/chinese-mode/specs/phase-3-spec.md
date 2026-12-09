# Phase 3 Spec: Mobile (`apps/mobile`) Full Chinese Mode & Public Web Home Chrome

## 1. Objective

Complete full Chinese mode coverage for the mobile app (`apps/mobile`) with the language picker enabled, and localize the public web Home landing page and shared public Navbar/Footer/ProductMenu (with a visible explicit language switcher) while strictly keeping Enterprise, Pricing, Legal, Contact, Security, and Self-Hosted marketing pages in English.

## 2. Workstreams & Non-Overlapping File Ownership

### Stream 3A — `p3-mobile-i18n` (`apps/mobile`)
- **Owns**:
  - `apps/mobile/locales/{en,zh,de,es,fr,it,ja,pt}.json` (keep key parity across all 8 mobile catalogs; `zh.json` gets full idiomatic Simplified Chinese per [glossary.md](../glossary.md))
  - `apps/mobile/lib/utils/locale-config.ts` (flip `LANGUAGE_PICKER_ENABLED = true`)
  - `apps/mobile/app/**` & `apps/mobile/components/**` (~131 TSX files with ~483 hardcoded English strings across `components/session`, `components/pages`, `components/review`, `components/kortix`, `components/files`, `components/schedules`, `components/auth`, `components/menu`, etc.)
- **Deliverables**:
  1. Fix `apps/mobile/locales/zh.json`: add missing `account.logOut` (`退出登录`) and translate all 34 untranslated English keys (`auth.guest.*`, `auth.drawer.*`, `menu.*`, `agents.*`, `quickActions.*`).
  2. Apply locked glossary across `apps/mobile/locales/zh.json` (`技能 (Skill)`, `智能体`, `沙箱`, `积分`, `产物`, `云盘`, `机器人`, `渠道`, `工作区`, `会话`, `连接器`, `定时任务`).
  3. Wire all remaining user-visible hardcoded English strings across `apps/mobile/app/**` and `apps/mobile/components/**` to `useTranslation()` (`t(...)`), adding new keys cleanly to `en.json` + `zh.json` (+ other 6 mobile locale catalogs for parity).
  4. Enable `LANGUAGE_PICKER_ENABLED = true` in `apps/mobile/lib/utils/locale-config.ts` so mobile users can switch directly to `中文` in Settings → Language (persisting to `user_metadata.locale`).
  5. **TDD Tests**:
     - Existing 13 `apps/mobile/locales/*-keys.test.ts` must all pass.
     - Add `apps/mobile/locales/zh-completeness.test.ts` asserting `LANGUAGE_PICKER_ENABLED === true`, 0 missing keys vs `en.json` (accounting for CLDR `zh` plurals), 0 untranslated English product strings in `zh.json`, placeholder parity, and `技能 (Skill)` / glossary compliance.
     - Add targeted component render tests verifying core mobile screens (`language.tsx`, session/pages/review/drawer components) render Chinese under `zh`.

### Stream 3B — `p3-web-home` (`apps/web` Public Home Landing & Shared Public Navigation Chrome)
- **Owns**:
  - `apps/web/src/components/home/{navbar.tsx,footer.tsx,product-menu.tsx}` (add visible explicit `<LanguageSwitcher />` in public header & footer; localize all navigation, dropdowns, and footer chrome)
  - `apps/web/src/app/[locale]/(public)/page.tsx` and the Home landing sections under `apps/web/src/features/marketing/` used specifically by the `/` (`/zh`) Home page!
  - `apps/web/translations/*.json` (append new `homeLanding.*` / `publicNav.*` keys cleanly in-place without reordering existing keys)
  - Update `apps/web/scripts/audit-i18n.mjs` exclusion list to **remove** the newly localized Home/Navbar/Footer/ProductMenu files from the English-only exemption while keeping Enterprise/Pricing/Legal/Contact/Security/Self-Hosted exempted!
- **Strict Exclusion Guard (Per User Decision)**:
  - **DO NOT** translate or touch `/enterprise`, `/pricing`, `/legal/*`, `/contact`, `/security`, `/self-hosted` pages or their dedicated marketing sections.
  - **DO NOT** translate `packages/shared/src/audit-{route,event}-labels.ts`.
  - Brand names (`Kortix`, `My Kortix`, `Harness`, `MCP`, partner logos) remain original.
- **TDD Tests**:
  - `apps/web/src/components/home/public-nav-zh.test.tsx` (verify Navbar, ProductMenu, Footer render Chinese under `zh` and expose explicit language switcher navigating between `/` and `/zh`)
  - `apps/web/src/app/[locale]/(public)/home-zh.test.tsx` (verify Home landing hero/sections render Chinese under `zh` with zero English leaks in localized sections, while `/pricing`, `/enterprise`, `/legal`, `/contact` remain untouched)
  - Re-verify `apps/web/src/i18n/marketing-release.test.ts`, `i18n-catalogs.mjs check`, `audit-zh-quality.mjs`, and `audit-explicit-language.mjs`.
