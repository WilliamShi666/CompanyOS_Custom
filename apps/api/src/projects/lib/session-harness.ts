import {
  HARNESS_REGISTRY,
  type HarnessId,
  HarnessIdSchema,
  type WireDialect,
  isModelCompatibleWithHarness,
  validateHarnessOptions,
} from '@kortix/api-contract';
import { gatewayModelCatalog } from '../../llm-gateway/models/catalog-models';
import { compatibleModelIdsForHarness, wireApisForModel } from '../../llm-gateway/models/wire-apis';

export type HarnessValidationError = {
  status: 400;
  body: Record<string, unknown>;
};

export function parseSessionHarnessCreate(input: {
  harness?: unknown;
  harness_options?: unknown;
}):
  | { ok: true; harness: HarnessId; harnessOptions: Record<string, unknown> }
  | ({ ok: false } & HarnessValidationError) {
  let harness: HarnessId = 'pi';
  if (input.harness !== undefined) {
    const parsed = HarnessIdSchema.safeParse(input.harness);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        body: { error: `Invalid harness: ${String(input.harness)}`, code: 'invalid_harness' },
      };
    }
    harness = parsed.data;
  }

  const optionsResult = validateHarnessOptions(harness, input.harness_options);
  if (!optionsResult.success) {
    return {
      ok: false,
      status: 400,
      body: {
        error: optionsResult.error.issues.map((i) => i.message).join('; ') || 'Invalid harness_options',
        code: 'invalid_harness_options',
      },
    };
  }

  return { ok: true, harness, harnessOptions: optionsResult.data };
}

export function checkModelCompatibilityWithHarness(input: {
  harness: HarnessId;
  model: string | null | undefined;
  projectId?: string;
  customProviderIds?: ReadonlySet<string>;
  catalogModels?: Record<string, { provider?: string; wire_apis?: readonly WireDialect[]; enabled?: boolean; available?: boolean }>;
}): { ok: true } | ({ ok: false } & HarnessValidationError) {
  if (!input.model) return { ok: true };
  const wireApis = wireApisForModel(input.model, { customProviderIds: input.customProviderIds });
  if (wireApis !== null && !isModelCompatibleWithHarness(input.harness, wireApis)) {
    const supportedApis: readonly WireDialect[] = HARNESS_REGISTRY[input.harness].supportedApis;
    const compatibleModels = compatibleModelIdsForHarness(
      input.catalogModels ?? gatewayModelCatalog(input.projectId ?? 'compat'),
      input.harness,
    );
    return {
      ok: false,
      status: 400,
      body: {
        error: `Model "${input.model}" is not compatible with harness "${input.harness}"`,
        code: 'model_incompatible_with_harness',
        harness: input.harness,
        supported_apis: supportedApis,
        compatible_models: compatibleModels,
      },
    };
  }
  return { ok: true };
}

/**
 * Default harness options for autonomous background Goal sessions (`unattended` + `goal_id`).
 *
 * Interactive sessions keep explicit defaults (returns `{}`). Background Goal sessions on
 * `hermes` default `approval_policy` to `'accept-edits'` so autonomous owner and verifier
 * runs do not deadlock on interactive `Approve edit` prompts when writing goal files or
 * verification evidence, while explicit agent (`kortix.yaml`) or caller `harness_options`
 * always override this default.
 */
export function goalAutonomousHarnessDefaults(
  harness: HarnessId,
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!metadata) return {};
  const isUnattended = metadata.unattended === true || metadata.unattended === 'true';
  const hasGoalId = typeof metadata.goal_id === 'string' && metadata.goal_id.trim().length > 0;
  if (!isUnattended || !hasGoalId) return {};
  if (harness === 'hermes') {
    return { approval_policy: 'accept-edits' };
  }
  return {};
}

export function patchRejectsHarnessMutation(
  body: Record<string, unknown>,
): { error: string; code: 'harness_immutable' } | null {
  const hasTopLevel = Object.prototype.hasOwnProperty.call(body, 'harness');
  const metadata = body.metadata;
  const hasMetadata =
    Boolean(metadata) &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    Object.prototype.hasOwnProperty.call(metadata, 'harness');

  if (hasTopLevel || hasMetadata) {
    return {
      error: 'Harness is immutable after session creation',
      code: 'harness_immutable',
    };
  }
  return null;
}
