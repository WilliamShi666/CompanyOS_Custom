import { describe, expect, test } from 'bun:test';
import { HARNESS_VALUES, validateManifest, type AgentBlockV3, type HarnessV3 } from '../index';

const baseManifest = (agentFields: string) => `
default_agent: worker
agents:
  worker:
    mode: primary
    tools: "*"
    prompt: Work carefully.
${agentFields}
`;

describe('agents.<name>.harness and harness_options', () => {
  test('accepts every canonical harness in HARNESS_VALUES', () => {
    expect(HARNESS_VALUES).toEqual([
      'pi',
      'pi-minimal',
      'claude-code',
      'codex',
      'deepseek-harness',
      'hermes',
    ]);
    for (const harness of HARNESS_VALUES) {
      const typed: HarnessV3 = harness;
      const block: AgentBlockV3 = { harness: typed, harness_options: { subagent_isolation: 'separate' } };
      expect(block.harness).toBe(harness);

      const res = validateManifest(
        baseManifest(`    harness: ${harness}\n    harness_options:\n      subagent_isolation: separate\n`),
      );
      expect(res.issues.filter((issue) => issue.severity === 'error')).toEqual([]);
    }
  });

  test('rejects unknown or non-string agents.<name>.harness', () => {
    for (const bad of ['opencode', 'unknown-harness', '123', '[pi]']) {
      const res = validateManifest(baseManifest(`    harness: ${bad}\n`));
      const errors = res.issues.filter((issue) => issue.severity === 'error');
      expect(errors.map((issue) => issue.path)).toContain('agents.worker.harness');
    }
  });

  test('rejects non-plain-object agents.<name>.harness_options', () => {
    for (const bad of ['"fast"', '[a, b]', '42', 'true', 'null']) {
      const res = validateManifest(baseManifest(`    harness: codex\n    harness_options: ${bad}\n`));
      const errors = res.issues.filter((issue) => issue.severity === 'error');
      expect(errors.map((issue) => issue.path)).toContain('agents.worker.harness_options');
    }
  });
});
