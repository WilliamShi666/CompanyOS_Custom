import { createHash } from 'node:crypto';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import type { S3Client } from '@aws-sdk/client-s3';
import { ObjectStore } from '../object-store/s3';
import { DriveStorageError } from './storage-backend';

interface FakeDbRow {
  driveId: string;
  path: string;
  parentDir: string;
  entryType: string;
  sizeBytes: number;
  blobKey: string | null;
  contentSha256: string | null;
  etag: string;
  mode: number;
  mtimeMs: number;
  updatedAt: Date;
}

function createFakeS3Client() {
  const objects = new Map<string, { body: Uint8Array; contentType: string; etag: string }>();
  const client = {
    send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = cmd.constructor.name;
      const key = String(cmd.input.Key ?? '');
      if (name === 'PutObjectCommand') {
        if (cmd.input.IfNoneMatch === '*' && objects.has(key)) {
          const err = new Error('PreconditionFailed');
          err.name = 'PreconditionFailed';
          (err as { $metadata?: unknown }).$metadata = { httpStatusCode: 412 };
          throw err;
        }
        const raw = cmd.input.Body;
        const body = raw instanceof Uint8Array ? new Uint8Array(raw) : new TextEncoder().encode(String(raw ?? ''));
        const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 12)}"`;
        objects.set(key, { body, contentType: String(cmd.input.ContentType ?? 'application/octet-stream'), etag });
        return { ETag: etag };
      }
      if (name === 'HeadObjectCommand') {
        const hit = objects.get(key);
        if (!hit) {
          const err = new Error('NotFound');
          err.name = 'NotFound';
          (err as { $metadata?: unknown }).$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return { ContentLength: hit.body.byteLength, ETag: hit.etag };
      }
      if (name === 'GetObjectCommand') {
        const hit = objects.get(key);
        if (!hit) {
          const err = new Error('NoSuchKey');
          err.name = 'NoSuchKey';
          (err as { $metadata?: unknown }).$metadata = { httpStatusCode: 404 };
          throw err;
        }
        const range = typeof cmd.input.Range === 'string' ? cmd.input.Range : null;
        let slice = hit.body;
        let contentRange: string | undefined;
        if (range) {
          const m = /^bytes=(\d+)-(\d+)$/.exec(range);
          if (m) {
            const start = Number(m[1]);
            const end = Math.min(Number(m[2]), hit.body.byteLength - 1);
            slice = hit.body.subarray(start, end + 1);
            contentRange = `bytes ${start}-${end}/${hit.body.byteLength}`;
          }
        }
        return {
          ...(contentRange ? { ContentRange: contentRange } : {}),
          ContentLength: slice.byteLength,
          Body: {
            transformToByteArray: async () => slice,
            transformToWebStream: () =>
              new ReadableStream({
                start(ctrl) {
                  ctrl.enqueue(slice);
                  ctrl.close();
                },
              }),
          },
        };
      }
      if (name === 'ListObjectsV2Command') {
        const prefix = String(cmd.input.Prefix ?? '');
        const contents = [...objects.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) => ({ Key: k, Size: v.body.byteLength, LastModified: new Date() }));
        return { Contents: contents, IsTruncated: false };
      }
      if (name === 'DeleteObjectsCommand') {
        const objs = ((cmd.input.Delete as { Objects?: Array<{ Key: string }> })?.Objects ?? []);
        const deleted: Array<{ Key: string }> = [];
        for (const o of objs) {
          if (objects.delete(o.Key)) deleted.push({ Key: o.Key });
        }
        return { Deleted: deleted };
      }
      throw new Error(`Unexpected S3 command: ${name}`);
    },
  } as unknown as S3Client;
  return { client, objects };
}

// Minimal stateful PG stub for hermetic unit testing of quota, If-Match, Range/416, and error contracts.
const DRIVE_ID = '00000000-0000-4000-a000-000000000101';
const VOLUME = { name: 'kd-unit-test', region: null, backend: 'object' as const, unfenced: true as const };

let stubEntry: FakeDbRow | null = null;
let stubUsedBytes = 0;

mock.module('../shared/db', () => {
  const makeQuery = (cols?: Record<string, unknown>) => ({
    from: () => ({
      where: () => {
        let result: unknown[];
        if (cols && 'total' in cols) {
          result = [{ total: stubUsedBytes }];
        } else if (cols && 'entryType' in cols) {
          result = stubEntry ? [stubEntry] : [];
        } else {
          result = [
            {
              driveId: DRIVE_ID,
              move: null,
              commitId: '00000000-0000-4000-a000-000000000201',
              createdAt: new Date(1000),
            },
          ];
        }
        return Object.assign(Promise.resolve(result), {
          limit: async () => result,
          orderBy: () => ({
            limit: async () => [{ commitId: '00000000-0000-4000-a000-000000000201', createdAt: new Date(1000) }],
          }),
        });
      },
    }),
  });
  return {
    hasDatabase: false,
    afterDbCommit: () => {},
    db: {
      select: makeQuery,
      execute: async () => [],
      insert: () => ({
        values: () => ({
          onConflictDoNothing: async () => [],
          onConflictDoUpdate: async () => [],
          returning: async () => [{ commitId: '00000000-0000-4000-a000-000000000202' }],
        }),
      }),
      delete: () => ({ where: async () => ({}) }),
      update: () => ({ set: () => ({ where: async () => ({}) }) }),
    },
    transaction: async <T>(fn: () => Promise<T>) => fn(),
    withDbTransaction: async <T>(fn: () => Promise<T>) => fn(),
  };
});

const { ObjectDriveStorageBackend } = await import('./object-storage-backend');

afterEach(() => {
  stubEntry = null;
  stubUsedBytes = 0;
});

describe('ObjectDriveStorageBackend (hermetic unit)', () => {
  test('key layout, availability, mount limits, and empty listVolumeMounts', async () => {
    const { client } = createFakeS3Client();
    const store = new ObjectStore(() => ({ name: 't', bucket: 'b', region: 'cn-hangzhou' }), { client });
    const backend = new ObjectDriveStorageBackend({
      store,
      prefix: 'drives',
      maxBytesPerVolume: () => 50 * 1024 * 1024 * 1024,
      maxFileBytes: () => 10 * 1024 * 1024 * 1024,
    });

    expect(backend.isAvailable()).toBe(true);
    expect(backend.blobKey('kd-1', 'a'.repeat(64))).toBe(`drives/volumes/kd-1/blobs/${'a'.repeat(64)}`);
    expect(backend.uploadBlockKey('kd-1', 'obj-1', 'b'.repeat(64))).toBe(`drives/volumes/kd-1/uploads/obj-1/${'b'.repeat(64)}`);

    expect(await backend.getMountLimits()).toEqual({
      max_mounts_per_sandbox: 32,
      max_total_mounts_per_sandbox: 32,
      node_share: true,
      max_bytes_per_volume: 50 * 1024 * 1024 * 1024,
      sub_path_max_bytes: 10 * 1024 * 1024 * 1024,
      max_file_bytes: 10 * 1024 * 1024 * 1024,
    });
    expect(await backend.listVolumeMounts(VOLUME)).toEqual([]);

    const unconfiguredStore = new ObjectStore(() => ({ name: 't', bucket: '' }), { client });
    const unavailable = new ObjectDriveStorageBackend({ store: unconfiguredStore });
    expect(unavailable.isAvailable()).toBe(false);
    await expect(unavailable.getVolume(VOLUME)).rejects.toMatchObject({ status: 503, code: 'drive_storage_unavailable' });
  });

  test('enforces maxFileBytes (413 file_too_large) and volume quota (403 storage_limit_exceeded)', async () => {
    const { client, objects } = createFakeS3Client();
    const store = new ObjectStore(() => ({ name: 't', bucket: 'b', region: 'cn-hangzhou' }), { client });
    const backend = new ObjectDriveStorageBackend({
      store,
      prefix: 'drives/',
      maxBytesPerVolume: () => 100,
      maxFileBytes: () => 20,
    });

    await expect(backend.writeFile(VOLUME, '/big.bin', new Uint8Array(21), { overwrite: true })).rejects.toMatchObject({
      status: 413,
      code: 'file_too_large',
    });
    expect(objects.size).toBe(0);

    stubUsedBytes = 90;
    await expect(backend.writeFile(VOLUME, '/over-quota.bin', new Uint8Array(15), { overwrite: true })).rejects.toMatchObject({
      status: 403,
      code: 'storage_limit_exceeded',
    });
  });

  test('validates paths, moving fence, upload block sha256, and invalid commit ids', async () => {
    const { client } = createFakeS3Client();
    const store = new ObjectStore(() => ({ name: 't', bucket: 'b', region: 'cn-hangzhou' }), { client });
    const backend = new ObjectDriveStorageBackend({ store, prefix: 'drives/' });

    await expect(backend.writeFile({ ...VOLUME, moving: true, unfenced: undefined }, '/a.txt', new Uint8Array([1]), { overwrite: true })).rejects.toMatchObject({
      status: 503,
      code: 'drive_moving',
    });
    await expect(backend.writeFile(VOLUME, '/../../etc/passwd', new Uint8Array([1]), { overwrite: true })).rejects.toMatchObject({
      status: 400,
      code: 'invalid_path',
    });
    await expect(backend.putUploadBlock(VOLUME, 'obj-1', '0'.repeat(64), new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      status: 400,
      code: 'block_mismatch',
    });
    await expect(backend.putUploadBlock(VOLUME, 'obj-1', '0'.repeat(64), new Uint8Array(1024 * 1024 + 1))).rejects.toMatchObject({
      status: 400,
      code: 'block_too_large',
    });
    await expect(backend.getCommit(VOLUME, 'not-a-uuid')).rejects.toMatchObject({
      status: 404,
      code: 'commit_not_found',
    });
    await expect(backend.writeFiles(VOLUME, [], { overwrite: true })).resolves.toBeUndefined();
  });

  test('readFile honors Range (206) and returns 416 on 0-byte or out-of-bounds range', async () => {
    const { client, objects } = createFakeS3Client();
    const store = new ObjectStore(() => ({ name: 't', bucket: 'b', region: 'cn-hangzhou' }), { client });
    const backend = new ObjectDriveStorageBackend({ store, prefix: 'drives/' });

    const data = new TextEncoder().encode('0123456789abcdef');
    const sha = createHash('sha256').update(data).digest('hex');
    const key = backend.blobKey(VOLUME.name, sha);
    objects.set(key, { body: data, contentType: 'application/octet-stream', etag: '"e1"' });

    stubEntry = {
      driveId: DRIVE_ID,
      path: '/range.txt',
      parentDir: '/',
      entryType: 'file',
      sizeBytes: data.byteLength,
      blobKey: key,
      contentSha256: sha,
      etag: '"etag-range"',
      mode: 0o644,
      mtimeMs: 1000,
      updatedAt: new Date(),
    };

    const partial = await backend.readFile(VOLUME, '/range.txt', 'bytes=4-9');
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 4-9/16');
    expect(partial.headers.get('etag')).toBe('"etag-range"');
    expect(await partial.text()).toBe('456789');

    const oob = await backend.readFile(VOLUME, '/range.txt', 'bytes=99-120');
    expect(oob.status).toBe(416);
    expect(oob.headers.get('content-range')).toBe('bytes */16');

    stubEntry = {
      ...stubEntry,
      path: '/empty.txt',
      sizeBytes: 0,
      blobKey: null,
      etag: '"etag-empty"',
    };
    const emptyRange = await backend.readFile(VOLUME, '/empty.txt', 'bytes=0-4095');
    expect(emptyRange.status).toBe(416);
    expect(emptyRange.headers.get('etag')).toBe('"etag-empty"');
    expect(emptyRange.headers.get('content-range')).toBe('bytes */0');

    const fullEmpty = await backend.readFile(VOLUME, '/empty.txt');
    expect(fullEmpty.status).toBe(200);
    expect(await fullEmpty.text()).toBe('');
  });

  test('writeFile enforces If-Match optimistic concurrency (409 file_changed) and overwrite=false (409 path_exists)', async () => {
    const { client } = createFakeS3Client();
    const store = new ObjectStore(() => ({ name: 't', bucket: 'b', region: 'cn-hangzhou' }), { client });
    const backend = new ObjectDriveStorageBackend({ store, prefix: 'drives/' });

    stubEntry = {
      driveId: DRIVE_ID,
      path: '/doc.md',
      parentDir: '/',
      entryType: 'file',
      sizeBytes: 3,
      blobKey: 'k',
      contentSha256: 'a'.repeat(64),
      etag: '"current-etag"',
      mode: 0o644,
      mtimeMs: 1000,
      updatedAt: new Date(),
    };

    const bytes = new TextEncoder().encode('new') as Uint8Array<ArrayBuffer>;
    await expect(backend.writeFile(VOLUME, '/doc.md', bytes, { overwrite: false })).rejects.toBeInstanceOf(DriveStorageError);
    await expect(backend.writeFile(VOLUME, '/doc.md', bytes, { overwrite: true, ifMatch: '"stale-etag"' })).rejects.toMatchObject({
      status: 409,
      code: 'file_changed',
    });

    const ok = await backend.writeFile(VOLUME, '/doc.md', bytes, { overwrite: true, ifMatch: '"current-etag"' });
    expect(ok.path).toBe('/doc.md');
    expect(ok.size).toBe(3);
    expect(ok.commit?.outcome).toBe('fast');
  });
});
