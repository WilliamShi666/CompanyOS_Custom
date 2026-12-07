/**
 * Session drive-sync route authorization & path-scope tests (Defect 8).
 *
 * Verifies the distinct HTTP outcomes when a synced sandbox calls
 * `/v1/workspaces/:workspaceId/sessions/:sessionId/drive-sync/:driveId/...`:
 * - 400 Invalid drive id (non-UUID driveId)
 * - 404 Drive not found (missing drive, wrong account, or unmounted drive)
 * - 403 path_outside_mount (mounted drive, path outside the mount's subdir)
 * - 200 / 404 path_not_found inside the mount's subdir
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import * as realDriveService from '../../drives/service';
import * as realSyncStore from '../../drives/sync-store';
import * as realVolumes from '../../drives/volumes';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const SESSION_ID = '44444444-4444-4444-8444-444444444444';
const MOUNTED_DRIVE_ID = '55555555-5555-4555-8555-555555555555';
const UNMOUNTED_DRIVE_ID = '66666666-6666-4666-8666-666666666666';
const MISSING_DRIVE_ID = '77777777-7777-4777-8777-777777777777';
const FOREIGN_DRIVE_ID = '88888888-8888-4888-8888-888888888888';

const SUBDIR = '/Users/cn-e2b-test';

let mounts: realDriveService.RecordedDriveMount[] = [];
let statMissing = false;

const driveRow = (driveId: string, accountId = ACCOUNT_ID): realDriveService.DriveRow => ({
  driveId,
  accountId,
  kind: 'project',
  name: 'Test Drive',
  ownerUserId: null,
  projectId: PROJECT_ID,
  agentName: null,
  isDefault: false,
  platinumVolumeId: 'vol-1',
  platinumVolumeName: 'vol-name-1',
  platinumVolumeRegion: null,
  platinumVolumeMove: null,
  conflictScanHead: null,
  indexHead: null,
  indexCheckedAt: null,
  storageBackend: null,
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
});

mock.module('../../drives/sync-store', () => ({
  ...realSyncStore,
  liveSessionSandbox: async () => ({
    sandboxId: SESSION_ID,
    sessionId: SESSION_ID,
    accountId: ACCOUNT_ID,
    projectId: PROJECT_ID,
    provider: 'cn-e2b',
    externalId: 'sbx-cn-e2b-test',
    status: 'active',
    metadata: { driveSync: true, driveMounts: mounts },
  }),
}));

mock.module('../../drives/service', () => ({
  ...realDriveService,
  authorizedSyncMounts: async () => mounts,
  getDrive: async (id: string) => {
    if (id === MOUNTED_DRIVE_ID || id === UNMOUNTED_DRIVE_ID) return driveRow(id, ACCOUNT_ID);
    if (id === FOREIGN_DRIVE_ID) return driveRow(id, OTHER_ACCOUNT_ID);
    return null;
  },
  readDriveVolume: async <T>(
    _drive: realDriveService.DriveRow,
    fn: (volume: string) => Promise<T>,
  ): Promise<T> => fn('vol-name-1'),
}));

mock.module('../../drives/volumes', () => ({
  ...realVolumes,
  listVolumeFilesPage: async (_volume: string, path: string) => ({
    entries: [{ path: `${path}/hello.txt`, type: 'file' as const, size: 5, mtime: 1000 }],
    next_cursor: null,
  }),
  statVolumeFile: async (_volume: string, path: string) => {
    if (statMissing) {
      throw new realVolumes.DriveStorageError(404, 'File or folder not found', 'path_not_found');
    }
    return { path, type: 'file' as const, size: 5, mtime: 1000, version: '5:1000' };
  },
}));

const { projectsApp } = await import('../lib/app');
(await import('./session-drive-sync')).registerSessionDriveSyncRoutes();

function request(driveId: string, pathAndQuery: string, init: RequestInit = {}) {
  const app = new Hono<{
    Variables: {
      accountId: string;
      sessionId: string;
      sandboxId: string;
      authType: string;
    };
  }>();
  app.use('*', async (c, next) => {
    c.set('accountId', ACCOUNT_ID);
    c.set('sessionId', SESSION_ID);
    c.set('sandboxId', SESSION_ID);
    c.set('authType', 'pat');
    await next();
  });
  app.route('/v1/workspaces', projectsApp);
  return app.request(
    `/v1/workspaces/${PROJECT_ID}/sessions/${SESSION_ID}/drive-sync/${driveId}${pathAndQuery}`,
    init,
  );
}

beforeEach(() => {
  statMissing = false;
  mounts = [
    {
      driveId: MOUNTED_DRIVE_ID,
      kind: 'project',
      mountPath: '/drives/me',
      readOnly: false,
      subdir: SUBDIR,
    },
  ];
});

describe('session-drive-sync driveFor error separation (Defect 8)', () => {
  test('returns 400 Invalid drive id for non-UUID driveId', async () => {
    const res = await request('not-a-uuid', '/files?path=%2F');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid drive id' });
  });

  test('returns 404 Drive not found when drive is missing, belongs to another account, or is not mounted', async () => {
    for (const driveId of [MISSING_DRIVE_ID, FOREIGN_DRIVE_ID, UNMOUNTED_DRIVE_ID]) {
      const res = await request(driveId, `/files?path=${encodeURIComponent(SUBDIR)}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Drive not found' });
    }
  });

  test('returns 403 path_outside_mount when requesting parent /Users or root / outside mounted subdir', async () => {
    for (const outside of ['/Users', '/', '/Users/cn-e2b-test-sibling']) {
      const res = await request(MOUNTED_DRIVE_ID, `/files?path=${encodeURIComponent(outside)}`);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: "Path is outside this session's mount",
        code: 'path_outside_mount',
      });
    }
  });

  test('returns 200 for files inside mount and 404 path_not_found for missing file inside mount', async () => {
    const listed = await request(MOUNTED_DRIVE_ID, `/files?path=${encodeURIComponent(SUBDIR)}`);
    expect(listed.status).toBe(200);
    expect((await listed.json()) as { entries: unknown[] }).toMatchObject({
      entries: [{ path: `${SUBDIR}/hello.txt`, type: 'file', size: 5, mtime: 1000 }],
    });

    statMissing = true;
    const missingFile = await request(
      MOUNTED_DRIVE_ID,
      `/files/stat?path=${encodeURIComponent(`${SUBDIR}/missing.txt`)}`,
    );
    expect(missingFile.status).toBe(404);
    expect(await missingFile.json()).toMatchObject({
      error: 'File or folder not found',
      code: 'path_not_found',
    });
  });

  test('returns 403 read-only error on write inside a read-only mount, and path_outside_mount outside it', async () => {
    mounts[0] = { ...mounts[0]!, readOnly: true };

    const roWrite = await request(
      MOUNTED_DRIVE_ID,
      `/files/content?path=${encodeURIComponent(`${SUBDIR}/note.md`)}`,
      { method: 'PUT', body: 'hi' },
    );
    expect(roWrite.status).toBe(403);
    expect(await roWrite.json()).toEqual({ error: 'This drive is read-only in this session' });

    const outsideWrite = await request(
      MOUNTED_DRIVE_ID,
      `/files/content?path=${encodeURIComponent('/Users/note.md')}`,
      { method: 'PUT', body: 'hi' },
    );
    expect(outsideWrite.status).toBe(403);
    expect(await outsideWrite.json()).toEqual({
      error: "Path is outside this session's mount",
      code: 'path_outside_mount',
    });
  });
});
