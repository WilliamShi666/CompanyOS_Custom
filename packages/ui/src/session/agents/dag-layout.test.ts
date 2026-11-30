import { describe, expect, test } from 'bun:test';
import type { TaskNode, TaskNodeStatus } from '@kortix/sdk';

import {
  computeTaskDagLayout,
  computeTopologyKey,
  DAG_CARD_HEIGHT,
  DAG_CARD_WIDTH,
  DAG_COL_GAP,
  DAG_PAD,
  DAG_ROW_GAP,
} from './dag-layout';

function makeTask(
  seq: number,
  dependsOn: number[] = [],
  status: TaskNodeStatus = 'ready',
): TaskNode {
  return {
    id: `task-${seq}`,
    seq,
    subject: `Task ${seq}`,
    description: `Description for task ${seq}`,
    status,
    raw_status: status === 'ready' || status === 'blocked' ? 'pending' : status,
    owner_handle: `agent-${seq}`,
    owner_session_id: `ses-${seq}`,
    depends_on: dependsOn,
    blocks: [],
    summary: null,
    created_at: '2026-11-29T00:00:00.000Z',
    updated_at: '2026-11-29T00:00:00.000Z',
  };
}

describe('computeTaskDagLayout', () => {
  test('lays out a linear chain (A -> B -> C) across consecutive layers', () => {
    const tasks = [makeTask(1), makeTask(2, [1]), makeTask(3, [2])];
    const layout = computeTaskDagLayout(tasks);

    expect(layout.hadCycle).toBe(false);
    expect(layout.layers).toBe(3);
    expect(layout.nodes.map((n) => ({ seq: n.seq, layer: n.layer, row: n.row }))).toEqual([
      { seq: 1, layer: 0, row: 0 },
      { seq: 2, layer: 1, row: 0 },
      { seq: 3, layer: 2, row: 0 },
    ]);
    expect(layout.nodes[0]).toMatchObject({ x: DAG_PAD, y: DAG_PAD });
    expect(layout.nodes[1]).toMatchObject({
      x: DAG_PAD + DAG_CARD_WIDTH + DAG_COL_GAP,
      y: DAG_PAD,
    });
    expect(layout.nodes[2]).toMatchObject({
      x: DAG_PAD + 2 * (DAG_CARD_WIDTH + DAG_COL_GAP),
      y: DAG_PAD,
    });
    expect(layout.edges).toHaveLength(2);
    for (const edge of layout.edges) {
      expect(edge.path).toMatch(/^M \d+(\.\d+)? \d+(\.\d+)? C /);
      expect(edge.brokenCycle).toBe(false);
    }
  });

  test('lays out diamond fan-out / fan-in (A -> {B, C, D} -> E)', () => {
    const tasks = [
      makeTask(1, []),
      makeTask(2, [1]),
      makeTask(3, [1]),
      makeTask(4, [1]),
      makeTask(5, [2, 3, 4]),
    ];
    const layout = computeTaskDagLayout(tasks);

    expect(layout.hadCycle).toBe(false);
    expect(layout.layers).toBe(3);
    const bySeq = new Map(layout.nodes.map((n) => [n.seq, n]));
    expect(bySeq.get(1)!.layer).toBe(0);
    expect(bySeq.get(2)!.layer).toBe(1);
    expect(bySeq.get(3)!.layer).toBe(1);
    expect(bySeq.get(4)!.layer).toBe(1);
    expect(bySeq.get(5)!.layer).toBe(2);
    expect(bySeq.get(3)!.y).toBe(DAG_PAD + (DAG_CARD_HEIGHT + DAG_ROW_GAP));
    expect(bySeq.get(4)!.y).toBe(DAG_PAD + 2 * (DAG_CARD_HEIGHT + DAG_ROW_GAP));
    expect(layout.edges).toHaveLength(6);
  });

  test('handles multiple disconnected components deterministically', () => {
    const tasks = [
      makeTask(10, []),
      makeTask(11, [10]),
      makeTask(20, []),
      makeTask(21, [20]),
      makeTask(22, [21]),
    ];
    const layout = computeTaskDagLayout(tasks);

    expect(layout.hadCycle).toBe(false);
    expect(layout.layers).toBe(3);
    const layer0Seqs = layout.nodes.filter((n) => n.layer === 0).map((n) => n.seq);
    const layer1Seqs = layout.nodes.filter((n) => n.layer === 1).map((n) => n.seq);
    const layer2Seqs = layout.nodes.filter((n) => n.layer === 2).map((n) => n.seq);
    expect(layer0Seqs).toEqual([10, 20]);
    expect(layer1Seqs).toEqual([11, 21]);
    expect(layer2Seqs).toEqual([22]);
  });

  test('breaks cycles deterministically without throwing or infinite-looping', () => {
    const tasks = [
      makeTask(1, [3]),
      makeTask(2, [1]),
      makeTask(3, [2]),
      makeTask(4, [3]),
    ];
    const layout = computeTaskDagLayout(tasks);

    expect(layout.hadCycle).toBe(true);
    expect(layout.nodes).toHaveLength(4);
    expect(layout.edges).toHaveLength(4);
    expect(layout.edges.some((e) => e.brokenCycle)).toBe(true);
    for (const node of layout.nodes) {
      expect(Number.isFinite(node.x)).toBe(true);
      expect(Number.isFinite(node.y)).toBe(true);
    }
  });

  test('lays out a 50-node large DAG in under 5ms (warmed)', () => {
    const tasks: TaskNode[] = [];
    for (let i = 1; i <= 50; i += 1) {
      const deps: number[] = [];
      if (i > 1) deps.push(i - 1);
      if (i > 5 && i % 3 === 0) deps.push(i - 5);
      tasks.push(makeTask(i, deps));
    }

    // Warm JIT before timing
    for (let w = 0; w < 5; w += 1) {
      computeTaskDagLayout(tasks);
    }

    const start = performance.now();
    const layout = computeTaskDagLayout(tasks);
    const elapsedMs = performance.now() - start;

    expect(layout.nodes).toHaveLength(50);
    expect(elapsedMs).toBeLessThan(5);
  });

  test('zero-shift stability: mutating statuses and summaries preserves identical (x, y) coordinates', () => {
    const initial: TaskNode[] = [
      makeTask(1, [], 'ready'),
      makeTask(2, [1], 'blocked'),
      makeTask(3, [1], 'blocked'),
      makeTask(4, [2, 3], 'blocked'),
    ];
    const initialKey = computeTopologyKey(initial);
    const initialLayout = computeTaskDagLayout(initial);

    const sequence: TaskNodeStatus[] = ['ready', 'in_progress', 'completed', 'failed'];
    for (const nextStatus of sequence) {
      // Also shuffle task input order to verify ordering independence
      const mutated = [
        { ...initial[3]!, status: nextStatus, summary: `status=${nextStatus}` },
        { ...initial[1]!, status: nextStatus, summary: `status=${nextStatus}` },
        { ...initial[2]!, status: nextStatus, summary: `status=${nextStatus}` },
        { ...initial[0]!, status: nextStatus, summary: `status=${nextStatus}` },
      ];
      expect(computeTopologyKey(mutated)).toBe(initialKey);

      const nextLayout = computeTaskDagLayout(mutated);
      const initialCoords = initialLayout.nodes.map((n) => [n.id, n.x, n.y]);
      const nextCoords = nextLayout.nodes.map((n) => [n.id, n.x, n.y]);
      expect(nextCoords).toEqual(initialCoords);
      expect(nextLayout.edges.map((e) => e.path)).toEqual(initialLayout.edges.map((e) => e.path));
    }
  });
});
