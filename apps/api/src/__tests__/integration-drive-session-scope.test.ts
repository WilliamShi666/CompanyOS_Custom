/**
 * Integration test (real local DB, real routes): a session token on
 * /v1/drives (`kortix drive`) outside its person's own private session
 * reaches exactly the folders the session mounts, at the mount's level.
 *
 *   - A scheduled run of an agent reads the folders added to the agent,
 *     writes the ones added with write, and is refused anywhere else with a
 *     message that names the agent and the fix.
 *   - It never reaches its person's folders or an admin's reach, cannot
 *     change sharing, and cannot delete a shared folder.
 *   - The person's own private session keeps the person's access.
 *
 * Storage is faked at the volumes module (the only module that talks to it);
 * routes, authorization, grants and the DB are real.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountMembers, accounts, projectSessions, projects, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import * as realVolumes from '../drives/volumes';
import { config } from '../config';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

const writes: string[] = [];

mock.module('../drives/volumes', () => ({
  ...realVolumes,
  driveStorageAvailable: () => true,
  openDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: null }),
  getDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: 'c0' }),
  sandboxMountLimit: async () => 8,
  writeVolumeFile: async (_v: string, path: string, body: Uint8Array) => {
    writes.push(path);
    return { path, size: body.byteLength };
  },
  readVolumeFile: async (_v: string, path: string) => new Response(`content of ${path}`, { status: 200 }),
  listVolumeFilesPage: async () => ({ entries: [], next_cursor: null }),
  statVolumeFile: async (_v: string, path: string) => ({ path, type: 'dir', size: 0, mtime: 1 }),
  removeVolumeFile: async (_v: string, path: string) => {
    writes.push(`rm ${path}`);
  },
}));

(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureProjectDrive, openVolumeFor, setFolderGrant } = await import('../drives/service');
const { clearAuthorizeCaches } = await import('../iam/authorize');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const ANALYST = crypto.randomUUID();
const SCHEDULED = crypto.randomUUID();
const PRIVATE = crypto.randomUUID();

const FEEDBACK = '/Company/Customer feedback';
const REPORTS = '/Company/Reports/Customer feedback';
const OTHER = '/Company/Finance';

let driveId = '';
const tokens: Record<string, string> = {};

async function session(sessionId: string, facts: { origin: 'schedule' | 'user'; visibility: 'private' | 'project' }) {
  await db.insert(projectSessions).values({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: sessionId,
    createdBy: OWNER,
    visibility: facts.visibility,
    origin: facts.origin,
    agentName: 'feedback-analyst',
  });
  // A session token is active only while its session has a live sandbox.
  await db.insert(sessionSandboxes).values({
    sandboxId: sessionId,
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    provider: 'platinum',
    externalId: `box-${sessionId.slice(0, 8)}`,
    status: 'active',
    config: {},
    metadata: {},
  });
  tokens[sessionId] = (
    await createAccountToken({ accountId: ACCOUNT, userId: OWNER, projectId: PROJECT, sessionId, name: `drive-scope-${sessionId.slice(0, 8)}` })
  ).secretKey;
}

const as = (sessionId: string, path: string, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${tokens[sessionId]}` } });
const content = (path: string) => `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`;
const put = (sessionId: string, path: string) => as(sessionId, content(path), { method: 'PUT', body: 'x' });
const body = async (res: Response) => (await res.json()) as { code?: string; message?: string };

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'drive-scope' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'drive-scope',
    repoUrl: 'https://example.test/drive-scope.git',
    metadata: { experimental: { volumes: true, shared_drives: true } },
  });
  await insertIntoView(db, accountMembers, { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' });
  await db.insert(serviceAccounts).values({
    serviceAccountId: ANALYST,
    accountId: ACCOUNT,
    projectId: PROJECT,
    agentName: 'feedback-analyst',
    name: 'feedback-analyst',
    secretHash: `drive-scope-${ANALYST}`,
    publicPrefix: 'kortix_sa_scope',
  });
  clearAuthorizeCaches();
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  driveId = drive.driveId;
  await openVolumeFor(drive);
  await setFolderGrant({ drive, path: FEEDBACK, principal: { type: 'agent', id: ANALYST }, level: 'read', grantedBy: OWNER });
  await setFolderGrant({ drive, path: REPORTS, principal: { type: 'agent', id: ANALYST }, level: 'write', grantedBy: OWNER });
  await session(SCHEDULED, { origin: 'schedule', visibility: 'private' });
  await session(PRIVATE, { origin: 'user', visibility: 'private' });
});

afterAll(async () => {
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

describe('a scheduled run reaches the folders added to its agent', () => {
  test('lists them as its Drives, with no folder of its person', async () => {
    const res = await as(SCHEDULED, `/v1/drives?projectId=${PROJECT}`);
    expect(res.status).toBe(200);
    const [drive] = ((await res.json()) as { drives: Array<{ personalFolder: string | null; sharedWithMe: Array<{ path: string; access: string }> }> }).drives;
    expect(drive!.personalFolder).toBeNull();
    expect(drive!.sharedWithMe).toEqual([
      { path: FEEDBACK, access: 'read' },
      { path: REPORTS, access: 'write' },
    ]);
  });

  test('reads a read folder and writes a write folder', async () => {
    const read = await as(SCHEDULED, content(`${FEEDBACK}/week-47.md`));
    expect(read.status).toBe(200);
    expect(await read.text()).toBe(`content of ${FEEDBACK}/week-47.md`);
    writes.length = 0;
    const written = await put(SCHEDULED, `${REPORTS}/week-47.md`);
    expect(written.status).toBe(200);
    expect(writes).toEqual([`${REPORTS}/week-47.md`]);
  });

  test('a write to a read folder answers 403 and names the fix', async () => {
    writes.length = 0;
    const res = await put(SCHEDULED, `${FEEDBACK}/notes.md`);
    expect(res.status).toBe(403);
    const b = await body(res);
    expect(b.code).toBe('folder_read_only_for_agent');
    expect(b.message).toContain('kortix drive share <folder> --agent feedback-analyst --write');
    expect(writes).toEqual([]);
  });

  test('a folder not added to the agent answers 404, the same for one that does not exist', async () => {
    for (const path of [`${OTHER}/q3.md`, '/Nowhere/at/all.md', '/Users/anyone/notes.md']) {
      const res = await as(SCHEDULED, content(path));
      expect(res.status).toBe(404);
      const b = await body(res);
      expect(b.code).toBe('folder_not_granted_to_agent');
      expect(b.message).toContain('agent "feedback-analyst"');
    }
  });

  test('cannot change sharing or delete a shared folder', async () => {
    const share = await as(SCHEDULED, `/v1/drives/${driveId}/access`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: FEEDBACK, principalType: 'agent', principalId: 'feedback-analyst', level: 'write' }),
    });
    expect(share.status).toBe(403);
    expect((await body(share)).code).toBe('session_cannot_share');
    writes.length = 0;
    const rm = await as(SCHEDULED, `/v1/drives/${driveId}/files?path=${encodeURIComponent(REPORTS)}&recursive=true`, { method: 'DELETE' });
    expect(rm.status).toBe(403);
    expect(writes).toEqual([]);
  });

  test('the access listing shows the stored grants only', async () => {
    const res = await as(SCHEDULED, `/v1/drives/${driveId}/access?path=${encodeURIComponent(REPORTS)}`);
    expect(res.status).toBe(200);
    const grants = ((await res.json()) as { grants: Array<{ principalId: string; grantId: string }> }).grants;
    expect(grants.map((g) => g.principalId)).toEqual([ANALYST]);
    expect(grants.every((g) => typeof g.grantId === 'string')).toBe(true);
  });
});

describe("the person's own private session keeps the person's access", () => {
  test('a project owner reads and writes a folder not added to the agent', async () => {
    const read = await as(PRIVATE, content(`${OTHER}/q3.md`));
    expect(read.status).toBe(200);
    const written = await put(PRIVATE, `${OTHER}/q3.md`);
    expect(written.status).toBe(200);
  });
});
