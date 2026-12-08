import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test';
import { config } from '../config';

const platinumRequests: Array<{ path: string; method: string; body: string | undefined }> = [];
const realPlatinum = await import('../shared/platinum');
mock.module('../shared/platinum', () => ({
  ...realPlatinum,
  isPlatinumConfigured: () => true,
  platinumRegionControlPlane: () => null,
  platinumFetch: async (path: string, init: RequestInit = {}) => {
    platinumRequests.push({
      path,
      method: init.method ?? 'GET',
      body: typeof init.body === 'string' ? init.body : undefined,
    });
    return Response.json({});
  },
}));

const { commitVolume, DriveStorageError } = await import('./volumes');
const { ObjectDriveStorageBackend } = await import('./object-storage-backend');
const { PlatinumDriveStorageBackend } = await import('./platinum-storage-backend');

const mutableConfig = config as unknown as {
  KORTIX_DRIVE_S3_BUCKET: string;
};
const savedBucket = mutableConfig.KORTIX_DRIVE_S3_BUCKET;

afterEach(() => {
  platinumRequests.length = 0;
  mutableConfig.KORTIX_DRIVE_S3_BUCKET = savedBucket;
});

afterAll(() => {
  mock.module('../shared/platinum', () => realPlatinum);
});

describe('commitVolume across DriveStorageBackends', () => {
  test('PlatinumDriveStorageBackend commits via POST /v1/volumes/:v/commit with {}', async () => {
    const backend = new PlatinumDriveStorageBackend();
    await backend.commitVolume({
      name: 'kd-pt-1',
      region: null,
      backend: 'platinum',
      unfenced: true,
    });
    expect(platinumRequests).toEqual([
      { path: '/v1/volumes/kd-pt-1/commit', method: 'POST', body: '{}' },
    ]);
  });

  test('volumes.commitVolume delegates to Platinum backend when backend is platinum', async () => {
    await commitVolume({
      name: 'kd-pt-2',
      region: null,
      backend: 'platinum',
      unfenced: true,
    });
    expect(platinumRequests).toEqual([
      { path: '/v1/volumes/kd-pt-2/commit', method: 'POST', body: '{}' },
    ]);
  });

  test('ObjectDriveStorageBackend.commitVolume is a no-op when configured (writes already commit atomically)', async () => {
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = 'cn-drives-bucket';
    const backend = new ObjectDriveStorageBackend();
    await expect(
      backend.commitVolume({
        name: 'kd-obj-1',
        region: null,
        backend: 'object',
        unfenced: true,
      }),
    ).resolves.toBeUndefined();
    expect(platinumRequests).toEqual([]);
  });

  test('volumes.commitVolume delegates to ObjectDrive backend as a no-op when S3 bucket is configured', async () => {
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = 'cn-drives-bucket';
    await expect(
      commitVolume({
        name: 'kd-obj-2',
        region: null,
        backend: 'object',
        unfenced: true,
      }),
    ).resolves.toBeUndefined();
    expect(platinumRequests).toEqual([]);
  });

  test('ObjectDriveStorageBackend.commitVolume throws 503 drive_storage_unavailable when S3 bucket is unconfigured', async () => {
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = '';
    const backend = new ObjectDriveStorageBackend();
    const err = await backend
      .commitVolume({ name: 'kd-obj-unconfigured', region: null, backend: 'object', unfenced: true })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriveStorageError);
    expect((err as InstanceType<typeof DriveStorageError>).status).toBe(503);
    expect((err as InstanceType<typeof DriveStorageError>).code).toBe('drive_storage_unavailable');
  });
});
