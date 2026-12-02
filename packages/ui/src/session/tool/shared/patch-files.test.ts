import { toolCallBlock, type ToolCallBlock, type ToolPart } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';
import { patchFilesFromCall, patchFilesFromText } from './patch-files';

function call(
  name: string,
  input: unknown,
  extra: { metadata?: Record<string, unknown>; output?: string; status?: 'completed' | 'running' | 'error' } = {},
): ToolCallBlock {
  const { status = 'completed', metadata, output } = extra;
  return toolCallBlock({
    type: 'tool',
    tool: name,
    callID: `c-${name}`,
    state: { status, input, metadata, output },
  } as unknown as ToolPart);
}

describe('patchFilesFromCall', () => {
  test('1. prefers metadata.files when present', () => {
    const files = patchFilesFromCall(
      call(
        'apply_patch',
        { changes: [{ path: 'ignored.ts', kind: 'add' }] },
        {
          metadata: {
            files: [
              { relativePath: 'src/a.ts', filePath: '/workspace/src/a.ts', type: 'update' },
              { relativePath: 'src/b.ts', filePath: '/workspace/src/b.ts', type: 'add' },
            ],
          },
        },
      ),
    );
    expect(files).toEqual([
      { relativePath: 'src/a.ts', filePath: '/workspace/src/a.ts', type: 'update' },
      { relativePath: 'src/b.ts', filePath: '/workspace/src/b.ts', type: 'add' },
    ]);
  });

  test('2a. reads Codex app-server input.changes array (string or object kind, diff, move_path)', () => {
    const files = patchFilesFromCall(
      call('apply_patch', {
        changes: [
          { path: 'src/new.ts', kind: 'add', diff: '+export const x = 1;' },
          { path: 'src/old.ts', kind: { type: 'update' }, diff: '@@ -1 +1 @@', move_path: 'src/moved.ts' },
          { path: 'src/gone.ts', kind: 'delete' },
        ],
      }),
    );
    expect(files).toEqual([
      { relativePath: 'src/new.ts', type: 'add', diff: '+export const x = 1;' },
      { relativePath: 'src/old.ts', type: 'update', diff: '@@ -1 +1 @@', movePath: 'src/moved.ts' },
      { relativePath: 'src/gone.ts', type: 'delete' },
    ]);
  });

  test('2b. reads Codex app-server input.changes path-keyed record', () => {
    const files = patchFilesFromCall(
      call('apply_patch', {
        changes: {
          'src/app.ts': { type: 'update', diff: '@@' },
          'src/del.ts': { kind: 'delete' },
        },
      }),
    );
    expect(files).toEqual([
      { relativePath: 'src/app.ts', type: 'update', diff: '@@' },
      { relativePath: 'src/del.ts', type: 'delete' },
    ]);
  });

  test('2c. falls back to result JSON text changes when input.changes is absent', () => {
    const files = patchFilesFromCall(
      call(
        'apply_patch',
        {},
        {
          output: JSON.stringify({
            changes: [{ path: 'src/from-result.ts', kind: 'add', diff: '+ok' }],
          }),
        },
      ),
    );
    expect(files).toEqual([{ relativePath: 'src/from-result.ts', type: 'add', diff: '+ok' }]);
  });

  test('3. parses freeform *** Begin Patch text from string input, patchText, input, or patch', () => {
    const patch = '*** Begin Patch\n*** Add File: src/hello.ts\n+console.log(1)\n*** Delete File: src/rm.ts\n*** End Patch\n';

    for (const input of [patch, { patchText: patch }, { input: patch }, { patch }]) {
      const files = patchFilesFromCall(call('apply_patch', input));
      expect(files.map((f) => [f.relativePath, f.type])).toEqual([
        ['src/hello.ts', 'add'],
        ['src/rm.ts', 'delete'],
      ]);
    }
  });

  test('4. falls back to single-file inputPath for Hermes patch({ path, ... })', () => {
    const files = patchFilesFromCall(call('patch', { path: '/workspace/src/main.py', patch: '@@' }));
    expect(files).toEqual([{ relativePath: '/workspace/src/main.py', type: 'update' }]);
  });

  test('returns empty array when no recognizable files exist and never throws on malformed JSON output', () => {
    expect(patchFilesFromCall(call('apply_patch', {}, { output: '{broken json' }))).toEqual([]);
    expect(patchFilesFromCall(call('apply_patch', null))).toEqual([]);
  });
});

describe('patchFilesFromText', () => {
  test('parses add, update, move, and delete entries', () => {
    const text = [
      '*** Begin Patch',
      '*** Update File: a.ts',
      '*** Move to: b.ts',
      '@@',
      '-old',
      '+new',
      '*** Add File: c.md',
      '+# title',
      '*** Delete File: d.ts',
      '*** End Patch',
    ].join('\n');
    expect(patchFilesFromText(text)).toEqual([
      { relativePath: 'a.ts', type: 'move', movePath: 'b.ts', before: 'old\n', after: 'new\n', additions: 1, deletions: 1 },
      { relativePath: 'c.md', type: 'add', before: '', after: '# title\n', additions: 1, deletions: 0 },
      { relativePath: 'd.ts', type: 'delete', before: undefined, after: undefined, additions: 0, deletions: 0 },
    ]);
  });
});
