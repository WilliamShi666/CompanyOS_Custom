// What merging a change request lands on its base branch, classified before
// the merge runs:
//   - the manifest permissions the change needs. A change to `agents`,
//     `default_agent`, `triggers`, `connectors`, `policies` or `policy` needs
//     the permission its direct route asserts (`requiredManifestActions`), so
//     a merge cannot do what the merger could not do directly;
//   - the secrets its commits add (`secret-scan.ts`).
// Both read one head commit, and the merge lands that commit and no later one.

import type { AgentGrantMap } from '../iam/agent-grant-map';
import { grantsOfManifestText } from './agents/grants';
import { requiredManifestActions } from './change-request-policy';
import { validateRef } from './git-ref';
import { blobIdsOfChanges, DIFF_BLOB_FETCH_MAX_BYTES, parseRawDiff, type RawChange } from './git/commits';
import { readManifestFromRepo } from './git/files';
import { collectMergeBlobIds, resolveWouldBeMergeCommit } from './git/merge';
import { ensureCommitTrees, ensureStoreObjects, GitOperationError, lsTreeBlobs, normalizeTreePath, refreshMirror, runGit, runGitBuffer, runGitCapture } from './git/mirror';
import { isObjectFetchTooLargeError } from './git/object-store';
import type { GitBackedProject } from './git/types';
import { MAX_SECRET_FINDINGS, scanAddedLines, type SecretScan } from './secret-scan';

/** The largest patch the secret scan reads. Above it the change is not scanned. */
const SECRET_SCAN_MAX_PATCH_BYTES = 32 * 1024 * 1024;
/** The most commits the secret scan reads. A longer branch is not scanned. */
const SECRET_SCAN_MAX_COMMITS = 500;
/**
 * The most merge commits it reads. Each costs a merge base and up to three
 * local diff listings, so this bounds the git processes one merge request spends.
 */
const SECRET_SCAN_MAX_MERGES = 20;
/**
 * The wall time the secret scan may spend. The merge route answers inside the
 * API's 25 s request deadline (middleware/request-deadline.ts), and the
 * refreshes, the manifest reads and the merge itself need the rest. Past it
 * the change comes back `unscanned`, never as a timeout.
 */
let SECRET_SCAN_BUDGET_MS = 10_000;

/** Tests set a small budget instead of waiting out the real one. */
export function setSecretScanBudgetMsForTests(ms: number): () => void {
  const previous = SECRET_SCAN_BUDGET_MS;
  SECRET_SCAN_BUDGET_MS = ms;
  return () => {
    SECRET_SCAN_BUDGET_MS = previous;
  };
}

export interface MergeClassification {
  /** The head commit every check read. The merge lands exactly this commit. */
  headSha: string;
  /** The base commit the manifest check compared against. The merge goes onto exactly this commit. */
  baseSha: string;
  /** The commit whose manifest the merge makes authoritative: the would-be merge, or the head when it conflicts. */
  manifestRef: string;
  /** Resolved 3-way merge tree SHA when a non-FF merge succeeded cleanly; null on FF or conflict. */
  mergeTreeSha?: string | null;
  /** Manifest permissions the change needs; `[]` when it changes none of the governed sections. */
  required: string[];
  /** Every agent's grant before and after, for the non-escalation check (iam/agent-grant-ceiling.ts). */
  grantsBefore: AgentGrantMap;
  grantsAfter: AgentGrantMap;
  /** What the change's commits add that looks like a secret; `unscanned` when it could not read them all. */
  secrets: SecretScan;
}

/**
 * Classify what merging `cr` does.
 *
 * Both refs are proved current first in a SINGLE ref-scoped fetch: the head
 * branch is usually pushed seconds before the merge, often through another API
 * replica, and each replica's mirror serves refs up to
 * KORTIX_GIT_REFRESH_INTERVAL_MS stale. Reading a stale mirror made the head
 * ref unresolvable (release gate GH-17, v0.13.31).
 *
 * Throws when a side cannot be read. The caller refuses the merge with a
 * retryable 503 (`CR_GOVERNANCE_UNVERIFIED`): it never merges a change it
 * could not classify. A change over the secret scan's bounds comes back with
 * `secrets.unscanned` set, and the caller refuses it unless a person overrides.
 */
export async function classifyMerge(
  project: GitBackedProject,
  cr: { baseRef: string; headRef: string },
): Promise<MergeClassification> {
  validateRef(cr.baseRef);
  validateRef(cr.headRef);
  // Fetch BOTH refs in ONE ref-scoped remote call and skip per-ref tree fetches
  // so `classifyCommits` batches all trees and blobs into single requests.
  const repoPath = await refreshMirror(project, true, {
    freshRefs: [cr.headRef, cr.baseRef],
    skipEnsureTrees: true,
  });
  const resolve = async (ref: string) =>
    (await runGit(['rev-parse', '--verify', `refs/heads/${ref}^{commit}`], repoPath, false)).stdout.trim();
  const [headSha, baseSha] = await Promise.all([resolve(cr.headRef), resolve(cr.baseRef)]);
  return classifyCommits(project, repoPath, { baseRef: cr.baseRef, baseSha, headSha });
}

/** Precomputed commit list + merge-commit bases for `scanSecrets` to avoid redundant git spawns. */
interface SecretScanPlan {
  commits: string[][];
  merges: Array<[string, string, string]>;
  mergeBases: Array<string | null>;
  withinBounds: boolean;
}

async function planSecretScan(repoPath: string, range: string): Promise<SecretScanPlan> {
  const listed = await runGit(['rev-list', '--parents', `--max-count=${SECRET_SCAN_MAX_COMMITS + 1}`, range], repoPath, false);
  const commits = listed.stdout.split('\n').filter(Boolean).map((line) => line.split(' '));
  if (commits.length > SECRET_SCAN_MAX_COMMITS || commits.some((ids) => ids.length > 3)) {
    return { commits, merges: [], mergeBases: [], withinBounds: false };
  }
  const merges = commits.filter((ids) => ids.length === 3) as Array<[string, string, string]>;
  if (merges.length > SECRET_SCAN_MAX_MERGES) {
    return { commits, merges, mergeBases: [], withinBounds: false };
  }
  const mergeBases: Array<string | null> = [];
  for (const [, first, second] of merges) {
    mergeBases.push(
      await runGit(['merge-base', first, second], repoPath, false).then((r) => r.stdout.trim() || null).catch(() => null),
    );
  }
  return { commits, merges, mergeBases, withinBounds: true };
}

async function manifestCandidateBlobIds(repoPath: string, revs: readonly string[], candidates: readonly string[]): Promise<string[]> {
  const normalized = candidates
    .map((p) => normalizeTreePath(p))
    .filter((p): p is string => Boolean(p));
  if (normalized.length === 0) return [];
  const tomlPath = /\.ya?ml$/i.test(normalized[0]!) ? normalized[0]!.replace(/\.ya?ml$/i, '.toml') : null;
  const lookup = tomlPath ? [...normalized, tomlPath] : normalized;
  const uniqueRevs = [...new Set(revs)];
  const blobs = new Set<string>();
  await Promise.all(
    uniqueRevs.map(async (rev) => {
      const listed = await runGitCapture(['--literal-pathspecs', 'ls-tree', '-z', rev, '--', ...lookup], repoPath);
      if (listed.exitCode !== 0) return;
      for (const entry of lsTreeBlobs(listed.stdout)) blobs.add(entry.revision);
    }),
  );
  return [...blobs];
}

/**
 * Classify what landing `headSha` on `baseRef`, whose tip is `baseSha`, does,
 * in the refreshed mirror at `repoPath`. `classifyMerge` reads both from the
 * branches; the revert (change-request-revert.ts) passes its revert commit,
 * which is on no branch yet. The secret scan reads `refs/heads/<baseRef>..headSha`.
 */
export async function classifyCommits(
  project: GitBackedProject,
  repoPath: string,
  input: { baseRef: string; baseSha: string; headSha: string },
): Promise<MergeClassification> {
  const { baseSha, headSha } = input;
  const cr = { baseRef: input.baseRef };
  const { manifestCandidatePaths } = await import('@kortix/manifest-schema');
  const candidates = manifestCandidatePaths(project.manifestPath);
  const range = `refs/heads/${cr.baseRef}..${headSha}`;

  // Step 1 (local commit-graph only): compute mergeBase + commit range for secret scan.
  const [rawMergeBase, scanPlan] = await Promise.all([
    runGit(['merge-base', baseSha, headSha], repoPath, false)
      .then((r) => r.stdout.trim() || null)
      .catch(() => null),
    planSecretScan(repoPath, range),
  ]);

  // Step 2 (at most 1 remote fetch): batch EVERY commit tree needed by merge-tree,
  // manifest reads, and secret scan into a single request.
  const treeCommits = new Set<string>([baseSha, headSha]);
  if (rawMergeBase) treeCommits.add(rawMergeBase);
  if (scanPlan.withinBounds) {
    for (const ids of scanPlan.commits) for (const id of ids) treeCommits.add(id);
    for (const id of scanPlan.mergeBases) if (id) treeCommits.add(id);
  }
  await ensureCommitTrees(repoPath, [...treeCommits]);

  // Step 3 (local tree reads + at most 1 remote blob fetch): collect ALL blobs
  // needed by merge-tree, manifest reads, and secret scan and fetch together.
  const isFastForward = rawMergeBase === baseSha;
  const manifestRevs = rawMergeBase ? [rawMergeBase, baseSha, headSha] : [baseSha, headSha];
  const [mergeBlobs, manifestBlobs, scanBlobs] = await Promise.all([
    !isFastForward && rawMergeBase ? collectMergeBlobIds(repoPath, rawMergeBase, baseSha, headSha) : Promise.resolve([]),
    manifestCandidateBlobIds(repoPath, manifestRevs, candidates),
    scanPlan.withinBounds ? collectSecretScanBlobIds(repoPath, range, scanPlan) : Promise.resolve([]),
  ]);

  const combinedBlobs = [...new Set([...mergeBlobs, ...manifestBlobs, ...scanBlobs])];
  let scanBlobsTooLarge = false;
  if (combinedBlobs.length > 0) {
    try {
      await ensureStoreObjects(repoPath, combinedBlobs, { maxBytes: DIFF_BLOB_FETCH_MAX_BYTES });
    } catch (error) {
      if (!isObjectFetchTooLargeError(error)) throw error;
      // The secret-scan diff exceeded the byte cap: still fetch the small
      // merge + manifest blobs so governance/merge proceed and secret scan
      // reports `unscanned` cleanly.
      scanBlobsTooLarge = true;
      const essential = [...new Set([...mergeBlobs, ...manifestBlobs])];
      if (essential.length > 0) {
        await ensureStoreObjects(repoPath, essential, { maxBytes: DIFF_BLOB_FETCH_MAX_BYTES }).catch((err: unknown) => {
          if (!isObjectFetchTooLargeError(err)) throw err;
        });
      }
    }
  }

  // Step 4 (all local): build would-be merge commit (including structural
  // `kortix.yaml` 3-way merge when disjoint additive entries overlap), then
  // read manifests and scan secrets.
  const landedMerge = await resolveWouldBeMergeCommit(project, repoPath, baseSha, headSha, {
    mergeBase: rawMergeBase,
    objectsEnsured: true,
  });
  const landed = landedMerge?.commitSha ?? null;
  const mergeBase = landed ? baseSha : rawMergeBase;
  const manifestRef = landed ?? headSha;
  const [before, after, secrets] = await Promise.all([
    // git-only: the git merge at commit shas; a served workspace refuses a merge that changes config (`mergeBranches`).
    readManifestFromRepo(project, candidates, mergeBase ?? baseSha, { strictRef: true }),
    // git-only: the landed git commit (or the head commit) of the same merge.
    readManifestFromRepo(project, candidates, manifestRef, { strictRef: true }),
    scanSecrets(repoPath, { baseRef: cr.baseRef, baseSha, headSha, landed }, scanPlan, scanBlobsTooLarge),
  ]);
  const baseText = before?.content ?? null;
  const headText = after?.content ?? null;
  return {
    headSha,
    baseSha,
    manifestRef,
    mergeTreeSha: landedMerge?.treeSha ?? null,
    required: requiredManifestActions(baseText, headText),
    grantsBefore: grantsOfManifestText(baseText),
    grantsAfter: grantsOfManifestText(headText),
    secrets,
  };
}

async function collectSecretScanBlobIds(repoPath: string, range: string, plan: SecretScanPlan): Promise<string[]> {
  const changes: RawChange[] = [];
  const listChanges = async (args: string[]) => {
    const raw = await runGit([...args, '--raw', '-z', '--no-renames', '--no-abbrev'], repoPath, false);
    changes.push(...parseRawDiff(raw.stdout));
  };
  if (plan.commits.length > 0) await listChanges(['log', '--format=', '--no-merges', range]);
  for (let index = 0; index < plan.merges.length; index += 1) {
    const [merge, first, second] = plan.merges[index]!;
    const base = plan.mergeBases[index];
    const pairs = [[first, merge], ...(base ? [[base, first], [base, second]] : [])];
    for (const pair of pairs) await listChanges(['diff', ...pair]);
  }
  return blobIdsOfChanges(changes);
}

/**
 * What looks like a secret in what the merge lands, read two ways:
 *
 *  - commit by commit, every commit new to `baseRef` (`base..head`): the merge
 *    carries each of them onto the base branch, so a key added in one commit
 *    and deleted in the next still lands in its history. A merge commit is read
 *    by what its resolution adds over an automatic merge of its parents
 *    (`remerge`);
 *  - the merge itself (`git diff base landed`): a key the base deleted that a
 *    conflict resolution on the branch kept comes back.
 *
 * A file git would call binary or `-diff` is read as text; a rename is
 * detected, so a file that only moves adds nothing. The store fetches what the
 * scan reads in two requests, the trees, then every file version. What the
 * scan cannot read — more than `SECRET_SCAN_MAX_COMMITS` commits or
 * `SECRET_SCAN_MAX_MERGES` merges, more file content than one fetch takes, a
 * patch over `SECRET_SCAN_MAX_PATCH_BYTES`, an octopus merge, more than
 * `SECRET_SCAN_BUDGET_MS` of wall time — comes back as `unscanned`, never as clean.
 */
async function scanSecrets(
  repoPath: string,
  input: { baseRef: string; baseSha: string; headSha: string; landed: string | null },
  precomputedPlan?: SecretScanPlan,
  precomputedTooLarge = false,
): Promise<SecretScan> {
  const deadline = Date.now() + SECRET_SCAN_BUDGET_MS;
  const unscanned = (reason: string): SecretScan => ({ findings: [], total: 0, unscanned: reason });
  const overBudget = () => unscanned(`it took longer than ${SECRET_SCAN_BUDGET_MS / 1000} s`);
  const left = () => deadline - Date.now();
  const range = `refs/heads/${input.baseRef}..${input.headSha}`;

  const plan = precomputedPlan ?? (await planSecretScan(repoPath, range));
  const { commits, merges, mergeBases } = plan;
  if (commits.length > SECRET_SCAN_MAX_COMMITS) return unscanned(`more than ${SECRET_SCAN_MAX_COMMITS} commits`);
  if (commits.length === 0 && !input.landed) return { findings: [], total: 0 };
  if (commits.some((ids) => ids.length > 3)) return unscanned('an octopus merge');
  if (merges.length > SECRET_SCAN_MAX_MERGES) return unscanned(`more than ${SECRET_SCAN_MAX_MERGES} merge commits`);
  if (precomputedTooLarge) return unscanned('more file content than one scan reads');

  // If `classifyCommits` already batched trees and blobs, only the newly-built
  // local `landed` diff (if any) needs checking — and its objects are local.
  const landing = input.landed ? [[input.baseSha, input.landed]] : [];
  if (!precomputedPlan) {
    const pairs = [
      ...merges.flatMap(([merge, first, second], index) => {
        const base = mergeBases[index];
        return [[first, merge], ...(base ? [[base, first], [base, second]] : [])];
      }),
      ...landing,
    ];
    const trees = new Set([...commits.flat(), ...mergeBases.filter((id): id is string => id !== null), ...landing.flat()]);
    await ensureCommitTrees(repoPath, [...trees]);
    if (left() <= 0) return overBudget();
    const changes: RawChange[] = [];
    const listChanges = async (args: string[]) => {
      const raw = await runGit([...args, '--raw', '-z', '--no-renames', '--no-abbrev'], repoPath, false);
      changes.push(...parseRawDiff(raw.stdout));
    };
    if (commits.length > 0) await listChanges(['log', '--format=', '--no-merges', range]);
    for (const pair of pairs) await listChanges(['diff', ...pair]);
    try {
      await ensureStoreObjects(repoPath, blobIdsOfChanges(changes), { maxBytes: DIFF_BLOB_FETCH_MAX_BYTES, timeoutMs: left() });
    } catch (error) {
      if (isObjectFetchTooLargeError(error)) return unscanned('more file content than one scan reads');
      if (left() <= 0) return overBudget();
      throw error;
    }
  } else if (landing.length > 0) {
    // Ensure any blob from `baseSha..landed` that wasn't part of `base..head`
    // (e.g. a file modified only on base or resolved via merge-tree) is present.
    const raw = await runGit(['diff', input.baseSha, input.landed!, '--raw', '-z', '--no-renames', '--no-abbrev'], repoPath, false);
    try {
      await ensureStoreObjects(repoPath, blobIdsOfChanges(parseRawDiff(raw.stdout)), { maxBytes: DIFF_BLOB_FETCH_MAX_BYTES, timeoutMs: left() });
    } catch (error) {
      if (isObjectFetchTooLargeError(error)) return unscanned('more file content than one scan reads');
      if (left() <= 0) return overBudget();
      throw error;
    }
  }
  if (left() <= 0) return overBudget();

  const patchOf = async (args: string[]): Promise<SecretScan | null> => {
    try {
      const { stdout } = await runGitBuffer(
        ['-c', 'core.quotePath=false', ...args],
        repoPath,
        false,
        null,
        undefined,
        undefined,
        Math.max(left(), 1),
        undefined,
        SECRET_SCAN_MAX_PATCH_BYTES,
      );
      return scanAddedLines(stdout.toString('utf8'));
    } catch (error) {
      if (error instanceof GitOperationError && error.outputTooLarge) {
        return unscanned(`a patch over ${SECRET_SCAN_MAX_PATCH_BYTES / (1024 * 1024)} MB`);
      }
      if (error instanceof GitOperationError && error.kind === 'timeout') return overBudget();
      throw error;
    }
  };
  const flags = ['--text', '--no-color', '--no-ext-diff', '--no-textconv', '-M', '-U0', '--src-prefix=a/', '--dst-prefix=b/'];
  const history = commits.length > 0
    ? await patchOf(['log', '-p', '--diff-merges=remerge', '--format=commit %H', ...flags, range])
    : { findings: [], total: 0 };
  if (!history || history.unscanned) return history ?? overBudget();
  if (!input.landed) return history;
  const merged = await patchOf(['diff', ...flags, input.baseSha, input.landed]);
  return merged ? combineScans(history, merged) : history;
}

/** Both scans; a landing finding a commit finding already names (same file and rule) is not counted twice. */
function combineScans(history: SecretScan, landing: SecretScan): SecretScan {
  const named = new Set(history.findings.map((f) => `${f.file}\0${f.rule}`));
  const extra = landing.findings.filter((f) => !named.has(`${f.file}\0${f.rule}`));
  const unscanned = history.unscanned ?? landing.unscanned;
  return {
    findings: [...history.findings, ...extra].slice(0, MAX_SECRET_FINDINGS),
    total: history.total + extra.length,
    ...(unscanned ? { unscanned } : {}),
  };
}
