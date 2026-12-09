# Chinese Mode Terminology Glossary & Boundary

Canonical Simplified Chinese (`zh`) terminology for all UI copy, translation catalogs, emails, notifications, and automated quality checks.

## 1. Locked Core Product Terms

| English Term | Canonical Chinese | Rules & Forbidden Variants |
|---|---|---|
| **Skill** | **`技能 (Skill)`** | Exact format: single ASCII half-width space + capitalized `Skill` in ASCII parentheses. Mandatory on all nav items, headings, buttons, tabs, badges, form labels, and concept mentions in copy. Never write `技能(skill)`, `技能（Skill）`, or bare `技能` when referring to the Kortix Skill entity. |
| **Agent** | **智能体** | Unify legacy `代理` and untranslated `Agent` in `zh.json` and UI components. Keep `Agentic Harness` only in explicit technical harness identifiers. |
| **Sandbox** | **沙箱** | Unify legacy `沙盒` → `沙箱` (aligned with `README.zh-CN.md` and `cn-sandbox`). |
| **Credits** | **积分** | Unify legacy `点数` and credit-as-currency `额度` → `积分`. Reserve `额度` strictly for `Quota` / `Limit`. |
| **Artifact** | **产物** | Unify legacy `工件` → `产物`. |
| **Drive** | **云盘** | Unify stray `Drive` / `驱动器` → `云盘`. |
| **Bot** | **机器人** | Use `机器人` across user-facing UI (e.g., `Kortix 机器人` / `机器人模板`). |
| **Channel** | **渠道** (external IM) / **频道** (Slack/Space) | Use `渠道` for external messaging channels (Feishu / DingTalk / WeCom / Telegram / WhatsApp / Email, matching `cn-ecosystem/glossary.md`). Keep `频道` strictly for Slack/Space channels. |
| **Workspace** | **工作区** | Never translate `workspace` as `项目` (enforced by `workspace-vocabulary.test.ts`). |
| **Project** | **项目** | Use strictly for Kortix Project entity. |
| **Session** | **会话** | Existing unified term. |
| **Connector** | **连接器** | Existing unified term. |
| **Trigger** | **触发器** | Existing unified term. |
| **Approval** | **审批** | Existing unified term. |
| **Change Request** | **变更请求** | Existing unified term. |
| **Schedule** | **定时任务** | Use consistently across web and mobile schedules. |

## 2. Locked CN Ecosystem Terms (Inherited from `cn-ecosystem/glossary.md`)

| English Term | Canonical Chinese |
|---|---|
| China Ecosystem | 中国生态（`zh` 纯中文；`en` 显示 `China Ecosystem`，不再写中英拼贴标题） |
| CN Connector | 国内连接器 |
| CN Channel | 国内渠道 |
| Managed MCP Plaza | 托管 MCP 广场 |
| Official Direct | 官方直连 |
| In-Process CN Adapter | 进程内国内适配 |
| Source Trust Badge | 来源信任标识 |
| Workspace Shared Credentials | 工作区共享凭据 |
| Member BYO Credentials | 成员自带凭据 |
| Bilingual Display Name | `zh` 显示纯中文名（如 `飞书`）；`en` 显示 `飞书 (Feishu)` |

## 3. Do NOT Translate (Keep Original Form)

1. **Product & Platform Brands**: `Kortix`, `My Kortix`, `Harness`, `Platinum`, `MCP`, `OAuth`, `API`, `Webhook`, `SDK`, `CLI`, `SSH`, `URL`, `JSON`, `YAML`, `Markdown`, `HTML`, `CSS`, `PDF`, `PPTX`, `CSV`.
2. **Harness & Model / Provider Names**: `PI`, `PI Minimal`, `Claude Code`, `Codex`, `DeepSeek Harness`, `Hermes`, `Claude`, `GPT`, `Gemini`, `DeepSeek`, `Qwen`, `Anthropic`, `OpenAI`, `GitHub`, `Slack`, `Linear`, `Notion`, `Stripe`, `Supabase`, and all model IDs in `packages/llm-catalog`.
3. **Code, Commands, Paths & Technical Tokens**: Shell commands (`kortix ...`, `pnpm ...`), file paths, env var names, HTTP status codes, JSON/YAML keys, structural enum values (`STRUCTURAL_PROPERTIES`: `kind`, `type`, `id`, `href`, `variant`, `icon`, `tone`, `status`).
4. **Explicitly Excluded Product Surfaces**:
   - Public Enterprise (`/enterprise`), Pricing (`/pricing`), Legal (`/legal/*`), Contact (`/contact`), Security (`/security`), Self-Hosted (`/self-hosted`) marketing pages.
   - Enterprise audit log labels (`packages/shared/src/audit-route-labels.ts`, `audit-event-labels.ts`).
   - Developer terminal apps (`apps/cli`, `apps/tui`), standalone recorder (`apps/capture`), white-label reference demos (`apps/white-label`, `packages/white-label-shared`), internal debug/lab/presentations/design-system routes.

## 4. Style & Typography Conventions

- Use Simplified Chinese (`zh-CN` / `zh`) exclusively; zero unintended Traditional Chinese characters.
- Add a single half-width space between Chinese characters and Latin/ASCII words or numbers where natural (e.g., `技能 (Skill)`、`已挂载 3 个文件夹`、`MCP 服务器`).
- Preserve all ICU placeholders (`{name}`, `{count}`) and tags (`<bold>...</bold>`) verbatim.
- For ICU `plural` in `zh`, use only CLDR-reachable categories (`other` and exact matches `=0`, `=1`; never unreachable `one`).
