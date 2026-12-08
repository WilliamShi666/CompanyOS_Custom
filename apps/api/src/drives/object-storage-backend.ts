/**
 * ObjectStore + PostgreSQL backend for `DriveStorageBackend`.
 *
 * Stores immutable content-addressed blobs in S3-compatible object storage
 * (Aliyun OSS, Tencent COS, Huawei OBS, MinIO) via `apps/api/src/object-store/s3.ts`
 * and indexes live trees, commit logs, version snapshots, and staged chunked
 * uploads in PostgreSQL (`drive_entries`, `drive_commits`,
 * `drive_entry_versions`, `drive_uploads`).
 *
 * Makes zero Platinum API calls.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { driveCommits, driveEntries, driveEntryVersions, drives, driveUploads, type DriveUploadPlanRecord } from '@kortix/db';
import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { config } from '../config';
import { logger } from '../lib/logger';
import { ObjectStore } from '../object-store/s3';
import * as sharedDb from '../shared/db';
import { normalizeDrivePath } from './access';

const db = new Proxy({} as typeof sharedDb.db, {
  get(_target, prop, receiver) {
    return Reflect.get(sharedDb.db, prop, receiver);
  },
});

function withDbTransaction<T>(fn: () => Promise<T>): Promise<T> {
  const mod = sharedDb as typeof sharedDb & { transaction?: typeof sharedDb.withDbTransaction };
  const tx = mod.withDbTransaction ?? mod.transaction;
  return typeof tx === 'function' ? tx(fn) : fn();
}
import {
  assertDriveWritable,
  bustVolumeListCache,
  type DriveStorageBackend,
  DriveStorageError,
  type DriveVolume,
  type DriveVolumeHead,
  FILE_CHANGED_MESSAGE,
  formatBytes,
  type PlatinumMountLimits,
  type VolumeAttribution,
  type VolumeChange,
  type VolumeCommit,
  type VolumeEntry,
  type VolumeFileStat,
  type VolumeInfo,
  type VolumeMount,
  type VolumeRetention,
  type VolumeType,
} from './storage-backend';
import type { VolumeWriteCommit } from './volume-commit';

const BLOCK_BYTES = 1024 * 1024;
const MULTIPART_THRESHOLD_BYTES = 5 * 1024 * 1024;
const MULTIPART_PART_BYTES = 5 * 1024 * 1024;
const UPLOAD_TTL_MS = 6 * 60 * 60_000;
const LIST_PAGE_LIMIT = 5000;
const SHA256_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ObjectDriveStorageDeps {
  store?: ObjectStore;
  prefix?: string;
  maxBytesPerVolume?: () => number;
  maxFileBytes?: () => number;
}

function createDefaultStore(): ObjectStore {
  return new ObjectStore(() => ({
    name: 'drive-storage',
    bucket: config.KORTIX_DRIVE_S3_BUCKET,
    region: config.KORTIX_DRIVE_S3_REGION,
    endpoint: config.KORTIX_DRIVE_S3_ENDPOINT,
    publicEndpoint: config.KORTIX_DRIVE_S3_PUBLIC_ENDPOINT,
    forcePathStyle: config.KORTIX_DRIVE_S3_FORCE_PATH_STYLE,
    accessKeyId: config.KORTIX_DRIVE_S3_ACCESS_KEY_ID,
    secretAccessKey: config.KORTIX_DRIVE_S3_SECRET_ACCESS_KEY,
  }));
}

function normalizePrefix(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  return trimmed ? `${trimmed}/` : '';
}

function escapeLike(value: string): string {
  return value.replace(/[!%_]/g, (ch) => `!${ch}`);
}

function canonicalPath(raw: string): string {
  const normalized = normalizeDrivePath(raw);
  if (!normalized) throw new DriveStorageError(400, 'Invalid path', 'invalid_path');
  return normalized;
}

function parentDirOf(path: string): string {
  if (path === '/') return '/';
  const idx = path.lastIndexOf('/');
  return idx <= 0 ? '/' : path.slice(0, idx);
}

function ancestorsOf(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  const dirs: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    dirs.push(`/${parts.slice(0, i).join('/')}`);
  }
  return dirs;
}

function bareEtag(tag: string): string {
  return tag.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
}

function makeEtag(sha256: string): string {
  return `"${sha256.slice(0, 16)}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}"`;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function parseByteRange(header: string, totalSize: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return null;
  const rawStart = match[1] ?? '';
  const rawEnd = match[2] ?? '';
  if (!rawStart && !rawEnd) return null;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return null;
  const end = rawEnd ? Math.min(Number(rawEnd), totalSize - 1) : totalSize - 1;
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { start, end };
}

function isS3RangeError(err: unknown): boolean {
  const meta = (err as { $metadata?: { httpStatusCode?: number }; name?: string }) ?? {};
  return meta.$metadata?.httpStatusCode === 416 || meta.name === 'InvalidRange';
}

function isS3MissingError(err: unknown): boolean {
  const meta = (err as { $metadata?: { httpStatusCode?: number }; name?: string }) ?? {};
  return meta.$metadata?.httpStatusCode === 404 || meta.name === 'NotFound' || meta.name === 'NoSuchKey';
}

function toWebStream(body: unknown): ReadableStream<Uint8Array> | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as { transformToWebStream?: () => ReadableStream<Uint8Array> };
  if (typeof b.transformToWebStream === 'function') return b.transformToWebStream();
  return null;
}

async function toBytes(body: unknown): Promise<Uint8Array> {
  if (!body || typeof body !== 'object') return new Uint8Array(0);
  const b = body as { transformToByteArray?: () => Promise<Uint8Array> };
  if (typeof b.transformToByteArray === 'function') return await b.transformToByteArray();
  return new Uint8Array(0);
}

interface ParsedUploadPlan extends DriveUploadPlanRecord {
  files: Array<{ path: string; size: number; blocks: string[]; mode?: number; mtime?: number }>;
  dirs: string[];
}

function parseUploadPlan(raw: unknown, maxFileBytes: number): ParsedUploadPlan {
  const p = (raw ?? {}) as { files?: unknown; dirs?: unknown; overwrite?: unknown };
  const dirs: string[] = [];
  if (Array.isArray(p.dirs)) {
    for (const d of p.dirs) {
      if (typeof d !== 'string') throw new DriveStorageError(400, 'Invalid upload plan', 'invalid_plan');
      const norm = canonicalPath(d);
      if (norm !== '/') dirs.push(norm);
    }
  }
  if (!Array.isArray(p.files) || (!p.files.length && !dirs.length)) {
    throw new DriveStorageError(400, 'Invalid upload plan', 'invalid_plan');
  }
  const files = p.files.map((item) => {
    const f = (item ?? {}) as { path?: unknown; size?: unknown; blocks?: unknown; mode?: unknown; mtime?: unknown };
    if (typeof f.path !== 'string') throw new DriveStorageError(400, 'Invalid upload plan', 'invalid_plan');
    const path = canonicalPath(f.path);
    if (path === '/') throw new DriveStorageError(400, 'Invalid path', 'invalid_path');
    const size = Number(f.size);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new DriveStorageError(400, 'Invalid upload plan', 'invalid_plan');
    }
    if (size > maxFileBytes) {
      throw new DriveStorageError(
        413,
        `This file is ${formatBytes(size)}. A file must be at most ${formatBytes(maxFileBytes)}.`,
        'file_too_large',
        { limit: 'file_bytes', max: maxFileBytes, requested: size },
      );
    }
    const blocks = Array.isArray(f.blocks) ? f.blocks : null;
    if (
      !blocks ||
      !blocks.every((b): b is string => typeof b === 'string' && SHA256_RE.test(b)) ||
      blocks.length !== Math.ceil(size / BLOCK_BYTES)
    ) {
      throw new DriveStorageError(400, 'Invalid upload plan', 'invalid_plan');
    }
    return {
      path,
      size,
      blocks,
      ...(typeof f.mode === 'number' && Number.isInteger(f.mode) ? { mode: f.mode } : {}),
      ...(typeof f.mtime === 'number' && Number.isFinite(f.mtime) ? { mtime: f.mtime } : {}),
    };
  });
  return { files, dirs, overwrite: p.overwrite !== false };
}

type SnapshotRow = {
  path: string;
  op: string;
  entry_type: string;
  size_bytes: number | string;
  blob_key: string | null;
  content_sha256: string | null;
  etag: string | null;
  mode: number | string;
  mtime_ms: number | string;
};

let testStoreOverride: ObjectStore | null = null;

/** Swap the ObjectStore used by the singleton ObjectDriveStorageBackend in tests. */
export function setObjectDriveStoreForTests(store: ObjectStore | null): void {
  testStoreOverride = store;
}

export class ObjectDriveStorageBackend implements DriveStorageBackend {
  readonly kind = 'object' as const;
  private readonly injectedStore?: ObjectStore;
  private readonly defaultStore: ObjectStore;
  private readonly prefixOverride?: string;
  private readonly maxBytesPerVolumeFn: () => number;
  private readonly maxFileBytesFn: () => number;

  constructor(deps: ObjectDriveStorageDeps = {}) {
    this.injectedStore = deps.store;
    this.defaultStore = createDefaultStore();
    this.prefixOverride = deps.prefix;
    this.maxBytesPerVolumeFn = deps.maxBytesPerVolume ?? (() => config.KORTIX_DRIVE_MAX_BYTES_PER_VOLUME);
    this.maxFileBytesFn = deps.maxFileBytes ?? (() => config.KORTIX_DRIVE_MAX_FILE_BYTES);
  }

  private get store(): ObjectStore {
    return this.injectedStore ?? testStoreOverride ?? this.defaultStore;
  }

  isAvailable(): boolean {
    return this.store.configured;
  }

  private prefix(): string {
    return normalizePrefix(this.prefixOverride ?? config.KORTIX_DRIVE_S3_PREFIX);
  }

  private volumePrefix(volumeName: string): string {
    return `${this.prefix()}volumes/${volumeName}/`;
  }

  blobKey(volumeName: string, sha256: string): string {
    return `${this.volumePrefix(volumeName)}blobs/${sha256}`;
  }

  uploadBlockKey(volumeName: string, uploadId: string, sha256: string): string {
    return `${this.volumePrefix(volumeName)}uploads/${uploadId}/${sha256}`;
  }

  private assertAvailable(): void {
    if (!this.isAvailable()) {
      throw new DriveStorageError(503, 'Drive storage is not available', 'drive_storage_unavailable');
    }
  }

  private async resolveDriveId(volume: DriveVolume): Promise<string> {
    const [row] = await db
      .select({ driveId: drives.driveId })
      .from(drives)
      .where(eq(drives.platinumVolumeName, volume.name))
      .limit(1);
    if (!row) throw new DriveStorageError(404, 'Drive not found', 'volume_not_found');
    return row.driveId;
  }

  private async lockDrive(driveId: string): Promise<void> {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${driveId}))`);
  }

  private async nextCommitMeta(driveId: string): Promise<{ parentId: string | null; createdAt: Date }> {
    const [prev] = await db
      .select({ commitId: driveCommits.commitId, createdAt: driveCommits.createdAt })
      .from(driveCommits)
      .where(eq(driveCommits.driveId, driveId))
      .orderBy(desc(driveCommits.createdAt))
      .limit(1);
    const now = Date.now();
    const createdAtMs = prev ? Math.max(now, prev.createdAt.getTime() + 1) : now;
    return { parentId: prev?.commitId ?? null, createdAt: new Date(createdAtMs) };
  }

  private async ensureAncestorDirs(driveId: string, path: string, commitId: string, nowMs: number): Promise<void> {
    const ancestors = ancestorsOf(path);
    if (!ancestors.length) return;
    const existing = await db
      .select({ path: driveEntries.path, entryType: driveEntries.entryType })
      .from(driveEntries)
      .where(and(eq(driveEntries.driveId, driveId), inArray(driveEntries.path, ancestors)));
    const byPath = new Map(existing.map((r) => [r.path, r.entryType]));
    for (const dir of ancestors) {
      const found = byPath.get(dir);
      if (found === 'file') {
        throw new DriveStorageError(409, 'A file with that name already exists', 'path_exists');
      }
      if (!found) {
        const etag = makeEtag(sha256Hex(Buffer.from(`dir:${dir}`)));
        await db
          .insert(driveEntries)
          .values({
            driveId,
            path: dir,
            parentDir: parentDirOf(dir),
            entryType: 'dir',
            sizeBytes: 0,
            blobKey: null,
            contentSha256: null,
            etag,
            mode: 0o755,
            mtimeMs: nowMs,
          })
          .onConflictDoNothing();
        await db
          .insert(driveEntryVersions)
          .values({
            commitId,
            driveId,
            path: dir,
            op: 'mkdir',
            entryType: 'dir',
            sizeBytes: 0,
            blobKey: null,
            contentSha256: null,
            etag,
            mode: 0o755,
            mtimeMs: nowMs,
          })
          .onConflictDoNothing();
      }
    }
  }

  private async currentUsedBytes(driveId: string): Promise<number> {
    const [row] = await db
      .select({
        total: sql<number>`coalesce(sum(${driveEntries.sizeBytes}), 0)::bigint`,
      })
      .from(driveEntries)
      .where(and(eq(driveEntries.driveId, driveId), eq(driveEntries.entryType, 'file')));
    return Number(row?.total ?? 0);
  }

  private assertVolumeFits(usedBytes: number, delta: number, requested: number): void {
    const maxVolume = this.maxBytesPerVolumeFn();
    if (usedBytes + delta > maxVolume) {
      throw new DriveStorageError(
        403,
        `This project's Files are full: ${formatBytes(usedBytes)} of ${formatBytes(maxVolume)} used. Delete files you no longer need, then try again.`,
        'storage_limit_exceeded',
        { limit: 'volume_bytes', max: maxVolume, used: usedBytes, requested },
      );
    }
  }

  private assertFileFits(size: number): void {
    const maxFile = this.maxFileBytesFn();
    if (size > maxFile) {
      throw new DriveStorageError(
        413,
        `This file is ${formatBytes(size)}. A file must be at most ${formatBytes(maxFile)}.`,
        'file_too_large',
        { limit: 'file_bytes', max: maxFile, requested: size },
      );
    }
  }

  private async assertCommitExists(driveId: string, commitId: string): Promise<void> {
    if (!UUID_RE.test(commitId)) {
      throw new DriveStorageError(404, 'That version is no longer available', 'read_point_gone');
    }
    const [row] = await db
      .select({ commitId: driveCommits.commitId })
      .from(driveCommits)
      .where(and(eq(driveCommits.driveId, driveId), eq(driveCommits.commitId, commitId)))
      .limit(1);
    if (!row) {
      throw new DriveStorageError(404, 'That version is no longer available', 'read_point_gone');
    }
  }

  private async snapshotEntryAt(driveId: string, commitId: string, path: string): Promise<SnapshotRow | null> {
    await this.assertCommitExists(driveId, commitId);
    const rows = (await db.execute(sql`
      WITH RECURSIVE chain AS (
        SELECT commit_id, parent_id, 0 AS depth
        FROM kortix.drive_commits
        WHERE commit_id = ${commitId}::uuid AND drive_id = ${driveId}::uuid
        UNION ALL
        SELECT c.commit_id, c.parent_id, chain.depth + 1
        FROM kortix.drive_commits c
        JOIN chain ON c.commit_id = chain.parent_id
        WHERE c.drive_id = ${driveId}::uuid
      )
      SELECT v.path, v.op, v.entry_type, v.size_bytes, v.blob_key, v.content_sha256, v.etag, v.mode, v.mtime_ms
      FROM kortix.drive_entry_versions v
      JOIN chain ON v.commit_id = chain.commit_id
      WHERE v.drive_id = ${driveId}::uuid AND v.path = ${path}
      ORDER BY chain.depth ASC
      LIMIT 1
    `)) as unknown as SnapshotRow[];
    const row = rows[0];
    if (!row || row.op === 'delete') return null;
    return row;
  }

  private async snapshotTreeAt(driveId: string, commitId: string): Promise<SnapshotRow[]> {
    const rows = (await db.execute(sql`
      WITH RECURSIVE chain AS (
        SELECT commit_id, parent_id, 0 AS depth
        FROM kortix.drive_commits
        WHERE commit_id = ${commitId}::uuid AND drive_id = ${driveId}::uuid
        UNION ALL
        SELECT c.commit_id, c.parent_id, chain.depth + 1
        FROM kortix.drive_commits c
        JOIN chain ON c.commit_id = chain.parent_id
        WHERE c.drive_id = ${driveId}::uuid
      ),
      latest AS (
        SELECT DISTINCT ON (v.path)
          v.path, v.op, v.entry_type, v.size_bytes, v.blob_key, v.content_sha256, v.etag, v.mode, v.mtime_ms
        FROM kortix.drive_entry_versions v
        JOIN chain ON v.commit_id = chain.commit_id
        WHERE v.drive_id = ${driveId}::uuid
        ORDER BY v.path, chain.depth ASC
      )
      SELECT path, op, entry_type, size_bytes, blob_key, content_sha256, etag, mode, mtime_ms
      FROM latest
      WHERE op <> 'delete'
      ORDER BY path ASC
    `)) as unknown as SnapshotRow[];
    return rows;
  }

  async openVolume(
    volume: DriveVolume,
    _signal?: AbortSignal,
    _opts?: { preferShared?: boolean; create?: { type?: VolumeType } },
  ): Promise<VolumeInfo> {
    this.assertAvailable();
    return this.getVolume(volume);
  }

  async setRetention(_volume: DriveVolume, _retention: VolumeRetention): Promise<VolumeInfo> {
    throw new DriveStorageError(400, 'Retention setting is not supported on object drive storage', 'retention_unsupported');
  }

  async getVolume(volume: DriveVolume): Promise<VolumeInfo> {
    this.assertAvailable();
    const driveId = await this.resolveDriveId(volume);
    const [[stats], [head]] = await Promise.all([
      db
        .select({
          logicalBytes: sql<number>`coalesce(sum(${driveEntries.sizeBytes}) filter (where ${driveEntries.entryType} = 'file'), 0)::bigint`,
          fileCount: sql<number>`count(*) filter (where ${driveEntries.entryType} = 'file')::bigint`,
        })
        .from(driveEntries)
        .where(eq(driveEntries.driveId, driveId)),
      db
        .select({ commitId: driveCommits.commitId, createdAt: driveCommits.createdAt })
        .from(driveCommits)
        .where(eq(driveCommits.driveId, driveId))
        .orderBy(desc(driveCommits.createdAt))
        .limit(1),
    ]);
    return {
      id: `obj:${driveId}`,
      logical_bytes: Number(stats?.logicalBytes ?? 0),
      file_count: Number(stats?.fileCount ?? 0),
      last_commit_at: head ? head.createdAt.toISOString() : null,
      head_commit_id: head?.commitId ?? null,
      size_limit_bytes: this.maxBytesPerVolumeFn(),
      type: 'block',
    };
  }

  async deleteVolume(volume: DriveVolume): Promise<void> {
    this.assertAvailable();
    const [row] = await db
      .select({ driveId: drives.driveId })
      .from(drives)
      .where(eq(drives.platinumVolumeName, volume.name))
      .limit(1);
    if (row) {
      await db.delete(driveEntries).where(eq(driveEntries.driveId, row.driveId));
      await db.delete(driveCommits).where(eq(driveCommits.driveId, row.driveId));
      await db.delete(driveUploads).where(eq(driveUploads.driveId, row.driveId));
    }
    const prefix = this.volumePrefix(volume.name);
    const objects = await this.store.list(prefix, { maxPages: 100 });
    if (objects.length) {
      await this.store.remove(objects.map((o) => o.key));
    }
    bustVolumeListCache(volume.name);
  }

  async getVolumeHead(volume: DriveVolume): Promise<DriveVolumeHead> {
    this.assertAvailable();
    const driveId = await this.resolveDriveId(volume);
    const [head] = await db
      .select({ commitId: driveCommits.commitId })
      .from(driveCommits)
      .where(eq(driveCommits.driveId, driveId))
      .orderBy(desc(driveCommits.createdAt))
      .limit(1);
    const id = head?.commitId ?? null;
    return { token: id, commit: id };
  }

  async getVolumeFolderUsage(volume: DriveVolume, rawPath: string): Promise<{ bytes: number; complete: boolean } | null> {
    this.assertAvailable();
    const path = canonicalPath(rawPath);
    const driveId = await this.resolveDriveId(volume);
    if (path !== '/') {
      const [dir] = await db
        .select({ entryType: driveEntries.entryType })
        .from(driveEntries)
        .where(and(eq(driveEntries.driveId, driveId), eq(driveEntries.path, path)))
        .limit(1);
      if (!dir) return null;
      if (dir.entryType !== 'dir') return { bytes: 0, complete: true };
    }
    const whereClause =
      path === '/'
        ? and(eq(driveEntries.driveId, driveId), eq(driveEntries.entryType, 'file'))
        : and(
            eq(driveEntries.driveId, driveId),
            eq(driveEntries.entryType, 'file'),
            sql`${driveEntries.path} LIKE ${`${escapeLike(path)}/%`} ESCAPE '!'`,
          );
    const [row] = await db
      .select({ bytes: sql<number>`coalesce(sum(${driveEntries.sizeBytes}), 0)::bigint` })
      .from(driveEntries)
      .where(whereClause);
    return { bytes: Number(row?.bytes ?? 0), complete: true };
  }

  async getVolumeHealth(volume: DriveVolume): Promise<{ status: string; reason: string | null }> {
    this.assertAvailable();
    await this.resolveDriveId(volume);
    return { status: 'ok', reason: null };
  }

  async listFiles(volume: DriveVolume, path: string, recursive: boolean, _signal?: AbortSignal, at?: string): Promise<VolumeEntry[]> {
    const page = await this.listFilesPage(volume, path, { recursive, at });
    return page.entries;
  }

  async listFilesPage(
    volume: DriveVolume,
    rawPath: string,
    opts: { recursive: boolean; cursor?: string; signal?: AbortSignal; at?: string; limit?: number },
  ): Promise<{ entries: VolumeEntry[]; next_cursor: string | null }> {
    this.assertAvailable();
    const path = canonicalPath(rawPath);
    const driveId = await this.resolveDriveId(volume);
    const pageLimit = Math.max(1, Math.min(opts.limit ?? LIST_PAGE_LIMIT, LIST_PAGE_LIMIT));

    if (opts.at) {
      await this.assertCommitExists(driveId, opts.at);
      const tree = await this.snapshotTreeAt(driveId, opts.at);
      if (path !== '/') {
        const target = tree.find((r) => r.path === path);
        if (!target) throw new DriveStorageError(404, 'File or folder not found', 'path_not_found');
        if (target.entry_type !== 'dir') throw new DriveStorageError(409, 'That path is a file, not a folder', 'not_a_directory');
      }
      const prefix = path === '/' ? '/' : `${path}/`;
      const filtered = tree
        .filter((r) => {
          if (opts.recursive) {
            return path === '/' ? true : r.path.startsWith(prefix);
          }
          return parentDirOf(r.path) === path;
        })
        .filter((r) => !opts.cursor || r.path > opts.cursor);
      const hasMore = filtered.length > pageLimit;
      const pageRows = hasMore ? filtered.slice(0, pageLimit) : filtered;
      return {
        entries: pageRows.map((r) => ({
          path: r.path,
          type: r.entry_type === 'dir' ? 'dir' : 'file',
          size: Number(r.size_bytes ?? 0),
          mtime: Number(r.mtime_ms ?? 0),
        })),
        next_cursor: hasMore ? pageRows[pageRows.length - 1]!.path : null,
      };
    }

    if (path !== '/' && !opts.cursor) {
      const [target] = await db
        .select({ entryType: driveEntries.entryType })
        .from(driveEntries)
        .where(and(eq(driveEntries.driveId, driveId), eq(driveEntries.path, path)))
        .limit(1);
      if (!target) throw new DriveStorageError(404, 'File or folder not found', 'path_not_found');
      if (target.entryType !== 'dir') throw new DriveStorageError(409, 'That path is a file, not a folder', 'not_a_directory');
    }

    const conditions = [eq(driveEntries.driveId, driveId)];
    if (!opts.recursive) {
      conditions.push(eq(driveEntries.parentDir, path));
    } else if (path !== '/') {
      conditions.push(sql`${driveEntries.path} LIKE ${`${escapeLike(path)}/%`} ESCAPE '!'`);
    }
    if (opts.cursor) {
      conditions.push(sql`${driveEntries.path} > ${opts.cursor}`);
    }

    const rows = await db
      .select({
        path: driveEntries.path,
        entryType: driveEntries.entryType,
        sizeBytes: driveEntries.sizeBytes,
        mtimeMs: driveEntries.mtimeMs,
      })
      .from(driveEntries)
      .where(and(...conditions))
      .orderBy(driveEntries.path)
      .limit(pageLimit + 1);

    const hasMore = rows.length > pageLimit;
    const pageRows = hasMore ? rows.slice(0, pageLimit) : rows;
    return {
      entries: pageRows.map((r) => ({
        path: r.path,
        type: r.entryType === 'dir' ? 'dir' : 'file',
        size: Number(r.sizeBytes ?? 0),
        mtime: Number(r.mtimeMs ?? 0),
      })),
      next_cursor: hasMore ? pageRows[pageRows.length - 1]!.path : null,
    };
  }

  async readFile(volume: DriveVolume, rawPath: string, range?: string, at?: string, _signal?: AbortSignal): Promise<Response> {
    this.assertAvailable();
    const path = canonicalPath(rawPath);
    if (path === '/') throw new DriveStorageError(409, 'That path is a folder, not a file', 'not_a_file');
    const driveId = await this.resolveDriveId(volume);

    let entry: { entryType: string; sizeBytes: number; blobKey: string | null; etag: string } | null = null;
    if (at) {
      const snap = await this.snapshotEntryAt(driveId, at, path);
      if (snap) {
        entry = {
          entryType: snap.entry_type,
          sizeBytes: Number(snap.size_bytes ?? 0),
          blobKey: snap.blob_key,
          etag: snap.etag ?? `"${snap.content_sha256 ?? 'empty'}"`,
        };
      }
    } else {
      const [live] = await db
        .select({
          entryType: driveEntries.entryType,
          sizeBytes: driveEntries.sizeBytes,
          blobKey: driveEntries.blobKey,
          etag: driveEntries.etag,
        })
        .from(driveEntries)
        .where(and(eq(driveEntries.driveId, driveId), eq(driveEntries.path, path)))
        .limit(1);
      if (live) entry = live;
    }

    if (!entry) throw new DriveStorageError(404, 'File or folder not found', 'path_not_found');
    if (entry.entryType !== 'file') throw new DriveStorageError(409, 'That path is a folder, not a file', 'not_a_file');

    const totalSize = Number(entry.sizeBytes ?? 0);
    const headersBase: Record<string, string> = {
      etag: entry.etag,
      'content-type': 'application/octet-stream',
      'accept-ranges': 'bytes',
    };

    if (totalSize === 0 || !entry.blobKey) {
      if (range) {
        return new Response(null, { status: 416, headers: { etag: entry.etag, 'content-range': 'bytes */0' } });
      }
      return new Response(new Uint8Array(0), {
        status: 200,
        headers: { ...headersBase, 'content-length': '0' },
      });
    }

    if (range) {
      const parsed = parseByteRange(range, totalSize);
      if (!parsed) {
        return new Response(null, { status: 416, headers: { etag: entry.etag, 'content-range': `bytes */${totalSize}` } });
      }
      const expectedLen = parsed.end - parsed.start + 1;
      try {
        const res = await this.store.client().send(
          new GetObjectCommand({
            Bucket: this.store.bucket,
            Key: entry.blobKey,
            Range: `bytes=${parsed.start}-${parsed.end}`,
          }),
        );
        const bytes = await toBytes(res.Body);
        const slice =
          !res.ContentRange && bytes.byteLength > expectedLen
            ? bytes.subarray(parsed.start, parsed.end + 1)
            : bytes;
        return new Response(new Uint8Array(slice), {
          status: 206,
          headers: {
            ...headersBase,
            'content-range': `bytes ${parsed.start}-${parsed.end}/${totalSize}`,
            'content-length': String(slice.byteLength),
          },
        });
      } catch (err) {
        if (isS3RangeError(err)) {
          return new Response(null, { status: 416, headers: { etag: entry.etag, 'content-range': `bytes */${totalSize}` } });
        }
        if (isS3MissingError(err)) {
          throw new DriveStorageError(404, 'File or folder not found', 'path_not_found');
        }
        throw err;
      }
    }

    try {
      const res = await this.store.client().send(
        new GetObjectCommand({
          Bucket: this.store.bucket,
          Key: entry.blobKey,
        }),
      );
      const stream = toWebStream(res.Body);
      if (stream) {
        return new Response(stream, {
          status: 200,
          headers: { ...headersBase, 'content-length': String(totalSize) },
        });
      }
      const bytes = await toBytes(res.Body);
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: { ...headersBase, 'content-length': String(bytes.byteLength) },
      });
    } catch (err) {
      if (isS3MissingError(err)) {
        throw new DriveStorageError(404, 'File or folder not found', 'path_not_found');
      }
      throw err;
    }
  }

  async writeFile(
    volume: DriveVolume,
    rawPath: string,
    body: Uint8Array<ArrayBuffer>,
    opts: { overwrite: boolean; ifMatch?: string; mode?: number },
  ): Promise<{ path: string; size: number; version?: string; commit?: VolumeWriteCommit }> {
    this.assertAvailable();
    await assertDriveWritable(volume);
    const path = canonicalPath(rawPath);
    if (path === '/') throw new DriveStorageError(400, 'Invalid path', 'invalid_path');
    this.assertFileFits(body.byteLength);

    const driveId = await this.resolveDriveId(volume);
    const sha = sha256Hex(body);
    const etag = makeEtag(sha);
    const blobKey = body.byteLength > 0 ? this.blobKey(volume.name, sha) : null;
    if (blobKey) {
      await this.store.putIfAbsent({
        key: blobKey,
        body: Buffer.from(body.buffer, body.byteOffset, body.byteLength),
        contentType: 'application/octet-stream',
      });
    }

    const result = await withDbTransaction(async () => {
      await this.lockDrive(driveId);
      const [existing] = await db
        .select({
          entryType: driveEntries.entryType,
          sizeBytes: driveEntries.sizeBytes,
          etag: driveEntries.etag,
          mode: driveEntries.mode,
        })
        .from(driveEntries)
        .where(and(eq(driveEntries.driveId, driveId), eq(driveEntries.path, path)))
        .limit(1);

      if (existing?.entryType === 'dir') {
        throw new DriveStorageError(409, 'A folder with that name already exists', 'path_exists');
      }
      if (existing && !opts.overwrite) {
        throw new DriveStorageError(409, 'A file or folder with that name already exists', 'path_exists');
      }
      if (opts.ifMatch && (!existing || bareEtag(existing.etag) !== bareEtag(opts.ifMatch))) {
        throw new DriveStorageError(409, FILE_CHANGED_MESSAGE, 'file_changed');
      }

      const usedBytes = await this.currentUsedBytes(driveId);
      const delta = body.byteLength - (existing ? Number(existing.sizeBytes) : 0);
      this.assertVolumeFits(usedBytes, delta, body.byteLength);

      const { parentId, createdAt } = await this.nextCommitMeta(driveId);
      const nowMs = createdAt.getTime();
      const [commit] = await db
        .insert(driveCommits)
        .values({
          driveId,
          parentId,
          kind: 'api_write',
          authorKind: 'system',
          changedPaths: 1,
          deletedPaths: 0,
          createdAt,
        })
        .returning({ commitId: driveCommits.commitId });
      const commitId = commit!.commitId;

      await this.ensureAncestorDirs(driveId, path, commitId, nowMs);

      const mode = opts.mode !== undefined ? opts.mode & 0o7777 : (existing?.mode ?? 0o644);
      await db
        .insert(driveEntries)
        .values({
          driveId,
          path,
          parentDir: parentDirOf(path),
          entryType: 'file',
          sizeBytes: body.byteLength,
          blobKey,
          contentSha256: sha,
          etag,
          mode,
          mtimeMs: nowMs,
          updatedAt: createdAt,
        })
        .onConflictDoUpdate({
          target: [driveEntries.driveId, driveEntries.path],
          set: {
            parentDir: parentDirOf(path),
            entryType: 'file',
            sizeBytes: body.byteLength,
            blobKey,
            contentSha256: sha,
            etag,
            mode,
            mtimeMs: nowMs,
            updatedAt: createdAt,
          },
        });

      await db.insert(driveEntryVersions).values({
        commitId,
        driveId,
        path,
        op: 'put',
        entryType: 'file',
        sizeBytes: body.byteLength,
        blobKey,
        contentSha256: sha,
        etag,
        mode,
        mtimeMs: nowMs,
      });

      return {
        path,
        size: body.byteLength,
        version: etag,
        commit: { commit_id: commitId, outcome: 'fast' as const, head_commit_id: commitId },
      };
    });

    bustVolumeListCache(volume.name);
    return result;
  }

  async writeFiles(
    volume: DriveVolume,
    files: Array<{ path: string; bytes: Uint8Array<ArrayBuffer>; mode?: number }>,
    opts: { overwrite: boolean },
  ): Promise<VolumeWriteCommit | undefined> {
    if (!files.length) return undefined;
    this.assertAvailable();
    await assertDriveWritable(volume);
    const driveId = await this.resolveDriveId(volume);

    const prepared: Array<{ path: string; bytes: Uint8Array<ArrayBuffer>; sha: string; etag: string; blobKey: string | null; mode: number | undefined }> = [];
    const uploadedKeys = new Set<string>();
    for (const f of files) {
      const path = canonicalPath(f.path);
      if (path === '/') throw new DriveStorageError(400, 'Invalid path', 'invalid_path');
      this.assertFileFits(f.bytes.byteLength);
      const sha = sha256Hex(f.bytes);
      const etag = makeEtag(sha);
      const blobKey = f.bytes.byteLength > 0 ? this.blobKey(volume.name, sha) : null;
      if (blobKey && !uploadedKeys.has(blobKey)) {
        await this.store.putIfAbsent({
          key: blobKey,
          body: Buffer.from(f.bytes.buffer, f.bytes.byteOffset, f.bytes.byteLength),
          contentType: 'application/octet-stream',
        });
        uploadedKeys.add(blobKey);
      }
      prepared.push({ path, bytes: f.bytes, sha, etag, blobKey, mode: f.mode !== undefined ? f.mode & 0o7777 : undefined });
    }

    const commit = await withDbTransaction(async () => {
      await this.lockDrive(driveId);
      const existingRows = await db
        .select({
          path: driveEntries.path,
          entryType: driveEntries.entryType,
          sizeBytes: driveEntries.sizeBytes,
          mode: driveEntries.mode,
        })
        .from(driveEntries)
        .where(and(eq(driveEntries.driveId, driveId), inArray(driveEntries.path, prepared.map((p) => p.path))));
      const byPath = new Map(existingRows.map((r) => [r.path, r]));

      let delta = 0;
      let totalRequested = 0;
      for (const item of prepared) {
        const existing = byPath.get(item.path);
        if (existing?.entryType === 'dir') {
          throw new DriveStorageError(409, 'A folder with that name already exists', 'path_exists');
        }
        if (existing && !opts.overwrite) {
          throw new DriveStorageError(409, 'A file or folder with that name already exists', 'path_exists');
        }
        delta += item.bytes.byteLength - (existing ? Number(existing.sizeBytes) : 0);
        totalRequested += item.bytes.byteLength;
        item.mode = item.mode ?? existing?.mode ?? 0o644;
        byPath.set(item.path, { path: item.path, entryType: 'file', sizeBytes: item.bytes.byteLength, mode: item.mode });
      }
      const usedBytes = await this.currentUsedBytes(driveId);
      this.assertVolumeFits(usedBytes, delta, totalRequested);

      const { parentId, createdAt } = await this.nextCommitMeta(driveId);
      const nowMs = createdAt.getTime();
      const [created] = await db
        .insert(driveCommits)
        .values({
          driveId,
          parentId,
          kind: 'api_write',
          authorKind: 'system',
          changedPaths: prepared.length,
          deletedPaths: 0,
          createdAt,
        })
        .returning({ commitId: driveCommits.commitId });
      const commitId = created!.commitId;

      for (const item of prepared) {
        await this.ensureAncestorDirs(driveId, item.path, commitId, nowMs);
        await db
          .insert(driveEntries)
          .values({
            driveId,
            path: item.path,
            parentDir: parentDirOf(item.path),
            entryType: 'file',
            sizeBytes: item.bytes.byteLength,
            blobKey: item.blobKey,
            contentSha256: item.sha,
            etag: item.etag,
            mode: item.mode ?? 0o644,
            mtimeMs: nowMs,
            updatedAt: createdAt,
          })
          .onConflictDoUpdate({
            target: [driveEntries.driveId, driveEntries.path],
            set: {
              parentDir: parentDirOf(item.path),
              entryType: 'file',
              sizeBytes: item.bytes.byteLength,
              blobKey: item.blobKey,
              contentSha256: item.sha,
              etag: item.etag,
              mode: item.mode ?? 0o644,
              mtimeMs: nowMs,
              updatedAt: createdAt,
            },
          });
        await db
          .insert(driveEntryVersions)
          .values({
            commitId,
            driveId,
            path: item.path,
            op: 'put',
            entryType: 'file',
            sizeBytes: item.bytes.byteLength,
            blobKey: item.blobKey,
            contentSha256: item.sha,
            etag: item.etag,
            mode: item.mode ?? 0o644,
            mtimeMs: nowMs,
          })
          .onConflictDoUpdate({
            target: [driveEntryVersions.commitId, driveEntryVersions.path],
            set: {
              sizeBytes: item.bytes.byteLength,
              blobKey: item.blobKey,
              contentSha256: item.sha,
              etag: item.etag,
              mtimeMs: nowMs,
            },
          });
      }
      return { commit_id: commitId, outcome: 'fast' as const, head_commit_id: commitId };
    });

    bustVolumeListCache(volume.name);
    return commit;
  }

  async statFile(volume: DriveVolume, rawPath: string, at?: string, _opts?: { signal?: AbortSignal }): Promise<VolumeFileStat> {
    this.assertAvailable();
    const path = canonicalPath(rawPath);
    const driveId = await this.resolveDriveId(volume);
    if (path === '/') {
      if (at) await this.assertCommitExists(driveId, at);
      return { path: '/', type: 'dir', size: 0, mtime: 0, version: null, mode: 0o755 };
    }
    if (at) {
      const snap = await this.snapshotEntryAt(driveId, at, path);
      if (!snap) throw new DriveStorageError(404, 'File or folder not found', 'path_not_found');
      return {
        path: snap.path,
        type: snap.entry_type === 'dir' ? 'dir' : 'file',
        size: Number(snap.size_bytes ?? 0),
        mtime: Number(snap.mtime_ms ?? 0),
        version: snap.etag ?? null,
        mode: Number(snap.mode ?? 0o644),
      };
    }
    const [row] = await db
      .select({
        path: driveEntries.path,
        entryType: driveEntries.entryType,
        sizeBytes: driveEntries.sizeBytes,
        mtimeMs: driveEntries.mtimeMs,
        etag: driveEntries.etag,
        mode: driveEntries.mode,
      })
      .from(driveEntries)
      .where(and(eq(driveEntries.driveId, driveId), eq(driveEntries.path, path)))
      .limit(1);
    if (!row) throw new DriveStorageError(404, 'File or folder not found', 'path_not_found');
    return {
      path: row.path,
      type: row.entryType === 'dir' ? 'dir' : 'file',
      size: Number(row.sizeBytes ?? 0),
      mtime: Number(row.mtimeMs ?? 0),
      version: row.etag,
      mode: row.mode,
    };
  }

  async makeFolder(volume: DriveVolume, rawPath: string): Promise<void> {
    this.assertAvailable();
    await assertDriveWritable(volume);
    const path = canonicalPath(rawPath);
    if (path === '/') return;
    const driveId = await this.resolveDriveId(volume);

    await withDbTransaction(async () => {
      await this.lockDrive(driveId);
      const [existing] = await db
        .select({ entryType: driveEntries.entryType })
        .from(driveEntries)
        .where(and(eq(driveEntries.driveId, driveId), eq(driveEntries.path, path)))
        .limit(1);
      if (existing) {
        if (existing.entryType === 'dir') return;
        throw new DriveStorageError(409, 'A file with that name already exists', 'path_exists');
      }

      const { parentId, createdAt } = await this.nextCommitMeta(driveId);
      const nowMs = createdAt.getTime();
      const [commit] = await db
        .insert(driveCommits)
        .values({
          driveId,
          parentId,
          kind: 'api_write',
          authorKind: 'system',
          changedPaths: 1,
          deletedPaths: 0,
          createdAt,
        })
        .returning({ commitId: driveCommits.commitId });
      const commitId = commit!.commitId;

      await this.ensureAncestorDirs(driveId, path, commitId, nowMs);

      const etag = makeEtag(sha256Hex(Buffer.from(`dir:${path}`)));
      await db.insert(driveEntries).values({
        driveId,
        path,
        parentDir: parentDirOf(path),
        entryType: 'dir',
        sizeBytes: 0,
        blobKey: null,
        contentSha256: null,
        etag,
        mode: 0o755,
        mtimeMs: nowMs,
        updatedAt: createdAt,
      });
      await db.insert(driveEntryVersions).values({
        commitId,
        driveId,
        path,
        op: 'mkdir',
        entryType: 'dir',
        sizeBytes: 0,
        blobKey: null,
        contentSha256: null,
        etag,
        mode: 0o755,
        mtimeMs: nowMs,
      });
    });

    bustVolumeListCache(volume.name);
  }

  async moveFile(volume: DriveVolume, rawSrc: string, rawDst: string): Promise<void> {
    this.assertAvailable();
    await assertDriveWritable(volume);
    const src = canonicalPath(rawSrc);
    const dst = canonicalPath(rawDst);
    if (src === '/' || dst === '/' || dst === src || dst.startsWith(`${src}/`)) {
      throw new DriveStorageError(400, 'Invalid path', 'invalid_path');
    }
    const driveId = await this.resolveDriveId(volume);

    await withDbTransaction(async () => {
      await this.lockDrive(driveId);
      const [source] = await db
        .select()
        .from(driveEntries)
        .where(and(eq(driveEntries.driveId, driveId), eq(driveEntries.path, src)))
        .limit(1);
      if (!source) throw new DriveStorageError(404, 'File or folder not found', 'path_not_found');

      const [dest] = await db
        .select({ path: driveEntries.path })
        .from(driveEntries)
        .where(and(eq(driveEntries.driveId, driveId), eq(driveEntries.path, dst)))
        .limit(1);
      if (dest) throw new DriveStorageError(409, 'A file or folder with that name already exists', 'path_exists');

      const descendants =
        source.entryType === 'dir'
          ? await db
              .select()
              .from(driveEntries)
              .where(and(eq(driveEntries.driveId, driveId), sql`${driveEntries.path} LIKE ${`${escapeLike(src)}/%`} ESCAPE '!'`))
          : [];
      const moving = [source, ...descendants];

      const { parentId, createdAt } = await this.nextCommitMeta(driveId);
      const nowMs = createdAt.getTime();
      const [commit] = await db
        .insert(driveCommits)
        .values({
          driveId,
          parentId,
          kind: 'api_write',
          authorKind: 'system',
          changedPaths: moving.length,
          deletedPaths: moving.length,
          createdAt,
        })
        .returning({ commitId: driveCommits.commitId });
      const commitId = commit!.commitId;

      await this.ensureAncestorDirs(driveId, dst, commitId, nowMs);

      await db.delete(driveEntries).where(and(eq(driveEntries.driveId, driveId), inArray(driveEntries.path, moving.map((m) => m.path))));

      for (const entry of moving) {
        const nextPath = `${dst}${entry.path.slice(src.length)}`;
        await db.insert(driveEntryVersions).values({
          commitId,
          driveId,
          path: entry.path,
          op: 'delete',
          entryType: entry.entryType,
          sizeBytes: 0,
          blobKey: null,
          contentSha256: null,
          etag: null,
          mode: entry.mode,
          mtimeMs: nowMs,
        });
        await db.insert(driveEntries).values({
          driveId,
          path: nextPath,
          parentDir: parentDirOf(nextPath),
          entryType: entry.entryType,
          sizeBytes: entry.sizeBytes,
          blobKey: entry.blobKey,
          contentSha256: entry.contentSha256,
          etag: entry.etag,
          mode: entry.mode,
          mtimeMs: entry.mtimeMs,
          updatedAt: createdAt,
        });
        await db.insert(driveEntryVersions).values({
          commitId,
          driveId,
          path: nextPath,
          op: entry.entryType === 'dir' ? 'mkdir' : 'put',
          entryType: entry.entryType,
          sizeBytes: entry.sizeBytes,
          blobKey: entry.blobKey,
          contentSha256: entry.contentSha256,
          etag: entry.etag,
          mode: entry.mode,
          mtimeMs: entry.mtimeMs,
        });
      }
    });

    bustVolumeListCache(volume.name);
  }

  async removeFile(volume: DriveVolume, rawPath: string, recursive: boolean): Promise<void> {
    this.assertAvailable();
    await assertDriveWritable(volume);
    const path = canonicalPath(rawPath);
    if (path === '/') throw new DriveStorageError(400, 'Invalid path', 'invalid_path');
    const driveId = await this.resolveDriveId(volume);

    await withDbTransaction(async () => {
      await this.lockDrive(driveId);
      const [target] = await db
        .select()
        .from(driveEntries)
        .where(and(eq(driveEntries.driveId, driveId), eq(driveEntries.path, path)))
        .limit(1);
      if (!target) throw new DriveStorageError(404, 'File or folder not found', 'path_not_found');

      const descendants =
        target.entryType === 'dir'
          ? await db
              .select()
              .from(driveEntries)
              .where(and(eq(driveEntries.driveId, driveId), sql`${driveEntries.path} LIKE ${`${escapeLike(path)}/%`} ESCAPE '!'`))
          : [];
      if (target.entryType === 'dir' && !recursive && descendants.length > 0) {
        throw new DriveStorageError(409, 'Directory not empty', 'dir_not_empty');
      }

      const removed = [target, ...descendants];
      const { parentId, createdAt } = await this.nextCommitMeta(driveId);
      const nowMs = createdAt.getTime();
      const [commit] = await db
        .insert(driveCommits)
        .values({
          driveId,
          parentId,
          kind: 'api_write',
          authorKind: 'system',
          changedPaths: 0,
          deletedPaths: removed.length,
          createdAt,
        })
        .returning({ commitId: driveCommits.commitId });
      const commitId = commit!.commitId;

      await db.delete(driveEntries).where(and(eq(driveEntries.driveId, driveId), inArray(driveEntries.path, removed.map((r) => r.path))));

      for (const item of removed) {
        await db.insert(driveEntryVersions).values({
          commitId,
          driveId,
          path: item.path,
          op: 'delete',
          entryType: item.entryType,
          sizeBytes: 0,
          blobKey: null,
          contentSha256: null,
          etag: null,
          mode: item.mode,
          mtimeMs: nowMs,
        });
      }
    });

    bustVolumeListCache(volume.name);
  }

  private async sweepExpiredUploads(driveId: string, volumeName: string): Promise<void> {
    try {
      const expired = await db
        .delete(driveUploads)
        .where(and(eq(driveUploads.driveId, driveId), lt(driveUploads.expiresAt, new Date())))
        .returning({ uploadId: driveUploads.uploadId });
      for (const row of expired) {
        const prefix = `${this.volumePrefix(volumeName)}uploads/${row.uploadId}/`;
        const objects = await this.store.list(prefix, { maxPages: 10 });
        if (objects.length) await this.store.remove(objects.map((o) => o.key));
      }
    } catch (err) {
      logger.warn(`[drives] sweeping expired uploads for ${volumeName} failed`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async planUpload(volume: DriveVolume, rawPlan: unknown): Promise<{ upload_id: string; missing: string[]; expires_at: string }> {
    this.assertAvailable();
    await assertDriveWritable(volume);
    const plan = parseUploadPlan(rawPlan, this.maxFileBytesFn());
    const driveId = await this.resolveDriveId(volume);

    void this.sweepExpiredUploads(driveId, volume.name);

    const uniqueShas = [...new Set(plan.files.flatMap((f) => f.blocks))];
    // Single-block files (<= 1 MiB) have chunk SHA-256 === whole-file SHA-256,
    // so an existing immutable blob in `blobs/<sha>` satisfies the block without re-upload.
    const singleBlockShas = new Set(plan.files.filter((f) => f.blocks.length === 1).map((f) => f.blocks[0]!));
    const missing: string[] = [];
    for (const sha of uniqueShas) {
      if (singleBlockShas.has(sha)) {
        const existing = await this.store.head(this.blobKey(volume.name, sha)).catch(() => null);
        if (existing) continue;
      }
      missing.push(sha);
    }

    const uploadId = `obj-${crypto.randomUUID()}`;
    const expiresAt = new Date(Date.now() + UPLOAD_TTL_MS);
    await db.insert(driveUploads).values({
      uploadId,
      driveId,
      planJson: { files: plan.files, overwrite: plan.overwrite, ...(plan.dirs.length ? { dirs: plan.dirs } : {}) } as DriveUploadPlanRecord,
      receivedBlocks: {},
      expiresAt,
    });

    return {
      upload_id: uploadId,
      missing,
      expires_at: expiresAt.toISOString(),
    };
  }

  async putUploadBlock(volume: DriveVolume, uploadId: string, sha: string, body: Uint8Array<ArrayBuffer>): Promise<void> {
    this.assertAvailable();
    if (!SHA256_RE.test(sha)) throw new DriveStorageError(400, 'A block is named by its lowercase sha256', 'invalid_block');
    if (body.byteLength > BLOCK_BYTES) throw new DriveStorageError(400, 'A block is at most 1 MiB', 'block_too_large');
    if (sha256Hex(body) !== sha) {
      throw new DriveStorageError(400, 'The block does not match its sha256', 'block_mismatch');
    }

    const driveId = await this.resolveDriveId(volume);
    const [upload] = await db
      .select()
      .from(driveUploads)
      .where(and(eq(driveUploads.uploadId, uploadId), eq(driveUploads.driveId, driveId)))
      .limit(1);
    if (!upload || upload.expiresAt.getTime() < Date.now()) {
      throw new DriveStorageError(404, 'Upload not found', 'upload_not_found');
    }
    if (!upload.planJson.files.some((f) => f.blocks.includes(sha))) {
      throw new DriveStorageError(400, 'The upload plan does not name this block', 'block_not_in_plan');
    }

    await this.store.put(
      this.uploadBlockKey(volume.name, uploadId, sha),
      Buffer.from(body.buffer, body.byteOffset, body.byteLength),
      'application/octet-stream',
    );

    const patch = JSON.stringify({ [sha]: body.byteLength });
    await db
      .update(driveUploads)
      .set({
        receivedBlocks: sql`coalesce(${driveUploads.receivedBlocks}, '{}'::jsonb) || ${patch}::jsonb`,
      })
      .where(eq(driveUploads.uploadId, uploadId));
  }

  private async readBlockBytes(volumeName: string, uploadId: string, sha: string, singleBlock: boolean): Promise<Uint8Array> {
    const staged = await this.store.getBytes(this.uploadBlockKey(volumeName, uploadId, sha));
    if (staged) return staged;
    if (singleBlock) {
      const existing = await this.store.getBytes(this.blobKey(volumeName, sha));
      if (existing) return existing;
    }
    throw new DriveStorageError(409, 'Some blocks of the upload were not sent. Send them, then commit again.', 'upload_incomplete');
  }

  private async assembleBlob(volumeName: string, uploadId: string, blocks: string[], totalSize: number): Promise<{ sha: string; blobKey: string | null }> {
    if (totalSize === 0 || !blocks.length) {
      return { sha: sha256Hex(new Uint8Array(0)), blobKey: null };
    }
    if (blocks.length === 1) {
      const sha = blocks[0]!;
      const blobKey = this.blobKey(volumeName, sha);
      const head = await this.store.head(blobKey);
      if (!head) {
        const bytes = await this.readBlockBytes(volumeName, uploadId, sha, true);
        if (bytes.byteLength !== totalSize) {
          throw new DriveStorageError(400, 'Uploaded block size does not match plan', 'upload_size_mismatch');
        }
        await this.store.putIfAbsent({
          key: blobKey,
          body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
          contentType: 'application/octet-stream',
        });
      }
      return { sha, blobKey };
    }

    if (totalSize <= MULTIPART_THRESHOLD_BYTES) {
      const assembled = new Uint8Array(totalSize);
      let offset = 0;
      for (const sha of blocks) {
        const part = await this.readBlockBytes(volumeName, uploadId, sha, false);
        if (offset + part.byteLength > totalSize) {
          throw new DriveStorageError(400, 'Uploaded block size does not match plan', 'upload_size_mismatch');
        }
        assembled.set(part, offset);
        offset += part.byteLength;
      }
      if (offset !== totalSize) {
        throw new DriveStorageError(409, 'Some blocks of the upload were not sent. Send them, then commit again.', 'upload_incomplete');
      }
      const wholeSha = sha256Hex(assembled);
      const blobKey = this.blobKey(volumeName, wholeSha);
      await this.store.putIfAbsent({
        key: blobKey,
        body: Buffer.from(assembled.buffer, assembled.byteOffset, assembled.byteLength),
        contentType: 'application/octet-stream',
      });
      return { sha: wholeSha, blobKey };
    }

    // Streaming pass 1: compute whole-file SHA-256 with bounded 1 MiB RAM.
    const hasher = createHash('sha256');
    let seen = 0;
    for (const sha of blocks) {
      const part = await this.readBlockBytes(volumeName, uploadId, sha, false);
      hasher.update(part);
      seen += part.byteLength;
    }
    if (seen !== totalSize) {
      throw new DriveStorageError(409, 'Some blocks of the upload were not sent. Send them, then commit again.', 'upload_incomplete');
    }
    const wholeSha = hasher.digest('hex');
    const blobKey = this.blobKey(volumeName, wholeSha);
    if (await this.store.head(blobKey)) {
      return { sha: wholeSha, blobKey };
    }

    // Streaming pass 2: multipart upload with <= 5 MiB part buffer.
    const client = this.store.client();
    const created = await client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.store.bucket,
        Key: blobKey,
        ContentType: 'application/octet-stream',
      }),
    );
    const mpuId = created.UploadId;
    if (!mpuId) throw new DriveStorageError(503, 'Drive storage is unavailable, try again shortly', 'drive_storage_unavailable');
    const parts: Array<{ PartNumber: number; ETag: string }> = [];
    let partBuffer: Uint8Array[] = [];
    let bufferedBytes = 0;
    let partNumber = 1;
    const flushPart = async () => {
      if (!bufferedBytes) return;
      const body = Buffer.concat(partBuffer.map((b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength)), bufferedBytes);
      const res = await client.send(
        new UploadPartCommand({
          Bucket: this.store.bucket,
          Key: blobKey,
          UploadId: mpuId,
          PartNumber: partNumber,
          Body: body,
        }),
      );
      parts.push({ PartNumber: partNumber, ETag: res.ETag ?? '' });
      partNumber += 1;
      partBuffer = [];
      bufferedBytes = 0;
    };
    try {
      for (const sha of blocks) {
        const chunk = await this.readBlockBytes(volumeName, uploadId, sha, false);
        partBuffer.push(chunk);
        bufferedBytes += chunk.byteLength;
        if (bufferedBytes >= MULTIPART_PART_BYTES) await flushPart();
      }
      await flushPart();
      await client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.store.bucket,
          Key: blobKey,
          UploadId: mpuId,
          MultipartUpload: { Parts: parts },
        }),
      );
    } catch (err) {
      await client.send(new AbortMultipartUploadCommand({ Bucket: this.store.bucket, Key: blobKey, UploadId: mpuId })).catch(() => undefined);
      throw err;
    }
    return { sha: wholeSha, blobKey };
  }

  async commitUpload(
    volume: DriveVolume,
    uploadId: string,
    _body?: Record<string, unknown>,
  ): Promise<{ outcome: 'fast'; commit_id: string; head_commit_id: string; files: number }> {
    this.assertAvailable();
    await assertDriveWritable(volume);
    const driveId = await this.resolveDriveId(volume);

    const [upload] = await db
      .select()
      .from(driveUploads)
      .where(and(eq(driveUploads.uploadId, uploadId), eq(driveUploads.driveId, driveId)))
      .limit(1);
    if (!upload || upload.expiresAt.getTime() < Date.now()) {
      throw new DriveStorageError(404, 'Upload not found', 'upload_not_found');
    }

    const plan = upload.planJson as ParsedUploadPlan;
    const received = upload.receivedBlocks ?? {};
    for (const f of plan.files) {
      let sum = 0;
      for (const sha of f.blocks) {
        let len = received[sha];
        if (len === undefined && f.blocks.length === 1) {
          const head = await this.store.head(this.blobKey(volume.name, sha)).catch(() => null);
          if (head) len = head.bytes;
        }
        if (len === undefined) {
          throw new DriveStorageError(409, 'Some blocks of the upload were not sent. Send them, then commit again.', 'upload_incomplete');
        }
        sum += len;
      }
      if (sum !== f.size) {
        throw new DriveStorageError(409, 'Some blocks of the upload were not sent. Send them, then commit again.', 'upload_incomplete');
      }
    }

    const assembledFiles: Array<{
      path: string;
      size: number;
      sha: string;
      etag: string;
      blobKey: string | null;
      mode: number;
      mtimeMs?: number;
    }> = [];
    for (const f of plan.files) {
      const { sha, blobKey } = await this.assembleBlob(volume.name, uploadId, f.blocks, f.size);
      assembledFiles.push({
        path: f.path,
        size: f.size,
        sha,
        etag: makeEtag(sha),
        blobKey,
        mode: f.mode ?? 0o644,
        mtimeMs: f.mtime,
      });
    }

    const stagedKeys = [...new Set(plan.files.flatMap((f) => f.blocks))].map((sha) => this.uploadBlockKey(volume.name, uploadId, sha));

    const result = await withDbTransaction(async () => {
      await this.lockDrive(driveId);
      const [stillPresent] = await db
        .select({ uploadId: driveUploads.uploadId })
        .from(driveUploads)
        .where(and(eq(driveUploads.uploadId, uploadId), eq(driveUploads.driveId, driveId)))
        .limit(1);
      if (!stillPresent) {
        throw new DriveStorageError(404, 'Upload not found', 'upload_not_found');
      }

      const paths = assembledFiles.map((f) => f.path);
      const existingRows = paths.length
        ? await db
            .select({ path: driveEntries.path, entryType: driveEntries.entryType, sizeBytes: driveEntries.sizeBytes })
            .from(driveEntries)
            .where(and(eq(driveEntries.driveId, driveId), inArray(driveEntries.path, paths)))
        : [];
      const byPath = new Map(existingRows.map((r) => [r.path, r]));

      let delta = 0;
      let totalRequested = 0;
      for (const f of assembledFiles) {
        const existing = byPath.get(f.path);
        if (existing?.entryType === 'dir') {
          throw new DriveStorageError(409, 'A folder with that name already exists', 'path_exists');
        }
        if (existing && !plan.overwrite) {
          throw new DriveStorageError(409, 'A file or folder with that name already exists', 'path_exists');
        }
        delta += f.size - (existing ? Number(existing.sizeBytes) : 0);
        totalRequested += f.size;
      }

      const usedBytes = await this.currentUsedBytes(driveId);
      this.assertVolumeFits(usedBytes, delta, totalRequested);

      const { parentId, createdAt } = await this.nextCommitMeta(driveId);
      const nowMs = createdAt.getTime();
      const [created] = await db
        .insert(driveCommits)
        .values({
          driveId,
          parentId,
          kind: 'api_write',
          authorKind: 'system',
          changedPaths: assembledFiles.length + (plan.dirs?.length ?? 0),
          deletedPaths: 0,
          createdAt,
        })
        .returning({ commitId: driveCommits.commitId });
      const commitId = created!.commitId;

      for (const dir of plan.dirs ?? []) {
        await this.ensureAncestorDirs(driveId, dir, commitId, nowMs);
        const dirEtag = makeEtag(sha256Hex(Buffer.from(`dir:${dir}`)));
        await db
          .insert(driveEntries)
          .values({
            driveId,
            path: dir,
            parentDir: parentDirOf(dir),
            entryType: 'dir',
            sizeBytes: 0,
            blobKey: null,
            contentSha256: null,
            etag: dirEtag,
            mode: 0o755,
            mtimeMs: nowMs,
            updatedAt: createdAt,
          })
          .onConflictDoNothing();
        await db
          .insert(driveEntryVersions)
          .values({
            commitId,
            driveId,
            path: dir,
            op: 'mkdir',
            entryType: 'dir',
            sizeBytes: 0,
            blobKey: null,
            contentSha256: null,
            etag: dirEtag,
            mode: 0o755,
            mtimeMs: nowMs,
          })
          .onConflictDoNothing();
      }

      for (const f of assembledFiles) {
        await this.ensureAncestorDirs(driveId, f.path, commitId, nowMs);
        const mtime = f.mtimeMs ?? nowMs;
        await db
          .insert(driveEntries)
          .values({
            driveId,
            path: f.path,
            parentDir: parentDirOf(f.path),
            entryType: 'file',
            sizeBytes: f.size,
            blobKey: f.blobKey,
            contentSha256: f.sha,
            etag: f.etag,
            mode: f.mode,
            mtimeMs: mtime,
            updatedAt: createdAt,
          })
          .onConflictDoUpdate({
            target: [driveEntries.driveId, driveEntries.path],
            set: {
              parentDir: parentDirOf(f.path),
              entryType: 'file',
              sizeBytes: f.size,
              blobKey: f.blobKey,
              contentSha256: f.sha,
              etag: f.etag,
              mode: f.mode,
              mtimeMs: mtime,
              updatedAt: createdAt,
            },
          });
        await db.insert(driveEntryVersions).values({
          commitId,
          driveId,
          path: f.path,
          op: 'put',
          entryType: 'file',
          sizeBytes: f.size,
          blobKey: f.blobKey,
          contentSha256: f.sha,
          etag: f.etag,
          mode: f.mode,
          mtimeMs: mtime,
        });
      }

      await db.delete(driveUploads).where(eq(driveUploads.uploadId, uploadId));
      return {
        outcome: 'fast' as const,
        commit_id: commitId,
        head_commit_id: commitId,
        files: assembledFiles.length,
      };
    });

    bustVolumeListCache(volume.name);
    if (stagedKeys.length) {
      void this.store.remove(stagedKeys).catch((err) =>
        logger.warn(`[drives] failed to clean up staged blocks for upload ${uploadId}`, {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    return result;
  }

  async cancelUpload(volume: DriveVolume, uploadId: string): Promise<void> {
    this.assertAvailable();
    await assertDriveWritable(volume);
    const driveId = await this.resolveDriveId(volume);
    await db.delete(driveUploads).where(and(eq(driveUploads.uploadId, uploadId), eq(driveUploads.driveId, driveId)));
  }

  async listCommits(
    volume: DriveVolume,
    limit = 100,
    opts: { includeSide?: boolean; before?: string; signal?: AbortSignal } = {},
  ): Promise<VolumeCommit[]> {
    this.assertAvailable();
    const driveId = await this.resolveDriveId(volume);
    const bounded = Math.max(1, Math.min(limit, 500));

    let beforeAt: Date | null = null;
    if (opts.before) {
      if (!UUID_RE.test(opts.before)) return [];
      const [ref] = await db
        .select({ createdAt: driveCommits.createdAt })
        .from(driveCommits)
        .where(and(eq(driveCommits.driveId, driveId), eq(driveCommits.commitId, opts.before)))
        .limit(1);
      if (!ref) return [];
      beforeAt = ref.createdAt;
    }

    const rows = await db
      .select()
      .from(driveCommits)
      .where(beforeAt ? and(eq(driveCommits.driveId, driveId), lt(driveCommits.createdAt, beforeAt)) : eq(driveCommits.driveId, driveId))
      .orderBy(desc(driveCommits.createdAt))
      .limit(bounded);

    return rows.map((r) => ({
      id: r.commitId,
      kind: r.kind,
      author: { kind: r.authorKind, id: r.authorId ?? null },
      created_at: r.createdAt.toISOString(),
      on_head: true,
      parent_id: r.parentId ?? null,
      stats: { changed_paths: r.changedPaths, deleted_paths: r.deletedPaths },
    }));
  }

  async getCommit(volume: DriveVolume, commitId: string, _opts?: { signal?: AbortSignal }): Promise<VolumeCommit> {
    this.assertAvailable();
    const driveId = await this.resolveDriveId(volume);
    if (!UUID_RE.test(commitId)) {
      throw new DriveStorageError(404, 'File or folder not found', 'commit_not_found');
    }
    const [r] = await db
      .select()
      .from(driveCommits)
      .where(and(eq(driveCommits.driveId, driveId), eq(driveCommits.commitId, commitId)))
      .limit(1);
    if (!r) throw new DriveStorageError(404, 'File or folder not found', 'commit_not_found');
    return {
      id: r.commitId,
      kind: r.kind,
      author: { kind: r.authorKind, id: r.authorId ?? null },
      created_at: r.createdAt.toISOString(),
      on_head: true,
      parent_id: r.parentId ?? null,
      stats: { changed_paths: r.changedPaths, deleted_paths: r.deletedPaths },
    };
  }

  async commitChangedPaths(
    volume: DriveVolume,
    to: string,
  ): Promise<string[]> {
    this.assertAvailable();
    const driveId = await this.resolveDriveId(volume);
    await this.assertCommitExists(driveId, to);
    const rows = await db
      .select({ path: driveEntryVersions.path })
      .from(driveEntryVersions)
      .where(and(eq(driveEntryVersions.driveId, driveId), eq(driveEntryVersions.commitId, to)));
    return [...new Set(rows.map((r) => r.path.replace(/^\/+/, '')))];
  }

  async commitFirstChangedPaths(
    volume: DriveVolume,
    to: string,
    opts: { limit: number },
  ): Promise<{ paths: string[]; more: boolean }> {
    this.assertAvailable();
    const driveId = await this.resolveDriveId(volume);
    await this.assertCommitExists(driveId, to);
    const rows = await db
      .select({ path: driveEntryVersions.path })
      .from(driveEntryVersions)
      .where(and(eq(driveEntryVersions.driveId, driveId), eq(driveEntryVersions.commitId, to)))
      .limit(opts.limit + 1);
    const more = rows.length > opts.limit;
    const paths = [...new Set(rows.slice(0, opts.limit).map((r) => r.path.replace(/^\/+/, '')))];
    return { paths, more };
  }

  async *changesBetween(
    volume: DriveVolume,
    from: string,
    to: string,
  ): AsyncGenerator<VolumeChange> {
    this.assertAvailable();
    const driveId = await this.resolveDriveId(volume);
    await this.assertCommitExists(driveId, from);
    await this.assertCommitExists(driveId, to);
    const [beforeRows, afterRows] = await Promise.all([
      this.snapshotTreeAt(driveId, from),
      this.snapshotTreeAt(driveId, to),
    ]);
    const beforeMap = new Map(beforeRows.map((r) => [r.path.replace(/^\/+/, ''), r]));
    const afterMap = new Map(afterRows.map((r) => [r.path.replace(/^\/+/, ''), r]));
    const allPaths = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();
    const toSide = (r: SnapshotRow | undefined) =>
      r
        ? {
            type: (r.entry_type === 'dir' ? 'dir' : 'file') as 'file' | 'dir',
            size: Number(r.size_bytes ?? 0),
            mode: Number(r.mode ?? 0o644),
            mtime: Number(r.mtime_ms ?? 0),
          }
        : null;
    for (const path of allPaths) {
      const b = beforeMap.get(path);
      const a = afterMap.get(path);
      if (b && !a) {
        yield { status: 'deleted', path, old_path: null, type: b.entry_type === 'dir' ? 'dir' : 'file', before: toSide(b), after: null };
      } else if (!b && a) {
        yield { status: 'added', path, old_path: null, type: a.entry_type === 'dir' ? 'dir' : 'file', before: null, after: toSide(a) };
      } else if (b && a && (b.content_sha256 !== a.content_sha256 || b.entry_type !== a.entry_type || b.mode !== a.mode)) {
        yield { status: 'modified', path, old_path: null, type: a.entry_type === 'dir' ? 'dir' : 'file', before: toSide(b), after: toSide(a) };
      }
    }
  }

  async restoreVolume(volume: DriveVolume, to: string, _said?: VolumeAttribution): Promise<VolumeCommit | undefined> {
    this.assertAvailable();
    await assertDriveWritable(volume);
    const driveId = await this.resolveDriveId(volume);
    await this.assertCommitExists(driveId, to);

    const restored = await withDbTransaction(async () => {
      await this.lockDrive(driveId);
      const targetRows = await this.snapshotTreeAt(driveId, to);
      const currentRows = await db
        .select({ path: driveEntries.path, entryType: driveEntries.entryType, mode: driveEntries.mode })
        .from(driveEntries)
        .where(eq(driveEntries.driveId, driveId));

      const targetPaths = new Set(targetRows.map((r) => r.path));
      const deletedRows = currentRows.filter((r) => !targetPaths.has(r.path));

      const { parentId, createdAt } = await this.nextCommitMeta(driveId);
      const nowMs = createdAt.getTime();
      const [created] = await db
        .insert(driveCommits)
        .values({
          driveId,
          parentId,
          kind: 'restore',
          authorKind: 'system',
          changedPaths: targetRows.length,
          deletedPaths: deletedRows.length,
          createdAt,
        })
        .returning({ commitId: driveCommits.commitId });
      const commitId = created!.commitId;

      await db.delete(driveEntries).where(eq(driveEntries.driveId, driveId));

      for (const r of targetRows) {
        await db.insert(driveEntries).values({
          driveId,
          path: r.path,
          parentDir: parentDirOf(r.path),
          entryType: r.entry_type,
          sizeBytes: Number(r.size_bytes ?? 0),
          blobKey: r.blob_key,
          contentSha256: r.content_sha256,
          etag: r.etag ?? makeEtag(r.content_sha256 ?? 'restored'),
          mode: Number(r.mode ?? 0o644),
          mtimeMs: Number(r.mtime_ms ?? nowMs),
          updatedAt: createdAt,
        });
        await db.insert(driveEntryVersions).values({
          commitId,
          driveId,
          path: r.path,
          op: r.entry_type === 'dir' ? 'mkdir' : 'put',
          entryType: r.entry_type,
          sizeBytes: Number(r.size_bytes ?? 0),
          blobKey: r.blob_key,
          contentSha256: r.content_sha256,
          etag: r.etag,
          mode: Number(r.mode ?? 0o644),
          mtimeMs: Number(r.mtime_ms ?? nowMs),
        });
      }

      for (const del of deletedRows) {
        await db.insert(driveEntryVersions).values({
          commitId,
          driveId,
          path: del.path,
          op: 'delete',
          entryType: del.entryType,
          sizeBytes: 0,
          blobKey: null,
          contentSha256: null,
          etag: null,
          mode: del.mode,
          mtimeMs: nowMs,
        });
      }

      return {
        id: commitId,
        kind: 'restore',
        author: { kind: 'system', id: null },
        created_at: createdAt.toISOString(),
        on_head: true,
        parent_id: parentId ?? null,
        stats: { changed_paths: targetRows.length, deleted_paths: deletedRows.length },
      } satisfies VolumeCommit;
    });

    bustVolumeListCache(volume.name);
    return restored;
  }

  /**
   * ObjectDrive persists every write as an atomic `drive_commits` row inside its
   * transaction, so no separate staging flush is needed (no-op when configured).
   */
  async commitVolume(_volume: DriveVolume): Promise<void> {
    this.assertAvailable();
  }

  async getMountLimits(): Promise<PlatinumMountLimits> {
    const maxVolume = this.maxBytesPerVolumeFn();
    const maxFile = this.maxFileBytesFn();
    return {
      max_mounts_per_sandbox: 32,
      max_total_mounts_per_sandbox: 32,
      node_share: true,
      max_bytes_per_volume: maxVolume,
      sub_path_max_bytes: maxFile,
      max_file_bytes: maxFile,
    };
  }

  async listVolumeMounts(_volume: DriveVolume): Promise<VolumeMount[]> {
    return [];
  }
}
