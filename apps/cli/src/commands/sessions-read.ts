import {
  classifySessionLogMessage,
  getSessionLogPage,
  getWorkspaceSessionMessageWindow,
  type SessionLogMessage,
} from '@kortix/sdk';
import { withCliErrors } from '../api/client.ts';
import { splitHelp } from '../command-argv.ts';
import {
  emitJson,
  fail,
  locateSessionAnywhere,
  missing,
  shortId,
  surfaceApiError,
  takeFlagBool,
  takeFlagValue,
} from '../command-helpers.ts';
import { C, help, status } from '../style.ts';
import { logMessageText } from './sessions-chat.ts';

const DEFAULT_WINDOW_SIDE = 5;
const DEFAULT_LOG_LIMIT = 20;

export const READ_HELP = help`Usage: kortix sessions read <session-id> [options]

Read messages from a session's stored transcript, or read a bounded context
window around an anchor message id (such as a hit from \`kortix sessions search\`).

Options:
  --message <message-id>  Anchor message id (reads a window via --before / --after).
  --before <n>            Messages before --message to include (default 5).
  --after <n>             Messages after --message to include (default 5).
  --before-seq <n>        Read stored log messages with seq < n (without --message).
  --limit <n>             Max messages to show without --message (default 20).
  --json                  Emit the raw JSON response.
  --workspace <id>        Operate on this workspace id (default: linked).
  --host <name>           Operate against a non-default Kortix host.
  -h, --help              Show this help.
`;

export interface ParsedSessionReadArgs {
  sessionId: string;
  messageId?: string;
  before: number;
  after: number;
  beforeSeq?: number;
  limit: number;
  json: boolean;
  projectArg?: string;
  hostArg?: string;
}

function parseNonNegInt(flag: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid ${flag} "${raw}". Pass a non-negative integer.`);
  }
  return Number(raw.trim());
}

function parsePosInt(flag: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw.trim()) || Number(raw.trim()) < 1) {
    throw new Error(`Invalid ${flag} "${raw}". Pass a positive integer.`);
  }
  return Number(raw.trim());
}

/** Parse `kortix sessions read` flags and positional `<session-id>`. */
export function parseSessionReadArgs(argv: readonly string[]): ParsedSessionReadArgs {
  const rest = [...argv];
  const projectArg = takeFlagValue(rest, ['--project', '--workspace']);
  const hostArg = takeFlagValue(rest, ['--host']);
  const messageId = takeFlagValue(rest, ['--message'])?.trim();
  const before = parseNonNegInt('--before', takeFlagValue(rest, ['--before']), DEFAULT_WINDOW_SIDE);
  const after = parseNonNegInt('--after', takeFlagValue(rest, ['--after']), DEFAULT_WINDOW_SIDE);
  const beforeSeqRaw = takeFlagValue(rest, ['--before-seq']);
  const beforeSeq =
    beforeSeqRaw !== undefined ? parseNonNegInt('--before-seq', beforeSeqRaw, 0) : undefined;
  const limit = parsePosInt('--limit', takeFlagValue(rest, ['--limit', '-n']), DEFAULT_LOG_LIMIT);
  const json = takeFlagBool(rest, ['--json']);

  const unknown = rest.find((arg) => arg.startsWith('-'));
  if (unknown) {
    throw new Error(`unknown option "${unknown}"`);
  }
  if (rest.length === 0) {
    throw new Error('Pass a session id.');
  }
  if (rest.length > 1) {
    throw new Error('Pass at most one session id.');
  }

  return {
    sessionId: rest[0]!,
    ...(messageId ? { messageId } : {}),
    before,
    after,
    ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    limit,
    json,
    projectArg,
    hostArg,
  };
}

function printTranscriptMessage(message: SessionLogMessage, anchorMessageId?: string): void {
  const role = message.kind === 'compaction' ? 'compaction' : message.role;
  const color = role === 'user' || role === 'system' ? C.green : C.cyan;
  const ts = message.created_at ? new Date(message.created_at).toLocaleTimeString() : '';
  const isAnchor = anchorMessageId !== undefined && message.message_id === anchorMessageId;
  const anchorTag = isAnchor ? ` ${C.yellow}(anchor)${C.reset}` : '';
  process.stdout.write(
    `\n${color}${C.bold}${role}${C.reset} ${C.faded}#${message.seq}${ts ? ` · ${ts}` : ''}${C.reset}${anchorTag}\n`,
  );
  const body = logMessageText(message);
  if (body) {
    for (const line of body.split('\n')) process.stdout.write(`  ${line}\n`);
  }
  const error = classifySessionLogMessage(message).error;
  if (error) {
    process.stdout.write(`  ${C.red}error: ${error.name}: ${error.message}${C.reset}\n`);
  }
}

export async function runSessionsRead(argv: string[]): Promise<number> {
  const helped = splitHelp(argv, READ_HELP);
  if (helped !== null) return helped;

  let parsed: ParsedSessionReadArgs;
  try {
    parsed = parseSessionReadArgs(argv);
  } catch (err) {
    const msg = (err as Error).message;
    return msg === 'Pass a session id.' ? missing('a session id') : fail(msg);
  }

  const found = await locateSessionAnywhere(
    parsed.sessionId,
    { projectArg: parsed.projectArg, hostArg: parsed.hostArg },
    (host) => `kortix sessions read ${parsed.sessionId} --host ${host}`,
  );
  if (!found) return 1;

  const { auth, projectId, session } = found.located;
  const canonicalSessionId = session.session_id;
  const harnessLabel = session.harness ? ` · ${session.harness}` : '';

  if (parsed.messageId) {
    try {
      const win = await withCliErrors(auth, () =>
        getWorkspaceSessionMessageWindow(projectId, canonicalSessionId, parsed.messageId!, {
          before: parsed.before,
          after: parsed.after,
        }),
      );
      if (parsed.json) {
        emitJson(win);
        return 0;
      }
      process.stdout.write(
        `\n${C.bold}${session.name ?? shortId(canonicalSessionId)}${C.reset} ` +
          `${C.faded}(${canonicalSessionId}${harnessLabel} · anchor ${win.anchor_message_id})${C.reset}\n`,
      );
      if (win.has_before) {
        process.stdout.write(
          `  ${C.dim}Older messages exist (increase --before ${parsed.before}).${C.reset}\n`,
        );
      }
      if (win.messages.length === 0) {
        process.stdout.write(`  ${C.dim}No messages in window.${C.reset}\n\n`);
      } else {
        for (const msg of win.messages) printTranscriptMessage(msg, win.anchor_message_id);
        process.stdout.write('\n');
      }
      if (win.has_after) {
        process.stdout.write(
          `  ${C.dim}Newer messages exist (increase --after ${parsed.after}).${C.reset}\n\n`,
        );
      }
      return 0;
    } catch (err) {
      return surfaceApiError(err);
    }
  }

  try {
    const page = await withCliErrors(auth, () =>
      getSessionLogPage(projectId, canonicalSessionId, {
        limit: parsed.limit,
        ...(parsed.beforeSeq !== undefined ? { before_seq: parsed.beforeSeq } : {}),
      }),
    );
    if (!page) {
      process.stderr.write(
        `${status.err(`No saved transcript for session ${canonicalSessionId} yet.`)}\n`,
      );
      return 1;
    }
    if (parsed.json) {
      emitJson(page);
      return 0;
    }
    process.stdout.write(
      `\n${C.bold}${session.name ?? shortId(canonicalSessionId)}${C.reset} ` +
        `${C.faded}(${canonicalSessionId}${harnessLabel} · ${session.status})${C.reset}\n`,
    );
    if (page.messages.length === 0) {
      process.stdout.write(`  ${C.dim}No messages yet.${C.reset}\n\n`);
      return 0;
    }
    for (const msg of page.messages) printTranscriptMessage(msg);
    process.stdout.write('\n');
    if (page.has_more && page.messages[0]?.seq !== undefined) {
      process.stdout.write(
        `  ${C.dim}Older messages exist: kortix sessions read ${canonicalSessionId} --before-seq ${page.messages[0].seq}${C.reset}\n\n`,
      );
    }
    return 0;
  } catch (err) {
    return surfaceApiError(err);
  }
}
