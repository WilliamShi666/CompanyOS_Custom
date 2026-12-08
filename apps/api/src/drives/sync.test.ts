import { afterEach, describe, expect, test } from 'bun:test';
import { config } from '../config';
import type { RecordedDriveMount } from './service';
import { driveSyncEnabled, isDriveSyncBox, syncMountAllows } from './sync';

const DRIVE = 'd1';
const company: RecordedDriveMount = { driveId: DRIVE, kind: 'project', mountPath: '/drives/company', readOnly: true, subdir: '/Company' };
const specs: RecordedDriveMount = { driveId: DRIVE, kind: 'project', mountPath: '/drives/specs', readOnly: false, subdir: '/Company/Specs' };

describe('drive sync authorization', () => {
  test('a read-only folder with a writable folder inside it: read in both, write only in the inner one', () => {
    const mounts = [company, specs];
    expect(syncMountAllows(mounts, DRIVE, '/Company/notes.md', 'read')).toBe(true);
    expect(syncMountAllows(mounts, DRIVE, '/Company/notes.md', 'write')).toBe(false);
    expect(syncMountAllows(mounts, DRIVE, '/Company/Specs/out.md', 'write')).toBe(true);
    // A sibling whose name only starts like the folder is outside it.
    expect(syncMountAllows(mounts, DRIVE, '/Company/Specs2/out.md', 'write')).toBe(false);
  });

  test('a folder mount reads nothing outside its folder, and other drives read as missing', () => {
    expect(syncMountAllows([specs], DRIVE, '/Users/ana/private.md', 'read')).toBe(false);
    expect(syncMountAllows([company, specs], 'other', '/x', 'read')).toBe(false);
  });

  test('only a non-Platinum box marked at boot is a synced box', () => {
    // Platinum is the only provider: a non-Platinum row is a historical one
    // (Daytona, since removed).
    expect(isDriveSyncBox({ provider: 'daytona', metadata: { driveSync: true } })).toBe(true);
    expect(isDriveSyncBox({ provider: 'daytona', metadata: {} })).toBe(false);
    expect(isDriveSyncBox({ provider: 'platinum', metadata: { driveSync: true } })).toBe(false);
  });
});

describe('drive sync conditional write', () => {
  test('two writers based on the same version: under the path lock only the first writes', async () => {
    const { syncVersionToken, withSyncPathLock } = await import('./sync');
    let file: { size: number; mtime: number } | null = { size: 4, mtime: 100 };
    const base = syncVersionToken(file);
    const writes: string[] = [];
    // check, then a storage round-trip, then write: the window the lock closes.
    const conditional = (who: string) =>
      withSyncPathLock(DRIVE, '/a.md', async () => {
        if (syncVersionToken(file) !== base) return 'conflict';
        await new Promise((r) => setTimeout(r, 20));
        file = { size: 9, mtime: 200 + writes.length };
        writes.push(who);
        return 'written';
      });
    const results = await Promise.all([conditional('box-1'), conditional('box-2')]);
    expect(results).toEqual(['written', 'conflict']);
    expect(writes).toEqual(['box-1']);
    expect(syncVersionToken(null)).toBe('absent');
  });

  test('a failed write releases the lock for the next writer', async () => {
    const { withSyncPathLock } = await import('./sync');
    await expect(withSyncPathLock(DRIVE, '/b.md', async () => { throw new Error('storage down'); })).rejects.toThrow('storage down');
    expect(await withSyncPathLock(DRIVE, '/b.md', async () => 'ok')).toBe('ok');
  });
});

describe('driveSyncEnabled auto-enable for object backend', () => {
  const mutableConfig = config as unknown as {
    KORTIX_DRIVES_SYNC: string;
    KORTIX_DRIVE_STORAGE_BACKEND: 'auto' | 'platinum' | 'object';
    KORTIX_DRIVE_S3_BUCKET: string;
    PLATINUM_API_KEY: string;
  };
  const saved = {
    sync: mutableConfig.KORTIX_DRIVES_SYNC,
    backend: mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND,
    bucket: mutableConfig.KORTIX_DRIVE_S3_BUCKET,
    platinumKey: mutableConfig.PLATINUM_API_KEY,
  };

  afterEach(() => {
    mutableConfig.KORTIX_DRIVES_SYNC = saved.sync;
    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = saved.backend;
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = saved.bucket;
    mutableConfig.PLATINUM_API_KEY = saved.platinumKey;
  });

  test('auto-enables when object backend is active and KORTIX_DRIVES_SYNC is unset', () => {
    mutableConfig.KORTIX_DRIVES_SYNC = '';
    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'object';
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = 'cn-drives';
    expect(driveSyncEnabled()).toBe(true);
  });

  test('stays off when platinum backend is active and KORTIX_DRIVES_SYNC is unset', () => {
    mutableConfig.KORTIX_DRIVES_SYNC = '';
    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'auto';
    mutableConfig.PLATINUM_API_KEY = 'pt_test';
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = '';
    expect(driveSyncEnabled()).toBe(false);
  });

  test('explicit KORTIX_DRIVES_SYNC=off disables sync even on object backend', () => {
    mutableConfig.KORTIX_DRIVES_SYNC = 'off';
    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'object';
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = 'cn-drives';
    expect(driveSyncEnabled()).toBe(false);
  });
});
