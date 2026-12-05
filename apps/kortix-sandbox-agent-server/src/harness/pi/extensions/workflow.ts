/**
 * Pi `InlineExtension` adapter over the shared workflow engine
 * (`../../shared/workflow/engine.ts`). Preserves all existing Pi workflow exports
 * and behavior.
 */
import type { ExtensionAPI, InlineExtension } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { ownScriptSandbox } from '../codemode'
import { promptOrigin } from '../prompt-origin'
import {
  DEFAULT_STALL_MS,
  describeWorkflow,
  executeWorkflow,
  HANDOFF_MAX_CHARS,
  isWorkflowRunner,
  MAX_ITEMS,
  modeOfWorkflow,
  runnerEnd,
  STALL_ATTEMPTS,
  STRUCTURED_ATTEMPTS,
  WORKFLOW_DEADLINE_MS,
  WORKFLOW_SIZE_GUIDELINE,
  WORKFLOW_TOOL,
  WorkflowRuns,
  type WorkflowControlAnswer,
  type WorkflowHost,
  type WorkflowParams,
  type WorkflowUpdate,
} from '../../shared/workflow/engine'
import { listCheckout, SAVED_WORKFLOWS_DIR } from '../../shared/workflow/workflow-store'
import { subagentTypes, type KortixHost } from './subagents'

export {
  DEFAULT_STALL_MS,
  HANDOFF_MAX_CHARS,
  isWorkflowRunner,
  MAX_ITEMS,
  runnerEnd,
  STALL_ATTEMPTS,
  STRUCTURED_ATTEMPTS,
  WORKFLOW_DEADLINE_MS,
  WORKFLOW_SIZE_GUIDELINE,
  WORKFLOW_TOOL,
  WorkflowRuns,
  type WorkflowControlAnswer,
}

const parameters = Type.Object({
  script: Type.String({
    description:
      'The workflow script; required. Plain JavaScript with top-level await, optionally starting with `export const meta = { name, description, phases }`. Its return value is the tool result. Pass "" with name or resume_run_id: their script runs.',
  }),
  description: Type.Optional(Type.String({ description: "A short (3-6 words) title of the run, shown as the card title. Default: the script's meta.description." })),
  args: Type.Optional(Type.Any({ description: 'Any JSON value; the script reads it as `args`. Pass arrays and objects as JSON values, not as a JSON string.' })),
  max_agents: Type.Optional(
    Type.Integer({ minimum: 1, description: 'The number of agent() calls the script makes. The person approves this number, and the run refuses any agent() past it. Default: the limit.' }),
  ),
  resume_run_id: Type.Optional(
    Type.String({
      description:
        'Resume an earlier run (the run_id its result names) with this script, edited or not, or with its own script when script is "". Every agent() call that completed there with the same prompt and options returns its saved result; every other call runs.',
    }),
  ),
  fresh: Type.Optional(
    Type.Boolean({ description: "true: start a new run even though this session's latest run did not finish. Without it, a new workflow resumes that run automatically." }),
  ),
  name: Type.Optional(Type.String({ description: `Run the saved workflow ${SAVED_WORKFLOWS_DIR}/<name>.js, with script "" (pass args as usual).` })),
})

function adaptHost(host: KortixHost): WorkflowHost {
  return {
    turnOrigin: () => host.turnOrigin(),
    promptOrigin: (text) => promptOrigin(text),
    turnPrompt: () => host.turnPrompt(),
    turnId: () => host.turnId(),
    turnIsFirstPrompt: () => host.turnIsFirstPrompt(),
    failTurn: (failure) => host.failTurn(failure),
    workflowRuns: () => host.workflowRuns(),
    subagentTypes: () => subagentTypes(host),
    anyProjectAgent: host.anyProjectAgent ? () => host.anyProjectAgent!() : undefined,
    currentAgentName: host.currentAgentName ? () => host.currentAgentName!() : undefined,
    toolNames: () => host.toolNames(),
    spawnSession: (input) => host.spawnSession(input),
    workflowLimits: () => host.workflowLimits(),
    ask: (questions, toolCallId) => host.ask(questions, toolCallId),
    sessionContext: () => host.sessionContext(),
    workflowStateDir: () => host.workflowStateDir(),
    projectCheckout: () => host.projectCheckout(),
    projectApi: () => host.projectApi(),
    scriptSandbox: ownScriptSandbox,
  }
}

/** The extension, bound to the runtime that hosts it. */
export function workflow(host: KortixHost): InlineExtension {
  return { name: 'kortix-workflow', factory: (pi) => register(pi, host) }
}

function register(pi: ExtensionAPI, piHost: KortixHost): void {
  const host = adaptHost(piHost)
  // Registered on session_start (and again on reload): the description lists the named agents and the saved workflows.
  pi.on('session_start', () => {
    const checkout = host.projectCheckout()
    const limits = host.workflowLimits()
    pi.registerTool({
      name: WORKFLOW_TOOL,
      label: WORKFLOW_TOOL,
      description: describeWorkflow(
        host.anyProjectAgent?.() === true ? ['any agent of this project, by name (kortix_agents list)'] : [...host.subagentTypes().keys()],
        limits,
        checkout ? listCheckout(checkout) : [],
        modeOfWorkflow(host, limits),
      ),
      parameters,
      // Alone in its batch: its children take the box's separate-session slots, which a parallel `agent` call would contend for.
      executionMode: 'sequential' as const,
      // A script may not call it (nestedCallGate), so with codemode `only` the model calls it directly, like `agent`.
      ...(piHost.codemodeOnly?.() ? { exposure: 'model-only' as const } : {}),
      execute: (toolCallId: string, params: WorkflowParams, signal: AbortSignal | undefined, onUpdate?: (update: WorkflowUpdate) => void) =>
        executeWorkflow(host, toolCallId, params ?? { script: '' }, signal, onUpdate),
    })
  })
}
