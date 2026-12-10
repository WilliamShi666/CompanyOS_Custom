/**
 * Canonical harness registry shared across control plane, LLM gateway, SDK, and kortixd.
 *
 * Keep import-free beyond `zod`: kortixd bundles this file into its standalone binary.
 */
import { z } from 'zod';

export const HARNESS_IDS = [
  'pi',
  'pi-minimal',
  'claude-code',
  'codex',
  'deepseek-harness',
  'hermes',
] as const;
export const HarnessIdSchema = z.enum(HARNESS_IDS);
export type HarnessId = (typeof HARNESS_IDS)[number];

export const SUBAGENT_ISOLATION_MODES = ['separate', 'same', 'auto'] as const;
export const SubagentIsolationSchema = z.enum(SUBAGENT_ISOLATION_MODES);
export type SubagentIsolation = z.infer<typeof SubagentIsolationSchema>;

export const HERMES_APPROVAL_POLICIES = ['on-request', 'accept-edits', 'never'] as const;
export const HermesApprovalPolicySchema = z.enum(HERMES_APPROVAL_POLICIES);
export type HermesApprovalPolicy = z.infer<typeof HermesApprovalPolicySchema>;

export const WireDialectSchema = z.enum([
  'openai-chat',
  'anthropic-messages',
  'openai-responses',
]);
export type WireDialect = z.infer<typeof WireDialectSchema>;

export interface HarnessMetadata {
  readonly id: HarnessId;
  readonly displayName: string;
  readonly supportedApis: readonly WireDialect[];
  readonly optionsSchema: z.ZodType<Record<string, unknown>>;
}

export const HARNESS_REGISTRY: Record<HarnessId, HarnessMetadata> = {
  pi: {
    id: 'pi',
    displayName: 'PI',
    supportedApis: ['openai-chat', 'openai-responses'],
    optionsSchema: z
      .object({
        codemode: z.enum(['on', 'only', 'off']).optional(),
        context: z.enum(['record', 'summary']).optional(),
        subagent_isolation: SubagentIsolationSchema.optional(),
      })
      .strict(),
  },
  'pi-minimal': {
    id: 'pi-minimal',
    displayName: 'PI Minimal',
    supportedApis: ['openai-chat', 'openai-responses'],
    optionsSchema: z
      .object({
        context: z.enum(['record', 'summary']).optional(),
        subagent_isolation: SubagentIsolationSchema.optional(),
      })
      .strict(),
  },
  'claude-code': {
    id: 'claude-code',
    displayName: 'Claude Code',
    supportedApis: ['anthropic-messages'],
    optionsSchema: z
      .object({
        permission_mode: z.enum(['default', 'acceptEdits', 'plan']).optional(),
        max_turns: z.number().int().positive().max(200).optional(),
        thinking_budget: z.number().int().nonnegative().optional(),
        subagent_isolation: SubagentIsolationSchema.optional(),
      })
      .strict(),
  },
  codex: {
    id: 'codex',
    displayName: 'Codex',
    supportedApis: ['openai-responses'],
    optionsSchema: z
      .object({
        approval_policy: z.enum(['on-request', 'never']).optional(),
        sandbox_mode: z.enum(['workspace-write', 'danger-full-access']).optional(),
        reasoning_effort: z.enum(['low', 'medium', 'high']).optional(),
        subagent_isolation: SubagentIsolationSchema.optional(),
      })
      .strict(),
  },
  'deepseek-harness': {
    id: 'deepseek-harness',
    displayName: 'DeepSeek Harness',
    supportedApis: ['openai-chat', 'openai-responses'],
    optionsSchema: z
      .object({
        mode: z.enum(['standard', 'code', 'minimal', 'creator']).optional(),
        plugins: z.array(z.enum(['dsh-agent-teams', 'billion-context'])).optional(),
        subagent_isolation: SubagentIsolationSchema.optional(),
      })
      .strict(),
  },
  hermes: {
    id: 'hermes',
    displayName: 'Hermes',
    supportedApis: ['openai-chat', 'openai-responses'],
    optionsSchema: z
      .object({
        profile: z.string().min(1).max(64).optional(),
        enabled_toolsets: z.array(z.string().min(1)).optional(),
        approval_policy: HermesApprovalPolicySchema.optional(),
        subagent_isolation: SubagentIsolationSchema.optional(),
      })
      .strict(),
  },
};

export function validateHarnessOptions(harness: HarnessId, options: unknown) {
  return HARNESS_REGISTRY[harness].optionsSchema.safeParse(options === undefined ? {} : options);
}

export function isModelCompatibleWithHarness(
  harness: HarnessId,
  modelWireApis: readonly WireDialect[],
): boolean {
  const allowed = HARNESS_REGISTRY[harness].supportedApis;
  return modelWireApis.some((api) => allowed.includes(api));
}

export function defaultHarnessDisplayName(harness: HarnessId): string {
  return HARNESS_REGISTRY[harness].displayName;
}
