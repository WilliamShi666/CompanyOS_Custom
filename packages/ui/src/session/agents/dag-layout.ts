import type { TaskNode } from '@kortix/sdk';

export const DAG_CARD_WIDTH = 224;
export const DAG_CARD_HEIGHT = 76;
export const DAG_COL_GAP = 48;
export const DAG_ROW_GAP = 14;
export const DAG_PAD = 24;

export interface DagLayoutNode {
  id: string;
  seq: number;
  task: TaskNode;
  layer: number;
  row: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DagLayoutEdge {
  id: string;
  fromId: string;
  toId: string;
  fromSeq: number;
  toSeq: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  path: string;
  brokenCycle: boolean;
}

export interface DagLayoutResult {
  nodes: DagLayoutNode[];
  edges: DagLayoutEdge[];
  width: number;
  height: number;
  layers: number;
  hadCycle: boolean;
}

function compareTasksDeterministic(a: Pick<TaskNode, 'seq' | 'id'>, b: Pick<TaskNode, 'seq' | 'id'>): number {
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Computes a topology-only cache key from task IDs and dependency edges.
 * Independent of mutable fields (`status`, `summary`, `owner_handle`, array order)
 * so status transitions never invalidate or shift the DAG layout.
 */
export function computeTopologyKey(
  tasks: readonly Pick<TaskNode, 'id' | 'depends_on'>[],
): string {
  if (tasks.length === 0) return '';
  return [...tasks]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((task) => {
      const deps = [...new Set(task.depends_on)].sort((a, b) => a - b);
      return `${task.id}:${deps.join(',')}`;
    })
    .join('|');
}

function buildCubicBezierPath(x1: number, y1: number, x2: number, y2: number, isBackEdge: boolean): string {
  if (!isBackEdge) {
    const dx = Math.max(24, (x2 - x1) * 0.5);
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  }
  const loopOffset = 36;
  const cx1 = x1 + loopOffset;
  const cy1 = y1 - loopOffset;
  const cx2 = x2 - loopOffset;
  const cy2 = y2 - loopOffset;
  return `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`;
}

/**
 * Pure TypeScript layered DAG layout engine (ADR-8):
 * 1. Kahn topological sort with deterministic cycle breaking by (seq, id).
 * 2. Longest-path layering from resolved acyclic dependencies.
 * 3. Single-pass barycenter ordering per layer with (seq, id) tie-breaking.
 * 4. Fixed card geometry and cubic Bezier SVG paths.
 */
export function computeTaskDagLayout(tasks: readonly TaskNode[]): DagLayoutResult {
  if (tasks.length === 0) {
    return {
      nodes: [],
      edges: [],
      width: DAG_PAD * 2,
      height: DAG_PAD * 2,
      layers: 0,
      hadCycle: false,
    };
  }

  const ordered = [...tasks].sort(compareTasksDeterministic);
  const bySeq = new Map<number, TaskNode>();
  for (const task of ordered) {
    if (!bySeq.has(task.seq)) bySeq.set(task.seq, task);
  }

  const rawDeps = new Map<number, number[]>();
  const dependents = new Map<number, number[]>();
  const inDegree = new Map<number, number>();

  for (const task of ordered) {
    rawDeps.set(task.seq, []);
    dependents.set(task.seq, []);
    inDegree.set(task.seq, 0);
  }

  for (const task of ordered) {
    const seen = new Set<number>();
    const validDeps: number[] = [];
    for (const depSeq of task.depends_on) {
      if (depSeq === task.seq || !bySeq.has(depSeq) || seen.has(depSeq)) continue;
      seen.add(depSeq);
      validDeps.push(depSeq);
    }
    validDeps.sort((a, b) => a - b);
    rawDeps.set(task.seq, validDeps);
    inDegree.set(task.seq, validDeps.length);
    for (const depSeq of validDeps) {
      dependents.get(depSeq)!.push(task.seq);
    }
  }

  // Step 1: Kahn topological sort with deterministic cycle breaking.
  const placed = new Set<number>();
  const topoOrder: TaskNode[] = [];
  const brokenEdges = new Set<string>();
  const resolvedDeps = new Map<number, number[]>();
  let hadCycle = false;

  const ready: TaskNode[] = ordered.filter((t) => inDegree.get(t.seq) === 0);

  while (topoOrder.length < ordered.length) {
    let current: TaskNode | undefined;
    if (ready.length > 0) {
      current = ready.shift()!;
      resolvedDeps.set(current.seq, rawDeps.get(current.seq)!);
    } else {
      hadCycle = true;
      current = ordered.find((t) => !placed.has(t.seq));
      if (!current) break;
      const kept: number[] = [];
      for (const depSeq of rawDeps.get(current.seq)!) {
        if (placed.has(depSeq)) {
          kept.push(depSeq);
        } else {
          brokenEdges.add(`${depSeq}->${current.seq}`);
        }
      }
      resolvedDeps.set(current.seq, kept);
      inDegree.set(current.seq, 0);
    }

    if (placed.has(current.seq)) continue;
    placed.add(current.seq);
    topoOrder.push(current);

    for (const nextSeq of dependents.get(current.seq)!) {
      if (placed.has(nextSeq)) continue;
      const nextDegree = (inDegree.get(nextSeq) ?? 0) - 1;
      inDegree.set(nextSeq, nextDegree);
      if (nextDegree === 0) {
        const nextTask = bySeq.get(nextSeq)!;
        ready.push(nextTask);
        ready.sort(compareTasksDeterministic);
      }
    }
  }

  // Step 2: Longest-path layering.
  const layerOf = new Map<number, number>();
  let maxLayer = 0;
  for (const task of topoOrder) {
    const deps = resolvedDeps.get(task.seq) ?? [];
    let layer = 0;
    for (const depSeq of deps) {
      const depLayer = layerOf.get(depSeq);
      if (depLayer !== undefined && depLayer + 1 > layer) {
        layer = depLayer + 1;
      }
    }
    layerOf.set(task.seq, layer);
    if (layer > maxLayer) maxLayer = layer;
  }

  const layers: TaskNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const task of ordered) {
    layers[layerOf.get(task.seq) ?? 0]!.push(task);
  }

  // Step 3: Single-pass barycenter ordering per layer.
  const rowOf = new Map<number, number>();
  const layer0 = layers[0]!;
  layer0.sort(compareTasksDeterministic);
  for (let r = 0; r < layer0.length; r += 1) {
    rowOf.set(layer0[r]!.seq, r);
  }

  for (let l = 1; l < layers.length; l += 1) {
    const layerTasks = layers[l]!;
    const barycenterOf = new Map<number, number>();
    for (const task of layerTasks) {
      const deps = resolvedDeps.get(task.seq) ?? [];
      if (deps.length === 0) {
        barycenterOf.set(task.seq, Number.POSITIVE_INFINITY);
      } else {
        let sum = 0;
        for (const depSeq of deps) {
          sum += rowOf.get(depSeq) ?? 0;
        }
        barycenterOf.set(task.seq, sum / deps.length);
      }
    }
    layerTasks.sort((a, b) => {
      const ba = barycenterOf.get(a.seq) ?? Number.POSITIVE_INFINITY;
      const bb = barycenterOf.get(b.seq) ?? Number.POSITIVE_INFINITY;
      if (ba !== bb) return ba - bb;
      return compareTasksDeterministic(a, b);
    });
    for (let r = 0; r < layerTasks.length; r += 1) {
      rowOf.set(layerTasks[r]!.seq, r);
    }
  }

  // Step 4: Fixed geometry and cubic Bezier edges.
  const nodeBySeq = new Map<number, DagLayoutNode>();
  const nodes: DagLayoutNode[] = [];
  let maxRows = 1;

  for (let l = 0; l < layers.length; l += 1) {
    const layerTasks = layers[l]!;
    if (layerTasks.length > maxRows) maxRows = layerTasks.length;
    for (let r = 0; r < layerTasks.length; r += 1) {
      const task = layerTasks[r]!;
      const layoutNode: DagLayoutNode = {
        id: task.id,
        seq: task.seq,
        task,
        layer: l,
        row: r,
        x: DAG_PAD + l * (DAG_CARD_WIDTH + DAG_COL_GAP),
        y: DAG_PAD + r * (DAG_CARD_HEIGHT + DAG_ROW_GAP),
        width: DAG_CARD_WIDTH,
        height: DAG_CARD_HEIGHT,
      };
      nodeBySeq.set(task.seq, layoutNode);
      nodes.push(layoutNode);
    }
  }

  const edges: DagLayoutEdge[] = [];
  for (const task of ordered) {
    const toNode = nodeBySeq.get(task.seq);
    if (!toNode) continue;
    for (const depSeq of rawDeps.get(task.seq) ?? []) {
      const fromNode = nodeBySeq.get(depSeq);
      if (!fromNode) continue;
      const brokenCycle = brokenEdges.has(`${depSeq}->${task.seq}`) || fromNode.x >= toNode.x;
      const x1 = fromNode.x + DAG_CARD_WIDTH;
      const y1 = fromNode.y + DAG_CARD_HEIGHT / 2;
      const x2 = toNode.x;
      const y2 = toNode.y + DAG_CARD_HEIGHT / 2;
      edges.push({
        id: `${fromNode.id}->${toNode.id}`,
        fromId: fromNode.id,
        toId: toNode.id,
        fromSeq: fromNode.seq,
        toSeq: toNode.seq,
        x1,
        y1,
        x2,
        y2,
        path: buildCubicBezierPath(x1, y1, x2, y2, brokenCycle),
        brokenCycle,
      });
    }
  }

  const layerCount = layers.length;
  const width =
    DAG_PAD * 2 + layerCount * DAG_CARD_WIDTH + Math.max(0, layerCount - 1) * DAG_COL_GAP;
  const height =
    DAG_PAD * 2 + maxRows * DAG_CARD_HEIGHT + Math.max(0, maxRows - 1) * DAG_ROW_GAP;

  return {
    nodes,
    edges,
    width,
    height,
    layers: layerCount,
    hadCycle,
  };
}
