/**
 * Product events from the web app. One typed funnel into PostHog — never a
 * bare `posthog.capture` at a call site — so event names stay a closed set and
 * the no-customer-data rule has one enforcement point: kinds, counts, sources
 * and our own route names only. File names, paths, URLs, titles, prompts and
 * anything a customer typed never go in properties.
 *
 * Business events that must not be lost to an ad blocker (account created,
 * project created, session created, message sent, checkout started, paid) are captured by the
 * API with the same distinct id (the Supabase user id). See
 * apps/api/src/shared/product-analytics.ts.
 */

import { getPostHog } from '@/lib/analytics/posthog-client';

/** Session panel and conversation UI, reported by `@kortix/ui` through setUiTelemetry. */
export const PANEL_EVENTS = [
  'panel_opened',
  'ready_chip_shown',
  'ready_chip_clicked',
  'deliverable_opened',
  'deliverable_downloaded',
  'deliverable_link_copied',
  'app_send_to_agent_clicked',
  'present_opened',
  'app_opened_new_tab',
  'image_copied',
  'panel_mode_switched',
  'conversation_density_switched',
  'genui_block',
] as const;

/** Acquisition journey in the browser: marketing CTA → auth. Checkout and payment are API events. */
export const JOURNEY_EVENTS = [
  /**
   * A sign-up call to action on a marketing page. `location`: page path. `source`, when the
   * page names its buttons: the button pressed (`story-<slug>-bar`, `story-<slug>-end`,
   * `stories-bar`).
   */
  'cta_signup_clicked',
  /** The browser landed after a finished sign-up or sign-in. `kind`, `method`. */
  'auth_completed',
  /**
   * The setup prompt went to the clipboard (Loopmaxxing's copy buttons). `template`: the
   * template the prompt names, else `none`. `method`: `button` or `key` (the page's C key).
   * `location`: page path. The CLI's `setup_started` is the next step of the funnel.
   */
  'setup_prompt_copied',
  /**
   * The homepage's "Set up with your coding agent" opened its dialog: once per click.
   * `source`: `homepage`. `page_path`: page path. `prompt_version`: `SETUP_PROMPT_VERSION`.
   * Names and properties come from `AGENT_SETUP_EVENTS` (`@kortix/shared/setup-guide`).
   */
  'agent_setup_cta_clicked',
  /**
   * The general-purpose setup prompt reached the clipboard, only after the write
   * succeeded. `source`: `homepage` (here) or `docs` (sent by the docs page's
   * `SetupPrompt`). `page_path`, `prompt_version` as above.
   */
  'agent_setup_prompt_copied',
  /**
   * The demo form was stored (`/api/demo-request` answered 2xx). `source`: the button that
   * opened it (`story-<slug>-end`, `stories-bar`, `pricing`). `qualified`: the company size
   * qualifies for a call, so the calendar shows next. `location`: page path. The row in
   * `kortix.contact_forms` is the count; this event splits requests by first-touch campaign.
   */
  'demo_requested',
  /** A call was booked in the demo form's calendar (Cal.com). `source`, `location` as above. */
  'demo_booked',
  /**
   * The demo form opened ("Book a call", "Talk to sales"). `source`: the button that opened it,
   * as above (`request-demo` when the caller names none). `location`: page path. With
   * `demo_requested` and `demo_booked` it makes the opened → requested → booked funnel.
   */
  'demo_opened',
  /**
   * A visitor reached part of a scroll story (`/stories/<slug>`) for the first time in this
   * page view. `story`: the slug. `percent`: 25, 50 or 75 of the way to the last frame, or 100
   * when the last frame (the title and both actions) shows. At most four per page view.
   */
  'story_progress',
] as const;

/** How fast the app shows its data, by country (PostHog adds it). See lib/analytics/screen-timing.ts. */
export const PERFORMANCE_EVENTS = [
  /**
   * A screen shows its data. `screen`: route template. `duration_ms`. `navigation`: `load`
   * (from the browser's navigation start) or `route` (from the in-app route change).
   * `fetches`: React Query fetches it took.
   */
  'screen_ready',
] as const;

/**
 * The billing modal (`features/billing/global-upgrade-modal.tsx`). The web often
 * refuses a blocked send itself and never calls the API, so `billing_gate_hit`
 * alone misses most blocks. Payments are API events.
 */
export const BILLING_EVENTS = [
  /**
   * The modal showed, once per open, when its view is known. `view`: plans | subscribe |
   * raise | plan | topup | payment_failed | member. `trigger`: what opened it
   * (`UpgradeTrigger`, else `unknown`). `billing_state`. `account_id` when known.
   */
  'billing_modal_shown',
  /**
   * A control in the modal was pressed. `action`: subscribe | raise | cut | keep |
   * continue_free | talk_to_sales | update_card | top_up_instead | switch_to_monthly |
   * copy_owner_link | portal. `view`, `trigger`, `billing_state`, `account_id`, and
   * `amount_usd` for a plan amount.
   */
  'billing_modal_clicked',
] as const;

export type PanelEvent = (typeof PANEL_EVENTS)[number];
export type JourneyEvent = (typeof JOURNEY_EVENTS)[number];
export type PerformanceEvent = (typeof PERFORMANCE_EVENTS)[number];
export type BillingEvent = (typeof BILLING_EVENTS)[number];
export type AnalyticsEvent = PanelEvent | JourneyEvent | PerformanceEvent | BillingEvent;

export function track(
  event: AnalyticsEvent,
  properties?: Record<string, string | number | boolean>,
  options?: {
    /**
     * The page may navigate away next (a Stripe redirect): send now, by beacon,
     * instead of in the next batch, which the navigation would drop.
     */
    beforeNavigation?: boolean;
  },
): void {
  if (typeof window === 'undefined') return;
  const sendNow = options?.beforeNavigation
    ? { send_instantly: true, transport: 'sendBeacon' as const }
    : undefined;
  getPostHog()
    .then((posthog) => posthog?.capture(event, properties, sendNow))
    .catch(() => {
      // Telemetry must never take a feature down with it.
    });
}
