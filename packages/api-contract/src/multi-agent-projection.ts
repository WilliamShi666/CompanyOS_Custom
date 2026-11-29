/**
 * Canonical multi-agent projection wire contract (`kortix.multi_agent.v1`).
 *
 * Unifies cloud child sessions, separate-sandbox teammates across harnesses,
 * in-process session-log threads, local daemon subagents, shared team tasks,
 * and peer handoffs into one typed projection.
 *
 * Keep import-free beyond `zod`: kortixd bundles this file into its standalone binary.
 */
import { z } from 'zod';

export const MULTI_AGENT_PROJECTION_SCHEMA_VERSION = 'kortix.multi_agent.v1' as const;

export const AGENT_LIVENESS_STATES = [
  'starting',
  'working',
  'waiting_approval',
  'stalled',
  'completed',
  'failed',
  'crashed',
] as const;
export const AgentLivenessStateSchema = z.enum(AGENT_LIVENESS_STATES);
export type AgentLivenessState = z.infer<typeof AgentLivenessStateSchema>;

export const AGENT_EXECUTION_KINDS = [
  'cloud_session',
  'in_process_thread',
  'local_subagent',
] as const;
export const AgentExecutionKindSchema = z.enum(AGENT_EXECUTION_KINDS);
export type AgentExecutionKind = z.infer<typeof AgentExecutionKindSchema>;

export const AGENT_ROLE_KINDS = [
  'lead',
  'subagent',
  'teammate',
  'workflow_agent',
] as const;
export const AgentRoleKindSchema = z.enum(AGENT_ROLE_KINDS);
export type AgentRoleKind = z.infer<typeof AgentRoleKindSchema>;

export const AgentAttentionKindSchema = z.enum(['question', 'approval', 'held_message']);
export type AgentAttentionKind = z.infer<typeof AgentAttentionKindSchema>;

export const AgentNodeSchema = z.object({
  id: z.string(),
  name: z.string(),
  handle: z.string().nullable().optional(),
  role: AgentRoleKindSchema,
  execution_kind: AgentExecutionKindSchema,
  harness: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  liveness: AgentLivenessStateSchema,
  working_since: z.string().nullable().optional(),
  last_activity_at: z.string().nullable().optional(),
  current_action: z.string().nullable().optional(),
  current_tool: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  error_code: z.string().nullable().optional(),
  error_message: z.string().nullable().optional(),
  child_session_id: z.string().nullable().optional(),
  thread_id: z.string().nullable().optional(),
  parent_id: z.string().nullable().optional(),
  team_lead_session_id: z.string().nullable().optional(),
  workflow_run_id: z.string().nullable().optional(),
  attention: AgentAttentionKindSchema.nullable().optional(),
  can_steer: z.boolean(),
  can_stop: z.boolean(),
  can_open_session: z.boolean(),
});
export type AgentNode = z.infer<typeof AgentNodeSchema>;

export const TASK_NODE_STATUSES = [
  'pending',
  'ready',
  'in_progress',
  'blocked',
  'completed',
  'failed',
] as const;
export const TaskNodeStatusSchema = z.enum(TASK_NODE_STATUSES);
export type TaskNodeStatus = z.infer<typeof TaskNodeStatusSchema>;

export const TaskNodeSchema = z.object({
  id: z.string(),
  seq: z.number().int().nonnegative(),
  subject: z.string(),
  description: z.string(),
  status: TaskNodeStatusSchema,
  raw_status: z.enum(['pending', 'in_progress', 'completed', 'failed']),
  owner_handle: z.string().nullable(),
  owner_session_id: z.string().nullable(),
  depends_on: z.array(z.number().int().nonnegative()),
  blocks: z.array(z.number().int().nonnegative()),
  summary: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type TaskNode = z.infer<typeof TaskNodeSchema>;

export const PeerHandoffEventSchema = z.object({
  id: z.string(),
  from_id: z.string(),
  from_handle: z.string(),
  to_id: z.string(),
  to_handle: z.string(),
  type: z.enum(['message', 'shutdown_request', 'shutdown_response']),
  status: z.enum(['delivered', 'held', 'refused', 'denied', 'expired', 'dropped']),
  summary: z.string().nullable(),
  message: z.string(),
  notify_when_idle: z.boolean(),
  requires_approval: z.boolean(),
  created_at: z.string(),
  decided_at: z.string().nullable(),
});
export type PeerHandoffEvent = z.infer<typeof PeerHandoffEventSchema>;

export const MultiAgentCapabilitiesSchema = z.object({
  has_agents: z.boolean(),
  has_tasks: z.boolean(),
  has_dag_edges: z.boolean(),
  has_mailboxes: z.boolean(),
});
export type MultiAgentCapabilities = z.infer<typeof MultiAgentCapabilitiesSchema>;

export const MultiAgentCountsSchema = z.object({
  total_agents: z.number().int().nonnegative(),
  active_agents: z.number().int().nonnegative(),
  waiting_approval: z.number().int().nonnegative(),
  stalled_agents: z.number().int().nonnegative(),
  crashed_agents: z.number().int().nonnegative(),
  completed_agents: z.number().int().nonnegative(),
  failed_agents: z.number().int().nonnegative(),
  pending_approvals: z.number().int().nonnegative(),
  total_tasks: z.number().int().nonnegative(),
  completed_tasks: z.number().int().nonnegative(),
});
export type MultiAgentCounts = z.infer<typeof MultiAgentCountsSchema>;

export const MultiAgentProjectionSchema = z.object({
  schema: z.literal(MULTI_AGENT_PROJECTION_SCHEMA_VERSION),
  session_id: z.string(),
  project_id: z.string(),
  generated_at: z.string(),
  agents: z.array(AgentNodeSchema),
  tasks: z.array(TaskNodeSchema),
  handoffs: z.array(PeerHandoffEventSchema),
  capabilities: MultiAgentCapabilitiesSchema,
  counts: MultiAgentCountsSchema,
});
export type MultiAgentProjection = z.infer<typeof MultiAgentProjectionSchema>;
