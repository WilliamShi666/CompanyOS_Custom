// Contract tests for `PUT /v1/drives/:driveId/access`, `GET /v1/drives/:driveId/principals`,
// and `GET /v1/drives/:driveId/agents/:agentName/mounts`:
//   - `PUT .../access` enforces `principalType: 'agent'` + concrete `principalId` (rejects `project` with 400).
//   - `PUT .../access` grants folders per agent and `GET .../agents/:agentName/mounts` isolates mounts per agent.
//   - `GET .../principals` returns only shareable agents (declared ∪ service accounts), never stale session-only agents
//     that `PUT .../access` would reject with 404.
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { accountGroups, accountMembers, projectSessions, serviceAccounts } from '@kortix/db';
import type { MiddlewareHandler } from 'hono';
import type { FolderGrant, FolderLevel } from './folders';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const DRIVE_ID = '33333333-3333-4333-8333-333333333333';
const OWNER_ID = '44444444-4444-4444-8444-444444444444';

const DRIVE_ROW = {
  driveId: DRIVE_ID,
  accountId: ACCOUNT_ID,
  projectId: PROJECT_ID,
  kind: 'project',
  name: 'Files',
  ownerUserId: null,
  agentName: null,
  platinumVolumeId: 'vol-synthetic',
  platinumVolumeName: 'kd-synthetic',
  platinumVolumeRegion: 'eu-central-1',
  isDefault: true,
  conflictScanHead: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

let declaredAgents = ['eng-builder', 'cs-triage'];
let serviceAccountRows: Array<{ agentName: string; serviceAccountId: string }> = [
  { agentName: 'eng-builder', serviceAccountId: 'sa-eng-builder' },
];
let sessionAgentRows: Array<{ name: string }> = [{ name: 'stale-session-only-agent' }];
let grants: FolderGrant[] = [];
let grantSeq = 1;

function chain(result: unknown[]): unknown {
  return new Proxy(() => {}, {
    get: (_target, prop) => {
      if (prop === 'then') return (resolve: (value: unknown[]) => void) => resolve(result);
      return () => chain(result);
    },
  });
}

const realDb = await import('../shared/db');
mock.module('../shared/db', () => ({
  ...realDb,
  db: {
    select: () => ({
      from: (table: unknown) => {
        if (table === accountMembers) return chain([{ userId: OWNER_ID }]);
        if (table === accountGroups) return chain([]);
        if (table === projectSessions) return chain(sessionAgentRows);
        if (table === serviceAccounts) {
          return chain(serviceAccountRows.map((row) => ({ name: row.agentName, id: row.serviceAccountId })));
        }
        return chain([]);
      },
    }),
    selectDistinct: () => ({
      from: (table: unknown) => {
        if (table === projectSessions) return chain(sessionAgentRows);
        return chain([]);
      },
    }),
  },
}));

const passAuth: MiddlewareHandler = async (c, next) => {
  c.set('userId', OWNER_ID);
  c.set('accountId', ACCOUNT_ID);
  c.set('authType', 'jwt');
  await next();
};

const [realAuth, realRejectSandbox, realMiddlewareActor, realIamActor, realDirectory, realSurface, realAgentDrives, realProjectFolder, realSlackSelection, realServiceAccounts, realVolumes, realService] = await Promise.all([
  import('../middleware/auth'),
  import('../middleware/reject-sandbox-tokens'),
  import('../middleware/actor'),
  import('../iam/actor'),
  import('../iam/directory-visibility'),
  import('../projects/surface'),
  import('./agent-drives'),
  import('./project-folder'),
  import('../channels/slack/selection'),
  import('../repositories/service-accounts'),
  import('./volumes'),
  import('./service'),
]);

mock.module('../middleware/auth', () => ({ ...realAuth, combinedAuth: passAuth }));
mock.module('../middleware/reject-sandbox-tokens', () => ({ ...realRejectSandbox, rejectSandboxTokens: (async (_c, next) => next()) as MiddlewareHandler }));
mock.module('../middleware/actor', () => ({
  ...realMiddlewareActor,
  actorFor: async () => ({ userId: OWNER_ID, accountId: ACCOUNT_ID, credential: { kind: 'jwt' } }),
}));
mock.module('../iam/actor', () => ({
  ...realIamActor,
  actorOf: async () => ({ userId: OWNER_ID, accountId: ACCOUNT_ID, credential: { kind: 'jwt' } }),
}));
mock.module('../iam/directory-visibility', () => ({
  ...realDirectory,
  visibleDirectory: async () => ({ userIds: null, groupIds: null }),
}));
mock.module('../projects/surface', () => ({
  ...realSurface,
  loadProjectForUser: async () => ({ project_id: PROJECT_ID, account_id: ACCOUNT_ID }),
  projectCapabilityAllowed: async () => true,
  resolveUserIdentities: async () => new Map(),
}));
mock.module('./agent-drives', () => ({
  ...realAgentDrives,
  usableDriveAgents: async () => declaredAgents,
}));
mock.module('./project-folder', () => ({
  ...realProjectFolder,
  projectFolderOwnsPath: async () => false,
}));
mock.module('../channels/slack/selection', () => ({
  ...realSlackSelection,
  listProjectAgents: async () => declaredAgents.map((name) => ({ name, description: null, mode: 'primary' })),
}));
mock.module('../repositories/service-accounts', () => ({
  ...realServiceAccounts,
  ensureAgentServiceAccount: async ({ agentName }: { agentName: string }) => {
    const existing = serviceAccountRows.find((r) => r.agentName === agentName);
    if (existing) return existing.serviceAccountId;
    const id = `sa-${agentName}`;
    serviceAccountRows.push({ agentName, serviceAccountId: id });
    return id;
  },
}));
mock.module('./volumes', () => ({
  ...realVolumes,
  sandboxMountLimit: async () => 8,
}));

const realQueries = await import('./queries');
mock.module('./queries', () => ({
  ...realQueries,
  projectAgentServiceAccount: async (_projectId: string, agentName: string) =>
    serviceAccountRows.find((r) => r.agentName === agentName)?.serviceAccountId ?? null,
}));

mock.module('./service', () => ({
  ...realService,
  getDrive: async (id: string) => (id === DRIVE_ID ? DRIVE_ROW : null),
  ensureProjectDrive: async () => DRIVE_ROW,
  listFolderGrants: async () => grants,
  setFolderGrant: async ({
    path,
    principal,
    level,
  }: {
    path: string;
    principal: { type: 'agent' | 'user' | 'group'; id: string };
    level: FolderLevel;
  }) => {
    const existing = grants.find((g) => g.path === path && g.principalType === principal.type && g.principalId === principal.id);
    if (existing) {
      existing.level = level;
      return existing.grantId!;
    }
    const grantId = `grant-${grantSeq++}`;
    grants.push({ grantId, path, level, principalType: principal.type, principalId: principal.id, source: 'manual' });
    return grantId;
  },
  removeFolderGrant: async (_drive: unknown, grantId: string) => {
    grants = grants.filter((g) => g.grantId !== grantId);
  },
  enforceProjectMounts: async () => 0,
  sharedDrivesOn: async () => true,
  projectPrivateChannelFolders: async () => new Set<string>(),
  driveSubjectFor: async () => ({
    userId: OWNER_ID,
    grants,
    personalFolder: '/Users/admin',
    subject: { userId: OWNER_ID, admin: true, projectFolderMade: false },
  }),
  userEmails: async () => new Map([[OWNER_ID, 'owner@example.test']]),
}));

const { drivesApp } = await import('./routes');

beforeEach(() => {
  declaredAgents = ['eng-builder', 'cs-triage'];
  serviceAccountRows = [{ agentName: 'eng-builder', serviceAccountId: 'sa-eng-builder' }];
  sessionAgentRows = [{ name: 'stale-session-only-agent' }];
  grants = [];
  grantSeq = 1;
});

describe('drives access & principals HTTP contract (Bug #1)', () => {
  test('PUT /access rejects deprecated principalType=project (400) and accepts concrete agent grants (200) with per-agent mount isolation', async () => {
    // Deprecated workspace-wide payload must fail validation with 400.
    const invalid = await drivesApp.request(`/${DRIVE_ID}/access`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/01-Company-Handbook', principalType: 'project', level: 'read' }),
    });
    expect(invalid.status).toBe(400);

    // Mount /01-Company-Handbook to eng-builder (200) and /03-CS-Playbooks to cs-triage (200).
    const engRes = await drivesApp.request(`/${DRIVE_ID}/access`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/01-Company-Handbook', principalType: 'agent', principalId: 'eng-builder', level: 'read' }),
    });
    expect(engRes.status).toBe(200);

    const csRes = await drivesApp.request(`/${DRIVE_ID}/access`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/03-CS-Playbooks', principalType: 'agent', principalId: 'cs-triage', level: 'write' }),
    });
    expect(csRes.status).toBe(200);

    // Per-agent isolation: each agent's mount plan lists only its own granted folder.
    const csMounts = (await (await drivesApp.request(`/${DRIVE_ID}/agents/cs-triage/mounts`)).json()) as {
      mounts: Array<{ path: string; mountPath: string; readOnly: boolean; via: string }>;
    };
    const engMounts = (await (await drivesApp.request(`/${DRIVE_ID}/agents/eng-builder/mounts`)).json()) as {
      mounts: Array<{ path: string; mountPath: string; readOnly: boolean; via: string }>;
    };
    expect(csMounts.mounts.map((m) => [m.path, m.readOnly])).toEqual([['/03-CS-Playbooks', false]]);
    expect(engMounts.mounts.map((m) => [m.path, m.readOnly])).toEqual([['/01-Company-Handbook', true]]);
  });

  test('GET /principals lists only agents accepted by PUT /access (declared or service-account backed), never stale session-only agents', async () => {
    const res = await drivesApp.request(`/${DRIVE_ID}/principals`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { agents: Array<{ id: string; label: string }> };
    expect(body.agents.map((a) => a.id)).toEqual(['cs-triage', 'eng-builder']);

    // Every agent returned by /principals must be accepted (200) by PUT /access.
    for (const agent of body.agents) {
      const share = await drivesApp.request(`/${DRIVE_ID}/access`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: '/01-Company-Handbook', principalType: 'agent', principalId: agent.id, level: 'read' }),
      });
      expect(share.status).toBe(200);
    }
  });
});
