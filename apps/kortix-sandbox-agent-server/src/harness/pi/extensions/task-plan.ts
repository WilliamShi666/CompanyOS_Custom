/**
 * A Kortix Bot task's plan: `update_plan`. A session a Bot starts
 * (`kortix.bot.task` in its runtime context, set only by the API) keeps the
 * steps of its work current, and the Bot's chat and task bar show each step
 * with its state while the task runs:
 *
 * | Tool | Call |
 * | --- | --- |
 * | `update_plan` | `PUT /v1/workspaces/:id/sessions/:self/plan` (`BotRunPlanBody`) → `200 BotRun` |
 *
 * The plan comes first: the system prompt says so every turn (`TASK_PLAN_SECTION`),
 * and a task's first other tool call is refused with the reason until it has tried
 * `update_plan` (at most `PLAN_FIRST_REFUSALS` times, so a task never stalls on it).
 *
 * Every call sends the whole list and replaces the last one, so a lost or
 * repeated call never leaves a half-written plan. The API takes the call only
 * from this session's own token, and only while the session is a Bot's task.
 *
 * Registered only on a Bot task with a control plane (runtime.ts `multiAgentExtensions`).
 */
import type { ExtensionAPI, InlineExtension } from '@earendil-works/pi-coding-agent'
import type { KortixCardRow } from '@kortix/api-contract/kortix-tool-card'
import { BOT_RUN_STEP_TITLE_MAX, BOT_RUN_STEPS_MAX, type BotRunPlanBody, type BotRunStep, type BotRunStepStatus } from '@kortix/api-contract/multi-agent'
import { Type } from 'typebox'
import { apiErrorMessage, callApi, errorKind, failure, sessionPath, toolReturn, type ControlPlane, type MultiAgentToolResult } from './control-plane'

export const TASK_PLAN_TOOL = 'update_plan' as const

const parameters = Type.Object({
  steps: Type.Array(
    Type.Object({
      title: Type.String({ description: 'Short and verb-first, in words the person who asked understands, e.g. "Install the repo".' }),
      status: Type.Union([Type.Literal('pending'), Type.Literal('in_progress'), Type.Literal('completed')], { description: 'pending: not started. in_progress: the step you work on now. completed: done.' }),
    }),
    { description: `The whole plan, in order, 2 to ${BOT_RUN_STEPS_MAX} steps. It replaces the last one.` },
  ),
})

const DESCRIPTION =
  'You work on a task for a Kortix Bot. The people who asked watch your plan live, step by step. ' +
  'Before your first action, call update_plan with the 2-7 steps you will take, in order, each a short verb-first phrase a non-engineer understands ' +
  '("Install the repo", "Install the command", "Run the setup"), the first one in_progress. ' +
  'Call it again the moment a step is done: mark it completed and the next one in_progress. Keep exactly one step in_progress while you work. ' +
  'When the plan changes, send the new list: add, rename or drop steps. Send the whole list every time. Mark every step completed before you report back.'

/** The system prompt section a Bot task reads every turn: the plan comes first. */
export const TASK_PLAN_SECTION =
  '## Your plan\n' +
  'The people who asked for this task watch it as a checklist of steps. ' +
  `Your first tool call is ${TASK_PLAN_TOOL} with the 2-7 steps you will take, the first one in_progress. ` +
  `After each step, call ${TASK_PLAN_TOOL} again: that step completed, the next one in_progress. ` +
  'Before your final report, every step is completed.'

/** The most times the task is told to write its plan first before its other calls go through anyway. */
export const PLAN_FIRST_REFUSALS = 2

/**
 * The plan-first rule, as state: an other tool call is refused (with the reason) until the
 * task has called `update_plan` once, at most `PLAN_FIRST_REFUSALS` times. A plan the API
 * refused still counts as tried, so a task never waits on a plan it cannot save. Pure.
 */
export function planFirstGate(): (toolName: string) => string | null {
  let tried = false
  let refused = 0
  return (toolName) => {
    if (toolName === TASK_PLAN_TOOL) {
      tried = true
      return null
    }
    if (tried || refused >= PLAN_FIRST_REFUSALS) return null
    refused += 1
    return `Write your plan first: call ${TASK_PLAN_TOOL} with the 2-7 steps you will take, the first one in_progress. Then make this call again.`
  }
}

/** The extension, bound to the runtime that hosts it. */
export function taskPlan(host: { controlPlane(): ControlPlane | null }): InlineExtension {
  return {
    name: 'kortix-task-plan',
    factory: (pi: ExtensionAPI) => {
      const gate = planFirstGate()
      pi.on('before_agent_start', (event) => ({ systemPrompt: `${event.systemPrompt}\n\n${TASK_PLAN_SECTION}` }))
      pi.on('tool_call', (event) => {
        const reason = gate(event.toolName)
        return reason ? { block: true, reason } : undefined
      })
      pi.on('session_start', () => {
        pi.registerTool({
          name: TASK_PLAN_TOOL,
          label: TASK_PLAN_TOOL,
          description: DESCRIPTION,
          parameters: parameters as never,
          executionMode: 'parallel' as const,
          execute: async (_id: string, params: { steps?: unknown }, signal: AbortSignal | undefined) => toolReturn(await updatePlan(host.controlPlane(), params?.steps, signal)),
        })
      })
    },
  }
}

const STATUSES: readonly BotRunStepStatus[] = ['pending', 'in_progress', 'completed']

/** The steps the model sent, cleaned: titles trimmed and cut to the API's limit, empty or malformed steps dropped. Null when nothing is left. */
export function planSteps(raw: unknown): BotRunStep[] | null {
  if (!Array.isArray(raw)) return null
  const steps = raw.flatMap((step): BotRunStep[] => {
    if (!step || typeof step !== 'object') return []
    const { title, status } = step as { title?: unknown; status?: unknown }
    const text = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim().slice(0, BOT_RUN_STEP_TITLE_MAX) : ''
    if (!text || !STATUSES.includes(status as BotRunStepStatus)) return []
    return [{ title: text, status: status as BotRunStepStatus }]
  })
  return steps.length > 0 ? steps.slice(0, BOT_RUN_STEPS_MAX) : null
}

const BADGE: Record<BotRunStepStatus, string> = { pending: 'to do', in_progress: 'in progress', completed: 'done' }
const row = (step: BotRunStep): KortixCardRow => ({ title: step.title, badge: BADGE[step.status] })

export async function updatePlan(plane: ControlPlane | null, raw: unknown, signal?: AbortSignal): Promise<MultiAgentToolResult> {
  const steps = planSteps(raw)
  if (!steps) return failure(TASK_PLAN_TOOL, 'update', 'Plan not saved', { kind: 'invalid', message: 'Send steps: a list of { title, status } with a non-empty title and status pending, in_progress or completed.' })
  if (!plane) return failure(TASK_PLAN_TOOL, 'update', 'Plan not saved', { kind: 'failed', message: 'This session has no Kortix control plane, so it cannot save a plan.' })
  const body: BotRunPlanBody = { steps }
  let answer
  try {
    answer = await callApi(plane, 'PUT', sessionPath(plane.projectId, plane.sessionId, '/plan'), body, signal)
  } catch (err) {
    return failure(TASK_PLAN_TOOL, 'update', 'Plan not saved', { kind: 'failed', message: `The Kortix API could not be reached: ${err instanceof Error ? err.message : String(err)}` })
  }
  if (answer.status !== 200) return failure(TASK_PLAN_TOOL, 'update', 'Plan not saved', { kind: errorKind(answer.status), message: apiErrorMessage(answer, 'The plan was not saved') })
  const done = steps.filter((step) => step.status === 'completed').length
  const current = steps.find((step) => step.status === 'in_progress')
  return {
    ok: true,
    tool: TASK_PLAN_TOOL,
    action: 'update',
    card: { title: current ? current.title : done === steps.length ? 'Plan done' : 'Plan updated', subtitle: `${done} of ${steps.length} steps done`, status: 'done', rows: steps.map(row) },
    data: { steps },
  }
}
