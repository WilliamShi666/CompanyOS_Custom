import { describe, expect, test } from 'bun:test';
import { readFileSync } from '@/i18n/test-source';
import { CompareTable } from '@/features/marketing/pricing/compare-table';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { join } from 'node:path';

import { PLAN_BONUS_STEPS } from '@kortix/ui/internal/billing/compute-pricing';

import { PRICING_FEATURE_COUNTS, PRICING_PLANS } from './pricing-plans';

const root = join(import.meta.dir, '../../..');
const locales = ['en', 'de', 'it', 'zh', 'ja', 'pt', 'fr', 'es', 'sr'] as const;

type PricingCatalog = {
  billing: {
    pricing: {
      headline: string;
      plans: Record<string, Record<string, string>>;
      faq: Record<string, { question: string; answer: string }>;
      models: Record<string, any>;
    };
    credits: { planCard: { rate: string } };
  };
};

function catalog(locale: string): PricingCatalog {
  return JSON.parse(readFileSync(join(root, `translations/${locale}.json`), 'utf8'));
}

const english = catalog('en');
const pageSource = readFileSync(
  join(root, 'src/app/[locale]/(public)/(marketing)/pricing/page.tsx'),
  'utf8',
);

describe('pricing copy', () => {
  test('PRICING_PLANS (server-rendered SEO copy) equals the English catalog', () => {
    for (const plan of PRICING_PLANS) {
      const entry = english.billing.pricing.plans[plan.id];
      expect(entry.name).toBe(plan.name);
      expect(entry.note).toBe(plan.note);
      if (plan.unit) expect(entry.unit).toBe(plan.unit);
      if (plan.id === 'enterprise') expect(entry.price).toBe(plan.price);
      expect(plan.features).toEqual(
        Array.from({ length: PRICING_FEATURE_COUNTS[plan.id] }, (_, i) => entry[`f${i + 1}`]),
      );
      expect(entry[`f${PRICING_FEATURE_COUNTS[plan.id] + 1}`]).toBeUndefined();
    }
  });

  test('there are three plans: free, credits, enterprise', () => {
    expect(PRICING_PLANS.map((plan) => plan.id)).toEqual(['free', 'credits', 'enterprise']);
  });

  test('every FAQ id the page renders exists in every locale', () => {
    const faqIds = Object.keys(english.billing.pricing.faq);
    for (const id of faqIds) expect(pageSource).toContain(`'${id}'`);
    for (const locale of locales) {
      const faq = catalog(locale).billing.pricing.faq;
      expect(Object.keys(faq).sort()).toEqual([...faqIds].sort());
    }
  });

  test('no seat or per-user pricing in any plan, headline or FAQ answer, in English', () => {
    const copy = JSON.stringify(english.billing.pricing.headline) + JSON.stringify(PRICING_PLANS);
    expect(copy.toLowerCase()).not.toMatch(/per[- ]seat|\bseats?\b|per user|per member/);
    // The one allowed mention: the FAQ that tells a per-seat customer what became of their plan.
    for (const [id, item] of Object.entries(english.billing.pricing.faq)) {
      if (id === 'existing') continue;
      expect(`${item.question} ${item.answer}`.toLowerCase()).not.toMatch(/per[- ]seat|\bseats?\b/);
    }
  });

  test('the Free answer states the first-workspace rule from the facts: no workspace cap, no managed models on Free', () => {
    // Free has no workspace cap: only a person's first workspace gets the
    // monthly credits (review finding 33). Free has no managed models
    // (plan-catalog.ts: managedModels false on Free).
    for (const locale of locales) {
      expect(catalog(locale).billing.pricing.faq.free.answer).toContain('{freeCredits}');
    }
    const answer = english.billing.pricing.faq.free.answer;
    expect(answer).toContain('on your first workspace');
    expect(answer).not.toMatch(/\b(1|one) workspace\b/i);
    expect(answer.replace('Kortix-managed models need Credits', '')).not.toMatch(/managed models/i);
  });

  test('the credit rate is stated as 1 credit = $0.01', () => {
    expect(english.billing.credits.planCard.rate).toContain('1 credit = $0.01');
    expect(english.billing.pricing.faq.credit.answer).toContain('1 credit is $0.01');
  });

  test('the FAQ states the tier range and the volume bonus from compute-pricing, and names no tier most popular', () => {
    for (const locale of locales) {
      const answer = catalog(locale).billing.pricing.faq.amounts.answer;
      for (const token of ['{minUsd}', '{minCredits}', '{maxUsd}', '{maxCredits}', '{firstBonus}', '{firstBonusUsd}', '{topBonus}', '{topBonusUsd}']) {
        expect(answer).toContain(token);
      }
    }
    const answer = english.billing.pricing.faq.amounts.answer;
    expect(answer).not.toContain('most popular');
    expect(answer).toContain('more credits per dollar');
  });

  test('the Credits card names the top plan bonus that compute-pricing grants', () => {
    const top = Math.max(...PLAN_BONUS_STEPS.map((step) => step.percent));
    expect(PRICING_PLANS.find((plan) => plan.id === 'credits')!.features).toContain(`Up to ${top}% bonus credits on bigger tiers`);
  });

  test('the FAQ answers what happened to existing plans and to members', () => {
    expect(english.billing.pricing.faq.existing.answer).toContain('same monthly price');
    expect(english.billing.pricing.faq.members.answer).toContain('free and unlimited');
    expect(english.billing.pricing.faq.rollover.answer).toContain('roll over for one month');
  });

  // billing/services/byok-fee.ts: BYOK_FEE_FREE_MONTHLY_USD = 1000, BYOK_FEE_PERCENT = 5 (KRTX-5216).
  test('models are separate from computer hours: BYOK fee allowance, ChatGPT and Kortix models', () => {
    const models = english.billing.pricing.models;
    expect(models.keys.body).toContain('first $1,000 of list-price usage per UTC calendar month, then charges 5% per request');
    expect(models.chatgpt.body).toContain('Running computer and storage charges still apply');
    expect(models.kortix.body).toContain('{fee}% platform fee');
    const answer = english.billing.pricing.faq.models.answer;
    expect(answer).toContain('{fee}% platform fee');
    expect(answer.match(/storage charges still apply/g)).toHaveLength(1);
  });

  // resolve-billing.ts `paysForManagedModels`: the free family never gets managed
  // models, so the Free card must say what sending needs (KRTX-4494).
  test('the Free plan states models run on your own key, and managed models are paid', () => {
    const free = PRICING_PLANS.find((plan) => plan.id === 'free');
    if (!free) throw new Error('the Free plan card is missing from PRICING_PLANS');
    const features = free.features.join(' ');
    expect(features).toContain('Models run on your own API key or ChatGPT subscription');
    expect(features).toContain('Managed models are on the Credits plan only');
    expect(features).not.toContain('premium model');
    expect(english.billing.pricing.faq.free.answer).toContain('Kortix-managed models need Credits');
  });

  test('the compare table renders managed models off for Free, and names no retired model', () => {
    const html = renderToStaticMarkup(createElement(CompareTable, { plans: PRICING_PLANS, locale: 'en' }));
    // The row's three data cells read as the screen-reader marks, in plan order: Free, Credits, Enterprise.
    const row = html
      .split('<tr')
      .find((segment) => segment.includes('Managed models: DeepSeek, GLM'));
    if (!row) throw new Error('the Managed models row is missing from the rendered compare table');
    const marks = [...row.matchAll(/>(Included|Not included)</g)].map((m) => m[1]);
    expect(marks).toEqual(['Not included', 'Included', 'Included']);
    expect(html).not.toContain('Kimi');
  });

  test('the mid-month FAQ sends people to a bigger tier: self-serve Credits sells no top-ups (plan-catalog.ts)', () => {
    expect(english.billing.pricing.faq.topup.answer).toContain('raise your monthly tier');
    expect(english.billing.pricing.faq.topup.answer).toContain('Enterprise');
    for (const locale of locales) {
      expect(catalog(locale).billing.pricing.faq.topup.answer).not.toMatch(/\{(smallest|largest)Bonus/);
    }
    expect(JSON.stringify(PRICING_PLANS)).not.toMatch(/top up any time/i);
  });
});
