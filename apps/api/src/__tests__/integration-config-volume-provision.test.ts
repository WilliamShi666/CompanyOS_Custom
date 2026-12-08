/**
 * Integration test (in-process app, real Postgres, Platinum faked at `fetch`,
 * the managed git backend stubbed at its registry): `POST
 * /v1/projects/provision` on a server with no managed git backend (Config
 * Volume Plan P7.4).
 *
 * - No backend, config volumes the default (`KORTIX_CONFIG_VOLUMES=on`): 201.
 *   The workspace has no repository (`repo_url` empty, no
 *   `project_git_connections` row) and one new config volume. Its head is the
 *   starter's config files as one version, saved by `Kortix` with the
 *   starter's message. The version's config release publishes, so a first
 *   session boots from it. Its config reads and saves through the config
 *   routes, also after the switch is unset (the create stored the choice). A
 *   retry with the same `idempotency_key` answers 409 `provision_in_flight`
 *   while the first create runs, and the first workspace after it.
 * - A Platinum without the P2.3 contract (production until Platinum PR #4027
 *   ships: no `base_id` echo, no removes count) creates the workspace too:
 *   the starter save names no base. A file save on it then answers 503
 *   `base_unsupported` and saves nothing.
 * - Platinum fails during the create: no project is left. An outage answers
 *   503 `config_volume_unavailable` and a retry creates the workspace; the
 *   volume count of the Platinum plan answers 403 `quota_exceeded` with its
 *   numbers; a save Platinum refuses answers 502 `config_volume_seed_failed`
 *   (on the wire 503 with `x-kortix-upstream-status: 502`, as every 502) and
 *   the volume's deletion is queued.
 * - A workspace id used again (Set up of a project-less workspace retried
 *   after its create rolled back, or after a hard delete) never gets the
 *   volume its earlier row queued for deletion: that volume is deleted and
 *   the new workspace's volume holds the starter version only, with no file
 *   of another template and no earlier config or history. When Platinum
 *   cannot delete it now, the create answers 503 with `Retry-After` and the
 *   deletion stays queued.
 * - No backend, config volumes not the default (the switch unset) or killed
 *   (`off`), a request that asks for git (`seed_starter: false`, a named
 *   `provider`), or an eval trial's workspace (it commits its task files with
 *   git): the same 503 as before, no project and no volume.
 * - A configured backend, config volumes on: the repository path as before (a
 *   repository with the seed pushed, a connection row) and no config volume.
 *
 * Platinum answers as production does: a version names no author and no
 * message (`dropAttribution`), so the version list reads them from the path
 * index the create writes.
 *
 * Synthetic names and `@example.test` only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StarterTemplateId } from '@kortix/starter';

// The managed git backend, configured or not per test. The configured one
// creates its repository as a local bare repository, so the seed push and its
// check run real git and never leave the machine.
const actualBackends = await import('../projects/git-backends');
let backendConfigured = false;
let nextRepo = '';
/** Set: `createRepo` waits for it, as a slow upstream would. */
let repoGate: Promise<void> | null = null;
const stubBackend = {
  id: 'github',
  isConfigured: async () => backendConfigured,
  createRepo: async (input: { slug: string; defaultBranch: string }) => {
    await repoGate;
    return {
    provider: 'github',
    upstreamUrl: nextRepo,
    externalRepoId: 'synthetic-repo-1',
    repoOwner: 'example-org',
    repoName: input.slug,
    installationId: null,
    credentialRef: null,
    defaultBranch: input.defaultBranch,
    initialToken: 'synthetic-push-token',
    };
  },
  deleteRepo: async () => {},
  buildUpstream: (ref: { upstreamUrl: string }) => ({ url: ref.upstreamUrl, headers: {} }),
};
mock.module('../projects/git-backends', () => ({
  ...actualBackends,
  getBackend: () => stubBackend,
  getDefaultManagedBackend: () => stubBackend,
  githubBackend: stubBackend,
}));
// The template prebuild after a repository seed asks the sandbox providers in
// the background; nothing here reads it.
const actualBuilder = await import('../snapshots/builder');
mock.module('../snapshots/builder', () => ({ ...actualBuilder, kickProjectTemplatePrebuilds: () => {} }));
// The background publish writes its archive here, not to an object store.
const { MemoryConfigArchiveStore } = await import('../config-releases/__tests__/fakes');
const archive = new MemoryConfigArchiveStore();
const actualStore = await import('../config-releases/store');
mock.module('../config-releases/store', () => ({ ...actualStore, getConfigArchiveStore: () => archive }));

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, configVolumes, platinumVolumeDeletions, projectGitConnections, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { insertIntoView } = await import('./helpers/compat-views');
const { seedAccount } = await import('./helpers/integration-fixtures');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { buildProjectSeedFiles, defaultAgentFromSeedFiles } = await import('../projects/seed-files');
const { DEFAULT_STARTER_TEMPLATE_ID } = await import('../projects/starter');
const { readReleaseHead } = await import('../config-releases/publish');
const { runProvision } = await import('../projects/provision-core');
const { deleteProjectRows, projectsView } = await import('../workspaces/rows');

const NOT_CONFIGURED = { error: 'Managed git provider "github" is not configured on this server' };
/** The starter files that are no config path: they stay out of the config volume. */
const NOT_CONFIG = ['.gitignore', 'README.md', 'memory/MEMORY.md'];
const STARTER_AUTHOR = { kind: 'system', id: 'starter', label: 'Kortix' };

const fake = fakePlatinum();
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES };
const root = mkdtempSync(join(tmpdir(), 'kortix-config-volume-provision-'));
const previousCacheDir = process.env.KORTIX_GIT_CACHE_DIR;
let seq = 0;

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-provision');
  fake.install();
  fake.opensByName = true;
  fake.dropAttribution = true;
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');
});
afterAll(() => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  fake.uninstall();
  if (previousCacheDir === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
  else process.env.KORTIX_GIT_CACHE_DIR = previousCacheDir;
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  backendConfigured = false;
  repoGate = null;
  config.KORTIX_CONFIG_VOLUMES = 'on';
});

/** A new account with one owner, and the owner's API key. */
async function owner(): Promise<{ accountId: string; userId: string; secret: string }> {
  const label = `cv-provision-${++seq}`;
  const accountId = await seedAccount(label);
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`${label}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, [{ userId, accountId, accountRole: 'owner' }]);
  const { secretKey } = await createAccountToken({ accountId, userId, name: label });
  return { accountId, userId, secret: secretKey };
}

async function call(secret: string, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text ? JSON.parse(text) : null) as any,
    retryAfter: res.headers.get('retry-after'),
    upstreamStatus: res.headers.get('x-kortix-upstream-status'),
  };
}

const provision = async (secret: string, body: Record<string, unknown>) => {
  const { status, body: answer } = await call(secret, 'POST', '/v1/projects/provision', body);
  return { status, body: answer };
};

const projectsOf = (accountId: string) =>
  db.select({ projectId: projects.projectId, repoUrl: projects.repoUrl }).from(projects).where(eq(projects.accountId, accountId));

const volumeOf = async (projectId: string) =>
  (await db.select().from(configVolumes).where(eq(configVolumes.projectId, projectId)).limit(1))[0] ?? null;

const connectionOf = async (projectId: string) =>
  (await db.select().from(projectGitConnections).where(eq(projectGitConnections.projectId, projectId)).limit(1))[0] ?? null;

const queuedDeletionOf = (volumeId: string) => db.select().from(platinumVolumeDeletions).where(eq(platinumVolumeDeletions.volumeName, volumeId));

/** The config files of a new workspace's starter (`template`): what its first version holds. */
async function starterConfig(name: string, projectId: string, template: StarterTemplateId) {
  const starter = await buildProjectSeedFiles({ projectName: name, repoFullName: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${projectId}`, template });
  return starter.files.filter((f) => !NOT_CONFIG.includes(f.path));
}

/** The paths of a fake volume's head, sorted, and how many versions it holds. */
function volumeState(volumeId: string) {
  const versions = fake.volumes.get(volumeId)!;
  return { paths: [...versions.get([...versions.keys()].at(-1)!)!.keys()].sort(), versions: versions.size };
}

/** `read` once it answers non-null: a background publish. Polls every 10 ms, at most 5 s. */
async function eventually<T>(read: () => Promise<T | null>): Promise<T | null> {
  for (let i = 0; i < 500; i++) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return null;
}

describe('no managed git backend, config volumes the default', () => {
  test('201: a workspace with no repository whose config volume head is the starter config, saved by Kortix', async () => {
    const o = await owner();
    const volumesBefore = fake.volumes.size;
    const created = await provision(o.secret, { name: 'Volume only', seed_starter: true });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Volume only', repo_url: '', push_token: null, git_username: null, repo_id: null, seeded: true });
    const projectId: string = created.body.project_id;
    expect((await projectsOf(o.accountId)).map((p) => p.projectId)).toEqual([projectId]);
    expect(await connectionOf(projectId)).toBeNull();

    // One new volume; its head holds every starter file that is a config path, byte for byte.
    expect(fake.volumes.size).toBe(volumesBefore + 1);
    const row = await volumeOf(projectId);
    expect(row?.headVersionId).toMatch(/^vc_/);
    // The volume keeps every version (plan task P2.2): storage's default keeps only the newest 50 and the last 7 days.
    expect(fake.retentions.get(row!.volumeId)).toEqual({ mode: 'never_expire' });
    const head = fake.volumes.get(row!.volumeId)!.get(row!.headVersionId!)!;
    const starter = await buildProjectSeedFiles({ projectName: 'Volume only', repoFullName: `volume-only-${projectId}`, template: DEFAULT_STARTER_TEMPLATE_ID });
    const expected = starter.files.filter((f) => !NOT_CONFIG.includes(f.path));
    expect(expected.length).toBeGreaterThan(3);
    expect([...head.keys()].sort()).toEqual(expected.map((f) => f.path).sort());
    const manifest = expected.find((f) => f.path === 'kortix.yaml')!;
    expect(Buffer.from(head.get('kortix.yaml') as Uint8Array).toString('utf8')).toBe(manifest.content);

    // The row records the seed, the stored flag choice and the starter's default agent (what sessions read).
    const [stored] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId));
    const metadata = stored!.metadata as Record<string, any>;
    expect(metadata.git).toEqual({ seed: expect.objectContaining({ seeded: true, expected: true, reason: 'seeded' }) });
    expect(metadata.experimental).toMatchObject({ config_volume: true });
    expect(metadata.default_agent).toBeTruthy();
    expect(metadata.default_agent).toBe(defaultAgentFromSeedFiles(starter.files, 'kortix.yaml'));

    // The version list names the author and the message (from the path index: Platinum stores neither).
    const versions = await call(o.secret, 'GET', `/v1/projects/${projectId}/config/versions`);
    expect(versions.status).toBe(200);
    expect(versions.body.head).toBe(row!.headVersionId);
    expect(versions.body.versions[0]).toMatchObject({
      id: row!.headVersionId,
      author: STARTER_AUTHOR,
      message: `Create the workspace from the ${DEFAULT_STARTER_TEMPLATE_ID} starter`,
    });

    // The version's config release publishes in the background: a first session boots from it.
    expect((await eventually(() => readReleaseHead(projectId, 'main')))?.sourceCommit).toBe(row!.headVersionId!);
  });

  test('a Platinum without the P2.3 contract (production today) creates the workspace: the starter save names no base', async () => {
    const o = await owner();
    fake.legacy.noBaseEcho = true;
    fake.legacy.noRemovesCount = true;
    let created: Awaited<ReturnType<typeof provision>>;
    try {
      created = await provision(o.secret, { name: 'Production Platinum', starter_template: 'minimal' });
    } finally {
      fake.legacy.noBaseEcho = false;
      fake.legacy.noRemovesCount = false;
    }
    expect(created.status).toBe(201);
    const row = await volumeOf(created.body.project_id);
    expect([...fake.volumes.get(row!.volumeId)!.get(row!.headVersionId!)!.keys()]).toContain('kortix.yaml');
    expect(fake.writes.filter((w) => w.op === 'plan').at(-1)).not.toHaveProperty('base_id');
  });

  test('the new workspace reads and saves its config through the config volume routes', async () => {
    const o = await owner();
    const created = await provision(o.secret, { name: 'Volume edit', starter_template: 'minimal' });
    expect(created.status).toBe(201);
    const projectId: string = created.body.project_id;
    const head = (await volumeOf(projectId))!.headVersionId!;

    const read = await call(o.secret, 'GET', `/v1/projects/${projectId}/files/content?path=agents/worker.md`);
    expect(read.status).toBe(200);
    expect(read.body.ref).toBe('main');

    const change = await call(o.secret, 'POST', `/v1/projects/${projectId}/config/changes`, {
      files: [{ path: 'agents/worker.md', content: `${read.body.content}Write short answers.\n` }],
      removes: [],
      base: head,
      message: 'Ask for short answers',
    });
    expect(change.status).toBe(200);
    expect(change.body).toMatchObject({ status: 'applied', version: { message: 'Ask for short answers' } });
    expect(change.body.version.id).not.toBe(head);
    expect((await volumeOf(projectId))!.headVersionId).toBe(change.body.version.id);
    const after = await call(o.secret, 'GET', `/v1/projects/${projectId}/files/content?path=agents/worker.md`);
    expect(after.body.content).toBe(`${read.body.content}Write short answers.\n`);

    // Unset, the switch no longer defaults new workspaces to config volumes; this one has no other config.
    config.KORTIX_CONFIG_VOLUMES = '';
    const unset = await call(o.secret, 'GET', `/v1/projects/${projectId}/files/content?path=agents/worker.md`);
    expect(unset.status).toBe(200);
    expect(unset.body.content).toBe(`${read.body.content}Write short answers.\n`);
  });

  test('a Platinum without the base_id echo: a file save (PUT /files/content) answers 503 base_unsupported and saves nothing', async () => {
    const o = await owner();
    const created = await provision(o.secret, { name: 'Legacy edit', starter_template: 'minimal' });
    expect(created.status).toBe(201);
    const projectId: string = created.body.project_id;
    const head = (await volumeOf(projectId))!.headVersionId!;
    const read = await call(o.secret, 'GET', `/v1/projects/${projectId}/files/content?path=agents/worker.md`);
    expect(read.status).toBe(200);
    const mark = fake.writes.length;
    fake.legacy.noBaseEcho = true;
    fake.legacy.noRemovesCount = true;
    let put: Awaited<ReturnType<typeof call>>;
    try {
      put = await call(o.secret, 'PUT', `/v1/projects/${projectId}/files/content`, {
        path: 'agents/worker.md',
        ref: 'main',
        content: `${read.body.content}Never saved.\n`,
        expected_revision: read.body.revision,
      });
    } finally {
      fake.legacy.noBaseEcho = false;
      fake.legacy.noRemovesCount = false;
    }
    expect(put).toEqual({
      status: 503,
      body: { error: 'The storage service cannot check the base version of a config save yet. Nothing changed.', code: 'base_unsupported' },
      retryAfter: null,
      upstreamStatus: null,
    });
    // The plan was cancelled: no version, the head as it was.
    expect(fake.writes.slice(mark).map((w) => w.op)).toEqual(['plan', 'cancel']);
    expect((await volumeOf(projectId))!.headVersionId).toBe(head);
  });

  test('a retry with the same idempotency_key answers the first workspace and makes no second volume', async () => {
    const o = await owner();
    const volumesBefore = fake.volumes.size;
    const first = await provision(o.secret, { name: 'Keyed', idempotency_key: 'synthetic-create-1' });
    expect(first.status).toBe(201);
    const again = await provision(o.secret, { name: 'Keyed', idempotency_key: 'synthetic-create-1' });
    expect(again.status).toBe(201);
    // The replay reads the caller's role from its grant: the create made the caller the workspace's manager.
    expect(again.body).toMatchObject({ project_id: first.body.project_id, repo_url: '', push_token: null, repo_id: null, seeded: true, project_role: 'manager' });
    expect(fake.volumes.size).toBe(volumesBefore + 1);
  });

  test('a retry while the first create still runs: 409 provision_in_flight; the first then answers 201', async () => {
    const o = await owner();
    // Hold every volume open: the first create waits after its INSERT.
    const gate = fake.gate(/^other \/$/);
    const first = provision(o.secret, { name: 'Slow', idempotency_key: 'synthetic-create-2' });
    try {
      expect(await eventually(async () => ((await projectsOf(o.accountId)).length === 1 ? true : null))).toBe(true);
      expect(await provision(o.secret, { name: 'Slow', idempotency_key: 'synthetic-create-2' })).toEqual({
        status: 409,
        body: { error: 'Another provision with this idempotency_key is in flight', code: 'provision_in_flight' },
      });
    } finally {
      gate.release();
    }
    const done = await first;
    expect(done.status).toBe(201);
    expect(done.body).toMatchObject({ repo_url: '', seeded: true });
  });

  test('Platinum down: 503 config_volume_unavailable with Retry-After and no project; the retry creates the workspace', async () => {
    const o = await owner();
    const volumesBefore = fake.volumes.size;
    // Every volume call fails: the open of the new volume first.
    fake.inject(/^other \/$/, 503, 'unavailable', 100);
    const down = await call(o.secret, 'POST', '/v1/projects/provision', { name: 'Outage' });
    fake.clearFaults();
    expect(down).toEqual({
      status: 503,
      body: { error: 'The config volume is temporarily unavailable. Try again.', code: 'config_volume_unavailable' },
      retryAfter: '10',
      upstreamStatus: null,
    });
    expect(await projectsOf(o.accountId)).toEqual([]);
    expect(fake.volumes.size).toBe(volumesBefore);

    const retry = await provision(o.secret, { name: 'Outage' });
    expect(retry.status).toBe(201);
    expect(await volumeOf(retry.body.project_id)).not.toBeNull();
  });

  test('the Platinum plan holds its most volumes: 403 quota_exceeded with the numbers, no project, no volume', async () => {
    const o = await owner();
    const volumesBefore = fake.volumes.size;
    const faked = globalThis.fetch;
    // Platinum's refusal of one volume more than the plan allows, on the open of
    // the new volume (`assertCountQuota`, apps/api/src/vol/service.ts in the Platinum repository).
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if ((init?.method ?? 'GET').toUpperCase() === 'PUT' && /^\/v1\/volumes\/kc-[^/]+$/.test(url.pathname)) {
        return Response.json(
          { error: 'organization has reached its 3 volume limit', code: 'quota_exceeded', limit: 'volumes', max: 3, used: 3, requested: 1 },
          { status: 403 },
        );
      }
      return faked(input, init);
    }) as typeof fetch;
    let refused: Awaited<ReturnType<typeof call>>;
    try {
      refused = await call(o.secret, 'POST', '/v1/projects/provision', { name: 'Over the limit' });
    } finally {
      globalThis.fetch = faked;
    }
    expect(refused).toEqual({
      status: 403,
      body: {
        error: 'This instance holds its most Platinum volumes (3 of 3). Delete a workspace or move the Platinum organization to a paid plan, then try again.',
        code: 'quota_exceeded',
        limit: 'volumes',
        max: 3,
        used: 3,
        requested: 1,
      },
      retryAfter: null,
      upstreamStatus: null,
    });
    expect(await projectsOf(o.accountId)).toEqual([]);
    expect(fake.volumes.size).toBe(volumesBefore);
  });

  test('a save Platinum refuses: 502 config_volume_seed_failed, no project, and the new volume is queued for deletion', async () => {
    const o = await owner();
    const before = new Set(fake.volumes.keys());
    fake.failCommit(400, 'bad_request');
    const refused = await call(o.secret, 'POST', '/v1/projects/provision', { name: 'Refused' });
    expect(refused).toMatchObject({
      status: 503,
      upstreamStatus: '502',
      body: { error: 'The config volume of the new workspace could not be created.', code: 'config_volume_seed_failed' },
    });
    expect(await projectsOf(o.accountId)).toEqual([]);
    const created = [...fake.volumes.keys()].filter((id) => !before.has(id));
    expect(created).toHaveLength(1);
    expect(await queuedDeletionOf(created[0]!)).toHaveLength(1);
  });

  test('a request that asks for git answers the same 503: seed_starter false, or a named provider', async () => {
    for (const body of [{ name: 'Client push', seed_starter: false }, { name: 'Named provider', provider: 'github' }]) {
      const o = await owner();
      const volumesBefore = fake.volumes.size;
      expect(await provision(o.secret, body)).toEqual({ status: 503, body: NOT_CONFIGURED });
      expect(await projectsOf(o.accountId)).toEqual([]);
      expect(fake.volumes.size).toBe(volumesBefore);
    }
  });

  test('an eval trial workspace answers the same 503: the trial commits its task files with git', async () => {
    // The eval runner has no route of its own into provisioning: it calls
    // runProvision as below (`projects/evals/trial-workspace.ts`).
    const o = await owner();
    const volumesBefore = fake.volumes.size;
    const result = await runProvision(
      {
        body: { name: 'Eval synthetic', starter_template: 'minimal', idempotency_key: 'eval-trial-synthetic' },
        scope: { userId: o.userId, accountId: o.accountId, accountRole: 'owner' },
        newWorkspace: true,
        projectId: crypto.randomUUID(),
        evalTrial: true,
      },
      () => {},
    );
    expect(result).toEqual({ status: 503, body: NOT_CONFIGURED });
    expect(await projectsOf(o.accountId)).toEqual([]);
    expect(fake.volumes.size).toBe(volumesBefore);
  });
});

describe('a workspace id used again: never the volume its earlier row queued for deletion', () => {
  /** As Set up of a project-less workspace calls it (`POST /v1/workspaces/:id/setup`): the workspace id is the project id. */
  const setUp = (o: { userId: string; accountId: string }, projectId: string, body: Record<string, unknown>) =>
    runProvision({ body, scope: { userId: o.userId, accountId: o.accountId, accountRole: 'owner' }, projectId }, () => {});
  const newVolumes = (before: Set<string>) => [...fake.volumes.keys()].filter((id) => !before.has(id));

  test('Set up retried after a refused save: a new volume whose head is the starter version; the queued one is deleted', async () => {
    const o = await owner();
    const projectId = crypto.randomUUID();
    const before = new Set(fake.volumes.keys());
    fake.failCommit(400, 'bad_request');
    expect((await setUp(o, projectId, { name: 'Set up retry', starter_template: 'minimal' })).status).toBe(502);
    const [queued] = newVolumes(before);
    expect(await queuedDeletionOf(queued!)).toHaveLength(1);

    expect((await setUp(o, projectId, { name: 'Set up retry', starter_template: 'minimal' })).status).toBe(201);
    const row = (await volumeOf(projectId))!;
    expect(row.volumeId).not.toBe(queued);
    expect(fake.volumes.has(queued!)).toBe(false);
    expect(await queuedDeletionOf(queued!)).toEqual([]);
    // The head after the retry: the starter version on the creation version, nothing else.
    expect(volumeState(row.volumeId)).toEqual({ paths: (await starterConfig('Set up retry', projectId, 'minimal')).map((f) => f.path).sort(), versions: 2 });
    const versions = await call(o.secret, 'GET', `/v1/projects/${projectId}/config/versions`);
    expect(versions.body.head).toBe(row.headVersionId);
    expect(versions.body.versions[0]).toMatchObject({ id: row.headVersionId, author: STARTER_AUTHOR, message: 'Create the workspace from the minimal starter' });
  });

  test('Set up retried with another starter template after the first save landed: no file of the first template', async () => {
    const o = await owner();
    const projectId = crypto.randomUUID();
    const first = await starterConfig('Two templates', projectId, DEFAULT_STARTER_TEMPLATE_ID);
    const second = await starterConfig('Two templates', projectId, 'minimal');
    const onlyFirst = first.map((f) => f.path).filter((p) => !second.some((f) => f.path === p));
    expect(onlyFirst.length).toBeGreaterThan(0);
    const before = new Set(fake.volumes.keys());
    // The first save lands; the create fails after it (its commit's answer is a refusal) and rolls back.
    fake.failCommit(400, 'bad_request', { land: true });
    expect((await setUp(o, projectId, { name: 'Two templates' })).status).toBe(502);
    const [queued] = newVolumes(before);
    expect(volumeState(queued!).paths).toEqual(expect.arrayContaining(onlyFirst));

    expect((await setUp(o, projectId, { name: 'Two templates', starter_template: 'minimal' })).status).toBe(201);
    const row = (await volumeOf(projectId))!;
    expect(row.volumeId).not.toBe(queued);
    expect(volumeState(row.volumeId)).toEqual({ paths: second.map((f) => f.path).sort(), versions: 2 });
  });

  test('a hard-deleted workspace set up again: none of its config and none of its history', async () => {
    const o = await owner();
    const projectId = crypto.randomUUID();
    expect((await setUp(o, projectId, { name: 'Set up again', starter_template: 'minimal' })).status).toBe(201);
    const old = (await volumeOf(projectId))!;
    const read = await call(o.secret, 'GET', `/v1/projects/${projectId}/files/content?path=agents/worker.md`);
    const change = await call(o.secret, 'POST', `/v1/projects/${projectId}/config/changes`, {
      files: [{ path: 'agents/worker.md', content: `${read.body.content}A change of the old workspace.\n` }],
      removes: [],
      base: old.headVersionId,
      message: 'Old change',
    });
    expect(change.status).toBe(200);
    // The hard delete: the project row goes, its config volume row with it, and the trigger queues the volume.
    await deleteProjectRows(eq(projectsView.projectId, projectId));
    expect(await queuedDeletionOf(old.volumeId)).toHaveLength(1);

    expect((await setUp(o, projectId, { name: 'Set up again', starter_template: 'minimal' })).status).toBe(201);
    const row = (await volumeOf(projectId))!;
    expect(row.volumeId).not.toBe(old.volumeId);
    expect(fake.volumes.has(old.volumeId)).toBe(false);
    expect(volumeState(row.volumeId).versions).toBe(2);
    const again = await call(o.secret, 'GET', `/v1/projects/${projectId}/files/content?path=agents/worker.md`);
    expect(again.body.content).toBe(read.body.content);
    const versions = await call(o.secret, 'GET', `/v1/projects/${projectId}/config/versions`);
    expect(versions.body.versions.map((v: { message: string }) => v.message)).not.toContain('Old change');
  });

  test('a queued volume Platinum cannot delete now: 503 with Retry-After, no project, the deletion stays queued; the next retry creates the workspace', async () => {
    const o = await owner();
    const projectId = crypto.randomUUID();
    const before = new Set(fake.volumes.keys());
    fake.failCommit(400, 'bad_request');
    expect((await setUp(o, projectId, { name: 'Busy volume', starter_template: 'minimal' })).status).toBe(502);
    const [queued] = newVolumes(before);
    // The delete of that volume (by its id; the open names `kc-<id>`) answers that it is in use.
    fake.inject(/^other \/$/, 409, 'volume_busy', 1, { volume: queued! });
    const busy = await setUp(o, projectId, { name: 'Busy volume', starter_template: 'minimal' });
    expect(busy).toEqual({
      status: 503,
      body: { error: 'The config volume is temporarily unavailable. Try again.', code: 'config_volume_unavailable' },
      headers: { 'Retry-After': '10' },
    });
    expect(await projectsOf(o.accountId)).toEqual([]);
    expect(fake.volumes.has(queued!)).toBe(true);
    expect(await queuedDeletionOf(queued!)).toHaveLength(1);

    expect((await setUp(o, projectId, { name: 'Busy volume', starter_template: 'minimal' })).status).toBe(201);
    expect((await volumeOf(projectId))!.volumeId).not.toBe(queued);
    expect(fake.volumes.has(queued!)).toBe(false);
  });
});

describe('no managed git backend, config volumes not the default', () => {
  for (const [label, value] of [['the switch unset', ''], ['the kill switch', 'off']] as const) {
    test(`${label}: the same 503, no project, no volume`, async () => {
      config.KORTIX_CONFIG_VOLUMES = value;
      const o = await owner();
      const volumesBefore = fake.volumes.size;
      expect(await provision(o.secret, { name: 'No volumes' })).toEqual({ status: 503, body: NOT_CONFIGURED });
      expect(await projectsOf(o.accountId)).toEqual([]);
      expect(fake.volumes.size).toBe(volumesBefore);
    });
  }
});

describe('a configured managed git backend', () => {
  test('config volumes on: the repository path as before, and no config volume', async () => {
    backendConfigured = true;
    const bare = join(root, `repo-${++seq}.git`);
    execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', bare]);
    // A URL, as a backend answers: the seed push reads its host.
    nextRepo = `file://${bare}`;
    const o = await owner();
    const volumesBefore = fake.volumes.size;
    const created = await provision(o.secret, { name: 'Repo backed', starter_template: 'minimal' });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ repo_url: nextRepo, push_token: 'synthetic-push-token', repo_id: 'synthetic-repo-1', seeded: true });
    const projectId: string = created.body.project_id;
    expect(await connectionOf(projectId)).toMatchObject({ upstreamUrl: nextRepo, managed: true, provider: 'github' });
    expect(execFileSync('git', ['ls-remote', '--heads', nextRepo]).toString()).toContain('refs/heads/main');
    expect(await volumeOf(projectId)).toBeNull();
    expect(fake.volumes.size).toBe(volumesBefore);
  });

  test('the stream names the reserved workspace before the repository exists; the create ends after the client left (KRTX-5522)', async () => {
    backendConfigured = true;
    const bare = join(root, `repo-${++seq}.git`);
    execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', bare]);
    nextRepo = `file://${bare}`;
    const o = await owner();
    let releaseRepo = () => {};
    repoGate = new Promise((resolve) => (releaseRepo = resolve));
    const body = { name: 'Delayed repo', starter_template: 'minimal', idempotency_key: 'delayed-repo-1' };
    const stream = await app.request('/v1/projects/provision-stream', {
      method: 'POST',
      headers: { Authorization: `Bearer ${o.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const frames: Array<{ type: string; phase?: string; account_id?: string; project_id?: string }> = [];
    let buffered = '';
    // The `creating_repository` phase is sent before `createRepo`, which waits on the gate.
    while (!frames.some((f) => f.phase === 'creating_repository' || f.type === 'done' || f.type === 'error')) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += new TextDecoder().decode(value);
      const parts = buffered.split('\n\n');
      buffered = parts.pop() ?? '';
      frames.push(...parts.map((frame) => JSON.parse(frame.replace(/^data: /, ''))));
    }

    // The repository is still being created: the account and the project id are known, the row is not.
    const accepted = frames.find((f) => f.phase === 'creating_repository');
    expect(accepted).toEqual({ type: 'phase', phase: 'creating_repository', account_id: o.accountId, project_id: expect.any(String) });
    expect(frames[0]).toEqual({ type: 'phase', phase: 'validating' });
    expect(frames.some((f) => f.type === 'done')).toBe(false);
    expect(await projectsOf(o.accountId)).toEqual([]);

    // The browser leaves for the Checkout; the create runs to its end.
    await reader.cancel();
    releaseRepo();
    const seeded = await eventually(async () => {
      const [row] = await db.select().from(projectsView).where(eq(projectsView.accountId, o.accountId));
      return (row?.metadata as { git?: { seed?: { seeded?: boolean } } } | undefined)?.git?.seed?.seeded ? row : null;
    });
    expect(seeded?.projectId).toBe(accepted?.project_id);
    expect(execFileSync('git', ['ls-remote', '--heads', nextRepo]).toString()).toContain('refs/heads/main');

    // A retry or reload of the same create answers that workspace and makes no second one.
    const replayed = await provision(o.secret, body);
    expect(replayed.status).toBe(201);
    expect(replayed.body.project_id).toBe(accepted?.project_id);
    expect(await projectsOf(o.accountId)).toHaveLength(1);
  });
});
