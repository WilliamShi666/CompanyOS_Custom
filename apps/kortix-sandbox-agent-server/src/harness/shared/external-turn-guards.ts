/**
 * Shared turn guards (`goal-mode` and `follow-through`) for all harnesses.
 *
 * Pure detection, formatting, transcript conversion, and the stateful
 * `ExternalTurnGuardController` live here in `harness/shared/` so Pi extensions
 * and external adapters (`claude-code`, `codex`, `deepseek-harness`, `hermes`)
 * share one implementation without duplicating rules or regexes.
 */
import type { SessionLogMessage, ToolCallBlock } from '@kortix/api-contract/session-log'
import { enabledFeatureFlags } from '@/lib/config/feature-flags'
import { kortixApiFetch } from '@/lib/kortix-api/workspace-routes'

export const FOLLOW_THROUGH_NOTE_TYPE = 'kortix-follow-through' as const
/** The project flag behind session loops and wake-ups (`reminders`, named Loops). */
export const LOOPS_FLAG = 'reminders'

export const GOAL_MODE_BOX_FLAG = 'goal_mode'
/** Must stay in `HIDDEN_NOTE_TYPES`: the session log hides these notes. */
export const GOAL_NOTE_TYPE = 'kortix-goal' as const
/** Reply guard hidden note type (matches `pi/extensions/reply-guard.ts`). */
export const REPLY_NOTE_TYPE = 'kortix-reply' as const
/** Nudges per run: each one is a model request. */
export const MAX_NUDGES = 3

export type HiddenNoteType = typeof FOLLOW_THROUGH_NOTE_TYPE | typeof GOAL_NOTE_TYPE

/** The hidden notes the runtime adds before a run may settle. */
export const HIDDEN_NOTE_TYPES: Set<string> = new Set([
  FOLLOW_THROUGH_NOTE_TYPE,
  GOAL_NOTE_TYPE,
  REPLY_NOTE_TYPE,
])

/** Why the run must not settle yet under follow-through. */
export type OpenWait =
  | { kind: 'offer'; offer: string }
  | { kind: 'promise'; promise: string }
  | { kind: 'acted'; actions: string[] }

/** Normalized message block shape read by pure turn-guard detectors. */
export type GuardBlock = {
  type: string
  id?: string
  text?: string
  name?: string
  arguments?: Record<string, unknown>
}

/** Normalized message shape read by pure turn-guard detectors. */
export type GuardMessage = {
  role: string
  content?: string | GuardBlock[]
  toolCallId?: string
  isError?: boolean
}

/** The fields of a goal (`GET /workspaces/:id/goals`) the guard reads. */
export interface ChatGoal {
  goal_id: string
  title: string
  state: string
  slug: string
  folder: string
  owner_session_id: string | null
  paused_at: string | null
  waiting_on: string | null
  next_wake_at: string | null
  criteria: { id: string; text: string; reported_met?: boolean; verified?: boolean }[]
}

export type GoalSettle = { continue: false } | { continue: true; note: string }

export type ExternalPromptOrigin = 'human' | 'peer' | 'trigger' | 'notice'

/** The tag a trigger-started session's prompt carries (`@kortix/shared/trigger-event`). */
export const EXTERNAL_TRIGGER_EVENT_TAG = '<trigger_event>'

/** Prompt-envelope header matching `@kortix/shared/peer-message-prompt` without importing `@kortix/shared`. */
const PEER_MESSAGE_HEAD =
  /^\[(message|shutdown request|shutdown response|idle notice) from ([^\n·]+?) · session ([0-9a-f]{8}) · #([A-Za-z0-9_-]{1,64})(?: · ([^\n\]]*))?\]\n/
/** The head `reminderPromptText` writes (`@kortix/shared/reminder-prompt`). */
const REMINDER_HEAD = /^\[REMINDER (?:reminder|trigger|automation)\.[0-9a-f]{12} — /
/** The head apps/api `subagentNoticeText` opens a background subagent's or teammate's report with. */
const NOTICE_HEAD =
  /^(?:A background subagent you started has finished|Your teammate [A-Za-z0-9._-]+ finished its turn and is idle)\. This message is from the platform, not from the user\./
const SESSION_REPORT_TAG = '<kortix_system type="session-report"'

/** Harness-neutral prompt-origin check for external harness turn guards. */
export function externalPromptOrigin(
  text: string | null | undefined,
  opts: { synthetic?: boolean } = {},
): ExternalPromptOrigin {
  const value = text ?? ''
  if (PEER_MESSAGE_HEAD.test(value)) return 'peer'
  if (REMINDER_HEAD.test(value) || value.includes(EXTERNAL_TRIGGER_EVENT_TAG)) return 'trigger'
  if (NOTICE_HEAD.test(value) || (opts.synthetic === true && value.includes(SESSION_REPORT_TAG))) return 'notice'
  return 'human'
}

// ── Follow-through pure detectors & note builders ─────────────────────────────

const ASK = String.raw`(?:want me to|do you want me to|should I|shall I|would you like me to|I can|I could|happy to|soll ich|willst du(?:, dass ich)?|möchtest du(?:, dass ich)?|sollen wir)`
const LATER = String.raw`(?:check|watch|follow[ -]?up|remind|chase|ping|look again|keep an eye|monitor|nudge|circle back|let you know when|tell you when|get back to you|check back|report back|nachschauen|nachsehen|prüfen|nachhaken|erinnern|im Auge|Bescheid|melde mich)`
/** "Want me to check the thread for her answer in a couple of hours?": one sentence, ending in a question mark. */
const OFFER = new RegExp(
  String.raw`[^.!?\n]{0,200}\b${ASK}\b[^.!?\n]{0,160}\b${LATER}[^.!?\n]{0,160}\?`,
  'i',
)
const WILL = String.raw`(?:I['’]ll|I will|I['’]m going to|ich)`
const WHEN = String.raw`(?:tomorrow|tonight|morning|afternoon|evening|later|daily|hourly|every|in (?:a|an|\d+|a few|a couple)|at \d|after|until|once|by (?:mon|tue|wed|thu|fri|sat|sun|\d)|on (?:mon|tue|wed|thu|fri|sat|sun)|if (?:she|he|they|it|nothing)|morgen|später|täglich|in \d+|um \d|bis|sobald|falls)`
/** "⏳ I'll check in tomorrow morning", "if she's still quiet after 2 days, I'll draft a chase": a check the reply says will happen. */
const PROMISE = new RegExp(
  String.raw`(?:^|\n)\s{0,10}⏳[^\n]{0,300}|[^.!?\n]{0,200}\b${WILL}\b[^.!?\n]{0,160}\b${LATER}[^.!?\n]{0,200}|[^.!?\n]{0,200}\b${WHEN}\b[^.!?\n]{0,160}\b${WILL}\b[^.!?\n]{0,160}\b${LATER}[^.!?\n]{0,200}`,
  'i',
)
/**
 * The reply text the guard reads: its end. An offer or a promise closes a reply, and the patterns
 * run in the daemon's one thread, so their input and every quantifier are bounded.
 */
const REPLY_TAIL_CHARS = 4000
const HAS_WHEN = new RegExp(String.raw`\b${WHEN}\b|⏳`, 'i')

/** A connector call the CLI runs: `kortix connectors call <slug> <action> …`. */
const CONNECTOR_CALL = /\bkortix\s+connectors\s+call\s+([\w.-]+)\s+([\w.-]+)/g
/** An action that hands something to someone else, whose answer comes later. */
const OUTWARD =
  /(?:^|[_.-])(?:send|reply|forward|draft|post|message|mail|invite|transfer|pay|payment|fund|order|book|submit|request|quote|invoice)/i
/** A read, by its leading verb after an optional toolkit prefix: `GMAIL_LIST_DRAFTS`, `get_invoice`. */
const READ = /^(?:[a-z0-9]+[_.-])?(?:get|list|fetch|search|find|read|count)(?:[_.-]|$)/i
/** The tools and commands that set a wake-up. */
const WAKE_ACTIONS = new Set(['follow_up', 'wake_on', 'create', 'automate'])
/** The tools whose work reports back by itself: a promise to report it needs no wake-up. */
const DELEGATING = new Set([
  'agent',
  'task',
  'workflow',
  'send_message',
  'kortix_agent',
  'kortix_workflow',
  'kortix_send_message',
])
/**
 * Connector calls whose answer Kortix delivers by itself: a browser handoff and a Browser account
 * sign-in link wake the session when the person presses Done, or when the request times out. They
 * need no wake-up, and a note asking for one made the agent explain to the person why it set none.
 */
const REPORTS_BACK = new Set(['kortix-browser.request_human', 'kortix-browser.create_account'])
const WAKE_COMMAND = /\bkortix\s+(?:loops?\s+(?!ls\b|list\b|rm\b|delete\b|pause\b)|triggers\s+add\b|goals\s+new\b)/

function blocks(message: GuardMessage): GuardBlock[] {
  if (typeof message.content === 'string') return [{ type: 'text', text: message.content }]
  return Array.isArray(message.content) ? message.content : []
}

/** Strip `mcp__<server>__` prefix and lowercase for uniform built-in/MCP tool matching. */
function normalizeGuardToolName(name: string | undefined): string {
  const lower = (name ?? '').trim().toLowerCase()
  if (lower.startsWith('mcp__')) {
    const sep = lower.indexOf('__', 'mcp__'.length)
    if (sep !== -1) return lower.slice(sep + 2)
  }
  return lower
}

/** The messages of the current run: everything after the last user message. */
export function runMessages(messages: readonly GuardMessage[]): GuardMessage[] {
  let start = messages.length
  while (start > 0 && messages[start - 1]!.role !== 'user') start--
  return messages.slice(start)
}

/** The text a tool call ran: a shell command, or its arguments. */
function callText(block: GuardBlock): string {
  const args = block.arguments ?? {}
  if (typeof args.command === 'string') return args.command
  if (typeof args.cmd === 'string') return args.cmd
  return JSON.stringify(args)
}

/** The tool calls of the run whose result is an error: such a call set or recorded nothing. */
export function failedCalls(run: readonly GuardMessage[]): Set<string | undefined> {
  return new Set(
    run.filter((message) => message.role === 'toolResult' && message.isError).map((message) => message.toolCallId),
  )
}

/** The run set a wake-up itself (the API is asked only when it did not). A call whose result is an error set nothing. */
export function setWakeUp(run: readonly GuardMessage[]): boolean {
  const failed = failedCalls(run)
  return run.some((message) =>
    blocks(message).some((block) => {
      if (block.type !== 'toolCall' || (block.id && failed.has(block.id))) return false
      if (normalizeGuardToolName(block.name) === 'kortix_schedules') {
        return WAKE_ACTIONS.has(String(block.arguments?.action ?? ''))
      }
      return WAKE_COMMAND.test(callText(block))
    }),
  )
}

/** Each connector call of the run, as `[slug, action]`, in order. */
function connectorCalls(run: readonly GuardMessage[]): [string, string][] {
  return run.flatMap((message) =>
    blocks(message)
      .filter((block) => block.type === 'toolCall')
      .flatMap((block) =>
        [...callText(block).matchAll(CONNECTOR_CALL)].map(
          ([, slug, action]): [string, string] => [slug!, action!],
        ),
      ),
  )
}

/** The run handed work to a colleague, a workflow, another session or the person (a browser handoff). */
function delegated(run: readonly GuardMessage[]): boolean {
  return (
    run.some((message) =>
      blocks(message).some(
        (block) => block.type === 'toolCall' && DELEGATING.has(normalizeGuardToolName(block.name)),
      ),
    ) || connectorCalls(run).some(([slug, action]) => REPORTS_BACK.has(`${slug}.${action}`))
  )
}

/** `gmail.reply_to_thread`: each outward connector call of the run, in order, once. */
export function outwardActions(run: readonly GuardMessage[]): string[] {
  const found = new Set<string>()
  for (const [slug, action] of connectorCalls(run)) {
    const call = `${slug}.${action}`
    if (!REPORTS_BACK.has(call) && !READ.test(action) && OUTWARD.test(action)) found.add(call)
  }
  return [...found]
}

/** The run's last reply text. */
function finalText(run: readonly GuardMessage[]): string {
  for (let index = run.length - 1; index >= 0; index--) {
    const message = run[index]!
    if (message.role !== 'assistant') continue
    const text = blocks(message)
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('\n')
      .trim()
    if (text) return text
  }
  return ''
}

/** The wait this run leaves open, or null. `hasWakeUp` is asked only when the run looks open. */
export async function openWait(
  messages: readonly GuardMessage[],
  hasWakeUp: () => Promise<boolean>,
): Promise<OpenWait | null> {
  const run = runMessages(messages)
  if (setWakeUp(run)) return null
  const text = finalText(run).slice(-REPLY_TAIL_CHARS)
  const offer = text.match(OFFER)?.[0]?.trim()
  const promise = text.match(PROMISE)?.[0]?.trim()
  const actions = outwardActions(run)
  const wait: OpenWait | null = offer
    ? { kind: 'offer', offer }
    : promise && HAS_WHEN.test(promise) && !delegated(run)
      ? { kind: 'promise', promise }
      : actions.length
        ? { kind: 'acted', actions }
        : null
  if (!wait) return null
  // An offer still breaks the rule with a loop set: the person must not be asked for what is already running.
  if (wait.kind !== 'offer' && (await hasWakeUp())) return null
  return wait
}

/** The hidden note the model reads before it may end the turn. */
export function followThroughNote(wait: OpenWait): string {
  const why =
    wait.kind === 'offer'
      ? `Your reply offers a later check instead of setting it: "${wait.offer}"`
      : wait.kind === 'promise'
        ? `Your reply promises a later check, and no loop or wake-up is set to run it: "${wait.promise}"`
        : `This turn acted on the outside world (${wait.actions.join(', ')}) and no loop or wake-up is set for what comes back.`
  return [
    `[follow-through] ${why}`,
    'Never ask the person whether to follow up. Own the wait: set it now with `kortix_schedules` (`wake_on` when an event can wake you, else `follow_up`), with a `text` for the turn that wakes up: what is pending, what to check, what to do for each outcome, when to stop.',
    'Then tell the person in one line what you set: "⏳ I\'ll check the thread for her reply at 21:30 and tell you." Do not repeat the rest of your reply.',
    'Set nothing and reply with nothing when nothing really comes back: the work is complete and verified, or a running hand-off, workflow or team reports back by itself.',
  ].join('\n')
}

/** A session entry that is a hidden settle note: the session log writes no message for it. */
export function isHiddenNote(entry: { type?: string; customType?: string }): boolean {
  return entry.type === 'custom_message' && HIDDEN_NOTE_TYPES.has(entry.customType ?? '')
}

// ── Goal-mode pure detectors & note builders ──────────────────────────────────

const OPEN = new Set(['draft', 'active', 'waiting_on_user', 'verifying'])
/** A command that records where the goal stands. Creating the goal is not one: the turn that creates it starts the work. */
const RECORDS = /\bkortix\s+goals\s+(?:progress|verify|transition)\b/
const GOALS_COMMAND = /\bkortix\s+goals\b/
const STOP_COMMAND = /\bkortix\s+goals\s+stop\b/
/** How every prompt the goal engine writes starts (apps/api goals/rules.ts `goalWakePrompt`). */
const GOAL_WAKE = /^Goal wake: /

export const NON_PERSON_GOAL_STOP_RULE =
  'Non-person turn: this turn came from a wake, a loop, a trigger or another session, not from a person\'s own message. Never run `kortix goals stop` here; do the next step, or ask the person with `kortix goals transition waiting_on_user --reason "<question>"`.'

/** The person started this turn with a message of their own: not a loop fire, a goal wake or a peer message. */
export function personTurn(text: string | null | undefined): boolean {
  return externalPromptOrigin(text) === 'human' && !GOAL_WAKE.test(text ?? '')
}

/** Why a tool call that stops the goal does not run in this turn, or null. */
export function stopRefusal(input: unknown, inPersonTurn: boolean): string | null {
  if (inPersonTurn) return null
  const record = input as { command?: unknown; cmd?: unknown } | null
  const command =
    typeof record?.command === 'string'
      ? record.command
      : typeof record?.cmd === 'string'
        ? record.cmd
        : JSON.stringify(input ?? '')
  if (!STOP_COMMAND.test(command)) return null
  return 'Only the person stops this goal, in a message of their own, and this turn came from a wake, a loop or another session. Do the next step, or ask them: `kortix goals transition waiting_on_user --reason "<question>"`.'
}

function toolCalls(run: readonly GuardMessage[]): GuardBlock[] {
  return run.flatMap((message) => blocks(message).filter((block) => block.type === 'toolCall'))
}

/** This chat's open goal among the goals it can read, or null. */
export function ownGoal(goals: readonly ChatGoal[], sessionId: string): ChatGoal | null {
  return goals.find((goal) => goal.owner_session_id === sessionId && OPEN.has(goal.state)) ?? null
}

/** The run recorded where the goal stands. A recording command whose result is an error recorded nothing. */
export function recorded(run: readonly GuardMessage[]): boolean {
  const failed = failedCalls(run)
  return toolCalls(run).some((block) => !(block.id && failed.has(block.id)) && RECORDS.test(callText(block)))
}

/** The run ran any `kortix goals` command: the goal may have changed. */
export function touchedGoals(run: readonly GuardMessage[]): boolean {
  return toolCalls(run).some((block) => GOALS_COMMAND.test(callText(block)))
}

function criteriaLines(goal: ChatGoal): string {
  return goal.criteria
    .map((c) => `- ${c.id}: ${c.text} (${c.verified ? 'verified' : c.reported_met ? 'reported met' : 'open'})`)
    .join('\n')
}

/** The system-prompt section of a chat with an open goal. */
export function goalSection(goal: ChatGoal): string {
  const state = goal.paused_at ? 'paused by a person' : goal.state
  return [
    '## Goal mode',
    `This chat owns goal "${goal.title}" (${state}). It ends only when the independent verifier passes every criterion, or a person stops it. Never shrink it to something easier.`,
    criteriaLines(goal),
    `Its folder in Files is ${goal.folder}: evidence files go in ${goal.folder}/evidence/ (\`kortix drive put <file> ${goal.folder}/evidence/<name>.md\`).`,
    'Each turn: do the next step that moves it forward, then record where it stands before you end the turn:',
    '- `kortix goals progress --summary "<what changed, what is next>"` (with `--met <id> --evidence <id>=evidence/<name>.md` for a criterion you proved);',
    '- `kortix goals verify` when every criterion is met with evidence: a separate verifier decides;',
    '- `kortix goals transition waiting_on_user --reason "<question>"` when only the person can unblock it;',
    '- `kortix goals transition active --reason "<their answer>"` when they answered that question here: the goal works again.',
    `Waiting on someone else (a reply, an approval, a payment): record it with \`progress\`, set a \`wake_on\` when an event can wake you, and end the turn. The goal's heartbeat wakes this chat${goal.next_wake_at ? ` (next ${goal.next_wake_at})` : ''}.`,
    'The person tells you to stop or drop it: `kortix goals stop --reason "<what they said>"`, then say it is stopped. Only then. Never stop it yourself because it is hard, slow or blocked.',
  ].join('\n')
}

/** The hidden note of a run that would settle on an active goal without recording anything. */
export function goalNote(goal: ChatGoal): string {
  return [
    `[goal] Goal "${goal.title}" is active and this turn recorded nothing on it.`,
    'Do the next step now, or record why you stop: `kortix goals progress --summary "…"`, `kortix goals verify`, or `kortix goals transition waiting_on_user --reason "…"`.',
    'Then end with one line for the person. Do not repeat earlier text.',
  ].join('\n')
}

/**
 * What a settling run does. `nudges` counts this run's notes so far;
 * `sinceNudge` is the messages after the last note (empty before the first).
 */
export function goalSettle(
  goal: ChatGoal | null,
  run: readonly GuardMessage[],
  nudges: number,
  sinceNudge: readonly GuardMessage[],
): GoalSettle {
  if (!goal || goal.state !== 'active' || goal.paused_at) return { continue: false }
  if (recorded(run)) return { continue: false }
  if (nudges >= MAX_NUDGES) return { continue: false }
  // A nudged step that used no tool is stuck: more notes only burn requests.
  if (nudges > 0 && toolCalls(sinceNudge).length === 0) return { continue: false }
  return { continue: true, note: goalNote(goal) }
}

// ── Transcript conversion ─────────────────────────────────────────────────────

function toolInputToArguments(input: ToolCallBlock['input']): Record<string, unknown> {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        // Fall through to command-wrapped string.
      }
    }
    return { command: input }
  }
  return {}
}

/**
 * Convert `ExternalSessionLogAdapter` persisted messages (`user` text, `assistant`
 * `text` + `tool_call` blocks with `result.is_error`) into `GuardMessage[]` so
 * `goalSettle()` and `openWait()` evaluate external harness turns uniformly.
 */
export function sessionLogMessagesToGuardMessages(messages: readonly SessionLogMessage[]): GuardMessage[] {
  const out: GuardMessage[] = []
  for (const message of messages) {
    if (message.kind !== 'turn') continue
    if (message.role === 'user') {
      const text = message.blocks
        .filter((block): block is Extract<SessionLogMessage['blocks'][number], { type: 'text' }> => block.type === 'text')
        .map((block) => block.model_text ?? block.text)
        .join('\n')
      out.push({ role: 'user', content: text })
      continue
    }
    if (message.role === 'assistant') {
      const content: GuardBlock[] = []
      const results: GuardMessage[] = []
      for (const block of message.blocks) {
        if (block.type === 'text') {
          content.push({ type: 'text', id: block.id, text: block.text })
        } else if (block.type === 'tool_call') {
          content.push({
            type: 'toolCall',
            id: block.call_id,
            name: block.name,
            arguments: toolInputToArguments(block.input),
          })
          if (block.result !== undefined || block.status === 'error') {
            results.push({
              role: 'toolResult',
              toolCallId: block.call_id,
              isError: block.result?.is_error === true || block.status === 'error',
            })
          }
        }
      }
      out.push({ role: 'assistant', content }, ...results)
    }
  }
  return out
}

// ── Control-plane fetchers & ExternalTurnGuardController ──────────────────────

const CONTROL_PLANE_TIMEOUT_MS = 10_000

interface ControlPlaneTarget {
  apiOrigin: string
  projectId: string
  token: string
  sessionId: string
}

function resolveControlPlaneTarget(env: NodeJS.ProcessEnv, sessionIdOverride?: string): ControlPlaneTarget | null {
  const apiUrl = env.KORTIX_API_URL?.trim()
  const projectId = env.KORTIX_PROJECT_ID?.trim()
  const token = env.KORTIX_TOKEN?.trim()
  const sessionId = (sessionIdOverride || env.KORTIX_SESSION_ID || '').trim()
  if (!apiUrl || !projectId || !token || !sessionId) return null
  return {
    apiOrigin: apiUrl.replace(/\/+$/, '').replace(/\/v1$/, ''),
    projectId,
    token,
    sessionId,
  }
}

async function defaultFetchGoals(env: NodeJS.ProcessEnv, sessionId: string): Promise<ChatGoal[] | null> {
  const target = resolveControlPlaneTarget(env, sessionId)
  if (!target) return null
  try {
    const res = await kortixApiFetch(
      `${target.apiOrigin}/v1/workspaces/${encodeURIComponent(target.projectId)}/goals`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${target.token}` },
        signal: AbortSignal.timeout(CONTROL_PLANE_TIMEOUT_MS),
      },
    )
    if (res.status !== 200) return null
    const body = (await res.json().catch(() => null)) as { goals?: ChatGoal[] } | null
    return Array.isArray(body?.goals) ? body.goals : null
  } catch {
    return null
  }
}

async function defaultHasActiveReminder(env: NodeJS.ProcessEnv, sessionId: string): Promise<boolean> {
  const target = resolveControlPlaneTarget(env, sessionId)
  // An unreadable or unconfigured list counts as a wake-up: the guard never nudges on a guess.
  if (!target) return true
  try {
    const res = await kortixApiFetch(
      `${target.apiOrigin}/v1/workspaces/${encodeURIComponent(target.projectId)}/sessions/${encodeURIComponent(target.sessionId)}/reminders`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${target.token}` },
        signal: AbortSignal.timeout(CONTROL_PLANE_TIMEOUT_MS),
      },
    )
    if (res.status !== 200) return true
    const body = (await res.json().catch(() => null)) as { reminders?: { state?: string }[] } | null
    const rows = body?.reminders
    return !Array.isArray(rows) || rows.some((row) => row.state === 'active')
  } catch {
    return true
  }
}

export interface TurnGuardRunState {
  isPersonTurn: boolean
  origin: ExternalPromptOrigin
  hasTriggerTag: boolean
  goalNudges: number
  followThroughNudged: boolean
  /** Message IDs present at the time of the most recent goal-mode nudge. */
  seenBeforeLastGoalNudge: Set<string>
  /** True once goal mode settles after nudging (e.g., recorded, hit MAX_NUDGES, or stopped early on 0 tools). */
  goalSettled: boolean
}

export interface TurnGuardRunStateInit {
  isPersonTurn?: boolean
  origin?: ExternalPromptOrigin
  hasTriggerTag?: boolean
}

export function createTurnGuardRunState(init: TurnGuardRunStateInit = {}): TurnGuardRunState {
  return {
    isPersonTurn: init.isPersonTurn ?? true,
    origin: init.origin ?? 'human',
    hasTriggerTag: init.hasTriggerTag ?? false,
    goalNudges: 0,
    followThroughNudged: false,
    seenBeforeLastGoalNudge: new Set(),
    goalSettled: false,
  }
}

export interface TurnGuardPrepareResult {
  extraSystem: string | null
  isPersonTurn: boolean
  origin: ExternalPromptOrigin
  hasTriggerTag: boolean
}

export interface TurnGuardEvaluationResult {
  hiddenNoteType: HiddenNoteType
  prompt: string
}

export interface ExternalTurnGuardControllerOptions {
  env: NodeJS.ProcessEnv
  sessionId: string
  isChildSession: boolean
  fetchGoals?: () => Promise<ChatGoal[] | null>
  hasActiveReminder?: () => Promise<boolean>
}

export interface ExternalTurnGuardController {
  readonly goalModeEnabled: boolean
  readonly followThroughEnabled: boolean
  createRunState(init?: TurnGuardRunStateInit): TurnGuardRunState
  prepareTurn(promptText: string, options?: { activate?: boolean }): Promise<TurnGuardPrepareResult>
  setActiveTurnIsPerson(isPerson: boolean): void
  currentGoalExtraSystem(isPersonTurn: boolean): string | null
  checkToolCall(input: unknown): string | null
  evaluateAfterTurn(
    runLogMessages: readonly SessionLogMessage[],
    state: TurnGuardRunState,
  ): Promise<TurnGuardEvaluationResult | null>
  cachedActiveGoal(): ChatGoal | null
}

/**
 * Create a stateful turn-guard controller (`goal-mode` + `follow-through`) for
 * an external harness runtime (`claude-code`, `codex`, `deepseek-harness`, `hermes`).
 */
export function createExternalTurnGuardController(
  options: ExternalTurnGuardControllerOptions,
): ExternalTurnGuardController {
  const flags = enabledFeatureFlags(options.env)
  const goalModeEnabled = !options.isChildSession && (flags.has(GOAL_MODE_BOX_FLAG) || flags.has('goals'))
  const followThroughEnabled = !options.isChildSession && flags.has(LOOPS_FLAG)
  const fetchGoalsFn = options.fetchGoals ?? (() => defaultFetchGoals(options.env, options.sessionId))
  const hasActiveReminderFn =
    options.hasActiveReminder ?? (() => defaultHasActiveReminder(options.env, options.sessionId))

  const safeHasActiveReminder = async (): Promise<boolean> => {
    try {
      return await hasActiveReminderFn()
    } catch {
      return true
    }
  }

  // undefined: not read yet. null: this chat has no open goal.
  let cachedGoal: ChatGoal | null | undefined
  let currentTurnIsPerson = true
  let needsGoalRefresh = false

  async function refreshGoal(): Promise<ChatGoal | null> {
    try {
      const goals = await fetchGoalsFn()
      needsGoalRefresh = false
      if (goals) {
        cachedGoal = ownGoal(goals, options.sessionId)
      }
    } catch {
      // A failed read keeps what the chat knew: never drop a goal on a network error.
    }
    return cachedGoal ?? null
  }

  const formatGoalExtraSystem = (goal: ChatGoal, isPersonTurn: boolean): string => {
    const section = goalSection(goal)
    return isPersonTurn ? section : `${section}\n\n${NON_PERSON_GOAL_STOP_RULE}`
  }

  return {
    goalModeEnabled,
    followThroughEnabled,
    createRunState: createTurnGuardRunState,
    cachedActiveGoal: () => cachedGoal ?? null,
    async prepareTurn(promptText: string, prepareOpts: { activate?: boolean } = {}): Promise<TurnGuardPrepareResult> {
      const origin = externalPromptOrigin(promptText)
      const hasTriggerTag = promptText.includes(EXTERNAL_TRIGGER_EVENT_TAG)
      const isPersonTurn = origin === 'human' && !GOAL_WAKE.test(promptText ?? '')
      if (prepareOpts.activate !== false) {
        currentTurnIsPerson = isPersonTurn
      }
      if (!goalModeEnabled) {
        return { extraSystem: null, isPersonTurn, origin, hasTriggerTag }
      }
      const current =
        cachedGoal === undefined || cachedGoal !== null || needsGoalRefresh ? await refreshGoal() : null
      if (!current) {
        return { extraSystem: null, isPersonTurn, origin, hasTriggerTag }
      }
      return {
        extraSystem: formatGoalExtraSystem(current, isPersonTurn),
        isPersonTurn,
        origin,
        hasTriggerTag,
      }
    },
    setActiveTurnIsPerson(isPerson: boolean): void {
      currentTurnIsPerson = isPerson
    },
    currentGoalExtraSystem(isPersonTurn: boolean): string | null {
      if (!goalModeEnabled || !cachedGoal) return null
      return formatGoalExtraSystem(cachedGoal, isPersonTurn)
    },
    checkToolCall(input: unknown): string | null {
      if (!goalModeEnabled || !cachedGoal) return null
      return stopRefusal(input, currentTurnIsPerson)
    },
    async evaluateAfterTurn(
      runLogMessages: readonly SessionLogMessage[],
      state: TurnGuardRunState,
    ): Promise<TurnGuardEvaluationResult | null> {
      if (!goalModeEnabled && !followThroughEnabled) return null

      const guardMessages = sessionLogMessagesToGuardMessages(runLogMessages)
      const run = runMessages(guardMessages)

      const turnOrigin = state.origin
      const turnHasTriggerTag = state.hasTriggerTag

      const goalApplies = goalModeEnabled && turnOrigin !== 'peer'
      const followThroughApplies = followThroughEnabled && turnOrigin !== 'peer' && !turnHasTriggerTag

      if (goalApplies && !state.goalSettled) {
        const ranGoalCmd = touchedGoals(run)
        if (ranGoalCmd) needsGoalRefresh = true
        if (cachedGoal === undefined || cachedGoal !== null || ranGoalCmd) {
          await refreshGoal()
        }
        const sinceNudge =
          state.goalNudges > 0
            ? sessionLogMessagesToGuardMessages(
                runLogMessages.filter((m) => !state.seenBeforeLastGoalNudge.has(m.message_id)),
              )
            : []
        const decision = goalSettle(cachedGoal ?? null, run, state.goalNudges, sinceNudge)
        if (decision.continue) {
          state.goalNudges += 1
          state.seenBeforeLastGoalNudge = new Set(runLogMessages.map((m) => m.message_id))
          return { hiddenNoteType: GOAL_NOTE_TYPE, prompt: decision.note }
        }
        if (state.goalNudges > 0) {
          state.goalSettled = true
        }
      }

      if (followThroughApplies && !state.followThroughNudged) {
        const wait = await openWait(run, safeHasActiveReminder)
        if (wait) {
          state.followThroughNudged = true
          return { hiddenNoteType: FOLLOW_THROUGH_NOTE_TYPE, prompt: followThroughNote(wait) }
        }
      }

      return null
    },
  }
}
