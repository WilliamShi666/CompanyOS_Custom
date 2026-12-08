/**
 * Backend contract and shared storage types/errors for Project Drives & Memory.
 *
 * `volumes.ts` is the public facade that preserves every existing exported
 * function signature and routes each call to either `PlatinumDriveStorageBackend`
 * or `ObjectDriveStorageBackend` based on `volume.backend` and
 * `resolveDriveStorageBackendKind()`.
 */

import { drives } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { isPlatinumConfigured } from '../shared/platinum';
import { ttlMemo } from '../shared/ttl-memo';
import { DEFAULT_SANDBOX_MOUNT_LIMIT } from './access';
import type { VolumeWriteCommit } from './volume-commit';
import { ObjectDriveStorageBackend } from './object-storage-backend';
import { PlatinumDriveStorageBackend } from './platinum-storage-backend';

export type DriveStorageBackendKind = 'platinum' | 'object';

/** The statuses a storage failure answers with. */
export type DriveStorageStatus = 400 | 403 | 404 | 409 | 413 | 422 | 429 | 503;

/**
 * The numbers of a limit refusal, as every refusal of a limit carries them
 * (Platinum's shape, drives/limits.ts the same): which limit, its value, what
 * is used and what the request asked for. A number nobody knows is left out.
 */
export interface DriveLimitDetail {
  limit: string;
  max?: number;
  used?: number;
  requested?: number;
  /** The folder a folder-mount refusal is about. */
  path?: string;
}

/** A storage failure the drive routes turn into a response. `message` is user-facing. */
export class DriveStorageError extends Error {
  constructor(
    readonly status: DriveStorageStatus,
    message: string,
    readonly code?: string,
    /** A limit refusal's numbers, sent in the response body beside `code`. */
    readonly detail?: DriveLimitDetail,
    /** For a 429: seconds before the same request may be sent again (`Retry-After`). */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'DriveStorageError';
  }
}

/**
 * Platinum's `409 head_moved`: the volume head is not the write's `base_id`,
 * and nothing changed. `mergePending`: Platinum's body says a merge job is
 * about to move the head (`merge_pending: true`, Platinum #4027).
 */
export class DriveHeadMovedError extends DriveStorageError {
  constructor(readonly mergePending: boolean) {
    super(409, mergePending ? 'The volume head is about to move: a merge is pending' : 'The volume head moved', 'head_moved');
    this.name = 'DriveHeadMovedError';
  }
}

/**
 * The status a route that predates the limit refusals answers (artifacts,
 * memory): the statuses it always had. A limit refusal reads as it did before
 * them: storage full 409, too large 413, busy 503.
 */
export function legacyDriveStatus(err: DriveStorageError): 400 | 404 | 409 | 413 | 503 {
  switch (err.status) {
    case 403:
      return 409;
    case 422:
      return 413;
    case 429:
      return 503;
    default:
      return err.status;
  }
}

const GIB = 1024 ** 3;

/** `10 GB`, `512 MB`, `3.4 KB`: binary units, one decimal under 10. Server messages only; the apps format their own. */
export function formatBytes(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  if (unit === 0) return `${Math.round(value)} bytes`;
  const shown = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
  return `${shown} ${units[unit]}`;
}

/** Platinum's refusal body: `{error, code, limit?, max?, used?, requested?, path?, bytes?, max_bytes?}`. */
export interface PlatinumRefusal {
  error?: string;
  code?: string;
  /** On `409 head_moved`: a merge job is about to move the head. */
  merge_pending?: unknown;
  limit?: string;
  max?: number;
  used?: number;
  requested?: number;
  path?: string;
  bytes?: number;
  max_bytes?: number;
  scope?: string;
}

const finite = (n: unknown): number | undefined => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined);

/** The refusal's numbers, only those Platinum sent. */
export function limitDetail(limit: string, body: PlatinumRefusal, fallback: { max?: number; used?: number } = {}): DriveLimitDetail {
  const max = finite(body.max) ?? finite(body.max_bytes) ?? fallback.max;
  const used = finite(body.used) ?? finite(body.bytes) ?? fallback.used;
  const requested = finite(body.requested);
  return {
    limit,
    ...(max !== undefined ? { max } : {}),
    ...(used !== undefined ? { used } : {}),
    ...(requested !== undefined ? { requested } : {}),
    ...(typeof body.path === 'string' && body.path ? { path: body.path } : {}),
  };
}

/**
 * Platinum's 422 sub_path_too_large. At a mount it names a folder too large
 * to mount; at a write (Platinum #2422) a write that would take a folder that
 * sessions mount past the folder-mount cap.
 */
export function folderTooLarge(body: PlatinumRefusal, atWrite: boolean): DriveStorageError {
  const detail = limitDetail('sub_path_bytes', body, { max: 10 * GIB });
  const folder = detail.path ? `The folder ${detail.path}` : 'This folder';
  const cap = formatBytes(detail.max ?? 10 * GIB);
  const holds = detail.used === undefined
    ? ''
    : `It holds ${formatBytes(detail.used)}${atWrite && detail.requested !== undefined ? `, and this adds ${formatBytes(detail.requested)}` : ''}.`;
  const message = atWrite
    ? [`${folder} is mounted in sessions, and a folder a session mounts can hold at most ${cap}.`, holds, 'Put the file in another folder, or move large files out of this one.']
    : [`${folder} is too large to mount in a session: a folder a session mounts can hold at most ${cap}.`, holds];
  return new DriveStorageError(422, message.filter(Boolean).join(' '), 'sub_path_too_large', detail);
}

/** Seconds from a `Retry-After` header, clamped to 1-30; 1 when absent or a date. */
export function retryAfterSeconds(header: string | null): number {
  const n = Number(header);
  return Number.isFinite(n) && n > 0 ? Math.min(30, Math.ceil(n)) : 1;
}

export const FILE_CHANGED_MESSAGE = 'This file changed since you opened it. Reload it to see the latest version, then save again.';

export const DRIVE_MOVING_MESSAGE = 'These files are moving to another region. Try again in a minute.';

/**
 * A drive's volume as every storage call addresses it. Platinum volumes
 * belong to the control plane that created them: the global origin answers
 * `409 volume_in_other_region` for a volume of another region, for reads and
 * opens alike. So every call goes to the volume's own region.
 */
export interface DriveVolume {
  name: string;
  /** The Platinum region it lives in; null = the home region (PLATINUM_API_URL). */
  region: string | null;
  /** Authoritative storage backend persisted on the drive row; unset falls back to config resolution. */
  backend?: DriveStorageBackendKind;
  /** A region move is copying it (drives/region-move.ts): every write is refused. */
  moving?: boolean;
  /**
   * An operator's volume outside a drive row's life: a move's target, the
   * purge, the deletion queue. Its writes skip the write fence.
   */
  unfenced?: true;
}

/**
 * The write fence, checked when a write is sent, not when the caller read the
 * drive row: a write that read the row before a region move fenced it, or
 * before the move pointed the row at its new volume, is refused here instead
 * of landing in the volume the move copies from. Only a row that still names
 * this volume, with no move running, may write it. One indexed read per write.
 */
export async function assertDriveWritable(volume: DriveVolume): Promise<void> {
  if (volume.unfenced) return;
  if (!volume.moving) {
    const [row] = await db
      .select({ move: drives.platinumVolumeMove })
      .from(drives)
      .where(eq(drives.platinumVolumeName, volume.name))
      .limit(1);
    if (row && !(row.move && !row.move.finished_at)) return;
  }
  throw new DriveStorageError(503, DRIVE_MOVING_MESSAGE, 'drive_moving');
}

export type VolumeType = 'block' | 'sharedfs';

export type VolumeRetention =
  | { mode: 'never_expire'; max_stored_bytes?: number }
  | { mode: 'window'; days: number; keep_last: number };

export interface VolumeInfo {
  id: string;
  logical_bytes: number;
  file_count: number;
  last_commit_at: string | null;
  head_commit_id?: string | null;
  size_limit_bytes?: number | null;
  /** Absent from a storage version without shared volumes: block. */
  type?: VolumeType;
  /**
   * A shared volume's head stamp: moves on every write. Null when the volume
   * was never written or storage could not read it; absent for a block volume.
   */
  head_stamp?: string | null;
  /** The volume's history setting; null is storage's default policy. Absent from a storage version without the setting. */
  retention?: VolumeRetention | null;
}

/**
 * Kortix's own bookkeeping at a drive's root (`/.kortix-folded` fold markers,
 * `/.kortix-uploads` staging of a shared volume's block upload): no person's
 * file. Every walk of a drive that shows, indexes or syncs files skips it,
 * as the Files listing does.
 */
export function isKortixInternalPath(path: string): boolean {
  return path.startsWith('/.kortix');
}

// replica-local: the type storage last reported per volume name.
const volumeTypes = new Map<string, VolumeType>();
const VOLUME_TYPES_MAX = 10_000;

export function noteVolumeType(name: string, type: unknown): void {
  if (type !== 'block' && type !== 'sharedfs') return;
  if (volumeTypes.size >= VOLUME_TYPES_MAX && !volumeTypes.has(name)) volumeTypes.clear();
  volumeTypes.set(name, type);
}

/** The volume's type as storage last reported it to this process; undefined when not known yet. */
export function knownVolumeType(name: string): VolumeType | undefined {
  return volumeTypes.get(name);
}

/** Storage refused a commit-based call because the volume is shared (live). */
export function isSharedfsUnsupported(err: unknown): boolean {
  return err instanceof DriveStorageError && err.code === 'sharedfs_unsupported';
}

/** The volume does not exist on this storage account (never opened here, or deleted). */
export function isMissingVolume(err: unknown): boolean {
  return err instanceof DriveStorageError && err.code === 'volume_not_found';
}

export interface DriveVolumeHead {
  /** Changes whenever the volume's files change; null when the volume has no content yet. */
  token: string | null;
  /** The commit to read the volume at for a consistent view; null = read it live (a shared volume). */
  commit: string | null;
}

export interface VolumeEntry {
  path: string;
  type: 'file' | 'dir' | 'symlink';
  size: number;
  mtime: number;
}

export interface VolumeFileStat extends VolumeEntry {
  version: string | null;
  /** The file's permission bits, when storage reports them. */
  mode?: number;
}

export interface VolumeAttribution {
  on_behalf_of: { kind: string; id: string; label: string };
  message?: string;
}

export interface VolumeCommit {
  id: string;
  kind: string;
  author: { kind: string; id: string | null };
  /** Who the write was for; absent from a Platinum without the feature, null when the write named none. */
  on_behalf_of?: { kind: string; id: string; label: string } | null;
  /** Why; absent from a Platinum without the feature, null when the write named none. */
  message?: string | null;
  created_at: string;
  on_head?: boolean;
  parent_id?: string | null;
  base_id?: string | null;
  merged_from?: string[];
  stats?: { changed_paths?: number; deleted_paths?: number };
}

/** The most changes one page of Platinum's `GET /diff` holds: its `limit` cap. */
export const VOLUME_DIFF_PAGE_LIMIT = 10_000;
/** The most pages of one diff that {@link volumeChangesBetween} and {@link volumeCommitChangedPaths} read. */
export const VOLUME_DIFF_MAX_PAGES = 10;
/** The changes one page of the path index fill asks for (`fillPathIndex`): 10 versions of 10 pages each in one reconcile. */
export const VOLUME_CHANGED_PATHS_PAGE = 1_000;

export interface VolumeDiffSide {
  type: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
  mode: number;
  mtime: number;
}

export interface VolumeChange {
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  /** The path at `to` (at `from` for a delete). */
  path: string;
  /** The path at `from` of a rename; null for every other change. */
  old_path: string | null;
  type: 'file' | 'dir' | 'symlink' | 'other';
  /** The entry at `from`; null where `from` holds none. A rename's is the entry at `old_path`. */
  before: VolumeDiffSide | null;
  /** The entry at `to`; null where `to` holds none. */
  after: VolumeDiffSide | null;
}

/** One mount of a volume on a sandbox, running or stopped. */
export interface VolumeMount {
  sandboxId: string;
  mountPath: string;
  /** Platinum's mount state: `mounted`/`pulling`/`pending`/`unmounting`/`unflushed` on a live guest, `parked` on a stopped one. */
  state: string;
}

/** Platinum's `GET /v1/volumes/limits`, the fields Kortix reads. Every field is optional: an older Platinum sends fewer. */
export interface PlatinumMountLimits {
  /** Private mounts per sandbox: each is a disk in the VM. */
  max_mounts_per_sandbox?: number;
  /** Mounts of any share per sandbox. Absent from a Platinum older than node-share counting. */
  max_total_mounts_per_sandbox?: number;
  /** Node share is on for this org: share "node" mounts take no disk. */
  node_share?: boolean;
  /** One volume's size: what one project's Files can hold at most. */
  max_bytes_per_volume?: number;
  /** The folder-mount cap (`sub_path`); `subdir_max_bytes` is its older name. */
  sub_path_max_bytes?: number;
  subdir_max_bytes?: number;
  /** The largest one file (#2422). */
  max_file_bytes?: number;
  /** What the whole org stores, and may store. */
  max_stored_bytes?: number | null;
  used_stored_bytes?: number;
}

/**
 * How many folders one sandbox mounts. Every drive mount asks for share
 * "node"; with node share on they take no disk, so the plan uses the total
 * cap, else the private one. {@link DEFAULT_SANDBOX_MOUNT_LIMIT} when unknown.
 */
export function mountSlotsFrom(limits: PlatinumMountLimits): number {
  const pick = limits.node_share ? limits.max_total_mounts_per_sandbox : limits.max_mounts_per_sandbox;
  const max = Number(pick ?? limits.max_mounts_per_sandbox);
  return Number.isFinite(max) && max >= 1 ? Math.floor(max) : DEFAULT_SANDBOX_MOUNT_LIMIT;
}

/** One volume mount Platinum holds for a sandbox. */
export interface SandboxVolumeMount {
  mountPath: string;
  /** The volume's name (what a drive attaches by), or its id when Platinum gave no name. */
  volume: string;
  readOnly: boolean;
  /** The folder of the volume mounted, `/` for all of it. */
  subdir: string;
}

export const SHARED_UPLOADS_DIR = '/.kortix-uploads';
/** `sfs-<created ms>-<16 hex>`: a storage upload id never has this shape. */
export const SHARED_UPLOAD_ID = /^sfs-(\d{13})-[0-9a-f]{16}-[0-9a-f]{32}$/;

/** A path in the staging folder of a shared volume's block upload: half an upload, never a drive file. */
export function isSharedUploadStaging(path: string): boolean {
  return path === SHARED_UPLOADS_DIR || path.startsWith(`${SHARED_UPLOADS_DIR}/`);
}

export function isSharedUploadId(uploadId: string): boolean {
  return SHARED_UPLOAD_ID.test(uploadId);
}

const volumeListKey = (volume: DriveVolume, path: string): string =>
  `${volume.name}|${volume.region ?? ''}|${volume.backend ?? ''}|${path}`;

export const volumeListLoader = async (volume: DriveVolume, path: string): Promise<VolumeEntry[]> => {
  try {
    return await getDriveStorageBackend(volume.backend).listFiles(volume, path, false);
  } catch (err) {
    if (err instanceof DriveStorageError && err.status === 404) volumeListMemo.invalidate(volumeListKey(volume, path));
    throw err;
  }
};

export const volumeListMemo = ttlMemo({
  ttlMs: 10_000,
  keyFn: volumeListKey,
  loader: volumeListLoader,
  staleWhileRevalidate: true,
  maxEntries: 64,
  enableInTests: true,
});

/** Drop every cached listing of one volume. The API's write paths call this. */
export function bustVolumeListCache(volumeName: string): void {
  volumeListMemo.invalidateByPrefix(`${volumeName}|`);
}

export interface DriveStorageBackend {
  readonly kind: DriveStorageBackendKind;
  isAvailable(): boolean;

  openVolume(
    volume: DriveVolume,
    signal?: AbortSignal,
    opts?: { preferShared?: boolean; create?: { type?: VolumeType } },
  ): Promise<VolumeInfo>;
  getVolume(volume: DriveVolume, signal?: AbortSignal): Promise<VolumeInfo>;
  setRetention(volume: DriveVolume, retention: VolumeRetention, signal?: AbortSignal): Promise<VolumeInfo>;
  deleteVolume(volume: DriveVolume): Promise<void>;
  getVolumeHead(volume: DriveVolume, signal?: AbortSignal): Promise<DriveVolumeHead>;
  getVolumeFolderUsage(volume: DriveVolume, path: string): Promise<{ bytes: number; complete: boolean } | null>;
  getVolumeHealth(volume: DriveVolume): Promise<{ status: string; reason: string | null }>;

  listFiles(volume: DriveVolume, path: string, recursive: boolean, signal?: AbortSignal, at?: string): Promise<VolumeEntry[]>;
  listFilesPage(
    volume: DriveVolume,
    path: string,
    opts: { recursive: boolean; cursor?: string; signal?: AbortSignal; at?: string; limit?: number },
  ): Promise<{ entries: VolumeEntry[]; next_cursor: string | null }>;
  readFile(volume: DriveVolume, path: string, range?: string, at?: string, signal?: AbortSignal): Promise<Response>;
  writeFile(
    volume: DriveVolume,
    path: string,
    body: Uint8Array<ArrayBuffer>,
    opts: { overwrite: boolean; ifMatch?: string; mode?: number },
  ): Promise<{ path: string; size: number; version?: string; commit?: VolumeWriteCommit }>;
  writeFiles(
    volume: DriveVolume,
    files: Array<{ path: string; bytes: Uint8Array<ArrayBuffer>; mode?: number }>,
    opts: { overwrite: boolean },
  ): Promise<VolumeWriteCommit | undefined>;
  statFile(volume: DriveVolume, path: string, at?: string, opts?: { signal?: AbortSignal }): Promise<VolumeFileStat>;
  makeFolder(volume: DriveVolume, path: string): Promise<void>;
  moveFile(volume: DriveVolume, src: string, dst: string): Promise<void>;
  removeFile(volume: DriveVolume, path: string, recursive: boolean): Promise<void>;

  planUpload(volume: DriveVolume, plan: unknown): Promise<unknown>;
  putUploadBlock(volume: DriveVolume, uploadId: string, sha: string, body: Uint8Array<ArrayBuffer>): Promise<void>;
  commitUpload(volume: DriveVolume, uploadId: string, body?: Record<string, unknown>): Promise<unknown>;
  cancelUpload(volume: DriveVolume, uploadId: string): Promise<void>;

  listCommits(
    volume: DriveVolume,
    limit?: number,
    opts?: { includeSide?: boolean; before?: string; signal?: AbortSignal },
  ): Promise<VolumeCommit[]>;
  getCommit(volume: DriveVolume, commitId: string, opts?: { signal?: AbortSignal }): Promise<VolumeCommit>;
  commitChangedPaths(
    volume: DriveVolume,
    to: string,
    opts?: { pageLimit?: number; maxPages?: number; signal?: AbortSignal },
  ): Promise<string[]>;
  commitFirstChangedPaths(
    volume: DriveVolume,
    to: string,
    opts: { limit: number; signal?: AbortSignal },
  ): Promise<{ paths: string[]; more: boolean }>;
  changesBetween(
    volume: DriveVolume,
    from: string,
    to: string,
    opts?: { signal?: AbortSignal; maxPages?: number; eachPage?: <T>(call: () => Promise<T>) => Promise<T> },
  ): AsyncGenerator<VolumeChange>;
  restoreVolume(volume: DriveVolume, to: string, said?: VolumeAttribution): Promise<VolumeCommit | undefined>;
  commitVolume(volume: DriveVolume): Promise<void>;

  getMountLimits(): Promise<PlatinumMountLimits>;
  listVolumeMounts(volume: DriveVolume): Promise<VolumeMount[]>;

  sandboxMounts?(externalId: string): Promise<SandboxVolumeMount[] | null>;
  attachSandboxVolume?(externalId: string, mountPath: string, input: { volume: DriveVolume; readOnly: boolean; subdir?: string }): Promise<void>;
  detachSandboxVolume?(externalId: string, mountPath: string): Promise<void>;
  unmountInGuest?(externalId: string, mountPath: string): Promise<void>;
}

/**
 * Resolve the configured drive storage backend for new drives and global checks.
 * Existing drive rows always honor their persisted `drives.storage_backend`.
 */
export function resolveDriveStorageBackendKind(): DriveStorageBackendKind | null {
  const mode = config.KORTIX_DRIVE_STORAGE_BACKEND ?? 'auto';
  const hasPlatinum = isPlatinumConfigured();
  const hasObject = Boolean((config.KORTIX_DRIVE_S3_BUCKET ?? '').trim());
  if (mode === 'platinum') return hasPlatinum ? 'platinum' : null;
  if (mode === 'object') return hasObject ? 'object' : null;
  if (hasPlatinum && hasObject) {
    return config.getDefaultProvider() === 'platinum' ? 'platinum' : 'object';
  }
  if (hasPlatinum) return 'platinum';
  if (hasObject) return 'object';
  return null;
}

export function driveStorageAvailable(): boolean {
  return resolveDriveStorageBackendKind() !== null;
}

let platinumBackend: PlatinumDriveStorageBackend | null = null;
let objectBackend: ObjectDriveStorageBackend | null = null;

export function getDriveStorageBackend(kind?: DriveStorageBackendKind | null): DriveStorageBackend {
  const target = kind ?? resolveDriveStorageBackendKind();
  if (target === 'object') {
    objectBackend ??= new ObjectDriveStorageBackend();
    return objectBackend;
  }
  if (target === 'platinum') {
    platinumBackend ??= new PlatinumDriveStorageBackend();
    return platinumBackend;
  }
  if (config.KORTIX_DRIVE_STORAGE_BACKEND === 'object') {
    objectBackend ??= new ObjectDriveStorageBackend();
    return objectBackend;
  }
  platinumBackend ??= new PlatinumDriveStorageBackend();
  return platinumBackend;
}
