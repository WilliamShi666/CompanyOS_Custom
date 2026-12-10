import type { SessionLogBlock, ToolPart } from '@kortix/sdk';
import { toolCallBlock } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlTestProvider } from '../../test-utils/intl';
import { deriveTurnFileOutputs, MAX_VISIBLE_TURN_FILES, TurnFileOutputs } from './turn-file-outputs';

const extraEn = JSON.parse(
  readFileSync(
    join(import.meta.dir, '../../../../../apps/web/translations/en.json'),
    'utf8',
  ),
) as Record<string, unknown>;

function tool(
  id: string,
  name: string,
  input: Record<string, unknown>,
  extra: { status?: 'completed' | 'running' | 'error'; metadata?: Record<string, unknown>; output?: string } = {},
): SessionLogBlock {
  const { status = 'completed', metadata, output } = extra;
  return toolCallBlock({
    id,
    type: 'tool',
    tool: name,
    callID: `call_${id}`,
    state: { status, input, metadata, output },
  } as unknown as ToolPart);
}

const renderBar = (blocks: SessionLogBlock[]) =>
  renderToStaticMarkup(
    <IntlTestProvider locale="en" messages={extraEn as never} onError={() => {}}>
      <TurnFileOutputs blocks={blocks} />
    </IntlTestProvider>,
  );

describe('deriveTurnFileOutputs', () => {
  test('returns empty for read-only, failed, running, or shown-only turns', () => {
    expect(
      deriveTurnFileOutputs([
        tool('1', 'Read', { file_path: '/workspace/a.ts' }),
        tool('2', 'write', { path: '/workspace/fail.ts' }, { status: 'error' }),
        tool('3', 'write', { path: '/workspace/wip.ts' }, { status: 'running' }),
        tool('4', 'show', { path: '/workspace/shown.pdf' }),
      ]),
    ).toEqual([]);
  });

  test('collects and deduplicates file outputs across all 6 harnesses and skips deletions', () => {
    const outputs = deriveTurnFileOutputs([
      tool('1', 'write', { path: '/workspace/pi.md' }),
      tool('2', 'Write', { file_path: '/workspace/claude.md' }),
      tool('3', 'NotebookEdit', { notebook_path: '/workspace/nb.ipynb' }),
      tool('4', 'write_file', { path: '/workspace/hermes.py' }),
      tool('5', 'patch', { path: '/workspace/hermes-patch.py' }),
      tool('6', 'apply_patch', {
        changes: [
          { path: 'codex.ts', kind: 'add' },
          { path: 'gone.ts', kind: 'delete' },
        ],
      }),
      // Duplicate of pi.md under workspace-relative spelling collapses to one item.
      tool('7', 'edit', { path: 'pi.md' }),
    ]);
    const names = outputs.map((o) => o.name);
    expect(names).toHaveLength(6);
    expect(names).toContain('pi.md');
    expect(names).toContain('claude.md');
    expect(names).toContain('nb.ipynb');
    expect(names).toContain('hermes.py');
    expect(names).toContain('hermes-patch.py');
    expect(names).toContain('codex.ts');
    expect(names).not.toContain('gone.ts');
  });
});

describe('TurnFileOutputs', () => {
  test('renders nothing when the turn produced no file outputs', () => {
    expect(renderBar([tool('1', 'read', { path: '/workspace/a.ts' })])).toBe('');
  });

  test('renders compact header with count and clickable ActivityFileChips', () => {
    const markup = renderBar([
      tool('1', 'Write', { file_path: '/workspace/report.md' }),
      tool('2', 'apply_patch', { changes: [{ path: 'src/app.ts', kind: 'update' }] }),
    ]);
    expect(markup).toContain('data-testid="turn-file-outputs"');
    expect(markup).toContain('>Files<');
    expect(markup).toContain('>2<');
    expect(markup).toContain('aria-label="Open report.md"');
    expect(markup).toContain('aria-label="Open app.ts"');
    expect(markup).not.toContain(' more<');
  });

  test('caps initial chips at 6 and renders an inline +N more toggle button', () => {
    const blocks = Array.from({ length: MAX_VISIBLE_TURN_FILES + 3 }, (_, i) =>
      tool(String(i + 1), 'write_file', { path: `/workspace/file-${i + 1}.ts` }),
    );
    const markup = renderBar(blocks);
    const chipCount = markup.split('aria-label="Open ').length - 1;
    expect(chipCount).toBe(MAX_VISIBLE_TURN_FILES);
    expect(markup).toContain(`>${MAX_VISIBLE_TURN_FILES + 3}<`);
    expect(markup).toContain('+3 more');
  });
});
