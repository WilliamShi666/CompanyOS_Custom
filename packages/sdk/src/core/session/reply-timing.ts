import { reportPromptTiming, type PromptTimingReport } from '../rest/projects-client/prompt-timings';
import type { SessionLogMessage } from '../session-log/types';

/**
 * Time to first output as the person sees it: from Send to the reply's first
 * content on screen. A host notes each send once its prompt POST answers
 * (`startReplyTiming`), and the session view hands every transcript change to
 * `observeReplyTiming`. When the prompt's reply shows its first text,
 * reasoning, tool call or attachment, the steps go to the API once
 * (`reportPromptTiming`), which adds them to the prompt's speed record.
 *
 * The notes live at module level, so a send from one screen (a new session from
 * the home composer) is timed by the session screen it navigates to. A prompt
 * whose reply does not show within 10 minutes is dropped. Reporting never
 * throws.
 */

/**
 * A send to time, noted once the server holds the prompt. Name the prompt by
 * `messageId` (the id the prompt POST answered), or `first` for a prompt sent
 * with the session create. A start that names neither is ignored.
 */
export interface ReplyTimingStart {
  projectId: string;
  sessionId: string;
  messageId?: string;
  first?: boolean;
  /** When the person pressed Send, in ms on this client's clock. */
  enterAtMs: number;
  /** When the prompt request left. Omit when this client did not send it. */
  requestAtMs?: number;
  /** When the prompt request was answered. Default: now, when `requestAtMs` is given. */
  answeredAtMs?: number;
  /**
   * The session's transcript at Send, when the host has it. Replies already in
   * it are never this prompt's. Without it, the first look after Send counts.
   */
  messages?: readonly SessionLogMessage[];
}

/** @internal The timer behind `startReplyTiming` / `observeReplyTiming`, with its clock and transport injectable. */
export interface ReplyTimer {
  start(input: ReplyTimingStart): void;
  observe(sessionId: string, messages: readonly SessionLogMessage[] | undefined): void;
}

/** A send whose reply has not shown within this long is dropped. */
const REPLY_TIMING_TTL_MS = 10 * 60_000;

interface PendingReply {
  projectId: string;
  sessionId: string;
  /** Null: the session's first prompt. */
  messageId: string | null;
  enterAtMs: number;
  requestAtMs?: number;
  answeredAtMs?: number;
  /** Assistant messages that showed content before this send. */
  before?: Set<string>;
}

/** The message shows something the person can see. */
function showsContent(message: SessionLogMessage): boolean {
  return message.blocks.some((block) => {
    if (block.type === 'text' || block.type === 'reasoning') return block.text.trim().length > 0;
    return block.type === 'tool_call' || block.type === 'attachment';
  });
}

/** Assistant messages of the transcript that show content. */
function shownReplies(messages: readonly SessionLogMessage[] | undefined): SessionLogMessage[] {
  return (messages ?? []).filter((message) => message.role === 'assistant' && showsContent(message));
}

/**
 * The prompt's reply, among replies no other send took: one that names the
 * prompt or comes after its message; for the first prompt, the first reply.
 * The drain may re-mint a prompt's id, so its echo and reply carry an id this
 * client never saw: then the prompt takes the first reply that showed after
 * its Send. Sends are matched oldest first, so queued prompts take their
 * replies in order.
 */
function replyOf(
  pending: PendingReply,
  messages: readonly SessionLogMessage[],
  replies: readonly SessionLogMessage[],
  taken: ReadonlySet<string>,
): SessionLogMessage | undefined {
  const id = pending.messageId;
  const free = replies.filter((message) => !taken.has(message.message_id));
  if (id === null) return free[0];
  const prompt = messages.find((message) => message.role === 'user' && message.message_id === id);
  return (
    free.find((message) => message.reply_to === id || (prompt !== undefined && message.seq > prompt.seq)) ??
    free.find((message) => !pending.before?.has(message.message_id))
  );
}

function reportOf(pending: PendingReply, visibleAtMs: number): PromptTimingReport {
  const report: PromptTimingReport = pending.messageId === null ? { first: true } : { message_id: pending.messageId };
  // A clock that ran backwards gives no step rather than a negative one.
  if (pending.requestAtMs !== undefined && pending.requestAtMs >= pending.enterAtMs) {
    report.client_send_ms = pending.requestAtMs - pending.enterAtMs;
    if (pending.answeredAtMs !== undefined && pending.answeredAtMs >= pending.requestAtMs) {
      report.client_post_ms = pending.answeredAtMs - pending.requestAtMs;
    }
  }
  report.client_visible_ms = Math.max(0, visibleAtMs - pending.enterAtMs);
  return report;
}

/** @internal A timer with its own notes; tests inject the clock and the transport. */
export function createReplyTimer(deps: {
  now?: () => number;
  report?: (projectId: string, sessionId: string, report: PromptTimingReport) => Promise<unknown>;
} = {}): ReplyTimer {
  const now = deps.now ?? (() => Date.now());
  const report = deps.report ?? reportPromptTiming;
  const pending = new Set<PendingReply>();
  // Replies a send already took, so no later send takes them. Cleared when no send waits.
  const taken = new Set<string>();

  return {
    start(input) {
      const messageId = input.first ? null : input.messageId;
      if (messageId === undefined || messageId === '') return;
      const { requestAtMs } = input;
      pending.add({
        projectId: input.projectId,
        sessionId: input.sessionId,
        messageId,
        enterAtMs: input.enterAtMs,
        ...(requestAtMs !== undefined ? { requestAtMs, answeredAtMs: input.answeredAtMs ?? now() } : {}),
        ...(input.messages ? { before: new Set(shownReplies(input.messages).map((message) => message.message_id)) } : {}),
      });
    },
    observe(sessionId, messages) {
      // Runs on every transcript change, streaming deltas included.
      if (pending.size === 0) return;
      const at = now();
      const replies = shownReplies(messages);
      for (const entry of pending) {
        if (at - entry.enterAtMs > REPLY_TIMING_TTL_MS) {
          pending.delete(entry);
          continue;
        }
        if (entry.sessionId !== sessionId || !messages) continue;
        entry.before ??= new Set(replies.map((message) => message.message_id));
        const reply = replyOf(entry, messages, replies, taken);
        if (!reply) continue;
        taken.add(reply.message_id);
        pending.delete(entry);
        try {
          report(entry.projectId, entry.sessionId, reportOf(entry, at)).catch(() => undefined);
        } catch {
          // A transport that throws before it returns a promise: timing is never worth a crash.
        }
      }
      if (pending.size === 0) taken.clear();
    },
  };
}

const replyTimer = createReplyTimer();

/** Note a send whose reply this client times. Call it when the prompt POST answers. */
export function startReplyTiming(input: ReplyTimingStart): void {
  replyTimer.start(input);
}

/** Hand the session's transcript to the timer: call it on every change of the messages the session view renders. */
export function observeReplyTiming(sessionId: string, messages: readonly SessionLogMessage[] | undefined): void {
  replyTimer.observe(sessionId, messages);
}
