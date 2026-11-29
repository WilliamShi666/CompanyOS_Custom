'use client';

import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import {
  buildMultiAgentProjection,
  type AgentNode,
  type MultiAgentCapabilities,
  type MultiAgentCounts,
  type MultiAgentProjection,
  type PeerHandoffEvent,
  type RuntimeMultiAgentProjection,
  type TaskNode,
} from '../core/multi-agent/projection';
import type { ReachableAgent, ReachableAgents } from '../core/rest/projects-client/multi-agent';
import type { ProjectSession } from '../core/rest/projects-client/sessions';
import type { SessionLogThread } from '../core/session-log/types';
import { contract } from './query-contracts';
import { qk } from './query-keys';
import { usePeerMessages, useReachableAgents, useSessionWorkflows, useTeamTasks, useTeammates } from './use-multi-agent';
import { useSessionChildren } from './use-project-sessions';

export interface UseMultiAgentProjectionOptions {
  enabled?: boolean;
  live?: boolean;
  threads?: readonly SessionLogThread[];
  boardAgents?: readonly ProjectSession[];
  reachableAgents?: ReachableAgents | readonly ReachableAgent[] | null;
  runtimeProjection?: RuntimeMultiAgentProjection | null;
  stallThresholdMs?: number;
  nowMs?: number;
  childrenRefetchInterval?: number;
}

export interface UseMultiAgentProjectionResult {
  projection: MultiAgentProjection;
  runtimeProjection: RuntimeMultiAgentProjection | null;
  agents: AgentNode[];
  tasks: TaskNode[];
  handoffs: PeerHandoffEvent[];
  capabilities: MultiAgentCapabilities;
  counts: MultiAgentCounts;
  isLoading: boolean;
  isFetching: boolean;
  approveMessage: ReturnType<typeof usePeerMessages>['approve'];
  denyMessage: ReturnType<typeof usePeerMessages>['deny'];
  createTask: ReturnType<typeof useTeamTasks>['create'];
  updateTask: ReturnType<typeof useTeamTasks>['update'];
  removeTask: ReturnType<typeof useTeamTasks>['remove'];
  controlWorkflow: ReturnType<typeof useSessionWorkflows>['control'];
}

/**
 * Unified React hook returning the normalized `kortix.multi_agent.v1` projection
 * for a session by composing cloud children, separate-sandbox teammates,
 * board agents, reachable agents, team tasks, peer messages, workflow runs,
 * in-process threads, and daemon `runtime_projection.multi_agent` frames.
 */
export function useMultiAgentProjection(
  projectId: string | null | undefined,
  sessionId: string | null | undefined,
  options: UseMultiAgentProjectionOptions = {},
): UseMultiAgentProjectionResult {
  const pid = projectId ?? '';
  const sid = sessionId ?? '';
  const enabled = Boolean(pid && sid) && (options.enabled ?? true);

  const childrenQuery = useSessionChildren(pid, sid, {
    enabled,
    refetchInterval: options.childrenRefetchInterval ?? (options.live === false ? 30_000 : 5_000),
  });
  const teammatesQuery = useTeammates(projectId, sessionId, { enabled, live: options.live });
  const reachableQuery = useReachableAgents(projectId, sessionId, 'mine', {
    enabled: enabled && options.reachableAgents === undefined,
    live: options.live,
  });
  const tasksQuery = useTeamTasks(projectId, sessionId, { enabled, live: options.live });
  const peerMessagesQuery = usePeerMessages(projectId, sessionId, undefined, { live: options.live });
  const workflowsQuery = useSessionWorkflows(projectId, sessionId, { enabled, live: options.live });

  // Cache slot written by `kortix.control.multi_agent` / `kortix.control.runtime_state` stream frames.
  const controlProjectionQuery = useQuery<RuntimeMultiAgentProjection | null>({
    queryKey: qk.project.sessionMultiAgent(pid, sid),
    queryFn: () => null,
    enabled: false,
    ...contract('inventory'),
  });

  const runtimeProjection = options.runtimeProjection ?? controlProjectionQuery.data ?? null;
  const reachableAgents = options.reachableAgents ?? reachableQuery.data ?? null;

  const projection = useMemo(
    () =>
      buildMultiAgentProjection({
        projectId: pid,
        sessionId: sid,
        children: childrenQuery.sessions,
        teammates: teammatesQuery.data,
        boardAgents: options.boardAgents,
        reachableAgents,
        threads: options.threads,
        runtimeProjection,
        tasks: tasksQuery.data,
        peerMessages: peerMessagesQuery.data,
        workflows: workflowsQuery.data,
        stallThresholdMs: options.stallThresholdMs,
        nowMs: options.nowMs,
      }),
    [
      pid,
      sid,
      childrenQuery.sessions,
      teammatesQuery.data,
      options.boardAgents,
      reachableAgents,
      options.threads,
      runtimeProjection,
      tasksQuery.data,
      peerMessagesQuery.data,
      workflowsQuery.data,
      options.stallThresholdMs,
      options.nowMs,
    ],
  );

  const isLoading =
    childrenQuery.isLoading ||
    teammatesQuery.isLoading ||
    (options.reachableAgents === undefined && reachableQuery.isLoading) ||
    tasksQuery.isLoading ||
    peerMessagesQuery.isLoading ||
    workflowsQuery.isLoading;

  const isFetching =
    childrenQuery.isFetching ||
    teammatesQuery.isFetching ||
    (options.reachableAgents === undefined && reachableQuery.isFetching) ||
    tasksQuery.isFetching ||
    peerMessagesQuery.isFetching ||
    workflowsQuery.isFetching;

  return {
    projection,
    runtimeProjection,
    agents: projection.agents,
    tasks: projection.tasks,
    handoffs: projection.handoffs,
    capabilities: projection.capabilities,
    counts: projection.counts,
    isLoading,
    isFetching,
    approveMessage: peerMessagesQuery.approve,
    denyMessage: peerMessagesQuery.deny,
    createTask: tasksQuery.create,
    updateTask: tasksQuery.update,
    removeTask: tasksQuery.remove,
    controlWorkflow: workflowsQuery.control,
  };
}
