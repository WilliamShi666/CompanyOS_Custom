import { describe, expect, test } from 'bun:test';
import { parse as parseYaml } from 'yaml';
import { mergeManifestThreeWay } from './manifest-merge';

const BASE = `# Workspace configuration
project:
  name: Demo Workspace
default_agent: kortix
agents:
  kortix:
    description: Default agent
    prompt_file: agents/kortix.md
`;

describe('mergeManifestThreeWay', () => {
  test('merges concurrent additive agent entries at the end of agents map and preserves comments', () => {
    const ours = `${BASE}  eng-builder:
    description: Engineering builder
    prompt_file: agents/eng-builder.md
`;
    const theirs = `${BASE}  growth-studio:
    description: Growth studio
    prompt_file: agents/growth-studio.md
`;
    const result = mergeManifestThreeWay(BASE, ours, theirs);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.content).toContain('# Workspace configuration');
    const parsed = parseYaml(result.content) as {
      agents: Record<string, { description: string; prompt_file: string }>;
    };
    expect(Object.keys(parsed.agents)).toEqual(['kortix', 'eng-builder', 'growth-studio']);
    expect(parsed.agents['eng-builder']).toEqual({
      description: 'Engineering builder',
      prompt_file: 'agents/eng-builder.md',
    });
    expect(parsed.agents['growth-studio']).toEqual({
      description: 'Growth studio',
      prompt_file: 'agents/growth-studio.md',
    });
  });

  test('merges four sequential additive CRs branched from the same ancestor', () => {
    const names = ['eng-builder', 'growth-studio', 'cs-triage', 'research-eval'];
    let current = BASE;
    for (const name of names) {
      const theirs = `${BASE}  ${name}:
    description: ${name} agent
    prompt_file: agents/${name}.md
`;
      const res = mergeManifestThreeWay(BASE, current, theirs);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      current = res.content;
    }
    const parsed = parseYaml(current) as { agents: Record<string, unknown> };
    expect(Object.keys(parsed.agents)).toEqual(['kortix', ...names]);
  });

  test('merges disjoint edits to different fields of the same agent and disjoint top-level sections', () => {
    const ours = `project:
  name: Demo Workspace
default_agent: kortix
agents:
  kortix:
    description: Updated description
    prompt_file: agents/kortix.md
triggers:
  daily-digest:
    agent: kortix
`;
    const theirs = `project:
  name: Demo Workspace
default_agent: kortix
agents:
  kortix:
    description: Default agent
    model: deepseek-flash
    prompt_file: agents/kortix.md
`;
    const result = mergeManifestThreeWay(BASE, ours, theirs);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parsed = parseYaml(result.content) as {
      agents: { kortix: Record<string, unknown> };
      triggers: Record<string, unknown>;
    };
    expect(parsed.agents.kortix).toEqual({
      description: 'Updated description',
      prompt_file: 'agents/kortix.md',
      model: 'deepseek-flash',
    });
    expect(parsed.triggers).toEqual({ 'daily-digest': { agent: 'kortix' } });
  });

  test('merges when both sides create a new parent map with disjoint keys', () => {
    const ours = `${BASE}triggers:
  digest-a:
    agent: kortix
`;
    const theirs = `${BASE}triggers:
  digest-b:
    agent: kortix
`;
    const result = mergeManifestThreeWay(BASE, ours, theirs);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parsed = parseYaml(result.content) as { triggers: Record<string, unknown> };
    expect(Object.keys(parsed.triggers)).toEqual(['digest-a', 'digest-b']);
  });

  test('merges when one side deletes an untouched key and the other adds a sibling', () => {
    const ancestor = `${BASE}  temp:
    description: Temporary
    prompt_file: agents/temp.md
`;
    const ours = BASE; // deleted temp
    const theirs = `${ancestor}  keeper:
    description: Keeper
    prompt_file: agents/keeper.md
`;
    const result = mergeManifestThreeWay(ancestor, ours, theirs);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parsed = parseYaml(result.content) as { agents: Record<string, unknown> };
    expect(Object.keys(parsed.agents)).toEqual(['kortix', 'keeper']);
  });

  test('merges identically changed keys without conflict', () => {
    const both = BASE.replace('Demo Workspace', 'Renamed Workspace');
    const result = mergeManifestThreeWay(BASE, both, both);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parsed = parseYaml(result.content) as { project: { name: string } };
    expect(parsed.project.name).toBe('Renamed Workspace');
  });

  test('refuses genuine conflict when both sides change the same scalar differently', () => {
    const ours = BASE.replace('Default agent', 'Alpha agent');
    const theirs = BASE.replace('Default agent', 'Beta agent');
    const result = mergeManifestThreeWay(BASE, ours, theirs);
    expect(result).toEqual({
      ok: false,
      conflictingKeys: ['agents.kortix.description'],
    });
  });

  test('refuses genuine conflict when one side deletes a key that the other modified', () => {
    const ancestor = `${BASE}  helper:
    description: Old
    prompt_file: agents/helper.md
`;
    const ours = BASE; // deleted helper
    const theirs = ancestor.replace('Old', 'Updated');
    const result = mergeManifestThreeWay(ancestor, ours, theirs);
    expect(result).toEqual({
      ok: false,
      conflictingKeys: ['agents.helper'],
    });
  });

  test('refuses genuine conflict when both sides modify the same permission list differently', () => {
    const ancestor = `${BASE}    kortix_permissions:
      - project.read
`;
    const ours = `${BASE}    kortix_permissions:
      - project.read
      - project.write
`;
    const theirs = `${BASE}    kortix_permissions:
      - project.read
      - project.gitops.merge
`;
    const result = mergeManifestThreeWay(ancestor, ours, theirs);
    expect(result).toEqual({
      ok: false,
      conflictingKeys: ['agents.kortix.kortix_permissions'],
    });
  });

  test('refuses malformed YAML without guessing', () => {
    const result = mergeManifestThreeWay(BASE, BASE, 'agents: [unclosed');
    expect(result).toEqual({ ok: false, conflictingKeys: [] });
  });
});
