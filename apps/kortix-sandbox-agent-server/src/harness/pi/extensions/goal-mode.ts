/**
 * Goal mode: a chat that owns a goal (`kortix goals new --here`) stays on it.
 * The Goals API holds the goal and decides done (an independent verifier
 * session); this extension keeps the chat working it, deterministically:
 *
 * - every turn, the goal and its criteria lead the system prompt;
 * - a run may not settle while the goal is `active` and the run recorded
 *   nothing on it (`kortix goals progress | verify | transition`): it goes
 *   back to the model with a hidden note, at most `MAX_NUDGES` times, and
 *   stops early when a nudged step used no tool (it is stuck, not working);
 * - while the goal waits on the outside world, the goal's heartbeat loop
 *   (the API's, every 4 h by default) wakes the chat; `waiting_on_user`,
 *   `verifying`, a pause or a stop let the run settle;
 * - the person ends it by telling the chat (`kortix goals stop`: goal mode
 *   has no Goals page). That command runs only in a turn the person started:
 *   in a wake, a loop fire or a peer message it is blocked, so the chat
 *   cannot drop its goal while nobody watches.
 *
 * The chat reads its goal once per box (`undefined` → read); after that only
 * while it has one, or after a run that ran `kortix goals`. A chat without a
 * goal costs one API call per box. Registered by runtime.ts
 * `goalModeExtensions` for a top-level session whose box lists `goal_mode`.
 */
import type { InlineExtension } from '@earendil-works/pi-coding-agent'
import {
  GOAL_NOTE_TYPE,
  goalSection,
  goalSettle,
  ownGoal,
  personTurn,
  runMessages,
  stopRefusal,
  touchedGoals,
  type ChatGoal,
  type GuardMessage,
} from '../../shared/external-turn-guards'

export {
  GOAL_MODE_BOX_FLAG,
  GOAL_NOTE_TYPE,
  MAX_NUDGES,
  goalNote,
  goalSection,
  goalSettle,
  ownGoal,
  personTurn,
  recorded,
  stopRefusal,
  touchedGoals,
  type ChatGoal,
  type GoalSettle,
} from '../../shared/external-turn-guards'

export interface GoalModeOptions {
  sessionId: string
  /** The goals this session can read (`GET /workspaces/:id/goals`), or null when the read failed. */
  listGoals: () => Promise<ChatGoal[] | null>
  /** False for a turn the extension leaves alone (a peer message). */
  applies: () => boolean
  /** The text of the prompt that started the current turn. */
  turnText: () => string
  onNudge?: (goal: ChatGoal, nudges: number) => void
}

export function goalMode(options: GoalModeOptions): InlineExtension {
  return {
    name: GOAL_NOTE_TYPE,
    hidden: true,
    factory: (pi) => {
      // undefined: not read yet. null: this chat has no open goal.
      let goal: ChatGoal | null | undefined
      let nudges = 0
      let nudgedAt = 0
      const refresh = async () => {
        const goals = await options.listGoals().catch(() => null)
        // A failed read keeps what the chat knew: never drop a goal on a network error.
        if (goals) goal = ownGoal(goals, options.sessionId)
        return goal ?? null
      }
      pi.on('before_agent_start', async (event) => {
        const current = goal === undefined || goal ? await refresh() : null
        return current ? { systemPrompt: `${event.systemPrompt}\n\n${goalSection(current)}` } : undefined
      })
      pi.on('tool_call', (event) => {
        const reason = stopRefusal(event.input, personTurn(options.turnText()))
        return reason ? { block: true, reason } : undefined
      })
      pi.on('agent_settled', () => {
        nudges = 0
        nudgedAt = 0
      })
      pi.on('agent_before_settle', async (event) => {
        if (event.outcome !== 'completed' || !options.applies()) return undefined
        const messages = event.context.contextMessages as GuardMessage[]
        const run = runMessages(messages)
        if (goal === undefined || goal || touchedGoals(run)) await refresh()
        const decision = goalSettle(goal ?? null, run, nudges, nudges ? messages.slice(nudgedAt) : [])
        if (!decision.continue) return undefined
        nudges += 1
        nudgedAt = messages.length
        options.onNudge?.(goal!, nudges)
        // pi replaces the entries with each hook's result: keep what an earlier hook added.
        return { entries: [...event.entries, { type: 'custom_message' as const, customType: GOAL_NOTE_TYPE, content: decision.note, display: false }], continue: true }
      })
    },
  }
}
