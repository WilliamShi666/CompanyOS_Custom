// Regression tests for Bug #8: a change request branch whose mirror is a
// partial/promisor bare clone with missing blobs/trees must render its full
// diff (`getBranchDiff`), pass governance verification (`classifyMerge`), and
// merge cleanly (`mergeBranches`) without failing `git cat-file exited 128:
// lazy fetching disabled ... from promisor remote` (HTTP 400 on /diff,
// HTTP 503 CR_GOVERNANCE_UNVERIFIED on /merge).
import { afterEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { classifyMerge } from '../change-request-governance';
import { commitMultipleFilesToBranch } from './commit-writer';
import { getBranchDiff, mergeBranches, previewMerge } from './merge';
import { ensureStoreObjects, invalidateProjectMirror, refreshMirror, repoCachePath } from './mirror';
import { blobSizes, missingObjects } from './object-store';
import type { GitBackedProject } from './types';

const exec = promisify(execFile);

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'author@example.test',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'author@example.test',
};

async function git(args: string[], cwd?: string, extraEnv?: Record<string, string>): Promise<string> {
  const { stdout } = await exec('git', args, {
    cwd,
    env: { ...process.env, ...IDENTITY, ...(extraEnv ?? {}) },
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout.trim();
}

interface PromisorFixture {
  root: string;
  upstream: string;
  mirror: string;
  project: GitBackedProject;
  push(files: Record<string, string | null>, message: string, branch?: string): Promise<string>;
  upstreamOid(spec: string): Promise<string>;
  cleanup(): Promise<void>;
}

const fixtures: PromisorFixture[] = [];
afterEach(async () => {
  while (fixtures.length > 0) {
    await fixtures.pop()!.cleanup();
  }
});

async function createPromisorFixture(
  initialFiles: Record<string, string>,
  filter: 'tree:0' | 'blob:none' | 'full' = 'tree:0',
): Promise<PromisorFixture> {
  const root = await mkdtemp(join(tmpdir(), 'kortix-promisor-cr-'));
  const upstream = join(root, 'upstream.git');
  const seed = join(root, 'seed');
  const cacheDir = join(root, 'git-cache');
  const previousCacheDir = process.env.KORTIX_GIT_CACHE_DIR;
  process.env.KORTIX_GIT_CACHE_DIR = cacheDir;

  await git(['init', '--quiet', '--bare', '-b', 'main', upstream]);
  await git(['config', 'uploadpack.allowFilter', 'true'], upstream);
  await git(['config', 'uploadpack.allowAnySHA1InWant', 'true'], upstream);
  await git(['init', '--quiet', '-b', 'main', seed]);
  await git(['remote', 'add', 'origin', upstream], seed);

  const push = async (changes: Record<string, string | null>, message: string, branch = 'main') => {
    const current = await git(['rev-parse', '--abbrev-ref', 'HEAD'], seed).catch(() => 'main');
    if (current !== branch) {
      const exists = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], seed).then(
        () => true,
        () => false,
      );
      await git(['checkout', '--quiet', ...(exists ? [] : ['-b']), branch], seed);
    }
    for (const [rel, content] of Object.entries(changes)) {
      const target = join(seed, rel);
      if (content === null) {
        await rm(target, { force: true });
        continue;
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    await git(['add', '-A'], seed);
    await git(['commit', '--quiet', '--allow-empty', '-m', message], seed);
    await git(['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], seed);
    return git(['rev-parse', 'HEAD'], seed);
  };

  await push(initialFiles, 'initial');

  const project: GitBackedProject = {
    projectId: `promisor-cr-${crypto.randomUUID()}`,
    repoUrl: pathToFileURL(upstream).href,
    defaultBranch: 'main',
    manifestPath: 'kortix.yaml',
    gitAuthToken: 'synthetic-token',
  };

  const mirror = repoCachePath(project);
  await mkdir(dirname(mirror), { recursive: true });
  const cloneArgs = ['clone', '--quiet', '--bare', '--no-local'];
  if (filter !== 'full') cloneArgs.push(`--filter=${filter}`);
  cloneArgs.push(project.repoUrl, mirror);
  await git(cloneArgs, root);

  const fixture: PromisorFixture = {
    root,
    upstream,
    mirror,
    project,
    push,
    upstreamOid: (spec: string) => git(['rev-parse', spec], upstream),
    async cleanup() {
      invalidateProjectMirror(project.projectId);
      if (previousCacheDir === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
      else process.env.KORTIX_GIT_CACHE_DIR = previousCacheDir;
      await rm(root, { recursive: true, force: true });
    },
  };
  fixtures.push(fixture);
  return fixture;
}

describe('promisor/partial bare mirror CR diff, governance classification, and merge (Bug #8)', () => {
  test('missingObjects and blobSizes report missing promisor objects without exiting 128 or lazy-fetching', async () => {
    const fx = await createPromisorFixture(
      {
        'kortix.yaml': 'project:\n  name: demo\n',
        'agents/helper.md': 'old prompt\n',
      },
      'blob:none',
    );
    const commitOid = await fx.upstreamOid('main');
    const treeOid = await fx.upstreamOid('main^{tree}');
    const manifestBlob = await fx.upstreamOid('main:kortix.yaml');
    const helperBlob = await fx.upstreamOid('main:agents/helper.md');
    const nonexistent = '1'.repeat(40);

    // Fetch only manifestBlob so helperBlob remains a missing promisor object.
    await new Promise<void>((resolve, reject) => {
      const child = Bun.spawn(
        ['git', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--filter=blob:none', '--stdin', 'origin'],
        {
          cwd: fx.mirror,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
          stdin: new TextEncoder().encode(`${manifestBlob}\n`),
          stdout: 'ignore',
          stderr: 'pipe',
        },
      );
      child.exited.then((code) => (code === 0 ? resolve() : reject(new Error(`fetch exited ${code}`))));
    });

    const missing = await missingObjects(fx.mirror, [commitOid, treeOid, manifestBlob, helperBlob, nonexistent]);
    expect(missing.sort()).toEqual([helperBlob, nonexistent].sort());

    const sizes = await blobSizes(fx.mirror, [commitOid, manifestBlob, helperBlob, nonexistent]);
    expect(sizes.get(manifestBlob)).toBe(Buffer.byteLength('project:\n  name: demo\n'));
    expect(sizes.has(helperBlob)).toBe(false);
    expect(sizes.has(commitOid)).toBe(false);
    expect(sizes.has(nonexistent)).toBe(false);

    // Confirm helperBlob was NOT lazily fetched by either call.
    const stillMissing = await missingObjects(fx.mirror, [helperBlob]);
    expect(stillMissing).toEqual([helperBlob]);
  });

  test('CR created via API commit (no local clone) on a promisor mirror renders full diff, passes governance, and merges', async () => {
    const fx = await createPromisorFixture(
      {
        'kortix.yaml': 'project:\n  name: demo\ndefault_agent: helper\nagents:\n  helper:\n    prompt_file: agents/helper.md\n',
        'agents/helper.md': 'Line 1\nLine 2 original\n',
        'README.md': 'Hello\n',
      },
      'tree:0',
    );

    // Create session branch at main's tip (as session provisioning does), then
    // simulate `harness-reflector` / `kortix config` committing via API without
    // a local workspace clone: base blobs remain missing promisor objects.
    const mainSha = await fx.upstreamOid('main');
    await git(['update-ref', 'refs/heads/cr-reflector', mainSha], fx.upstream);
    const { commitSha } = await commitMultipleFilesToBranch(fx.project, {
      files: [
        { path: 'kortix.yaml', content: 'project:\n  name: demo\ndefault_agent: helper\nagents:\n  helper:\n    description: Updated helper\n    prompt_file: agents/helper.md\n' },
        { path: 'agents/helper.md', content: 'Line 1\nLine 2 updated by reflector\n' },
        { path: 'docs/conventions.md', content: 'Use /drives/me/Memory\n' },
      ],
      message: 'harness: update prompt and conventions',
      branch: 'cr-reflector',
    });

    // (a) /review diff preview must succeed without `git cat-file exited 128`
    const diff = await getBranchDiff(fx.project, 'main', 'cr-reflector');
    expect(diff.head_sha).toBe(commitSha);
    expect(diff.files.map((f) => f.path).sort()).toEqual(['agents/helper.md', 'docs/conventions.md', 'kortix.yaml']);
    expect(diff.patch).toContain('-Line 2 original');
    expect(diff.patch).toContain('+Line 2 updated by reflector');
    expect(diff.patch).toContain('+Use /drives/me/Memory');
    expect(diff.patch_truncated).toBe(false);

    // (b) merge-preview and governance classification must succeed (no 503 CR_GOVERNANCE_UNVERIFIED)
    const preview = await previewMerge(fx.project, 'main', 'cr-reflector');
    expect(preview.can_merge).toBe(true);
    expect(preview.can_fast_forward).toBe(true);

    const classification = await classifyMerge(fx.project, { baseRef: 'main', headRef: 'cr-reflector' });
    expect(classification.headSha).toBe(commitSha);
    expect(classification.required.length).toBeGreaterThan(0);
    expect(classification.secrets).toEqual({ findings: [], total: 0 });

    // (c) Ship it merge lands cleanly on upstream default branch
    const merged = await mergeBranches(fx.project, 'main', 'cr-reflector', {
      expectedHeadSha: classification.headSha,
      expectedBaseSha: classification.baseSha,
    });
    expect(merged.merge_commit_sha).toBe(commitSha);
    expect(await git(['rev-parse', 'main'], fx.upstream)).toBe(commitSha);
    expect(await git(['show', 'main:agents/helper.md'], fx.upstream)).toBe('Line 1\nLine 2 updated by reflector');
    expect(await git(['show', 'main:docs/conventions.md'], fx.upstream)).toBe('Use /drives/me/Memory');
  });

  test('CR with 3-way merge on a promisor mirror with missing base and head blobs renders diff, passes governance, and merges', async () => {
    const fx = await createPromisorFixture(
      {
        'kortix.yaml': 'project:\n  name: demo\n',
        'agents/helper.md': 'a\nb\nc\nd\ne\n',
      },
      'tree:0',
    );

    // Push a CR branch directly to upstream (both base and head blobs are missing in mirror)
    const headSha = await fx.push(
      {
        'agents/helper.md': 'a\nb from cr\nc\nd\ne\n',
        'skills/notes/SKILL.md': '# Notes\n',
      },
      'cr changes',
      'cr-remote',
    );
    // Advance main on a non-conflicting line so a 3-way merge commit is required
    await fx.push({ 'agents/helper.md': 'a\nb\nc\nd\ne from main\n' }, 'main edit', 'main');

    const diff = await getBranchDiff(fx.project, 'main', 'cr-remote');
    expect(diff.head_sha).toBe(headSha);
    expect(diff.files.map((f) => f.path).sort()).toEqual(['agents/helper.md', 'skills/notes/SKILL.md']);
    expect(diff.patch).toContain('+b from cr');
    expect(diff.patch_truncated).toBe(false);

    const classification = await classifyMerge(fx.project, { baseRef: 'main', headRef: 'cr-remote' });
    expect(classification.headSha).toBe(headSha);
    expect(classification.secrets).toEqual({ findings: [], total: 0 });

    const merged = await mergeBranches(fx.project, 'main', 'cr-remote', {
      expectedHeadSha: classification.headSha,
      expectedBaseSha: classification.baseSha,
    });
    expect(merged.fast_forward).toBe(false);
    const mergedContent = await git(['show', 'main:agents/helper.md'], fx.upstream);
    expect(mergedContent).toContain('b from cr');
    expect(mergedContent).toContain('e from main');
  });

  test('a full bare mirror does not become a promisor repo when ensureStoreObjects fetches an unfetched tree', async () => {
    const fx = await createPromisorFixture(
      {
        'kortix.yaml': 'project:\n  name: demo\n',
        'notes.md': 'v1\n',
      },
      'full',
    );
    const store = await refreshMirror(fx.project, true);
    await fx.push({ 'notes.md': 'v2\n' }, 'update notes', 'cr-full');
    const crTree = await fx.upstreamOid('cr-full^{tree}');

    await ensureStoreObjects(store, [crTree]);

    const promisor = await git(['config', '--get', 'remote.origin.promisor'], store).catch(() => '');
    expect(promisor).toBe('');
  });

  test('missingObjects still throws on genuine non-promisor git errors (non-repository directory)', async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), 'kortix-not-a-repo-'));
    try {
      await expect(missingObjects(emptyDir, ['a'.repeat(40)])).rejects.toThrow(/git cat-file exited 128/);
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  });
});
