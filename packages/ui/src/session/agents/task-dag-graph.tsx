'use client';

import type { AgentNode, TaskNode } from '@kortix/sdk';
import {
  ArrowsInIcon,
  MagnifyingGlassMinusIcon,
  MagnifyingGlassPlusIcon,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ButtonGroup } from '../../primitives/button-group';
import { EmptyState } from '../../primitives/empty-state';
import Hint from '../../primitives/hint';
import { zoomAtPoint } from '../../primitives/mermaid-render';
import { STATUS_BORDER, STATUS_TEXT } from '../../primitives/status';
import { AgentHandle, SmallGlyph, taskGlyphStatus } from './agent-surface';
import { computeTaskDagLayout, computeTopologyKey } from './dag-layout';

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2;

export interface SelectAgentOptions {
  backLabel?: string;
}

export interface TaskDagGraphProps {
  tasks: readonly TaskNode[];
  agents?: readonly AgentNode[];
  onSelectAgent?: (agentId: string, options?: SelectAgentOptions) => void;
  className?: string;
}

function clampZoom(value: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value));
}

function resolveTaskAgentId(
  task: TaskNode,
  agents: readonly AgentNode[],
): string | null {
  if (task.owner_session_id) {
    const bySession = agents.find(
      (a) => a.id === task.owner_session_id || a.child_session_id === task.owner_session_id,
    );
    if (bySession) return bySession.id;
  }
  if (task.owner_handle) {
    const byHandle = agents.find(
      (a) => a.handle === task.owner_handle || a.name === task.owner_handle,
    );
    if (byHandle) return byHandle.id;
  }
  return task.owner_session_id ?? task.owner_handle ?? null;
}

type DagStatusTranslationKey = 'pending' | 'in_progress' | 'completed' | 'failed' | 'blocked';

function taskStatusKey(status: TaskNode['status']): DagStatusTranslationKey {
  return status === 'ready' ? 'pending' : status;
}

/**
 * Interactive, zero-flicker Task DAG canvas (ADR-8):
 * - Layout coordinates memoize strictly on `computeTopologyKey(tasks)` so live
 *   status transitions never shift or re-flow nodes.
 * - Live task status, summary, and failed-edge highlights read from `tasks` by ID.
 * - Reuses `zoomAtPoint` for cursor-anchored wheel zoom and drag panning.
 */
export function TaskDagGraph({
  tasks,
  agents = [],
  onSelectAgent,
  className,
}: TaskDagGraphProps) {
  const t = useTranslations('multiAgent.dag');
  const viewportRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const [panOffset, setPanOffset] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const dragStartRef = useRef({ x: 0, y: 0 });

  const topologyKey = computeTopologyKey(tasks);
  // Invariant: only recompute (x, y) coordinates and edge paths when task IDs or edges change.
  const layout = useMemo(() => computeTaskDagLayout(tasks), [topologyKey]);

  const taskById = useMemo(() => {
    const map = new Map<string, TaskNode>();
    for (const task of tasks) map.set(task.id, task);
    return map;
  }, [tasks]);

  const applyZoom = useCallback(
    (point: { x: number; y: number }, factor: number) => {
      const el = viewportRef.current;
      if (!el) {
        setZoom((prev) => clampZoom(prev * factor));
        return;
      }
      const rect = el.getBoundingClientRect();
      const next = zoomAtPoint(
        zoom,
        panOffset,
        { x: point.x - rect.left, y: point.y - rect.top },
        factor,
      );
      const clamped = clampZoom(next.zoom);
      setZoom(clamped);
      setPanOffset(next.panOffset);
    },
    [zoom, panOffset],
  );

  const handleWheel = useCallback(
    (event: WheelEvent) => {
      if (!viewportRef.current?.contains(event.target as Node)) return;
      event.preventDefault();
      const factor = event.deltaY > 0 ? 0.9 : 1.1;
      applyZoom({ x: event.clientX, y: event.clientY }, factor);
    },
    [applyZoom],
  );

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [handleWheel]);

  const handleZoomStep = (factor: number) => {
    const el = viewportRef.current;
    if (!el) {
      setZoom((prev) => clampZoom(prev * factor));
      return;
    }
    const rect = el.getBoundingClientRect();
    const next = zoomAtPoint(
      zoom,
      panOffset,
      { x: rect.width / 2, y: rect.height / 2 },
      factor,
    );
    setZoom(clampZoom(next.zoom));
    setPanOffset(next.panOffset);
  };

  const handleReset = () => {
    setZoom(1);
    setPanOffset({ x: 0, y: 0 });
  };

  const handleFit = () => {
    const el = viewportRef.current;
    if (!el || layout.width <= 0 || layout.height <= 0) {
      handleReset();
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      handleReset();
      return;
    }
    const fitZoom = clampZoom(
      Math.min(1, rect.width / layout.width, rect.height / layout.height),
    );
    const dx = Math.max(0, (rect.width - layout.width * fitZoom) / 2);
    const dy = Math.max(0, (rect.height - layout.height * fitZoom) / 2);
    setZoom(fitZoom);
    setPanOffset({ x: dx, y: dy });
  };

  const handleMouseDown = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, a, [data-dag-interactive]')) return;
    setIsDragging(true);
    dragStartRef.current = {
      x: event.clientX - panOffset.x,
      y: event.clientY - panOffset.y,
    };
  };

  const handleMouseMove = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!isDragging) return;
    setPanOffset({
      x: event.clientX - dragStartRef.current.x,
      y: event.clientY - dragStartRef.current.y,
    });
  };

  const handleMouseUp = () => {
    setIsDragging(false);
  };

  if (tasks.length === 0) {
    return (
      <div className={cn('p-6', className)}>
        <EmptyState
          size="sm"
          title={t('emptyTitle')}
          description={t('emptyDescription')}
        />
      </div>
    );
  }

  return (
    <div
      data-testid="task-dag-graph"
      data-topology-key={topologyKey}
      className={cn('relative flex h-full min-h-0 flex-1 flex-col overflow-hidden', className)}
    >
      <div className="border-border flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5">
        <span className="text-muted-foreground text-xs tabular-nums">
          {t('taskCount', { count: tasks.length })}
        </span>
        <ButtonGroup>
          <Hint label={t('zoomOut')} side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('zoomOut')}
              data-testid="dag-zoom-out"
              onClick={() => handleZoomStep(0.85)}
              className="text-muted-foreground hover:text-foreground"
            >
              <MagnifyingGlassMinusIcon className="size-3.5" aria-hidden />
            </Button>
          </Hint>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-label={t('resetZoom')}
            data-testid="dag-zoom-reset"
            onClick={handleReset}
            className="text-muted-foreground hover:text-foreground px-2 tabular-nums"
          >
            {Math.round(zoom * 100)}%
          </Button>
          <Hint label={t('zoomIn')} side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('zoomIn')}
              data-testid="dag-zoom-in"
              onClick={() => handleZoomStep(1.15)}
              className="text-muted-foreground hover:text-foreground"
            >
              <MagnifyingGlassPlusIcon className="size-3.5" aria-hidden />
            </Button>
          </Hint>
          <Hint label={t('fitGraph')} side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('fitGraph')}
              data-testid="dag-zoom-fit"
              onClick={handleFit}
              className="text-muted-foreground hover:text-foreground"
            >
              <ArrowsInIcon className="size-3.5" aria-hidden />
            </Button>
          </Hint>
        </ButtonGroup>
      </div>

      <div
        ref={viewportRef}
        data-testid="dag-canvas-viewport"
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        className={cn(
          'bg-background relative min-h-0 flex-1 overflow-auto select-none',
          isDragging ? 'cursor-grabbing' : 'cursor-grab',
        )}
      >
        <div
          data-testid="dag-canvas-stage"
          style={{
            width: layout.width,
            height: layout.height,
            transform: `translate(${panOffset.x}px, ${panOffset.y}px) scale(${zoom})`,
            transformOrigin: '0 0',
          }}
          className="relative"
        >
          <svg
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            aria-hidden
            className="pointer-events-none absolute inset-0"
          >
            <defs>
              <marker
                id="dag-arrow-default"
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 7 4 L 0 7 z" className="text-muted-foreground" fill="currentColor" />
              </marker>
              <marker
                id="dag-arrow-failed"
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 7 4 L 0 7 z" className={STATUS_TEXT.destructive} fill="currentColor" />
              </marker>
            </defs>
            {layout.edges.map((edge) => {
              const fromTask = taskById.get(edge.fromId);
              const toTask = taskById.get(edge.toId);
              const isFailed =
                fromTask?.status === 'failed' || toTask?.status === 'failed';
              return (
                <path
                  key={edge.id}
                  data-edge-id={edge.id}
                  data-edge-failed={isFailed ? 'true' : undefined}
                  d={edge.path}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={isFailed ? 1.75 : 1.25}
                  strokeDasharray={edge.brokenCycle ? '4 3' : undefined}
                  markerEnd={
                    isFailed ? 'url(#dag-arrow-failed)' : 'url(#dag-arrow-default)'
                  }
                  className={cn(
                    'duration-fast transition-colors motion-reduce:transition-none',
                    isFailed ? STATUS_TEXT.destructive : 'text-border',
                  )}
                />
              );
            })}
          </svg>

          {layout.nodes.map((node) => {
            const task = taskById.get(node.id) ?? node.task;
            const done = task.status === 'completed';
            const failed = task.status === 'failed';
            const blocked = task.status === 'blocked';
            const ownerAgentId = resolveTaskAgentId(task, agents);
            const glyphStatus = blocked ? 'stopped' : taskGlyphStatus(task.raw_status);

            return (
              <div
                key={node.id}
                data-testid="dag-task-node"
                data-task-id={task.id}
                data-task-seq={task.seq}
                data-task-status={task.status}
                data-x={node.x}
                data-y={node.y}
                style={{
                  left: node.x,
                  top: node.y,
                  width: node.width,
                  height: node.height,
                }}
                className={cn(
                  'bg-card duration-fast absolute flex flex-col justify-between rounded-md border px-2.5 py-2 transition-colors motion-reduce:transition-none',
                  failed ? STATUS_BORDER.destructive : 'border-border',
                )}
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <SmallGlyph status={glyphStatus} label={t(`status.${taskStatusKey(task.status)}`)} />
                  <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                    #{task.seq}
                  </span>
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate text-xs font-medium',
                      done || blocked ? 'text-muted-foreground' : 'text-foreground',
                      done && 'line-through',
                    )}
                    title={task.subject}
                  >
                    {task.subject}
                  </span>
                </div>

                {task.summary ? (
                  <p
                    className="text-muted-foreground truncate text-xs"
                    title={task.summary}
                  >
                    {task.summary}
                  </p>
                ) : (
                  <span className="text-muted-foreground truncate text-xs">
                    {t(`status.${taskStatusKey(task.status)}`)}
                  </span>
                )}

                <div className="flex min-w-0 items-center justify-between gap-2">
                  {task.owner_handle ? (
                    onSelectAgent && ownerAgentId ? (
                      <button
                        type="button"
                        data-dag-interactive
                        data-testid={`dag-owner-${task.seq}`}
                        aria-label={t('inspectOwner', { handle: task.owner_handle })}
                        onClick={(event) => {
                          event.stopPropagation();
                          onSelectAgent(ownerAgentId, { backLabel: t('backLabel') });
                        }}
                        className="focus-visible:ring-ring hover:bg-hover duration-fast -mx-1 cursor-pointer rounded-sm px-1 text-left transition-colors outline-none motion-reduce:transition-none focus-visible:ring-2"
                      >
                        <AgentHandle handle={task.owner_handle} />
                      </button>
                    ) : (
                      <AgentHandle handle={task.owner_handle} />
                    )
                  ) : (
                    <span className="text-muted-foreground text-xs">{t('unowned')}</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
