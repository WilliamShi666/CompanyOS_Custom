import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { S3Client } from '@aws-sdk/client-s3';
import { accounts, driveCommits, driveEntries, driveEntryVersions, drives, driveUploads, projects } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { volumeOps } from '../memory/volume-ops';
import { ObjectStore } from '../object-store/s3';
import { db } from '../shared/db';
import { ObjectDriveStorageBackend, setObjectDriveStoreForTests } from './object-storage-backend';
import { ensureProjectDrive } from './service';
import {
  commitVolumeUpload,
  deleteDriveVolume,
  driveStorageAvailable,
  getVolumeCommit,
  listVolumeCommits,
  listVolumeFiles,
  makeVolumeFolder,
  moveVolumeFile,
  openDriveVolume,
  planVolumeUpload,
  putVolumeUploadBlock,
  readVolumeFile,
  removeVolumeFile,
  restoreVolume,
  statVolumeFile,
  writeVolumeFile,
} from './volumes';

function createInMemoryS3() {
  const objects = new Map<string, { body: Uint8Array; contentType: string; etag: string }>();
  const multiparts = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();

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
        const objs = (cmd.input.Delete as { Objects?: Array<{ Key: string }> })?.Objects ?? [];
        const deleted: Array<{ Key: string }> = [];
        for (const o of objs) {
          if (objects.delete(o.Key)) deleted.push({ Key: o.Key });
        }
        return { Deleted: deleted };
      }
      if (name === 'CreateMultipartUploadCommand') {
        const uploadId = `mpu-${crypto.randomUUID()}`;
        multiparts.set(uploadId, { key, parts: new Map() });
        return { UploadId: uploadId };
      }
      if (name === 'UploadPartCommand') {
        const mpu = multiparts.get(String(cmd.input.UploadId));
        if (!mpu) throw new Error('missing mpu');
        const raw = cmd.input.Body as Uint8Array;
        mpu.parts.set(Number(cmd.input.PartNumber), new Uint8Array(raw));
        return { ETag: `"p${cmd.input.PartNumber}"` };
      }
      if (name === 'CompleteMultipartUploadCommand') {
        const mpu = multiparts.get(String(cmd.input.UploadId));
        if (!mpu) throw new Error('missing mpu');
        const ordered = [...mpu.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
        const total = ordered.reduce((n, b) => n + b.byteLength, 0);
        const joined = new Uint8Array(total);
        let off = 0;
        for (const b of ordered) {
          joined.set(b, off);
          off += b.byteLength;
        }
        const etag = `"${createHash('sha256').update(joined).digest('hex').slice(0, 12)}"`;
        objects.set(mpu.key, { body: joined, contentType: 'application/octet-stream', etag });
        multiparts.delete(String(cmd.input.UploadId));
        return { ETag: etag };
      }
      if (name === 'AbortMultipartUploadCommand') {
        multiparts.delete(String(cmd.input.UploadId));
        return {};
      }
      throw new Error(`Unexpected S3 command: ${name}`);
    },
  } as unknown as S3Client;

  return { client, objects };
}

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const mutableConfig = config as unknown as {
  KORTIX_DRIVE_STORAGE_BACKEND: 'auto' | 'platinum' | 'object';
  KORTIX_DRIVE_S3_BUCKET: string;
  KORTIX_DRIVE_S3_PREFIX: string;
  PLATINUM_API_KEY: string;
};

const savedConfig = {
  backend: mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND,
  bucket: mutableConfig.KORTIX_DRIVE_S3_BUCKET,
  prefix: mutableConfig.KORTIX_DRIVE_S3_PREFIX,
  platinumKey: mutableConfig.PLATINUM_API_KEY,
};

const s3 = createInMemoryS3();
const store = new ObjectStore(() => ({ name: 'drive-test', bucket: 'test-bucket', region: 'cn-hangzhou' }), { client: s3.client });

beforeAll(async () => {
  mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'object';
  mutableConfig.KORTIX_DRIVE_S3_BUCKET = 'test-bucket';
  mutableConfig.KORTIX_DRIVE_S3_PREFIX = 'drives/';
  mutableConfig.PLATINUM_API_KEY = '';
  setObjectDriveStoreForTests(store);

  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'object-drive-int-test' });
  await db.insert(projects).values({
    splitPending: true,
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'object-drive-int-proj',
    repoUrl: 'https://example.test/obj.git',
  });
});

beforeEach(async () => {
  await db.delete(drives).where(eq(drives.accountId, ACCOUNT));
  s3.objects.clear();
});

afterEach(() => {
  s3.objects.clear();
});

afterAll(async () => {
  setObjectDriveStoreForTests(null);
  mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = savedConfig.backend;
  mutableConfig.KORTIX_DRIVE_S3_BUCKET = savedConfig.bucket;
  mutableConfig.KORTIX_DRIVE_S3_PREFIX = savedConfig.prefix;
  mutableConfig.PLATINUM_API_KEY = savedConfig.platinumKey;

  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

describe('ObjectDriveStorageBackend + PostgreSQL integration', () => {
  test('full CRUD, content-addressed deduplication, range/416, commits, point-in-time read, and restore', async () => {
    expect(driveStorageAvailable()).toBe(true);
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    expect(drive.storageBackend).toBe('object');
    expect(drive.platinumVolumeRegion).toBeNull();

    const volume = { name: drive.platinumVolumeName, region: null, backend: 'object' as const };
    const opened = await openDriveVolume(volume);
    expect(opened.id).toBe(`obj:${drive.driveId}`);
    expect(opened.logical_bytes).toBe(0);

    // Write & content-addressed dedup
    const payload = new TextEncoder().encode('hello cn-hangzhou object drive!') as Uint8Array<ArrayBuffer>;
    const sha = createHash('sha256').update(payload).digest('hex');
    const w1 = await writeVolumeFile(volume, '/Company/a.txt', payload, { overwrite: false });
    const w2 = await writeVolumeFile(volume, '/Company/sub/b.txt', payload, { overwrite: false });
    expect(w1.commit?.commit_id).toBeTruthy();
    expect(w2.commit?.commit_id).toBeTruthy();

    const blobKey = `drives/volumes/${drive.platinumVolumeName}/blobs/${sha}`;
    expect(s3.objects.has(blobKey)).toBe(true);
    // Single content-addressed blob for both identical files.
    expect([...s3.objects.keys()].filter((k) => k.includes('/blobs/'))).toEqual([blobKey]);

    // Non-recursive O(folder) parent_dir listing vs recursive listing
    const top = await listVolumeFiles(volume, '/', false);
    expect(top.map((e) => e.path)).toEqual(['/Company']);
    const companyDirect = await listVolumeFiles(volume, '/Company', false);
    expect(companyDirect.map((e) => `${e.path}:${e.type}`)).toEqual(['/Company/a.txt:file', '/Company/sub:dir']);
    const companyRec = await listVolumeFiles(volume, '/Company', true);
    expect(companyRec.map((e) => e.path)).toEqual(['/Company/a.txt', '/Company/sub', '/Company/sub/b.txt']);

    // Range read + 0-byte 416 handling via memory/volume-ops
    const partial = await readVolumeFile(volume, '/Company/a.txt', 'bytes=0-4');
    expect(partial.status).toBe(206);
    expect(await partial.text()).toBe('hello');

    await writeVolumeFile(volume, '/Company/empty.txt', new Uint8Array(0) as Uint8Array<ArrayBuffer>, { overwrite: true });
    const emptyRead = await volumeOps().read(drive, '/Company/empty.txt', { headBytes: 128 });
    expect(emptyRead?.text).toBe('');

    // Optimistic concurrency (If-Match)
    const st1 = await statVolumeFile(volume, '/Company/a.txt');
    await expect(
      writeVolumeFile(volume, '/Company/a.txt', new TextEncoder().encode('v2') as Uint8Array<ArrayBuffer>, {
        overwrite: true,
        ifMatch: '"wrong"',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'file_changed' });

    const w3 = await writeVolumeFile(volume, '/Company/a.txt', new TextEncoder().encode('v2') as Uint8Array<ArrayBuffer>, {
      overwrite: true,
      ifMatch: st1.version!,
    });

    // Point-in-time read & stat at commit w1 after overwrite and deletion
    await removeVolumeFile(volume, '/Company/a.txt', false);
    await expect(statVolumeFile(volume, '/Company/a.txt')).rejects.toMatchObject({ status: 404 });

    const snapStat = await statVolumeFile(volume, '/Company/a.txt', w1.commit!.commit_id);
    expect(snapStat.size).toBe(payload.byteLength);
    const snapRead = await readVolumeFile(volume, '/Company/a.txt', undefined, w1.commit!.commit_id);
    expect(await snapRead.text()).toBe('hello cn-hangzhou object drive!');

    // Restore back to w3
    await restoreVolume(volume, w3.commit!.commit_id);
    const restoredRead = await readVolumeFile(volume, '/Company/a.txt');
    expect(await restoredRead.text()).toBe('v2');

    // Commits newest-first
    const commits = await listVolumeCommits(volume, 10);
    expect(commits.length).toBeGreaterThanOrEqual(5);
    expect(commits[0]!.kind).toBe('restore');
    const fetchedCommit = await getVolumeCommit(volume, w1.commit!.commit_id);
    expect(fetchedCommit.id).toBe(w1.commit!.commit_id);

    // Move & remove non-empty dir refusal
    await makeVolumeFolder(volume, '/Archive');
    await moveVolumeFile(volume, '/Company/sub', '/Archive/sub');
    expect((await readVolumeFile(volume, '/Archive/sub/b.txt')).status).toBe(200);
    await expect(removeVolumeFile(volume, '/Archive', false)).rejects.toMatchObject({ status: 409 });
    await removeVolumeFile(volume, '/Archive', true);
    await expect(statVolumeFile(volume, '/Archive/sub/b.txt')).rejects.toMatchObject({ status: 404 });

    // Chunked block upload (> 1 MiB multi-block + out-of-order upload + commit)
    const part1 = new Uint8Array(1024 * 1024).fill(65) as Uint8Array<ArrayBuffer>;
    const part2 = new Uint8Array(256).fill(66) as Uint8Array<ArrayBuffer>;
    const sha1 = createHash('sha256').update(part1).digest('hex');
    const sha2 = createHash('sha256').update(part2).digest('hex');
    const planned = (await planVolumeUpload(volume, {
      files: [{ path: '/Uploads/big.bin', size: part1.byteLength + part2.byteLength, blocks: [sha1, sha2] }],
      overwrite: true,
    })) as { upload_id: string; missing: string[] };
    expect(planned.upload_id.startsWith('obj-')).toBe(true);
    expect(planned.missing).toEqual([sha1, sha2]);

    // Upload block 2 first (out-of-order) and retry block 1
    await putVolumeUploadBlock(volume, planned.upload_id, sha2, part2);
    await putVolumeUploadBlock(volume, planned.upload_id, sha1, part1);
    await putVolumeUploadBlock(volume, planned.upload_id, sha1, part1);
    await commitVolumeUpload(volume, planned.upload_id);

    const assembled = new Uint8Array(await (await readVolumeFile(volume, '/Uploads/big.bin')).arrayBuffer());
    expect(assembled.byteLength).toBe(part1.byteLength + part2.byteLength);
    expect(assembled[0]).toBe(65);
    expect(assembled[part1.byteLength]).toBe(66);

    // Staging row deleted and staged blocks removed
    const remainingUploads = await db.select().from(driveUploads).where(eq(driveUploads.driveId, drive.driveId));
    expect(remainingUploads).toHaveLength(0);

    // Cleanup volume deletes DB + S3 objects
    await deleteDriveVolume(volume);
    const remainingEntries = await db.select().from(driveEntries).where(eq(driveEntries.driveId, drive.driveId));
    const remainingCommits = await db.select().from(driveCommits).where(eq(driveCommits.driveId, drive.driveId));
    const remainingVersions = await db.select().from(driveEntryVersions).where(eq(driveEntryVersions.driveId, drive.driveId));
    expect(remainingEntries).toHaveLength(0);
    expect(remainingCommits).toHaveLength(0);
    expect(remainingVersions).toHaveLength(0);
    expect(s3.objects.size).toBe(0);
  });

  test('enforces volume quota (403 storage_limit_exceeded) on real PG transaction', async () => {
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    const volume = { name: drive.platinumVolumeName, region: null, backend: 'object' as const };
    const tightBackend = new ObjectDriveStorageBackend({
      store,
      prefix: 'drives/',
      maxBytesPerVolume: () => 10,
      maxFileBytes: () => 100,
    });
    await tightBackend.writeFile(volume, '/small.txt', new TextEncoder().encode('123456') as Uint8Array<ArrayBuffer>, { overwrite: true });
    await expect(
      tightBackend.writeFile(volume, '/second.txt', new TextEncoder().encode('12345') as Uint8Array<ArrayBuffer>, { overwrite: true }),
    ).rejects.toMatchObject({ status: 403, code: 'storage_limit_exceeded' });
    await tightBackend.deleteVolume(volume);
  });
});
