import {
  searchWorkspaceSessions,
  type SessionSearchHit,
  type SessionSearchQuery,
  type SessionSearchRole,
} from '@kortix/sdk';
import { withCliErrors } from '../api/client.ts';
import { splitHelp } from '../command-argv.ts';
import {
  emitJson,
  fail,
  missing,
  resolveProjectContext,
  resolveSpanInstant,
  surfaceApiError,
  takeFlagBool,
  takeFlagValue,
  takeFlagValues,
} from '../command-helpers.ts';
import { C, help, status } from '../style.ts';
import { parseHarnessList } from './session-harness.ts';

const SEARCH_ROLES = ['user', 'assistant', 'system'] as const;
const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 10;

export const SEARCH_HELP = help`Usage: kortix sessions search <query> [options]

Search messages across accessible sessions in this workspace (full-text search
across all harnesses).

Options:
  --harness <id>              Filter by harness (repeatable or comma-separated).
  --file <path>               Filter by file path (repeatable).
  --role <user|assistant|system>
                              Filter by message role (repeatable or comma-separated).
  --session <session-id>      Filter to specific session ids (repeatable).
  --exclude-session <id>      Exclude a session id (e.g., current session).
  --from <iso>                Only messages at or after this ISO timestamp or span.
  --to <iso>                  Only messages at or before this ISO timestamp or span.
  --limit <n>                 Max hits to return, clamped 1..50 (default 10).
  --cursor <cursor>           Pagination cursor from a previous search.
  --json                      Emit the raw JSON search response.
  --workspace <id>            Operate on this workspace id (default: linked).
  --host <name>               Operate against a non-default Kortix host.
  -h, --help                  Show this help.
`;

export interface ParsedSessionSearchArgs {
  query: SessionSearchQuery;
  json: boolean;
  projectArg?: string;
  hostArg?: string;
}

function parseRoles(rawValues: readonly string[]): SessionSearchRole[] | undefined {
  if (rawValues.length === 0) return undefined;
  const seen = new Set<SessionSearchRole>();
  for (const entry of rawValues) {
    const parts = entry.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) {
      throw new Error(`Invalid --role "${entry}". Expected one of: ${SEARCH_ROLES.join(', ')}`);
    }
    for (const part of parts) {
      if (!(SEARCH_ROLES as readonly string[]).includes(part)) {
        throw new Error(`Invalid --role "${part}". Expected one of: ${SEARCH_ROLES.join(', ')}`);
      }
      seen.add(part as SessionSearchRole);
    }
  }
  return [...seen];
}

function parseClampedLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Invalid --limit "${raw}". Pass an integer.`);
  }
  const n = Number(trimmed);
  return Math.min(MAX_LIMIT, Math.max(1, n));
}

function parseTimestamp(flag: '--from' | '--to', raw: string | undefined, now: Date): string | undefined {
  if (raw === undefined) return undefined;
  const iso = resolveSpanInstant(raw, now, -1);
  if (!iso) {
    throw new Error(`Invalid ${flag} timestamp "${raw}". Pass an ISO 8601 instant or relative span (e.g. 24h, 7d).`);
  }
  return iso;
}

/** Parse `kortix sessions search` flags and positional `<query>`. */
export function parseSessionSearchArgs(argv: readonly string[], now = new Date()): ParsedSessionSearchArgs {
  const rest = [...argv];
  const projectArg = takeFlagValue(rest, ['--project', '--workspace']);
  const hostArg = takeFlagValue(rest, ['--host']);
  const harnessValues = takeFlagValues(rest, ['--harness']);
  const filePaths = takeFlagValues(rest, ['--file']);
  const roleValues = takeFlagValues(rest, ['--role']);
  const sessionIds = takeFlagValues(rest, ['--session']);
  const excludeSessionId = takeFlagValue(rest, ['--exclude-session'])?.trim();
  const from = parseTimestamp('--from', takeFlagValue(rest, ['--from']), now);
  const to = parseTimestamp('--to', takeFlagValue(rest, ['--to']), now);
  const limit = parseClampedLimit(takeFlagValue(rest, ['--limit', '-n'])) ?? DEFAULT_LIMIT;
  const cursor = takeFlagValue(rest, ['--cursor'])?.trim();
  const json = takeFlagBool(rest, ['--json']);

  const unknown = rest.find((arg) => arg.startsWith('-'));
  if (unknown) {
    throw new Error(`unknown option "${unknown}"`);
  }

  const queryText = rest.join(' ').trim();
  if (!queryText) {
    throw new Error('Pass a search query.');
  }
  if (queryText.length > 256) {
    throw new Error('Search query must be at most 256 characters.');
  }

  const harnesses = parseHarnessList(harnessValues);
  const roles = parseRoles(roleValues);

  const query: SessionSearchQuery = {
    query: queryText,
    ...(harnesses ? { harnesses } : {}),
    ...(filePaths.length ? { file_paths: filePaths } : {}),
    ...(roles ? { roles } : {}),
    ...(sessionIds.length ? { session_ids: sessionIds } : {}),
    ...(excludeSessionId ? { exclude_session_id: excludeSessionId } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    limit,
    ...(cursor ? { cursor } : {}),
  };

  return { query, json, projectArg, hostArg };
}

/** Format one search hit for human terminal output. */
export function formatSessionSearchHit(hit: SessionSearchHit): string {
  const titlePart = hit.session_title ? `  ${C.bold}${hit.session_title}${C.reset}` : '';
  const scoreText = Number.isFinite(hit.score) ? hit.score.toFixed(3) : String(hit.score);
  const header =
    `${C.cyan}${hit.session_id}${C.reset}  ` +
    `[${hit.harness}]  seq:${hit.seq}  score:${scoreText}  ${C.dim}${hit.role}${C.reset}${titlePart}`;
  const lines = [header];
  if (hit.file_paths.length > 0) {
    lines.push(`  ${C.dim}files:${C.reset} ${hit.file_paths.join(', ')}`);
  }
  const snippet = hit.snippet.replace(/\s+/g, ' ').trim();
  if (snippet) {
    lines.push(`  ${snippet}`);
  }
  return lines.join('\n');
}

export async function runSessionsSearch(argv: string[]): Promise<number> {
  const helped = splitHelp(argv, SEARCH_HELP);
  if (helped !== null) return helped;

  let parsed: ParsedSessionSearchArgs;
  try {
    parsed = parseSessionSearchArgs(argv);
  } catch (err) {
    const msg = (err as Error).message;
    return msg === 'Pass a search query.' ? missing('a search query') : fail(msg);
  }

  const ctx = await resolveProjectContext({ projectArg: parsed.projectArg, hostArg: parsed.hostArg });
  if (!ctx) return 1;

  try {
    const result = await withCliErrors(ctx.auth, () =>
      searchWorkspaceSessions(ctx.projectId, parsed.query),
    );
    if (parsed.json) {
      emitJson(result);
      return 0;
    }
    if (result.hits.length === 0) {
      process.stdout.write(`${status.info(`No matching session messages for "${parsed.query.query}".`)}\n`);
    } else {
      process.stdout.write('\n');
      process.stdout.write(`${result.hits.map(formatSessionSearchHit).join('\n\n')}\n\n`);
    }
    if (result.next_cursor) {
      process.stdout.write(
        `${C.dim}More results: kortix sessions search ${JSON.stringify(parsed.query.query)} --cursor ${result.next_cursor}${C.reset}\n`,
      );
    }
    return 0;
  } catch (err) {
    return surfaceApiError(err);
  }
}
