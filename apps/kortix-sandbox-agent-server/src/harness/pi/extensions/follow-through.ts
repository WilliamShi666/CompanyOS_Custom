/**
 * Follow-through: a top-level session never ends a turn with a wait it does
 * not own. A run that settled with an open wait goes back to the model once,
 * with a hidden note, before the person gets control back.
 *
 * A wait is open when any is true:
 *
 * - the reply offers a later check instead of setting one ("Want me to check
 *   the thread in a couple of hours?");
 * - the reply promises a later check that nothing will run ("⏳ I'll check in
 *   tomorrow morning", with no loop set: real runs on 2026-11-11 did this);
 * - the run acted on the outside world through a connector (sent or replied
 *   to an email, created a transfer, posted a message) and set no wake-up.
 *
 * A promise or an outward action is fine when the session has an active loop
 * or wake-up (`GET …/sessions/:id/reminders`); an offer never is. The check
 * reads what the run did, not the language it wrote in, except for the offer
 * and the promise, which it matches in English and German.
 *
 * pi's `agent_before_settle` with `continue: true` runs one more model
 * request (docs/extensions.md "Guard continuation conditions"). The note goes
 * out at most once per run, so the guard can never loop. Registered by
 * runtime.ts `followThroughExtension` for a top-level session with Loops on.
 */
import type { InlineExtension } from '@earendil-works/pi-coding-agent'
import {
  FOLLOW_THROUGH_NOTE_TYPE,
  followThroughNote,
  openWait,
  type GuardMessage,
  type OpenWait,
} from '../../shared/external-turn-guards'

export {
  FOLLOW_THROUGH_NOTE_TYPE,
  HIDDEN_NOTE_TYPES,
  LOOPS_FLAG,
  failedCalls,
  followThroughNote,
  isHiddenNote,
  openWait,
  outwardActions,
  runMessages,
  setWakeUp,
  type GuardBlock,
  type GuardMessage,
  type OpenWait,
} from '../../shared/external-turn-guards'

export interface FollowThroughOptions {
  /** True when the session has an active loop or wake-up. A failed read counts as true: never nudge on a guess. */
  hasWakeUp: () => Promise<boolean>
  /** False for a turn the guard leaves alone (a peer message, a trigger-started session). */
  applies: () => boolean
  /** Called with each note sent, for the log. */
  onNudge?: (wait: OpenWait) => void
}

export function followThrough(options: FollowThroughOptions): InlineExtension {
  return {
    name: FOLLOW_THROUGH_NOTE_TYPE,
    hidden: true,
    factory: (pi) => {
      let nudged = false
      pi.on('agent_settled', () => {
        nudged = false
      })
      pi.on('agent_before_settle', async (event) => {
        // Not `context.canContinue`: it is false after a final reply, and the note is what the next request continues from.
        if (nudged || event.outcome !== 'completed' || !options.applies()) return undefined
        const wait = await openWait(event.context.contextMessages as GuardMessage[], options.hasWakeUp)
        if (!wait) return undefined
        nudged = true
        options.onNudge?.(wait)
        // The model reads the note; the session log leaves it out (`isHiddenNote`), so the person never sees it.
        // pi replaces the entries with each hook's result: keep what an earlier hook (goal mode) added.
        return { entries: [...event.entries, { type: 'custom_message' as const, customType: FOLLOW_THROUGH_NOTE_TYPE, content: followThroughNote(wait), display: false }], continue: true }
      })
    },
  }
}
