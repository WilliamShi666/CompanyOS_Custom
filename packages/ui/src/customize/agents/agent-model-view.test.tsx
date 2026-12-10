import { HARNESS_IDS, HARNESS_REGISTRY } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  AgentHarnessRow,
  HARNESS_DEFAULT_VALUE,
  agentHarnessOptions,
  resolveAgentHarnessValue,
} from './agent-model-view';
import { changedItems } from './agent-tabs';

describe('AgentHarnessRow & harness options (Gap #4a)', () => {
  test('derives every option directly from canonical HARNESS_IDS and HARNESS_REGISTRY', () => {
    const options = agentHarnessOptions();
    expect(options.map((item) => item.id)).toEqual([...HARNESS_IDS]);
    for (const option of options) {
      expect(option.displayName).toBe(HARNESS_REGISTRY[option.id].displayName);
    }
  });

  test('resolves unset or unknown harness values to HARNESS_DEFAULT_VALUE', () => {
    expect(resolveAgentHarnessValue(undefined)).toBe(HARNESS_DEFAULT_VALUE);
    expect(resolveAgentHarnessValue('unknown-harness')).toBe(HARNESS_DEFAULT_VALUE);
    for (const id of HARNESS_IDS) {
      expect(resolveAgentHarnessValue(id)).toBe(id);
    }
  });

  test('renders read-only active harness display name when onChange is omitted', () => {
    const defaultHtml = renderToStaticMarkup(<AgentHarnessRow />);
    expect(defaultHtml).toContain('PI');

    const pinnedHtml = renderToStaticMarkup(<AgentHarnessRow harness="deepseek-harness" />);
    expect(pinnedHtml).toContain('DeepSeek Harness');
  });

  test('renders editable Select control when onChange is provided', () => {
    const html = renderToStaticMarkup(
      <AgentHarnessRow harness="claude-code" onChange={() => {}} />,
    );
    expect(html).toContain('role="combobox"');
    expect(html).toContain('Claude Code');
  });

  test('editing draft.harness marks the Model rail item dirty', () => {
    expect(changedItems({ harness: 'hermes' }, {})).toEqual(['model']);
    expect(changedItems({ harness: 'codex' }, { harness: 'pi' })).toEqual(['model']);
    expect(changedItems({}, { harness: 'codex' })).toEqual(['model']);
  });
});
