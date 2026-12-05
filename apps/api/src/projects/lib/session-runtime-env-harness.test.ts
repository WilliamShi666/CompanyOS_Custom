import { describe, expect, test } from 'bun:test';
import { HARNESS_IDS, type HarnessId } from '@kortix/api-contract';
import {
  filterModelsForHarness,
  wireApisForModel,
} from '../../llm-gateway/models/wire-apis';
import { aicodewithCatalog } from '../../llm-gateway/providers/aicodewith';
import { harnessConflicts } from '../session-lifecycle/idempotency-conflicts';
import { SessionCreateInputSchema, SessionSchema } from './app';
import {
  checkModelCompatibilityWithHarness,
  parseSessionHarnessCreate,
  patchRejectsHarnessMutation,
} from './session-harness';
import { buildSessionRuntimeEnv } from './session-runtime-env';

const BASE_INPUT = {
  projectId: 'proj-1',
  sessionId: 'sess-1',
  repoUrl: 'https://example.test/acme/repo.git',
  baseRef: 'main',
  agentName: 'default',
  apiUrl: 'https://api.kortix.test/v1',
  piPackages: ['npm:pi-web-access@0.30.0'],
  piPackagesBundle: {
    digest: 'a'.repeat(64),
    url: 'https://bucket.example/pi-packages/x.tar.gz',
    fallbackUrl: 'https://bucket.example/pi-packages/x.node_modules.tar.gz',
  },
  piCodemode: 'only' as const,
  piContext: 'summary' as const,
};

describe('buildSessionRuntimeEnv — harness & pi-var suppression', () => {
  test('defaults to KORTIX_HARNESS=pi and emits pi-only vars and omits empty KORTIX_HARNESS_OPTIONS', () => {
    const env = buildSessionRuntimeEnv(BASE_INPUT);
    expect(env.KORTIX_HARNESS).toBe('pi');
    expect(env).not.toHaveProperty('KORTIX_HARNESS_OPTIONS');
    expect(env.KORTIX_PI_PACKAGES).toBe(JSON.stringify(BASE_INPUT.piPackages));
    expect(env.KORTIX_PI_PACKAGES_BUNDLE_URL).toBe(BASE_INPUT.piPackagesBundle.url);
    expect(env.KORTIX_PI_PACKAGES_FALLBACK_URL).toBe(BASE_INPUT.piPackagesBundle.fallbackUrl);
    expect(env.KORTIX_PI_PACKAGES_BUNDLE_DIGEST).toBe(BASE_INPUT.piPackagesBundle.digest);
    expect(env.KORTIX_PI_CODEMODE).toBe('only');
    expect(env.KORTIX_PI_CONTEXT).toBe('summary');

    expect(buildSessionRuntimeEnv({ ...BASE_INPUT, harnessOptions: {} })).not.toHaveProperty(
      'KORTIX_HARNESS_OPTIONS',
    );
  });

  test('injects KORTIX_HARNESS_OPTIONS as JSON when non-empty', () => {
    const env = buildSessionRuntimeEnv({
      ...BASE_INPUT,
      harness: 'claude-code',
      harnessOptions: { permission_mode: 'acceptEdits', max_turns: 25 },
    });
    expect(env.KORTIX_HARNESS).toBe('claude-code');
    expect(JSON.parse(env.KORTIX_HARNESS_OPTIONS!)).toEqual({
      permission_mode: 'acceptEdits',
      max_turns: 25,
    });
  });

  test('pi-minimal suppresses packages and codemode but allows KORTIX_PI_CONTEXT', () => {
    const env = buildSessionRuntimeEnv({
      ...BASE_INPUT,
      harness: 'pi-minimal',
      harnessOptions: { context: 'summary' },
    });
    expect(env.KORTIX_HARNESS).toBe('pi-minimal');
    expect(env.KORTIX_PI_CONTEXT).toBe('summary');
    expect(env).not.toHaveProperty('KORTIX_PI_PACKAGES');
    expect(env).not.toHaveProperty('KORTIX_PI_PACKAGES_BUNDLE_URL');
    expect(env).not.toHaveProperty('KORTIX_PI_PACKAGES_FALLBACK_URL');
    expect(env).not.toHaveProperty('KORTIX_PI_PACKAGES_BUNDLE_DIGEST');
    expect(env).not.toHaveProperty('KORTIX_PI_CODEMODE');
  });

  test.each<HarnessId>(['claude-code', 'codex', 'deepseek-harness', 'hermes'])(
    '%s suppresses all pi-only vars including KORTIX_PI_CONTEXT',
    (harness) => {
      const env = buildSessionRuntimeEnv({ ...BASE_INPUT, harness });
      expect(env.KORTIX_HARNESS).toBe(harness);
      expect(env).not.toHaveProperty('KORTIX_PI_PACKAGES');
      expect(env).not.toHaveProperty('KORTIX_PI_PACKAGES_BUNDLE_URL');
      expect(env).not.toHaveProperty('KORTIX_PI_PACKAGES_FALLBACK_URL');
      expect(env).not.toHaveProperty('KORTIX_PI_PACKAGES_BUNDLE_DIGEST');
      expect(env).not.toHaveProperty('KORTIX_PI_CODEMODE');
      expect(env).not.toHaveProperty('KORTIX_PI_CONTEXT');
    },
  );
});

describe('session harness validation, compatibility & immutability', () => {
  test('validates harness and strict harness_options', () => {
    expect(parseSessionHarnessCreate({})).toEqual({
      ok: true,
      harness: 'pi',
      harnessOptions: {},
    });

    expect(
      parseSessionHarnessCreate({
        harness: 'deepseek-harness',
        harness_options: { mode: 'code', plugins: ['dsh-agent-teams'] },
      }),
    ).toEqual({
      ok: true,
      harness: 'deepseek-harness',
      harnessOptions: { mode: 'code', plugins: ['dsh-agent-teams'] },
    });

    const badHarness = parseSessionHarnessCreate({ harness: 'unknown-harness' });
    expect(badHarness).toMatchObject({ ok: false, status: 400, body: { code: 'invalid_harness' } });

    const badOpts = parseSessionHarnessCreate({
      harness: 'claude-code',
      harness_options: { unexpected_flag: true },
    });
    expect(badOpts).toMatchObject({ ok: false, status: 400, body: { code: 'invalid_harness_options' } });

    const unpinnedPlugin = parseSessionHarnessCreate({
      harness: 'deepseek-harness',
      harness_options: { plugins: ['unpinned-plugin'] },
    });
    expect(unpinnedPlugin).toMatchObject({ ok: false, status: 400, body: { code: 'invalid_harness_options' } });
  });

  test('enforces model compatibility with harness wire APIs', () => {
    // claude-code accepts both Claude models and universal non-Claude gateway models.
    expect(
      checkModelCompatibilityWithHarness({ harness: 'claude-code', model: 'aicodewith/claude-sonnet-4-6' }),
    ).toEqual({ ok: true });
    expect(
      checkModelCompatibilityWithHarness({ harness: 'claude-code', model: 'claude-agent/opus' }),
    ).toEqual({ ok: true });
    expect(
      checkModelCompatibilityWithHarness({ harness: 'claude-code', model: 'aicodewith/deepseek-chat' }),
    ).toEqual({ ok: true });
    expect(
      checkModelCompatibilityWithHarness({ harness: 'claude-code', model: 'codex/gpt-5.3-codex' }),
    ).toEqual({ ok: true });

    // Non-Claude harnesses accept non-Claude gateway models across the board.
    for (const h of ['pi', 'pi-minimal', 'codex', 'deepseek-harness', 'hermes'] as const) {
      expect(
        checkModelCompatibilityWithHarness({ harness: h, model: 'aicodewith/gpt-5.3-codex' }),
      ).toEqual({ ok: true });
      expect(
        checkModelCompatibilityWithHarness({ harness: h, model: 'aicodewith/deepseek-chat' }),
      ).toEqual({ ok: true });
    }

    // Claude models are disallowed on all non-claude-code harnesses.
    for (const h of ['pi', 'pi-minimal', 'codex', 'deepseek-harness', 'hermes'] as const) {
      const rejected = checkModelCompatibilityWithHarness({
        harness: h,
        model: 'aicodewith/claude-opus-4-6',
      });
      expect(rejected).toMatchObject({ ok: false, status: 400, body: { code: 'model_incompatible_with_harness' } });
      if (!rejected.ok) {
        const suggestions = rejected.body.compatible_models as string[];
        expect(Array.isArray(suggestions)).toBe(true);
        expect(suggestions.length).toBeGreaterThan(0);
        expect(suggestions.every((id) => checkModelCompatibilityWithHarness({ harness: h, model: id }).ok)).toBe(true);
      }

      expect(
        checkModelCompatibilityWithHarness({ harness: h, model: 'claude-agent/opus' }),
      ).toMatchObject({ ok: false, status: 400, body: { code: 'model_incompatible_with_harness' } });
    }

    // Unknown model ids defer to normal model validation.
    expect(
      checkModelCompatibilityWithHarness({ harness: 'claude-code', model: 'nonexistent/model' }),
    ).toEqual({ ok: true });
  });

  test('rejects PATCH attempts to mutate harness in body or metadata', () => {
    expect(patchRejectsHarnessMutation({ harness: 'codex' })).toEqual({
      error: 'Harness is immutable after session creation',
      code: 'harness_immutable',
    });
    expect(patchRejectsHarnessMutation({ metadata: { harness: 'codex' } })).toEqual({
      error: 'Harness is immutable after session creation',
      code: 'harness_immutable',
    });
    expect(patchRejectsHarnessMutation({ name: 'Renamed', metadata: { note: 'ok' } })).toBeNull();
  });

  test('detects idempotency harness conflicts', () => {
    expect(harnessConflicts(undefined, undefined)).toBe(false);
    expect(harnessConflicts(undefined, 'pi')).toBe(false);
    expect(harnessConflicts('pi', undefined)).toBe(false);
    expect(harnessConflicts('codex', 'codex')).toBe(false);
    expect(harnessConflicts(undefined, 'codex')).toBe(true);
    expect(harnessConflicts('pi', 'claude-code')).toBe(true);
  });

  test('SessionCreateInputSchema and SessionSchema accept harness and harness_options', () => {
    for (const h of HARNESS_IDS) {
      expect(
        SessionCreateInputSchema.safeParse({ harness: h, harness_options: {} }).success,
      ).toBe(true);
    }
    expect(
      SessionCreateInputSchema.safeParse({ harness: 'not-a-harness' }).success,
    ).toBe(false);
    expect(SessionSchema.shape.harness).toBeDefined();
    expect(SessionSchema.shape.harness_options).toBeDefined();
  });

  test('filterModelsForHarness filters catalog entries by wire_apis', () => {
    const catalog = aicodewithCatalog();
    const allIds = Object.keys(catalog);
    const nonClaudeIds = allIds.filter((id) => !id.startsWith('aicodewith/claude-'));
    const claudeIds = allIds.filter((id) => id.startsWith('aicodewith/claude-'));
    expect(claudeIds.length).toBeGreaterThan(0);
    expect(nonClaudeIds.length).toBeGreaterThan(0);

    // claude-code runs Claude + all universal non-Claude gateway models.
    expect(Object.keys(filterModelsForHarness(catalog, 'claude-code'))).toEqual(allIds);

    // Non-claude-code harnesses exclude Claude models and keep all non-Claude models.
    for (const h of ['pi', 'pi-minimal', 'codex', 'deepseek-harness', 'hermes'] as const) {
      expect(Object.keys(filterModelsForHarness(catalog, h))).toEqual(nonClaudeIds);
    }

    expect(wireApisForModel('aicodewith/claude-opus-4-6')).toEqual(['anthropic-messages']);
    expect(wireApisForModel('aicodewith/deepseek-chat')).toEqual([
      'openai-chat',
      'openai-responses',
      'anthropic-messages',
    ]);
  });
});
