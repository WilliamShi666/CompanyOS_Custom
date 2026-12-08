/**
 * The one write path of workspace config (Config Volume Plan P4.1): every
 * config writer saves a change through `applyConfigChange`.
 *
 * A change names the files it writes (whole), the paths it removes, the
 * version the writer read (`base`) and a message. It carries only the files
 * it changed, so it never writes back an old copy of another file.
 *
 * The store is the one reads use (./index.ts): the config volume when the
 * flag `config_volume` is on and the workspace has a volume head, else git.
 *
 * What the caller owns, before it calls: loading the project with read
 * access (`loadProjectForUser(..., 'read')`), the agent-session workspace
 * check (`assertAgentSessionWorkspaceAllowsRepository`), and the right to
 * land the change: a direct writer checks its route's action (only the file
 * editor also checks `project.gitops.push`, as it does on git), the merge
 * rules for a change-request merge, `project.config.automerge` for an
 * automerge. An automerge caller never passes `allowSecrets`.
 *
 * Both stores run the same checks, in the same order, on what they read
 * through the store that will be written; only the save differs. Today's
 * direct git writes do not come through here and run none of these checks,
 * so on the volume a direct writer also takes the section checks below: the
 * writers whose answer differs are listed in the header of
 * `projects/lib/config-save.ts`.
 *
 * First, once, before any storage call: the change itself (a path that names
 * no file, holds a control character (C0, DEL, C1), holds what git reads as
 * a pathspec (a segment that starts with `:`, a leading `-`) or is named
 * twice, a file over the size bound: 400; more than `CONFIG_CHANGE_MAX_PATHS`
 * paths or `CONFIG_CHANGE_MAX_BYTES` bytes of files, the bounds of one config
 * import, or a message over `CONFIG_CHANGE_MAX_MESSAGE_BYTES`: 400
 * `config_change_too_large`). Then `base`: no version id of the store
 * (`config_base_invalid`), or one the store does not know
 * (`config_base_unknown`): 400; a remove of a path `base` does not hold: 400.
 *
 * Git: the checks below run once, on the repo at `base`. Then the git writer
 * commits on `base` as today (`configWriterFor(project).applyChange`): the
 * commit, the answers (`applied`, `head_moved`) and the SQL are today's. The
 * commit author is `Kortix`, as today's server-side config writes commit.
 *
 * Volume: the checks run on every save attempt, against the head that
 * attempt saves on (attempt 1: `base`). Both stores: before = the config at
 * that version, after = that version plus the change. In this order (the
 * merge's checks, `change-request-merge.ts`):
 * 1. Config paths: a path that is workspace content (`memory/`,
 *    `apps/<slug>/`), or that is no config path (`isConfigPath`, with the
 *    manifest names and the references of before and after): 400
 *    `config_path_invalid`. Git checks every path of the change (the repo
 *    holds app source and CI too); the volume checks a path new to it (the
 *    import put only config paths there). Then a written file where that
 *    version holds a folder (with files, or empty: a sandbox `mkdir` leaves
 *    one on the volume), or where the change also writes a file under it:
 *    400 `config_path_invalid` naming it. The check reads nothing more: the
 *    volume answers it from the one stat per changed path below, git from
 *    the commit's file list.
 * 2. Write rights per path, as the direct routes assert them, keyed by the
 *    fixed config folders (`CONFIG_FOLDERS` of config-paths.ts, `FOLDER_RIGHTS`
 *    here): `agents` needs `project.agent.write` (the agent config route);
 *    `skills` needs `project.skill.write`, and a remove there also
 *    `project.agent.write` (the skills route); every other folder and path
 *    `project.file.write` (the files route). A file named as a folder
 *    (`agents`, `skills`) takes that folder's rights. The manifest (at either
 *    side) and a file it imports both before
 *    and after the change need no path right: they take only the section
 *    actions of check 3, as the agent config route edits `kortix.yaml` with
 *    `project.agent.write` alone. A change never exempts a file by importing
 *    it: a file it adds to the import set (present at `base` or not) and a
 *    file it drops from it take their path right. 403 naming the action,
 *    with the route's code.
 * 3. Section permissions: each `kortix.yaml` section the change moves needs
 *    the action its direct route asserts (`requiredManifestActions`); a change
 *    after which an agent newly holds `project.config.automerge` needs a
 *    writer who holds it (`grantNewlyHolds`; My Kortix is not counted: it acts
 *    as the person who starts each of its sessions). 403 naming the action.
 * 4. Grant ceiling: a governed agent grants only what it holds, to an agent
 *    or to the `default` session (`default_agent`), and leaves no governed
 *    manifest ungoverned (`assertNoGrantEscalationBy`). A side that does not
 *    compile is governed, its default session denied. 403
 *    `agent_grant_escalation`.
 * 5. Secret scan of the lines each file adds over its text at `base`, once,
 *    each file on its own (the per-file check below proves the changed paths
 *    hold the same bytes and mode at every head a retry saves on). 422 `config_secret_detected`;
 *    only a person with their full identity, no session principal, and
 *    `allowSecrets` saves past it (any other caller that asks: 403
 *    `config_secret_override_refused`). The diff of all files shares one
 *    2-second budget; after it, every line of the remaining files is scanned.
 * 6. Validation of the tree the save makes, compiled through the P3.3 compile
 *    function: 422 `MANIFEST_INVALID` with issues.
 * Then the save with `base_id` and each file's mode: its mode at `base`
 * (from Platinum's stat; any execute bit keeps 0o755), 0o644 for a new file.
 * On `head_moved`: read the new head; when no path of the change differs
 * between `base` and it (bytes, mode, or presence; a file over
 * `CONFIG_FILE_MAX_BYTES`, which is never read, counts as moved), run checks
 * 1 to 4 and 6 again on it and save on it; else 409 `config_conflict` naming
 * the paths. At most {@link MAX_SAVES}
 * saves, then 503 `config_busy`. A `head_moved` with `merge_pending` (a merge
 * job is about to move the head) first waits for the head to change,
 * without spending a save: a head read after 250 ms, doubling, all the waits
 * of one call at most {@link MERGE_WAIT_MS}. A `merge_pending` after those
 * are spent answers 503 `config_busy`.
 *
 * After the save: store the compile record of the new version, record the
 * path index (the writer's author and message replace what a path-index fill
 * recorded first), then `notifyConfigVersionSaved` and the steps a merge's
 * moved base runs that read the config (`afterConfigVersionSaved`: template
 * prebuilds, pi package bundles, the connector reconcile). A failure here is
 * logged and never undoes the save. A `noop` answer (the change equals the head) writes
 * nothing; the outcome says so (`noop: true`).
 *
 * `guard` (volume only): the paths the change relies on without naming them,
 * a restore's scope: its given paths (at most the 500 its request takes), or
 * every config path but workspace content and the paths the caller's scope
 * hides. A retry after `head_moved` asks Platinum's diff between `base` and
 * the new head once (metadata, no file read): a file of the scope that it
 * names, other than the change's own, answers 409 `config_conflict` naming
 * it, with the change's own paths that moved. The diff compares entries, so a
 * file another write rewrote with the same bytes counts too. The 409 names at
 * most `CONFIG_CHANGE_MAX_PATHS` (500) files in all: the diff's paging stops
 * at the first file past them, and the message says there are more. A diff
 * that fills more than its 10 pages first answers 503 `config_busy`
 * (`retryable`), nothing saved: other writes moved the head that far while
 * the request ran, and a retry reads the head again.
 *
 * `check` (P4.4, a held change's merge): one more check of the person, after
 * check 4 and before check 5, with the same before and after: the agent
 * checks of the trigger routes (`projects/held-changes.ts`). Its refusal
 * answers as a refusal of checks 2 to 5 does. A retry after `head_moved`
 * asks it again, on the new head.
 *
 * `signal` (volume only): the request's deadline. Every Platinum read before
 * a save stops with it, each save checks it first (nothing is saved once the
 * request answered), and the guard's diff stops with it.
 *
 * Platinum reads (the volume client; Postgres reads are not counted). Each is
 * bounded by the change, never by the size of the config:
 * - the first attempt: per changed path one stat at `base` (the type, the
 *   size and the mode; at most `CONFIG_CHANGE_MAX_PATHS`, {@link STAT_CONCURRENCY}
 *   at once; the folder check of check 1 reads the same stat), never a
 *   listing; per changed file present at `base` of at most
 *   `CONFIG_FILE_MAX_BYTES`, one file read while the files read hold at most
 *   `CONFIG_CHANGE_MAX_BYTES` together (a file past either is never read);
 *   plus the compile of `base` (the manifest's folder, the manifest and its
 *   imports; a legacy manifest lists the tree and reads its prompt files).
 *   The file reads and the compile reads are skipped when `base`'s stored
 *   compile record holds them. Each listing of the compile reads at most
 *   `CONFIG_LIST_MAX_PAGES` pages, all its listings at most
 *   `CONFIG_COMPILE_MAX_LIST_PAGES`, and each compile reads at most
 *   `CONFIG_COMPILE_MAX_READ_BYTES` of files: past one, 400
 *   `config_change_too_large`, nothing saved;
 * - each save: one head read (the reconcile, with its path index fill: at
 *   most 10 version pages and 10 diffs of 10 pages), one plan, the missing
 *   blocks, one commit;
 * - each wait for a pending merge: one head read per wait;
 * - each retry after `head_moved`: one head read, then per changed path one
 *   stat and, for a present file within the bound, one file read at the new
 *   head, plus what the new head's compile needs beyond its stored record
 *   (none when a write through here saved it); with a `guard`, one diff
 *   between `base` and the new head (at most 10 pages of 10,000 changes).
 *
 * Git reads: one fetch when the mirror does not hold `base` yet, one
 * `ls-tree` of `base`, one read per changed file present at `base`, and the
 * files the compile of `base` reads; then the git writer's own.
 *
 * `hold` (volume only, P4.4): the change of an agent that a person must
 * decide is held, not saved. Checks 1 and 6 still refuse. A refusal of checks
 * 2 to 5 holds the change (`held`, with that refusal as `needs_person`), on
 * the first attempt or on a retry's head; `always` holds it after checks 1
 * and 6 pass. A held outcome sends no save: the caller stores it
 * (`projects/held-changes.ts`).
 *
 * A save that throws a `CONFIG_SAVE_MAY_HAVE_LANDED` code is never sent
 * again here: it throws to the caller, which answers it as the volume client
 * does (503 or 409 with that code). The caller learns the outcome from the
 * head: the next read of the versions (or the next write, which reconciles).
 */
import {
  CONFIG_CHANGE_MAX_BYTES,
  CONFIG_CHANGE_MAX_MESSAGE_BYTES,
  CONFIG_CHANGE_MAX_PATHS,
  CONFIG_PATH_CONTROL_CHARACTER,
  CONFIG_PATH_PATHSPEC,
  type ConfigAuthor,
  type ConfigChangeApplied,
  type ConfigChangeFile,
  type ConfigChangeRefused,
  type ConfigVersionId,
} from '@kortix/api-contract';
import { parseManifestText, validateManifest, type ManifestIssue } from '@kortix/manifest-schema';
import { structuredPatch } from 'diff';
import { createHash } from 'node:crypto';
import { HTTPException } from 'hono/http-exception';
import { DriveStorageError, VOLUME_DIFF_MAX_PAGES, VOLUME_DIFF_PAGE_LIMIT } from '../../drives/volumes';
import { PROJECT_ACTIONS } from '../../iam/actions';
import type { Actor } from '../../iam/actor';
import { assertNoGrantEscalationBy } from '../../iam/agent-grant-ceiling';
import { authorize } from '../../iam/authorize';
import { buildDenialError } from '../../iam/denial-message';
import { actsAsFullIdentity } from '../../iam/person-credential';
import { logger } from '../../lib/logger';
import { boundedIssues } from '../../openapi';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { grantNewlyHolds } from '../agents/automerge-grant';
import { grantsOfManifestText, unreadManifestGrants } from '../agents/grants';
import { requiredManifestActions } from '../change-request-policy';
import {
  CONFIG_FILE_MAX_BYTES,
  CONFIG_LIST_MAX_PAGES,
  CONFIG_LISTING_TOO_LARGE_CODE,
  configFileChanges,
  configVersionAt,
  findConfigVolume,
  readLiveConfigHead,
  reconcileConfigHead,
  saveConfigVersionBytes,
  statConfigPath,
  type ConfigFileMode,
  type ConfigPathStat,
  type ConfigVolume,
} from '../config-volume/index';
import { storeCompiledVersion, versionReaderOf, type ReadBounds } from '../config-volume/compiled';
import { CONFIG_PATH_MAX_BYTES, recordVersionPaths } from '../config-volume/paths';
import { compileFromReader, emptyRecord, listKey, recordedFile, type CompileRecord, type CompiledVersion, type VersionReader } from '../config-volume/record';
import { normalizeTreePath } from '../git/mirror';
import type { GitBackedProject } from '../git/types';
import { withProjectGitAuth } from '../lib/git';
import { notifyConfigVersionSaved } from '../lib/config-convergence-triggers';
import { resolveUserIdentities } from '../lib/user-identity';
import { scanFilePatches, type SecretScan } from '../secret-scan';
import { configFolderOf, configReferences, isConfigPath, isContentPath, type ConfigFolder } from './config-paths';
import { gitCommitFiles, gitRefReader, lazyGitProject } from './git';
import { configVolumeFlag, configWriterFor, type ConfigStoreProject } from './index';
import { ConfigVersionInvalidError, GIT_VERSION_ID, VOLUME_VERSION_ID, servableVolumeHead, type ConfigWriteResult } from './types';

/** The most saves one change sends: the first, and two after a `head_moved` with no conflict. */
export const MAX_SAVES = 3;

/** The stats (and the reads of the files they find) one version view runs at once. */
const STAT_CONCURRENCY = 8;

/** The time the secret scan's diffs of one change may take in all; after it, every line of the remaining files is scanned. */
const SCAN_DIFF_BUDGET_MS = 2_000;

/** The waits for a pending merge of one change, in all. */
export const MERGE_WAIT_MS = 5_000;
/** The first wait for a pending merge; each next one doubles. */
const MERGE_POLL_FIRST_MS = 250;

/** A change to save as one version. */
export interface ConfigChange {
  files: ConfigChangeFile[];
  removes: string[];
  /** The version the writer read. */
  base: ConfigVersionId;
  message: string;
  /** A person who checked a secret finding saves anyway: only with their full identity, never as a session principal. An automerge never passes it. */
  allowSecrets?: boolean;
}

/** The paths a change relies on without naming them: listed, or every config path (never workspace content) but the ones `except` names. */
export type ConfigChangeGuard = { paths: readonly string[] } | { all: true; except?: (path: string) => boolean };

/**
 * What the caller knows about the request beyond the actor. A caller that
 * passes `authType` passes `sessionPrincipal` too: the type requires it, so
 * no request can be taken for the person by leaving it out.
 */
export type ApplyConfigChangeOptions = {
  /** Kortix itself writes (a migration, a scheduled job): the author is `system`. */
  system?: boolean;
  /** The clock of the stored compile record (tests). */
  now?: Date;
  /**
   * Volume only (P4.4): hold the change instead of saving it, `always` or
   * `when_person_needed` (check 2, 3, 4 or 5 refuses it). Checks 1 and 6
   * still refuse. The outcome is `held`; nothing is saved.
   */
  hold?: ConfigChangeHoldRule;
  /**
   * Volume only, with `hold` (P4.4): the change joins the open held change of
   * its session, so it is held even when it equals `base`. Without it, an
   * `always` hold of a change that equals `base` answers `applied` with
   * `noop` and holds nothing.
   */
  joinsHeld?: boolean;
  /**
   * Volume only: the paths the change relies on without naming them (a
   * restore's scope): `paths` (a restore's given paths, at most the 500 its
   * request takes), or `all` config paths (workspace content never;
   * `except`: the paths the caller's scope hides). A retry after `head_moved`
   * asks Platinum's diff between `base` and the new head once, and reads no
   * file for it: a file of the scope that the diff names, other than the
   * change's own, answers 409 `config_conflict` naming it, nothing saved.
   */
  guard?: ConfigChangeGuard;
  /**
   * One more check of the person, after check 4 and before check 5 (P4.4: a
   * held change's merge asks the trigger routes' agent checks). Asked on
   * every attempt with the config of the version the save lands on
   * (`before`) and the config the save makes (`after`). A refusal refuses
   * the save as checks 2 to 5 do.
   */
  check?: (before: CompiledVersion, after: CompiledVersion) => Promise<ConfigChangeRefused | null>;
  /**
   * Volume only: the request's deadline. Once it aborted, no save is sent
   * (each save checks it first: the write path throws its reason) and the
   * guard's diff stops (the volume client's 503).
   */
  signal?: AbortSignal;
} & (
  | {
      /** `c.get('authType')`: with the actor, decides whether the caller is the person (`actsAsFullIdentity`). */
      authType: string;
      /** The request acts as a session principal (`isProjectSessionPrincipal`): never the person, as the merge rules it. */
      sessionPrincipal: boolean;
    }
  | { authType?: undefined; sessionPrincipal?: undefined }
);

/**
 * `applied` with the new version, or `refused` with its status, code and
 * detail. `head_moved` comes only from the git store (its writer's answer,
 * unchanged); the volume store answers a moved head itself.
 */
export type ConfigChangeOutcome = ConfigChangeAppliedOutcome | ConfigChangeRefused | Extract<ConfigWriteResult, { status: 'head_moved' }>;

/** `applied`; on the volume, `noop` says whether the change equaled the head it saved on (no new version). */
export type ConfigChangeAppliedOutcome = ConfigChangeApplied & { noop?: boolean };

/** When a change is held instead of saved (P4.4). */
export type ConfigChangeHoldRule = 'always' | 'when_person_needed';

/**
 * A change held for a person (P4.4): what the save would have sent, on
 * `base`, and the author it would have saved as. `needs_person`: the refusal
 * of check 2, 3, 4 or 5 that a person decides at merge; null when the rule is
 * `always` and every check passed.
 */
export interface ConfigChangeHeld {
  status: 'held';
  needs_person: ConfigChangeRefused | null;
  base: string;
  author: ConfigAuthor;
  files: Array<{ path: string; bytes: Uint8Array; mode: ConfigFileMode | null }>;
  removes: string[];
}

type RefusalDetail = Omit<ConfigChangeRefused, 'status' | 'http_status' | 'code' | 'error'>;

function refused(httpStatus: ConfigChangeRefused['http_status'], code: string, error: string, detail: RefusalDetail = {}): ConfigChangeRefused {
  return { status: 'refused', http_status: httpStatus, code, error, ...detail };
}

/** A file's text, the sha256 of its bytes, and its mode (null when the store names none); text and sha are null for a file over `CONFIG_FILE_MAX_BYTES`, which is never read. */
type FileState = [text: string | null, sha: string | null, mode: number | null];

/** One normalized change, with each written file's bytes. */
interface PlannedChange {
  files: Array<{ path: string; content: string; bytes: Uint8Array; sha: string }>;
  removes: string[];
}

/**
 * Save `change` as one version of `project`'s config, for `actor`. See the
 * header for the store rule, what the caller owns, the checks and their order.
 */
export async function applyConfigChange(
  actor: Actor,
  project: ConfigStoreProject,
  change: ConfigChange,
  opts: ApplyConfigChangeOptions = {},
): Promise<ConfigChangeOutcome> {
  const outcome = await applyOrHold(actor, project, change, { ...opts, hold: undefined });
  if (outcome.status === 'held') throw new Error('A config change without a hold rule was held');
  return outcome;
}

/** {@link applyConfigChange} with a hold rule (P4.4): `held` instead of a save when `opts.hold` says so; no rule, no hold. */
export function applyOrHoldConfigChange(
  actor: Actor,
  project: ConfigStoreProject,
  change: ConfigChange,
  opts: ApplyConfigChangeOptions,
): Promise<ConfigChangeOutcome | ConfigChangeHeld> {
  return applyOrHold(actor, project, change, opts);
}

async function applyOrHold(
  actor: Actor,
  project: ConfigStoreProject,
  change: ConfigChange,
  opts: ApplyConfigChangeOptions,
): Promise<ConfigChangeOutcome | ConfigChangeHeld> {
  const planned = planChange(change);
  if ('status' in planned) return planned;
  const cv = await servingVolume(project);
  try {
    if (!cv) return await applyToGit(actor, project, change, planned, opts);
    if (!VOLUME_VERSION_ID.test(change.base)) return refused(400, 'config_base_invalid', `"${change.base}" is not a config version id.`, { base: change.base });
    return await applyToVolume(actor, project, cv, change, planned, opts);
  } catch (err) {
    if (err instanceof ConfigVersionInvalidError && err.version === change.base) {
      return refused(400, 'config_base_unknown', `The config has no version "${change.base}".`, { base: change.base });
    }
    throw err;
  }
}

/** The config volume that serves `project` (flag on, a servable head), or null: git serves it. No query for a flag-off `ProjectRow`. */
async function servingVolume(project: ConfigStoreProject): Promise<ConfigVolume | null> {
  if (!(await configVolumeFlag(project))) return null;
  const cv = await findConfigVolume(project.projectId);
  return cv && servableVolumeHead(cv.head) ? cv : null;
}

/**
 * 400 `config_change_too_large` for a change past one of its 3 bounds, null
 * when it fits: at most {@link CONFIG_CHANGE_MAX_PATHS} paths, a message of
 * at most {@link CONFIG_CHANGE_MAX_MESSAGE_BYTES} bytes (it is recorded for
 * every path), and files of at most {@link CONFIG_CHANGE_MAX_BYTES} bytes in
 * all (UTF-8; the bounds of one config import request). It counts and reads
 * no storage, so a route asks it before any other check of the change.
 */
export function changeBoundsRefusal(change: Pick<ConfigChange, 'files' | 'removes' | 'message'>): ConfigChangeRefused | null {
  const paths = change.files.length + change.removes.length;
  if (paths > CONFIG_CHANGE_MAX_PATHS) {
    return refused(400, 'config_change_too_large', `A change names at most ${CONFIG_CHANGE_MAX_PATHS} paths; this one names ${paths}.`);
  }
  const messageBytes = Buffer.byteLength(change.message, 'utf8');
  if (messageBytes > CONFIG_CHANGE_MAX_MESSAGE_BYTES) {
    return refused(400, 'config_change_too_large', `The message of a change holds at most ${CONFIG_CHANGE_MAX_MESSAGE_BYTES} bytes; this one holds ${messageBytes}.`);
  }
  const total = change.files.reduce((sum, f) => sum + Buffer.byteLength(f.content, 'utf8'), 0);
  if (total > CONFIG_CHANGE_MAX_BYTES) {
    return refused(400, 'config_change_too_large', `The files of a change hold at most ${CONFIG_CHANGE_MAX_BYTES} bytes in all; these hold ${total}.`);
  }
  return null;
}

/**
 * Paths normalized and checked, before any storage call; a refusal names
 * every bad path. A change fits its bounds ({@link changeBoundsRefusal}), and
 * no path holds a control character or what git reads as a pathspec.
 */
function planChange(change: ConfigChange): PlannedChange | ConfigChangeRefused {
  const normalize = (path: string): string | null => {
    try {
      const normalized = normalizeTreePath(path);
      return normalized && Buffer.byteLength(normalized, 'utf8') <= CONFIG_PATH_MAX_BYTES ? normalized : null;
    } catch {
      return null;
    }
  };
  const all = [...change.files.map((f) => f.path), ...change.removes];
  if (all.length === 0) return refused(400, 'config_change_empty', 'A change writes or removes at least one file.');
  const tooLarge = changeBoundsRefusal(change);
  if (tooLarge) return tooLarge;
  const control = all.filter((path) => CONFIG_PATH_CONTROL_CHARACTER.test(path));
  if (control.length) return refused(400, 'config_path_invalid', 'A change path holds no control character.', { paths: control });
  const bad = all.filter((path) => normalize(path) === null);
  if (bad.length) return refused(400, 'config_path_invalid', 'A change path names one file, relative to the config root.', { paths: bad });
  const pathspec = all.filter((path) => CONFIG_PATH_PATHSPEC.test(path) || CONFIG_PATH_PATHSPEC.test(normalize(path)!));
  if (pathspec.length) {
    return refused(400, 'config_path_invalid', 'No segment of a change path starts with ":", and no change path starts with "-": git reads such a path as a pathspec.', {
      paths: pathspec,
    });
  }
  const seen = new Set<string>();
  const twice = all.map((path) => normalize(path)!).filter((path) => (seen.has(path) ? true : (seen.add(path), false)));
  if (twice.length) return refused(400, 'config_path_invalid', 'A change names each path once.', { paths: [...new Set(twice)] });
  const encoder = new TextEncoder();
  const files = change.files.map((f) => {
    const bytes = encoder.encode(f.content);
    return { path: normalize(f.path)!, content: f.content, bytes, sha: createHash('sha256').update(bytes).digest('hex') };
  });
  const large = files.filter((f) => f.bytes.byteLength > CONFIG_FILE_MAX_BYTES).map((f) => f.path);
  if (large.length) return refused(400, 'config_file_too_large', `A config file holds at most ${CONFIG_FILE_MAX_BYTES} bytes.`, { paths: large });
  return { files, removes: change.removes.map((path) => normalize(path)!) };
}

/** What a version view says of one path: a file with its size (null when the store names none) and mode, or null for no file. */
type PathState = { size: number | null; mode: number | null } | null;

/**
 * One version of the store the change is written to, as the checks read it:
 * the compile reader (with the record it fills), and one path's file.
 */
interface VersionView {
  id: string;
  reader: VersionReader;
  record: CompileRecord;
  /** The file at `path`: its size and mode; null when the version holds no file there (no entry, a folder, a link). */
  file(path: string): Promise<PathState>;
  /** Whether the version holds a folder at `path`: from the same read as `file`, never one more. */
  folder(path: string): Promise<boolean>;
  /** Check 1 applies to every changed path (git: the repo holds more than config), not only to a path new to the store. */
  everyPathChecked: boolean;
}

/**
 * Checks 1 to 6 of the header against version `on` (the base, or the head a
 * retry saves on): null when the change may be saved there, with the compile
 * record of the tree the save makes. The secret scan runs only when `scan`.
 */
async function checkAt(
  actor: Actor,
  project: ConfigStoreProject,
  change: ConfigChange,
  planned: PlannedChange,
  atBase: Map<string, FileState | null>,
  on: VersionView,
  opts: ApplyConfigChangeOptions,
  scan: boolean,
): Promise<{ denied: ConfigChangeRefused | null; needsPerson: ConfigChangeRefused | null; record: CompileRecord }> {
  const manifestPath = project.manifestPath ?? null;
  const before = await compileFromReader(on.reader, on.id, manifestPath);
  const after = overlay(on.reader, on.record, planned);
  const compiled = await compileFromReader(after.reader, on.id, manifestPath);
  // Check 1, with its folder check.
  const pathRefusal = configPathRefusal(planned, atBase, before, compiled, manifestPath, on.everyPathChecked) ?? (await folderRefusal(planned, on));
  // Checks 2 to 5, and the caller's `check`: what a person decides when the change is held.
  const personRefusal = async () =>
    (await checkChange(actor, project.projectId, before, compiled, planned)) ??
    (opts.check ? await opts.check(before, compiled) : null) ??
    (scan ? secretRefusal(scanChange(planned, atBase), !opts.sessionPrincipal && actsAsFullIdentity(opts.authType, actor), change.allowSecrets === true) : null);
  if (!opts.hold) return { denied: pathRefusal ?? (await personRefusal()) ?? validationRefusal(compiled), needsPerson: null, record: after.record };
  // Held (P4.4): checks 1 and 6 refuse, as a person cannot fix them by merging.
  const needsPerson = pathRefusal ? null : await personRefusal();
  return { denied: pathRefusal ?? validationRefusal(compiled), needsPerson, record: after.record };
}

/** 400 `config_path_not_found` naming each removed path `base` does not hold, or null. */
function missingRemoves(planned: PlannedChange, atBase: Map<string, FileState | null>, base: string): ConfigChangeRefused | null {
  const missing = planned.removes.filter((path) => atBase.get(path) === null);
  return missing.length ? refused(400, 'config_path_not_found', `The config at ${base} holds no file at these paths.`, { paths: missing }) : null;
}

/**
 * The git store: the checks read the repo at `base` (the commit the git
 * writer saves on, or answers `head_moved`), then the git writer commits the
 * change as today. A `base` that is no commit sha: 400 `config_base_invalid`;
 * one that is no commit of the repo: 400 `config_base_unknown`.
 */
async function applyToGit(
  actor: Actor,
  project: ConfigStoreProject,
  change: ConfigChange,
  planned: PlannedChange,
  opts: ApplyConfigChangeOptions,
): Promise<ConfigChangeOutcome> {
  if (!GIT_VERSION_ID.test(change.base)) return refused(400, 'config_base_invalid', `"${change.base}" is not a commit sha.`, { base: change.base });
  const git = await lazyGitProject(project, withProjectGitAuth)();
  const base = await gitVersionView(git, change.base);
  if (!base) return refused(400, 'config_base_unknown', `The config has no version "${change.base}".`, { base: change.base });
  const atBase = await statesAt(base, changedPaths(planned));
  // A git-served workspace holds nothing (P4.4): every check refuses as before.
  const denied = missingRemoves(planned, atBase, change.base) ?? (await checkAt(actor, project, change, planned, atBase, base, { ...opts, hold: undefined }, true)).denied;
  if (denied) return denied;
  return configWriterFor(git).applyChange({
    files: planned.files.map(({ path, content }) => ({ path, content })),
    removes: planned.removes,
    base: change.base,
    author: { ...gitAuthorKind(actor, opts), label: 'Kortix' },
    message: change.message,
  });
}

/**
 * Commit `at` of the repo as a {@link VersionView}, or null when `at` is no
 * commit of it: one `ls-tree` of the commit, then one read per file the
 * checks read. Git names no mode here (the git writer keeps each file's mode
 * itself) and no size (the read is bounded by the git read's own limit).
 */
export async function gitVersionView(project: GitBackedProject, at: string): Promise<VersionView | null> {
  const paths = await gitCommitFiles(project, at);
  if (!paths) return null;
  paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const listed = new Set(paths);
  const files = gitRefReader(project, at);
  const reader: VersionReader = {
    async list(folder, recursive) {
      const under = folder ? `${folder}/` : '';
      return paths.filter((path) => path.startsWith(under) && (recursive || !path.slice(under.length).includes('/'))).map((path): [string, number] => [path, 0]);
    },
    async read(path) {
      const bytes = await files.readFileBytes(path);
      return [new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes), createHash('sha256').update(bytes).digest('hex')];
    },
  };
  return {
    id: at,
    reader,
    record: emptyRecord(),
    file: async (path) => (listed.has(path) ? { size: null, mode: null } : null),
    // Git holds no empty folder: a folder is a listed path under `path/`, found by a binary search of the sorted list.
    folder: async (path) => {
      const under = `${path}/`;
      let lo = 0;
      let hi = paths.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (paths[mid]! < under) lo = mid + 1;
        else hi = mid;
      }
      return lo < paths.length && paths[lo]!.startsWith(under);
    },
    everyPathChecked: true,
  };
}

/**
 * Version `at` of the config volume as a {@link VersionView}: its stored
 * compile record first, then Platinum within `bounds` (each compile listing
 * at most {@link CONFIG_LIST_MAX_PAGES} pages, the compile bounds of
 * `volumeReader`; the request's deadline); one stat per path, shared by
 * `file` and `folder` (at most `CONFIG_CHANGE_MAX_PATHS` per view), never a
 * listing of a folder.
 */
async function volumeVersionView(cv: ConfigVolume, at: string, bounds: ReadBounds): Promise<VersionView> {
  const stats = new Map<string, Promise<ConfigPathStat | null>>();
  const stat = (path: string) => {
    let read = stats.get(path);
    if (!read) {
      read = statConfigPath(cv, path, at, bounds.signal);
      stats.set(path, read);
    }
    return read;
  };
  return {
    id: at,
    ...(await versionReaderOf(cv, at, bounds)),
    everyPathChecked: false,
    async file(path) {
      const found = await stat(path);
      return found?.type === 'file' ? { size: found.size, mode: found.mode } : null;
    },
    async folder(path) {
      return (await stat(path))?.type === 'dir';
    },
  };
}

/** 400 `config_change_too_large` for a compile past its pages or its bytes (`listing_too_large`); null for any other error. */
function listingRefusal(err: unknown): ConfigChangeRefused | null {
  if (!(err instanceof DriveStorageError && err.code === CONFIG_LISTING_TOO_LARGE_CODE)) return null;
  return refused(400, 'config_change_too_large', `${err.message}: more than the checks of one change read. Nothing was saved.`);
}

/** The volume path: the checks on each attempt's head, the save loop, the after-save steps. */
async function applyToVolume(
  actor: Actor,
  project: ConfigStoreProject,
  cv: ConfigVolume,
  change: ConfigChange,
  planned: PlannedChange,
  opts: ApplyConfigChangeOptions,
): Promise<ConfigChangeOutcome | ConfigChangeHeld> {
  const manifestPath = project.manifestPath ?? null;
  const bounds: ReadBounds = { maxListPages: CONFIG_LIST_MAX_PAGES, ...(opts.signal ? { signal: opts.signal } : {}) };
  const base = await volumeVersionView(cv, change.base, bounds);
  const atBase = await statesAt(base, changedPaths(planned));
  const missing = missingRemoves(planned, atBase, change.base);
  if (missing) return missing;
  // The mode each written file keeps: its mode at `base` (Platinum's stat), 0o644 for a new file (Platinum's default, and git's).
  const modes = new Map(planned.files.map((f) => [f.path, modeToSend(atBase.get(f.path) ?? null)]));

  const author = await authorOf(actor, opts);
  let on: VersionView = base;
  let mergeWaitLeft = MERGE_WAIT_MS;
  for (let save = 1; ; save++) {
    // The secret scan reads only the changed files, which hold the same bytes at every head a retry saves on.
    let checked: Awaited<ReturnType<typeof checkAt>>;
    try {
      checked = await checkAt(actor, project, change, planned, atBase, on, opts, save === 1);
    } catch (err) {
      const tooLarge = listingRefusal(err);
      if (tooLarge) return tooLarge;
      throw err;
    }
    const { denied, needsPerson, record } = checked;
    if (denied) return denied;
    // A request that answered already (its deadline) saves nothing, and holds nothing.
    opts.signal?.throwIfAborted();
    // A change that equals its base holds nothing: it answers as the save of it would (P4.4). `always` holds on the
    // first attempt only, so `on` is the base here. A file never read (over the size bound) is never the same.
    if (opts.hold === 'always' && !opts.joinsHeld && !needsPerson && unchanged(planned, atBase)) {
      return { status: 'applied', version: await configVersionAt(cv, on.id), noop: true };
    }
    // A retry's head can refuse what the base passed: the change is held then too, never saved past a check (P4.4).
    if (opts.hold === 'always' || needsPerson) {
      const files = planned.files.map((f) => ({ path: f.path, bytes: f.bytes, mode: modes.get(f.path) ?? null }));
      return { status: 'held', needs_person: needsPerson, base: change.base, author, files, removes: planned.removes };
    }
    const result = await saveConfigVersionBytes(cv, {
      files: planned.files.map((f) => {
        const mode = modes.get(f.path);
        return { path: f.path, bytes: f.bytes, ...(mode !== undefined ? { mode } : {}) };
      }),
      removes: planned.removes,
      base: on.id,
      author,
      message: change.message,
    });
    if (result.status === 'applied') {
      // `noop`: Platinum kept the head, which equals the change; nothing new to record.
      if (result.version.id !== on.id) await afterSave(cv, result, record, planned, manifestPath, opts);
      return { ...result, noop: result.version.id === on.id };
    }
    if (save >= MAX_SAVES) {
      return refused(503, 'config_busy', `Other writes kept moving the config; nothing was saved after ${MAX_SAVES} tries. Try again.`, { retryable: true });
    }
    if (result.merge_pending) {
      if (mergeWaitLeft <= 0) {
        return refused(503, 'config_busy', `A merge kept the config busy for ${MERGE_WAIT_MS / 1000} s; nothing was saved. Try again.`, { retryable: true });
      }
      // The wait spends no save: the next attempt runs on whatever head the merge left.
      mergeWaitLeft -= await waitForHeadChange(cv, on.id, mergeWaitLeft, opts.signal);
    }
    const head = await reconcileConfigHead(cv, opts.signal);
    if (!head) throw new Error(`The config volume ${cv.volume.name} has no head after a head_moved answer`);
    const next = await volumeVersionView(cv, head, bounds);
    const own = changedPaths(planned);
    const atHead = await statesAt(next, own);
    const changed = own.filter((path) => !sameState(atBase.get(path) ?? null, atHead.get(path) ?? null));
    let more = false;
    if (opts.guard) {
      const moved = await guardMoved(cv, change.base, head, opts.guard, new Set(own), CONFIG_CHANGE_MAX_PATHS - changed.length, opts.signal);
      if (moved === 'too_large') return guardTooLarge(change.base);
      changed.push(...moved.files);
      more = moved.more;
    }
    // `more` comes with `CONFIG_CHANGE_MAX_PATHS` files named.
    if (changed.length) {
      const named = more ? `${changed.join(', ')}, and more (this names the first ${CONFIG_CHANGE_MAX_PATHS} files)` : changed.join(', ');
      return refused(409, 'config_conflict', `Another write changed ${named} since ${change.base}; nothing was saved. Read the config again and redo the change.`, {
        files: changed,
      });
    }
    // No path of the change moved: the change is checked again and saves on the new head.
    on = next;
  }
}

const changedPaths = (planned: PlannedChange) => [...planned.files.map((f) => f.path), ...planned.removes];

/** The change removes nothing and writes each file with the bytes it holds at the base (its mode is the base's: `modeToSend`). */
const unchanged = (planned: PlannedChange, atBase: Map<string, FileState | null>) =>
  planned.removes.length === 0 && planned.files.every((f) => atBase.get(f.path)?.[1] === f.sha);

/**
 * The paths of `paths` whose file differs between volume versions `from` and
 * `to` (bytes, mode, or presence; a file over `CONFIG_FILE_MAX_BYTES`, which
 * is never read, counts as moved): the rule a retry after `head_moved` applies
 * to a change's own paths. Per version one stat per path and the reads
 * {@link statesAt} bounds. A held change's merge asks it for paths written on
 * different bases (P4.4, `projects/held-changes.ts`).
 */
export async function volumePathsMoved(cv: ConfigVolume, from: string, to: string, paths: string[]): Promise<string[]> {
  if (from === to || paths.length === 0) return [];
  const bounds: ReadBounds = { maxListPages: CONFIG_LIST_MAX_PAGES };
  const [before, after] = await Promise.all([
    volumeVersionView(cv, from, bounds).then((view) => statesAt(view, paths)),
    volumeVersionView(cv, to, bounds).then((view) => statesAt(view, paths)),
  ]);
  return paths.filter((path) => !sameState(before.get(path) ?? null, after.get(path) ?? null));
}

/**
 * The first `max` files of `guard`, other than the change's `own`, that
 * differ between `base` and `head`, in path order, and `more` when another
 * follows them: one Platinum diff between the two (paged, metadata only), no
 * file read. The paging stops at the first file past `max`, and with
 * `signal`. A same-bytes rewrite the diff names counts: the guard compares
 * entries, not bytes. `too_large`: the diff fills more pages than one read
 * takes (`diff_too_large`) before it names that many files.
 */
async function guardMoved(
  cv: ConfigVolume,
  base: string,
  head: string,
  guard: ConfigChangeGuard,
  own: Set<string>,
  max: number,
  signal: AbortSignal | undefined,
): Promise<{ files: string[]; more: boolean } | 'too_large'> {
  const listed = 'paths' in guard ? new Set(guard.paths) : null;
  const covers = (path: string) => (listed ? listed.has(path) : !isContentPath(path) && !('except' in guard && guard.except?.(path)));
  const files: string[] = [];
  try {
    for await (const file of configFileChanges(cv, base, head, signal ? { signal } : {})) {
      if (own.has(file.path) || !covers(file.path)) continue;
      if (files.length >= max) return { files, more: true };
      files.push(file.path);
    }
  } catch (err) {
    if (err instanceof DriveStorageError && err.code === 'diff_too_large') return 'too_large';
    throw err;
  }
  return { files, more: false };
}

/**
 * 503 `config_busy` (retryable) when the guard's diff from `base` to the head
 * a save met fills more pages than one check reads. Its size is what other
 * writes landed while this request ran, not the change: a retry of a restore
 * reads the head again as its base, so it does not get the same answer. The
 * code is the one the save loop sends when other writes keep moving the head.
 */
const guardTooLarge = (base: string): ConfigChangeRefused =>
  refused(
    503,
    'config_busy',
    `Other writes moved the config since ${base} by more than one check reads (${VOLUME_DIFF_MAX_PAGES} pages of ${VOLUME_DIFF_PAGE_LIMIT} changes in Platinum's diff); nothing was saved. Try again: a retry reads the head again.`,
    { retryable: true },
  );
/** One path at two versions holds the same file: both absent, or both read with one sha and one mode. A file never read (over the size bound) is never the same. */
const sameState = (a: FileState | null, b: FileState | null) => (a === null || b === null ? a === b : a[1] !== null && a[1] === b[1] && a[2] === b[2]);

/**
 * The mode a written file is saved with: 0o755 when its mode now (Platinum's
 * stat) has an execute bit, else 0o644; 0o644 when it is new; none
 * (Platinum's default) when the stat names none.
 */
function modeToSend(state: FileState | null): ConfigFileMode | undefined {
  if (state === null) return 0o644;
  const mode = state[2];
  if (mode === null) return undefined;
  return (mode & 0o111) !== 0 ? 0o755 : 0o644;
}

/**
 * Wait for the head to move off `from` (a pending merge lands): a head read
 * after 250 ms, then after each doubled wait, until it differs or `budgetMs`
 * is spent. Answers the time waited. `signal` stops the head reads.
 */
async function waitForHeadChange(cv: ConfigVolume, from: string, budgetMs: number, signal: AbortSignal | undefined): Promise<number> {
  let waited = 0;
  for (let wait = MERGE_POLL_FIRST_MS; waited < budgetMs; wait *= 2) {
    const ms = Math.min(wait, budgetMs - waited);
    await Bun.sleep(ms);
    waited += ms;
    signal?.throwIfAborted();
    if ((await readLiveConfigHead(cv, signal)) !== from) break;
  }
  return waited;
}

/**
 * Each path's text, sha and mode at version `view`; null when it holds no
 * file there. One stat per path (its type, size and mode), never a listing:
 * at most `CONFIG_CHANGE_MAX_PATHS`, {@link STAT_CONCURRENCY} at once. Then
 * one read per present file (through the view's reader, which a stored
 * compile record may serve) that fits, in the order of `paths`, in what is
 * left of `CONFIG_CHANGE_MAX_BYTES` by the stat sizes: the files read hold
 * at most that many bytes together. A file over `CONFIG_FILE_MAX_BYTES`, or
 * one that does not fit, is never read: its text and sha are null. A view
 * that names no size (git) reads every file within the per-file bound.
 */
async function statesAt(view: VersionView, paths: string[]): Promise<Map<string, FileState | null>> {
  const files = await mapWithConcurrency(paths, STAT_CONCURRENCY, (path) => view.file(path));
  let left = CONFIG_CHANGE_MAX_BYTES;
  const read = files.map((file) => {
    if (!file || (file.size !== null && (file.size > CONFIG_FILE_MAX_BYTES || file.size > left))) return false;
    left -= file.size ?? 0;
    return true;
  });
  const states = await mapWithConcurrency(paths, STAT_CONCURRENCY, async (path, i): Promise<FileState | null> => {
    const file = files[i];
    if (!file) return null;
    if (!read[i]) return [null, null, file.mode];
    const [text, sha] = await view.reader.read(path);
    return [text, sha, file.mode];
  });
  return new Map(paths.map((path, i) => [path, states[i]!]));
}

/**
 * A reader of `base` with the change laid over it: a listing drops the
 * removed and written paths and adds the written ones; a read of a written
 * file answers the change. Every answer is recorded in `record`, which is
 * then the compile record of the version the save makes.
 */
function overlay(base: VersionReader, baseRecord: CompileRecord, planned: PlannedChange): { reader: VersionReader; record: CompileRecord } {
  const record = emptyRecord();
  const written = new Map(planned.files.map((f) => [f.path, f]));
  const removed = new Set(planned.removes);
  const reader: VersionReader = {
    // A compile over the change is bounded as one over `base`.
    ...(base.maxReadBytes !== undefined ? { maxReadBytes: base.maxReadBytes } : {}),
    async list(folder, recursive) {
      const under = folder ? `${folder}/` : '';
      const inside = (path: string) => path.startsWith(under) && (recursive || !path.slice(under.length).includes('/'));
      const entries = (await base.list(folder, recursive)).filter(([path]) => !removed.has(path) && !written.has(path));
      for (const f of written.values()) if (inside(f.path)) entries.push([f.path, f.bytes.byteLength]);
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      record.lists[listKey(folder, recursive)] = entries;
      return entries;
    },
    async read(path) {
      const file = written.get(path);
      if (file) return (record.files[path] = [file.content, file.sha]);
      if (removed.has(path)) throw new Error(`The compile read ${path}, which the change removes`);
      try {
        return (record.files[path] = await base.read(path));
      } catch (err) {
        // A path the volume refuses is recorded as such, as the compile records it.
        if (recordedFile(baseRecord, path) === null) record.files[path] = null;
        throw err;
      }
    },
  };
  return { reader, record };
}

/** The files and folders the compiled manifest names, imports included; none for a manifest that does not parse. */
function referencesOf(compiled: CompiledVersion): { files: Set<string>; folders: Set<string> } {
  const manifest = compiled.manifest;
  if (!manifest || !compiled.valid) return { files: new Set(), folders: new Set() };
  try {
    const raw = parseManifestText(manifest.content) as Record<string, unknown> | null;
    return configReferences(raw ?? {}, manifest.imports?.files.map((f) => f.path) ?? []);
  } catch {
    return { files: new Set(), folders: new Set() };
  }
}

/**
 * Check 1 of the header: workspace content is never config, and a checked
 * path must be a config path under the manifest of the head or of the
 * change. With `everyPath` (git) every changed path is checked: the repo
 * holds app source and CI too. Else (the volume) only a path new to the
 * store: a path the volume holds is config already (the import put only
 * config paths there).
 */
function configPathRefusal(
  planned: PlannedChange,
  atBase: Map<string, FileState | null>,
  before: CompiledVersion,
  after: CompiledVersion,
  manifestPath: string | null,
  everyPath: boolean,
): ConfigChangeRefused | null {
  const [b, a] = [referencesOf(before), referencesOf(after)];
  const references = { files: new Set([...b.files, ...a.files]), folders: [...new Set([...b.folders, ...a.folders])] };
  const checked = (path: string) => everyPath || (atBase.get(path) ?? null) === null;
  const bad = changedPaths(planned).filter((path) => isContentPath(path) || (checked(path) && !isConfigPath(path, { manifestPath, references })));
  if (!bad.length) return null;
  return refused(400, 'config_path_invalid', 'A config change writes config paths only: the manifest, the config folders, and the files the manifest names.', { paths: bad });
}

/**
 * The files that take only the section actions (check 3): the manifest root
 * at either side, and a file the manifest imports both before and after the
 * change. A change never exempts a file by importing it: a file it adds to
 * the import set takes its path right, present at `base` or not, as the
 * direct route that writes that path asserts. A file the change drops from
 * the import set (directly, or as a nested import of a file it edits) is not
 * in the merged document after the change, so it takes its path right too.
 * A side that does not compile imports nothing here.
 */
function manifestFiles(before: CompiledVersion, after: CompiledVersion): Set<string> {
  const files = new Set<string>();
  for (const c of [before, after]) if (c.manifest) files.add(c.manifest.path);
  const importedBefore = new Set((before.manifest?.imports?.files ?? []).map((f) => f.path));
  for (const f of after.manifest?.imports?.files ?? []) if (importedBefore.has(f.path)) files.add(f.path);
  return files;
}

/** The folders above `path`, outermost first: `a/b/c.md` → `a`, `a/b`. */
function foldersAbove(path: string): string[] {
  const out: string[] = [];
  for (let slash = path.indexOf('/'); slash > 0; slash = path.indexOf('/', slash + 1)) out.push(path.slice(0, slash));
  return out;
}

/** Every folder above a file the compile of `record` listed or read: a folder, known with no read. */
function knownFolders(record: CompileRecord): Set<string> {
  const folders = new Set<string>();
  const add = (path: string) => {
    for (const folder of foldersAbove(path)) folders.add(folder);
  };
  for (const entries of Object.values(record.lists)) for (const [path] of entries) add(path);
  for (const [path, file] of Object.entries(record.files)) if (file) add(path);
  return folders;
}

/**
 * A written file where version `on` holds a folder (with files, or empty: a
 * sandbox `mkdir` leaves one on the volume), where the change also writes a
 * file under it, or under a folder `on` holds as a file the change keeps: 400
 * `config_path_invalid` naming each (check 1). Git cannot hold a file and a
 * folder at one name, and on the volume one hides the other. `on.folder`
 * shares the one stat per changed path of the volume (at most
 * `CONFIG_CHANGE_MAX_PATHS`); a folder above a written file is stat'ed only
 * when the compile listed or read no file in it, at most
 * `CONFIG_CHANGE_MAX_PATHS` of them: a change that needs more is refused
 * (400 `config_change_too_large`) before any read. Git's is a search of the
 * commit's file list.
 */
async function folderRefusal(planned: PlannedChange, on: VersionView): Promise<ConfigChangeRefused | null> {
  const written = planned.files.map((f) => f.path);
  const writtenSet = new Set(written);
  const removed = new Set(planned.removes);
  const known = knownFolders(on.record);
  // A written file with another written file under it: refused with no read.
  const outer = new Set<string>();
  // The folders above a written file that only a stat can tell apart from a file: the change neither writes nor removes them.
  const asked = new Set<string>();
  for (const path of written) {
    for (const folder of foldersAbove(path)) {
      if (writtenSet.has(folder)) outer.add(folder);
      else if (!removed.has(folder) && !known.has(folder)) asked.add(folder);
    }
    if (asked.size > CONFIG_CHANGE_MAX_PATHS) {
      return refused(400, 'config_change_too_large', `A change writes under at most ${CONFIG_CHANGE_MAX_PATHS} folders that Kortix checks one by one. Split it into smaller changes.`);
    }
  }
  const folders = await mapWithConcurrency(written, STAT_CONCURRENCY, (path) => (outer.has(path) ? Promise.resolve(true) : on.folder(path)));
  // A folder the change writes into where `on` holds a file.
  const askedList = [...asked];
  const isFile = await mapWithConcurrency(askedList, STAT_CONCURRENCY, async (folder) => (await on.file(folder)) !== null);
  const files = new Set(askedList.filter((_, i) => isFile[i]));
  const bad = written.filter((path, i) => folders[i] || foldersAbove(path).some((folder) => files.has(folder)));
  if (!bad.length) return null;
  return refused(400, 'config_path_invalid', 'A change writes a file only where the config holds no folder, where no folder above it is a file, and where the change writes no file under it.', { paths: bad });
}

/** The rights to write and to remove a file in a folder that is not a fixed config folder, or in one with no route of its own. */
const FILE_RIGHTS = { write: [PROJECT_ACTIONS.PROJECT_FILE_WRITE], remove: [PROJECT_ACTIONS.PROJECT_FILE_WRITE] } as const;

/**
 * The rights the direct routes assert to write and to remove a file in each
 * fixed config folder (check 2), keyed by `CONFIG_FOLDERS` of config-paths.ts:
 * a folder added there gets its rights here, or nothing compiles. A file named
 * as a folder itself takes that folder's rights.
 */
const FOLDER_RIGHTS: Record<ConfigFolder, { readonly write: readonly string[]; readonly remove: readonly string[] }> = {
  // The agent config route.
  agents: { write: [PROJECT_ACTIONS.PROJECT_AGENT_WRITE], remove: [PROJECT_ACTIONS.PROJECT_AGENT_WRITE] },
  // The skills route: a remove also edits the agents that name the skill.
  skills: { write: [PROJECT_ACTIONS.PROJECT_SKILL_WRITE], remove: [PROJECT_ACTIONS.PROJECT_SKILL_WRITE, PROJECT_ACTIONS.PROJECT_AGENT_WRITE] },
  // The files route.
  workflows: FILE_RIGHTS,
  tools: FILE_RIGHTS,
  evals: FILE_RIGHTS,
  prompts: FILE_RIGHTS,
  commands: FILE_RIGHTS,
  connectors: FILE_RIGHTS,
  triggers: FILE_RIGHTS,
  'harnesses/opencode': FILE_RIGHTS,
  '.kortix/opencode': FILE_RIGHTS,
};

/** The actions the direct routes assert for the paths of the change (check 2), in the order they assert them; none for `manifest` paths. */
function pathActions(planned: PlannedChange, manifest: Set<string>): string[] {
  const actions: string[] = [];
  const need = (more: readonly string[]) => {
    for (const action of more) if (!actions.includes(action)) actions.push(action);
  };
  const of = (path: string, remove: boolean) => {
    if (manifest.has(path)) return;
    const folder = configFolderOf(path);
    const rights = folder ? FOLDER_RIGHTS[folder] : FILE_RIGHTS;
    need(remove ? rights.remove : rights.write);
  };
  for (const f of planned.files) of(f.path, false);
  for (const path of planned.removes) of(path, true);
  return actions;
}

/** Checks 2 to 4 of the header, against one head; null when the change may be saved there. */
async function checkChange(actor: Actor, projectId: string, before: CompiledVersion, after: CompiledVersion, planned: PlannedChange): Promise<ConfigChangeRefused | null> {
  const beforeText = before.manifest?.content ?? null;
  const afterText = after.manifest?.content ?? null;
  const grantsBefore = grantsOf(before);
  const grantsAfter = grantsOf(after);
  const required = [...pathActions(planned, manifestFiles(before, after)), ...requiredManifestActions(beforeText, afterText)];
  if (grantNewlyHolds(grantsBefore, grantsAfter, PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE)) required.push(PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE);
  for (const action of new Set(required)) {
    const verdict = await authorize(actor, action, { type: 'project', id: projectId });
    if (!verdict.allowed) return refused(403, verdict.reason ?? 'forbidden', buildDenialError(action, verdict.reason).message, { action });
  }
  const credential = actor.credential;
  const governed = credential.kind === 'agent_session' && credential.agentPrincipal === true && credential.agentGrant ? { actor, grant: credential.agentGrant } : null;
  try {
    await assertNoGrantEscalationBy(governed, projectId, grantsBefore, grantsAfter);
  } catch (err) {
    if (err instanceof HTTPException && err.status === 403) {
      const body = (await err.getResponse().json().catch(() => ({}))) as { action?: unknown };
      return refused(403, 'agent_grant_escalation', err.message, typeof body.action === 'string' ? { action: body.action } : {});
    }
    throw err;
  }
  return null;
}

/** The agent grants of one side: its manifest's; governed with the default session denied when it does not compile (an import that does not resolve). */
function grantsOf(compiled: CompiledVersion) {
  const grants = grantsOfManifestText(compiled.manifest?.content ?? null);
  return compiled.valid ? grants : unreadManifestGrants(grants);
}

/**
 * The lines each written file adds over its text at `base`, each file
 * scanned on its own (`scanFilePatches`: no path is written into a patch). A
 * remove adds nothing. The diffs share one time budget.
 */
function scanChange(planned: PlannedChange, atBase: Map<string, FileState | null>): SecretScan {
  const deadline = performance.now() + SCAN_DIFF_BUDGET_MS;
  return scanFilePatches(planned.files.map((f) => ({ path: f.path, lines: addedLines(atBase.get(f.path)?.[0] ?? '', f.content, deadline - performance.now()) })));
}

/** The `-U0` hunks of one file (each `@@` header and its lines), as `scanFilePatches` reads them. With no time left, or a diff over it, every line of the new text counts as added. */
function addedLines(before: string, after: string, timeoutMs: number): string[] {
  const diff = timeoutMs >= 1 ? structuredPatch('a', 'b', before, after, '', '', { context: 0, timeout: Math.floor(timeoutMs) }) : undefined;
  const lines = after.split('\n');
  const hunks = diff?.hunks ?? [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: lines.map((line) => `+${line}`) }];
  return hunks.flatMap((h) => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...h.lines]);
}

function secretRefusal(scan: SecretScan, actorIsPerson: boolean, allowSecrets: boolean): ConfigChangeRefused | null {
  if (scan.total === 0) return null;
  if (actorIsPerson && allowSecrets) return null;
  const where = scan.findings.slice(0, 5).map((f) => `${f.file}:${f.line} (${f.label})`).join(', ');
  const detail = { findings: scan.findings.map(({ file, line, rule, label }) => ({ file, line, rule, label })), findings_total: scan.total };
  if (allowSecrets) {
    return refused(403, 'config_secret_override_refused', `The change adds what looks like a secret: ${where}. Only a person saves past the secret check. Nothing was saved.`, detail);
  }
  return refused(
    422,
    'config_secret_detected',
    `The change adds what looks like a secret: ${where}. Store the value as a Kortix secret and read it from the environment. Nothing was saved.`,
    detail,
  );
}

/** 422 `MANIFEST_INVALID` when the tree the save makes does not compile or its manifest does not validate; the merge's code and issues shape. */
function validationRefusal(compiled: CompiledVersion): ConfigChangeRefused | null {
  const invalid = (issues: Array<Partial<ManifestIssue> & { path: string; message: string }>) =>
    refused(422, 'MANIFEST_INVALID', 'Manifest validation failed — nothing was saved.', boundedIssues(issues));
  if (!compiled.valid) {
    const issues = compiled.issues.flatMap((issue) => {
      if (issue.code === 'manifest_syntax' && compiled.manifest) return validateManifest(compiled.manifest.rootContent).issues;
      return [{ path: issue.code === 'manifest_import' ? 'imports' : issue.file, message: issue.message, severity: 'error' as const }];
    });
    return invalid(issues.length ? issues : [{ path: compiled.manifest?.path ?? 'kortix.yaml', message: 'The manifest does not read.', severity: 'error' }]);
  }
  const manifest = compiled.manifest;
  if (!manifest?.content.trim()) return null;
  const verdict = validateManifest(manifest.imports ? manifest.imports.raw : manifest.content);
  return verdict.valid ? null : invalid(verdict.issues);
}

/** The after-save steps: the compile record, the path index, the notify, the steps that read the config. Each failure is logged; none undoes the save. */
async function afterSave(
  cv: ConfigVolume,
  result: ConfigChangeApplied,
  record: CompileRecord,
  planned: PlannedChange,
  manifestPath: string | null,
  opts: ApplyConfigChangeOptions,
): Promise<void> {
  const projectId = cv.projectId!;
  const version = result.version;
  const log = (step: string) => (err: unknown) =>
    logger.warn(`[config-change] ${step} after saving config version ${version.id} of project ${projectId} failed`, {
      error: err instanceof Error ? err.name : typeof err,
      code: (err as { code?: unknown } | null)?.code ?? null,
    });
  await storeCompiledVersion(cv, version.id, record, { manifestPath, ...(opts.now ? { now: opts.now } : {}) }).catch(log('storing the compile record'));
  // A failed write here is filled by the next reconcile (`reconcileConfigHead`).
  // The writer's author and message replace what a fill recorded from Platinum first (production Platinum names neither).
  await recordVersionPaths(projectId, version.id, changedPaths(planned), version.author, version.message, new Date(version.created_at), { replaceAttribution: true }).catch(
    log('recording the path index'),
  );
  notifyConfigVersionSaved(projectId, version.id, 'config-change');
  // What a merge's moved base runs that reads the config (P4.5): template prebuilds, pi package bundles, the connector reconcile.
  void import('../lib/config-version-effects')
    .then(({ afterConfigVersionSaved }) => afterConfigVersionSaved(projectId, version.id, changedPaths(planned)))
    .catch(log('starting the after-version steps'));
}

/** The author kind and id of `actor`, with no query: the git store's commit author is `Kortix` whatever they are. */
function gitAuthorKind(actor: Actor, opts: ApplyConfigChangeOptions): Pick<ConfigAuthor, 'kind' | 'id'> {
  const c = actor.credential;
  if (opts.system || c.kind === 'sandbox') return { kind: 'system', id: null };
  if (c.kind === 'agent_session') return { kind: 'agent', id: c.sessionId ?? c.serviceAccountId };
  if (c.kind === 'service_account') return { kind: 'agent', id: c.serviceAccountId };
  return { kind: 'person', id: actor.userId };
}

/**
 * Who the version is for: a person (their user id and display name, else
 * their email's local part), an agent session (its `session_id` and the
 * agent's name), Kortix itself (`system`). Platinum's character rules are
 * applied by the save (`configAttribution`).
 */
async function authorOf(actor: Actor, opts: ApplyConfigChangeOptions): Promise<ConfigAuthor> {
  const { kind, id } = gitAuthorKind(actor, opts);
  const c = actor.credential;
  if (kind === 'system') return { kind, id: null, label: 'Kortix' };
  if (c.kind === 'agent_session') return { kind, id, label: c.agentGrant?.agent ?? 'Agent' };
  if (c.kind === 'service_account') return { kind, id, label: 'Service account' };
  const identity = (await resolveUserIdentities([actor.userId])).get(actor.userId);
  const name = identity?.displayName?.trim();
  const label = name && !name.includes('@') ? name : (identity?.email ?? '').split('@')[0]!.trim();
  return { kind, id, label: label || actor.userId };
}
