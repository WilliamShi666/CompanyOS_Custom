/**
 * Regression & performance tests for Bug #3:
 * (a) CR merge eliminates redundant remote git calls (<= 4 remote ops on cold CR,
 *     <= 2 on warm/previewed CR, 0 whole-mirror `fetch --prune`).
 * (b) Concurrent additive `kortix.yaml` CRs merge cleanly across previewMerge,
 *     classifyMerge, manifestRefusal, and mergeBranches.
 * (c) Genuine `kortix.yaml` and non-manifest conflicts still fail closed with
 *     `MERGE_CONFLICT`, `conflicts`, and `conflictingKeys`.
 * (d) `updateBranchFromBase` updates behind-base CR branches cleanly and refuses
 *     genuine conflicts without mutating the remote branch.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { classifyMerge } from '../change-request-governance';
import { manifestRefusal } from '../change-request-merge';
import {
  getBranchDiff,
  headRefsLandedIn,
  MergeConflictError,
  mergeBranches,
  previewMerge,
  updateBranchFromBase,
} from './merge';
import { invalidateProjectMirror, repoCachePath } from './mirror';
import type { GitBackedProject } from './types';

const exec = promisify(execFile);
const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const ORIGINAL_PATH = process.env.PATH;

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'author@example.test',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'author@example.test',
};

const REMOTE_SUBCOMMANDS = new Set(['clone', 'fetch', 'ls-remote', 'push']);
const OPTIONS_WITH_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source']);

function gitSubcommand(args: string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    if (OPTIONS_WITH_VALUE.has(args[i]!)) {
      i += 1;
      continue;
    }
    if (!args[i]!.startsWith('-')) return args[i]!;
  }
  return args[0] ?? '';
}

async function rawGit(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await exec(REAL_GIT, args, {
    cwd,
    env: { ...process.env, ...IDENTITY },
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout.trim();
}

interface Fixture {
  root: string;
  upstream: string;
  seed: string;
  mirror: string;
  project: GitBackedProject;
  commitOn(branch: string, fromBranch: string, files: Record<string, string>, message: string): Promise<string>;
  startLog(): Promise<() => Promise<string[][]>>;
  cleanup(): Promise<void>;
}

const fixtures: Fixture[] = [];
afterEach(async () => {
  process.env.PATH = ORIGINAL_PATH;
  while (fixtures.length > 0) {
    await fixtures.pop()!.cleanup();
  }
});

const BASE_MANIFEST = `# Workspace config
project:
  name: Demo Workspace
default_agent: kortix
agents:
  kortix:
    description: Default agent
    prompt_file: agents/kortix.md
`;

async function createFixture(initialFiles: Record<string, string> = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'kortix-bug3-'));
  const upstream = join(root, 'upstream.git');
  const seed = join(root, 'seed');
  const cacheDir = join(root, 'git-cache');
  const prevCache = process.env.KORTIX_GIT_CACHE_DIR;
  process.env.KORTIX_GIT_CACHE_DIR = cacheDir;

  await rawGit(['init', '--quiet', '--bare', '-b', 'main', upstream]);
  await rawGit(['config', 'uploadpack.allowFilter', 'true'], upstream);
  await rawGit(['config', 'uploadpack.allowAnySHA1InWant', 'true'], upstream);
  await rawGit(['init', '--quiet', '-b', 'main', seed]);
  await rawGit(['remote', 'add', 'origin', upstream], seed);

  const seedFiles: Record<string, string> = {
    'kortix.yaml': BASE_MANIFEST,
    'agents/kortix.md': '# Default prompt\n',
    ...initialFiles,
  };
  for (const [rel, content] of Object.entries(seedFiles)) {
    const target = join(seed, rel);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await rawGit(['add', '-A'], seed);
  await rawGit(['commit', '--quiet', '-m', 'init'], seed);
  await rawGit(['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], seed);

  const project: GitBackedProject = {
    projectId: `bug3-${crypto.randomUUID()}`,
    repoUrl: pathToFileURL(upstream).href,
    defaultBranch: 'main',
    manifestPath: 'kortix.yaml',
    gitAuthToken: 'synthetic-token',
  };

  // Pre-warm a partial tree:0 bare mirror (mirrors prod/self-host state)
  const mirror = repoCachePath(project);
  await mkdir(dirname(mirror), { recursive: true });
  await rawGit(['clone', '--quiet', '--bare', '--no-local', '--filter=tree:0', project.repoUrl, mirror], root);

  const commitOn = async (branch: string, fromBranch: string, files: Record<string, string>, message: string) => {
    await rawGit(['fetch', '--quiet', 'origin', `+refs/heads/${fromBranch}:refs/remotes/origin/${fromBranch}`], seed);
    await rawGit(['checkout', '--quiet', '-B', branch, `refs/remotes/origin/${fromBranch}`], seed);
    for (const [rel, content] of Object.entries(files)) {
      const target = join(seed, rel);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    await rawGit(['add', '-A'], seed);
    await rawGit(['commit', '--quiet', '-m', message], seed);
    await rawGit(['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], seed);
    return rawGit(['rev-parse', 'HEAD'], seed);
  };

  const startLog = async () => {
    const shimDir = await mkdtemp(join(root, 'git-shim-'));
    const logPath = join(shimDir, 'calls.log');
    await writeFile(join(shimDir, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logPath}'\nexec '${REAL_GIT}' "$@"\n`);
    await chmod(join(shimDir, 'git'), 0o755);
    process.env.PATH = `${shimDir}:${ORIGINAL_PATH}`;
    return async () =>
      (await readFile(logPath, 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split(' '));
  };

  const fx: Fixture = {
    root,
    upstream,
    seed,
    mirror,
    project,
    commitOn,
    startLog,
    async cleanup() {
      invalidateProjectMirror(project.projectId);
      if (prevCache === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
      else process.env.KORTIX_GIT_CACHE_DIR = prevCache;
      await rm(root, { recursive: true, force: true });
    },
  };
  fixtures.push(fx);
  return fx;
}

describe('Bug #3: CR merge remote-call reduction and concurrent kortix.yaml merges', () => {
  test('a single CR merge on a cold partial mirror uses <= 4 remote git calls and 0 whole-mirror prune fetches', async () => {
    const fx = await createFixture();
    await fx.commitOn(
      'cr-eng',
      'main',
      {
        'kortix.yaml': `${BASE_MANIFEST}  eng-builder:\n    description: Eng builder\n    prompt_file: agents/eng-builder.md\n`,
        'agents/eng-builder.md': '# Eng builder\n',
      },
      'add eng-builder',
    );

    const readCalls = await fx.startLog();
    const change = await classifyMerge(fx.project, { baseRef: 'main', headRef: 'cr-eng' });
    const refused = await manifestRefusal(fx.project, change, 'merge');
    expect(refused).toBeNull();

    const result = await mergeBranches(fx.project, 'main', 'cr-eng', {
      expectedHeadSha: change.headSha,
      expectedBaseSha: change.baseSha,
      alreadyRefreshed: true,
      precomputedTreeSha: change.mergeTreeSha,
      message: 'Merge CR #1: add eng-builder',
    });
    await headRefsLandedIn(fx.project, result.base_sha_after, [], { notIn: result.base_sha_before });

    const calls = await readCalls();
    const remoteCalls = calls.filter((args) => REMOTE_SUBCOMMANDS.has(gitSubcommand(args)));
    const wholeMirrorFetches = calls.filter((args) => gitSubcommand(args) === 'fetch' && args.includes('--prune'));

    expect(wholeMirrorFetches.length).toBe(0);
    expect(remoteCalls.length).toBeLessThanOrEqual(4);
    expect(result.fast_forward).toBe(true);
  });

  test('4 concurrent additive kortix.yaml CRs preview cleanly and merge sequentially without conflicts or prune fetches', async () => {
    const fx = await createFixture();
    const agents = ['eng-builder', 'growth-studio', 'cs-triage', 'research-eval'];
    for (const name of agents) {
      await fx.commitOn(
        `cr-${name}`,
        'main',
        {
          'kortix.yaml': `${BASE_MANIFEST}  ${name}:\n    description: ${name} agent\n    prompt_file: agents/${name}.md\n`,
          [`agents/${name}.md`]: `# ${name}\n`,
        },
        `add ${name}`,
      );
    }

    const readCalls = await fx.startLog();
    for (const [idx, name] of agents.entries()) {
      const branch = `cr-${name}`;
      const preview = await previewMerge(fx.project, 'main', branch);
      expect(preview.can_merge).toBe(true);
      expect(preview.conflicts).toEqual([]);

      const beforeMerge = (await readCalls()).length;
      const change = await classifyMerge(fx.project, { baseRef: 'main', headRef: branch });
      const refused = await manifestRefusal(fx.project, change, 'merge');
      expect(refused).toBeNull();

      const merged = await mergeBranches(fx.project, 'main', branch, {
        expectedHeadSha: change.headSha,
        expectedBaseSha: change.baseSha,
        alreadyRefreshed: true,
        precomputedTreeSha: change.mergeTreeSha,
        message: `Merge CR #${idx + 1}: ${name}`,
      });
      await headRefsLandedIn(fx.project, merged.base_sha_after, agents.slice(idx + 1).map((a) => `cr-${a}`), {
        notIn: merged.base_sha_before,
      });

      const mergeCalls = (await readCalls()).slice(beforeMerge);
      const mergeRemote = mergeCalls.filter((args) => REMOTE_SUBCOMMANDS.has(gitSubcommand(args)));
      const pruneFetches = mergeCalls.filter((args) => gitSubcommand(args) === 'fetch' && args.includes('--prune'));
      expect(pruneFetches.length).toBe(0);
      expect(mergeRemote.length).toBeLessThanOrEqual(4);
    }

    const finalManifest = await rawGit(['show', 'main:kortix.yaml'], fx.upstream);
    expect(finalManifest).toContain('# Workspace config');
    const parsed = parseYaml(finalManifest) as { agents: Record<string, unknown> };
    expect(Object.keys(parsed.agents)).toEqual(['kortix', ...agents]);
    for (const name of agents) {
      expect(await rawGit(['show', `main:agents/${name}.md`], fx.upstream)).toBe(`# ${name}`);
    }
  });

  test('after /review loads diff + preview, clicking Ship it uses <= 2 remote calls (1 ref fetch + 1 push)', async () => {
    const fx = await createFixture();
    await fx.commitOn(
      'cr-warm',
      'main',
      {
        'kortix.yaml': `${BASE_MANIFEST}  warm-agent:\n    description: Warm agent\n    prompt_file: agents/warm.md\n`,
        'agents/warm.md': '# Warm\n',
      },
      'add warm-agent',
    );

    // /review opens the CR: loads diff and merge-preview
    await getBranchDiff(fx.project, 'main', 'cr-warm');
    const preview = await previewMerge(fx.project, 'main', 'cr-warm');
    expect(preview.can_merge).toBe(true);

    // Now the user clicks "Ship it"
    const readCalls = await fx.startLog();
    const change = await classifyMerge(fx.project, { baseRef: 'main', headRef: 'cr-warm' });
    expect(await manifestRefusal(fx.project, change, 'merge')).toBeNull();
    const res = await mergeBranches(fx.project, 'main', 'cr-warm', {
      expectedHeadSha: change.headSha,
      expectedBaseSha: change.baseSha,
      alreadyRefreshed: true,
      precomputedTreeSha: change.mergeTreeSha,
    });
    await headRefsLandedIn(fx.project, res.base_sha_after, [], { notIn: res.base_sha_before });

    const calls = await readCalls();
    const remoteCalls = calls.filter((args) => REMOTE_SUBCOMMANDS.has(gitSubcommand(args)));
    expect(remoteCalls.length).toBeLessThanOrEqual(2);
  });

  test('genuine kortix.yaml key conflict surfaces conflicts and conflicting_keys in previewMerge and MergeConflictError', async () => {
    const fx = await createFixture();
    await fx.commitOn(
      'cr-alpha',
      'main',
      { 'kortix.yaml': BASE_MANIFEST.replace('Default agent', 'Alpha description') },
      'alpha edit',
    );
    await fx.commitOn(
      'cr-beta',
      'main',
      { 'kortix.yaml': BASE_MANIFEST.replace('Default agent', 'Beta description') },
      'beta edit',
    );

    // Land alpha first
    const c1 = await classifyMerge(fx.project, { baseRef: 'main', headRef: 'cr-alpha' });
    await mergeBranches(fx.project, 'main', 'cr-alpha', {
      expectedHeadSha: c1.headSha,
      expectedBaseSha: c1.baseSha,
      alreadyRefreshed: true,
      precomputedTreeSha: c1.mergeTreeSha,
    });

    // Beta must report genuine conflict on kortix.yaml + agents.kortix.description
    const preview = await previewMerge(fx.project, 'main', 'cr-beta');
    expect(preview.can_merge).toBe(false);
    expect(preview.conflicts).toEqual(['kortix.yaml']);
    expect(preview.conflicting_keys).toEqual(['agents.kortix.description']);

    const err = await mergeBranches(fx.project, 'main', 'cr-beta').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(MergeConflictError);
    expect((err as MergeConflictError).conflicts).toEqual(['kortix.yaml']);
    expect((err as MergeConflictError).conflictingKeys).toEqual(['agents.kortix.description']);
  });

  test('conflict on non-manifest file alongside additive kortix.yaml still refuses merge', async () => {
    const fx = await createFixture({ 'agents/shared.md': 'line 1\n' });
    await fx.commitOn(
      'cr-1',
      'main',
      {
        'kortix.yaml': `${BASE_MANIFEST}  a1:\n    description: a1\n    prompt_file: agents/a1.md\n`,
        'agents/shared.md': 'line 1 from cr-1\n',
      },
      'cr-1',
    );
    await fx.commitOn(
      'cr-2',
      'main',
      {
        'kortix.yaml': `${BASE_MANIFEST}  a2:\n    description: a2\n    prompt_file: agents/a2.md\n`,
        'agents/shared.md': 'line 1 from cr-2\n',
      },
      'cr-2',
    );

    await mergeBranches(fx.project, 'main', 'cr-1');
    const preview = await previewMerge(fx.project, 'main', 'cr-2');
    expect(preview.can_merge).toBe(false);
    expect(preview.conflicts).toContain('agents/shared.md');
  });

  test('updateBranchFromBase syncs additive kortix.yaml CR onto latest base and refuses genuine conflicts cleanly', async () => {
    const fx = await createFixture();
    await fx.commitOn(
      'cr-1',
      'main',
      {
        'kortix.yaml': `${BASE_MANIFEST}  eng:\n    description: Eng\n    prompt_file: agents/eng.md\n`,
        'agents/eng.md': '# Eng\n',
      },
      'add eng',
    );
    await fx.commitOn(
      'cr-2',
      'main',
      {
        'kortix.yaml': `${BASE_MANIFEST}  growth:\n    description: Growth\n    prompt_file: agents/growth.md\n`,
        'agents/growth.md': '# Growth\n',
      },
      'add growth',
    );
    await fx.commitOn(
      'cr-conflict',
      'main',
      { 'kortix.yaml': BASE_MANIFEST.replace('Default agent', 'Conflicting description') },
      'conflict edit',
    );

    // Merge cr-1 into main
    await mergeBranches(fx.project, 'main', 'cr-1');
    // Also advance main with a conflicting edit to Default agent
    await fx.commitOn(
      'main',
      'main',
      {
        'kortix.yaml': `${BASE_MANIFEST.replace('Default agent', 'Main description')}  eng:\n    description: Eng\n    prompt_file: agents/eng.md\n`,
      },
      'main edit',
    );

    // Updating cr-2 merges main cleanly (including structural kortix.yaml merge)
    const updated = await updateBranchFromBase(fx.project, 'main', 'cr-2');
    expect(updated.updated).toBe(true);
    expect(updated.up_to_date).toBe(false);
    expect(updated.auto_merged_paths).toEqual(['kortix.yaml']);

    // Now cr-2 is fast-forwardable onto main!
    const preview = await previewMerge(fx.project, 'main', 'cr-2');
    expect(preview.can_merge).toBe(true);
    expect(preview.can_fast_forward).toBe(true);

    // Calling updateBranchFromBase again reports already up-to-date
    const second = await updateBranchFromBase(fx.project, 'main', 'cr-2');
    expect(second.updated).toBe(false);
    expect(second.up_to_date).toBe(true);

    // Genuine conflict on cr-conflict refuses without moving cr-conflict on upstream
    const beforeConflictTip = await rawGit(['rev-parse', 'refs/heads/cr-conflict'], fx.upstream);
    const conflictErr = await updateBranchFromBase(fx.project, 'main', 'cr-conflict').then(() => null, (e: unknown) => e);
    expect(conflictErr).toBeInstanceOf(MergeConflictError);
    expect((conflictErr as MergeConflictError).conflicts).toEqual(['kortix.yaml']);
    expect((conflictErr as MergeConflictError).conflictingKeys).toEqual(['agents.kortix.description']);
    expect(await rawGit(['rev-parse', 'refs/heads/cr-conflict'], fx.upstream)).toBe(beforeConflictTip);
  });
});
