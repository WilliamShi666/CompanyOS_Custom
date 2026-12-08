// The storage behind a drive: public facade delegating to the drive's
// resolved `DriveStorageBackend` (`PlatinumDriveStorageBackend` or
// `ObjectDriveStorageBackend`). Nothing above this file speaks directly to
// Platinum or S3.

import type { VolumeWriteCommit } from './volume-commit';
import {
  assertDriveWritable,
  bustVolumeListCache,
  DRIVE_MOVING_MESSAGE,
  DriveHeadMovedError,
  type DriveLimitDetail,
  type DriveStorageBackend,
  type DriveStorageBackendKind,
  DriveStorageError,
  type DriveStorageStatus,
  type DriveVolume,
  type DriveVolumeHead,
  driveStorageAvailable,
  FILE_CHANGED_MESSAGE,
  folderTooLarge,
  formatBytes,
  getDriveStorageBackend,
  isKortixInternalPath,
  isMissingVolume,
  isSharedfsUnsupported,
  isSharedUploadId,
  isSharedUploadStaging,
  knownVolumeType,
  legacyDriveStatus,
  mountSlotsFrom,
  type PlatinumMountLimits,
  resolveDriveStorageBackendKind,
  retryAfterSeconds,
  type SandboxVolumeMount,
  VOLUME_CHANGED_PATHS_PAGE,
  VOLUME_DIFF_MAX_PAGES,
  VOLUME_DIFF_PAGE_LIMIT,
  type VolumeAttribution,
  type VolumeChange,
  type VolumeCommit,
  type VolumeDiffSide,
  type VolumeEntry,
  type VolumeFileStat,
  type VolumeInfo,
  volumeListLoader,
  type VolumeMount,
  type VolumeRetention,
  type VolumeType,
  volumeListMemo,
} from './storage-backend';
import type { PlatinumDriveStorageBackend } from './platinum-storage-backend';

export { parseVolumeWriteCommit, type VolumeWriteCommit } from './volume-commit';
export {
  assertDriveWritable,
  bustVolumeListCache,
  DRIVE_MOVING_MESSAGE,
  DriveHeadMovedError,
  type DriveLimitDetail,
  type DriveStorageBackend,
  type DriveStorageBackendKind,
  DriveStorageError,
  type DriveStorageStatus,
  type DriveVolume,
  type DriveVolumeHead,
  driveStorageAvailable,
  FILE_CHANGED_MESSAGE,
  folderTooLarge,
  formatBytes,
  getDriveStorageBackend,
  isKortixInternalPath,
  isMissingVolume,
  isSharedfsUnsupported,
  isSharedUploadId,
  isSharedUploadStaging,
  knownVolumeType,
  legacyDriveStatus,
  mountSlotsFrom,
  type PlatinumMountLimits,
  resolveDriveStorageBackendKind,
  retryAfterSeconds,
  type SandboxVolumeMount,
  VOLUME_CHANGED_PATHS_PAGE,
  VOLUME_DIFF_MAX_PAGES,
  VOLUME_DIFF_PAGE_LIMIT,
  type VolumeAttribution,
  type VolumeChange,
  type VolumeCommit,
  type VolumeDiffSide,
  type VolumeEntry,
  type VolumeFileStat,
  type VolumeInfo,
  volumeListLoader,
  type VolumeMount,
  type VolumeRetention,
  type VolumeType,
};

export async function volumeFolderUsage(volume: DriveVolume, path: string): Promise<{ bytes: number; complete: boolean } | null> {
  return getDriveStorageBackend(volume.backend).getVolumeFolderUsage(volume, path);
}

export async function openDriveVolume(
  volume: DriveVolume,
  signal?: AbortSignal,
  opts: {
    preferShared?: boolean;
    /**
     * What a volume this open creates is created with: `type: 'block'` makes
     * a block volume where an untyped open would get a shared one. An open of
     * a volume that exists already ignores it.
     */
    create?: { type?: VolumeType };
  } = {},
): Promise<VolumeInfo> {
  return getDriveStorageBackend(volume.backend).openVolume(volume, signal, opts);
}

/** Set a block volume's history setting (Platinum `PATCH /v1/volumes/{id}`). A storage version without the setting answers 400. */
export async function setDriveVolumeRetention(
  volume: DriveVolume,
  retention: VolumeRetention,
  signal?: AbortSignal,
): Promise<VolumeInfo> {
  return getDriveStorageBackend(volume.backend).setRetention(volume, retention, signal);
}

export async function getDriveVolume(volume: DriveVolume, signal?: AbortSignal): Promise<VolumeInfo> {
  return getDriveStorageBackend(volume.backend).getVolume(volume, signal);
}

export async function driveVolumeHead(volume: DriveVolume, signal?: AbortSignal): Promise<DriveVolumeHead> {
  return getDriveStorageBackend(volume.backend).getVolumeHead(volume, signal);
}

export async function deleteDriveVolume(volume: DriveVolume): Promise<void> {
  return getDriveStorageBackend(volume.backend).deleteVolume(volume);
}

export async function listVolumeFiles(
  volume: DriveVolume,
  path: string,
  recursive: boolean,
  signal?: AbortSignal,
  at?: string,
): Promise<VolumeEntry[]> {
  if (!recursive && !at && !signal) return volumeListMemo(volume, path);
  return getDriveStorageBackend(volume.backend).listFiles(volume, path, recursive, signal, at);
}

/** A file's bytes; `at` reads it as it was at that commit. `signal` stops the read before its own timeout. */
export async function readVolumeFile(
  volume: DriveVolume,
  path: string,
  range?: string,
  at?: string,
  signal?: AbortSignal,
): Promise<Response> {
  return getDriveStorageBackend(volume.backend).readFile(volume, path, range, at, signal);
}

export async function writeVolumeFile(
  volume: DriveVolume,
  path: string,
  body: Uint8Array<ArrayBuffer>,
  opts: { overwrite: boolean; ifMatch?: string; mode?: number },
): Promise<{ path: string; size: number; version?: string; commit?: VolumeWriteCommit }> {
  return getDriveStorageBackend(volume.backend).writeFile(volume, path, body, opts);
}

export async function listVolumeFilesPage(
  volume: DriveVolume,
  path: string,
  opts: { recursive: boolean; cursor?: string; signal?: AbortSignal; at?: string; limit?: number },
): Promise<{ entries: VolumeEntry[]; next_cursor: string | null }> {
  return getDriveStorageBackend(volume.backend).listFilesPage(volume, path, opts);
}

/** A file's metadata (a folder's too: `type: 'dir'`); `at` stats it as it was at that commit. Stops with `signal` or after 30 s. */
export async function statVolumeFile(
  volume: DriveVolume,
  path: string,
  at?: string,
  opts: { signal?: AbortSignal } = {},
): Promise<VolumeFileStat> {
  return getDriveStorageBackend(volume.backend).statFile(volume, path, at, opts);
}

export async function planVolumeUpload(volume: DriveVolume, plan: unknown): Promise<unknown> {
  return getDriveStorageBackend(volume.backend).planUpload(volume, plan);
}

export async function putVolumeUploadBlock(volume: DriveVolume, uploadId: string, sha: string, body: Uint8Array<ArrayBuffer>): Promise<void> {
  return getDriveStorageBackend(volume.backend).putUploadBlock(volume, uploadId, sha, body);
}

/** Commit a block upload. `body` rides as JSON when given (the config save's `base_id`); a shared-volume upload ignores it. */
export async function commitVolumeUpload(
  volume: DriveVolume,
  uploadId: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  return getDriveStorageBackend(volume.backend).commitUpload(volume, uploadId, body);
}

/**
 * Drop a block upload that will not be committed. Storage holds an open
 * upload, and one of the org's few upload slots, until it lapses (about 15
 * minutes) otherwise.
 */
export async function cancelVolumeUpload(volume: DriveVolume, uploadId: string): Promise<void> {
  return getDriveStorageBackend(volume.backend).cancelUpload(volume, uploadId);
}

export async function writeVolumeFiles(
  volume: DriveVolume,
  files: Array<{ path: string; bytes: Uint8Array<ArrayBuffer>; mode?: number }>,
  opts: { overwrite: boolean },
): Promise<VolumeWriteCommit | undefined> {
  return getDriveStorageBackend(volume.backend).writeFiles(volume, files, opts);
}

export async function makeVolumeFolder(volume: DriveVolume, path: string): Promise<void> {
  return getDriveStorageBackend(volume.backend).makeFolder(volume, path);
}

export async function moveVolumeFile(volume: DriveVolume, src: string, dst: string): Promise<void> {
  return getDriveStorageBackend(volume.backend).moveFile(volume, src, dst);
}

export async function removeVolumeFile(volume: DriveVolume, path: string, recursive: boolean): Promise<void> {
  return getDriveStorageBackend(volume.backend).removeFile(volume, path, recursive);
}

export async function listVolumeCommits(
  volume: DriveVolume,
  limit = 100,
  opts: { includeSide?: boolean; before?: string; signal?: AbortSignal } = {},
): Promise<VolumeCommit[]> {
  return getDriveStorageBackend(volume.backend).listCommits(volume, limit, opts);
}

export async function getVolumeCommit(
  volume: DriveVolume,
  commitId: string,
  opts: { signal?: AbortSignal } = {},
): Promise<VolumeCommit> {
  return getDriveStorageBackend(volume.backend).getCommit(volume, commitId, opts);
}

export async function volumeCommitChangedPaths(
  volume: DriveVolume,
  to: string,
  opts: { pageLimit?: number; maxPages?: number; signal?: AbortSignal } = {},
): Promise<string[]> {
  return getDriveStorageBackend(volume.backend).commitChangedPaths(volume, to, opts);
}

export async function volumeCommitFirstChangedPaths(
  volume: DriveVolume,
  to: string,
  opts: { limit: number; signal?: AbortSignal },
): Promise<{ paths: string[]; more: boolean }> {
  return getDriveStorageBackend(volume.backend).commitFirstChangedPaths(volume, to, opts);
}

export async function* volumeChangesBetween(
  volume: DriveVolume,
  from: string,
  to: string,
  opts: { signal?: AbortSignal; maxPages?: number; eachPage?: <T>(call: () => Promise<T>) => Promise<T> } = {},
): AsyncGenerator<VolumeChange> {
  yield* getDriveStorageBackend(volume.backend).changesBetween(volume, from, to, opts);
}

export async function volumeHealth(volume: DriveVolume): Promise<{ status: string; reason: string | null }> {
  return getDriveStorageBackend(volume.backend).getVolumeHealth(volume);
}

export async function listVolumeMounts(volume: DriveVolume): Promise<VolumeMount[]> {
  return getDriveStorageBackend(volume.backend).listVolumeMounts(volume);
}

/**
 * Take a commit now (`POST /v1/volumes/:v/commit`). A shared volume commits on
 * its own only every 10 minutes when something changed, so a caller whose
 * writes are versions (Memory pages) commits after each one.
 */
export async function commitVolume(volume: DriveVolume): Promise<void> {
  return getDriveStorageBackend(volume.backend).commitVolume(volume);
}

/**
 * Restore the volume to a commit. Answers the restore's own commit, or
 * undefined when storage's answer names none (not JSON, or no id): the
 * restore landed either way.
 */
export async function restoreVolume(
  volume: DriveVolume,
  to: string,
  said?: VolumeAttribution,
): Promise<VolumeCommit | undefined> {
  return getDriveStorageBackend(volume.backend).restoreVolume(volume, to, said);
}

export async function platinumVolumeLimits(): Promise<PlatinumMountLimits> {
  return getDriveStorageBackend().getMountLimits();
}

export async function sandboxMountLimit(): Promise<number> {
  return mountSlotsFrom(await platinumVolumeLimits());
}

export async function sandboxVolumeMounts(externalId: string): Promise<SandboxVolumeMount[] | null> {
  return getDriveStorageBackend('platinum').sandboxMounts?.(externalId) ?? null;
}

export async function sandboxMountPaths(externalId: string): Promise<string[] | null> {
  const mounts = await sandboxVolumeMounts(externalId);
  return mounts && mounts.map((m) => m.mountPath);
}

export async function attachSandboxVolume(
  externalId: string,
  mountPath: string,
  input: { volume: DriveVolume; readOnly: boolean; subdir?: string },
): Promise<void> {
  const backend = getDriveStorageBackend(input.volume.backend ?? 'platinum');
  if (!backend.attachSandboxVolume) {
    throw new DriveStorageError(503, 'Native volume mounts are not supported by this drive backend', 'drive_storage_unavailable');
  }
  return backend.attachSandboxVolume(externalId, mountPath, input);
}

export async function detachSandboxVolume(externalId: string, mountPath: string): Promise<void> {
  return getDriveStorageBackend('platinum').detachSandboxVolume?.(externalId, mountPath);
}

export async function unmountInGuest(externalId: string, mountPath: string): Promise<void> {
  return getDriveStorageBackend('platinum').unmountInGuest?.(externalId, mountPath);
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** How `/proc/self/mountinfo` writes a mount point: a space, a tab, a newline and a backslash as octal escapes. */
const mountinfoPath = (path: string) => path.replace(/\\/g, '\\134').replace(/ /g, '\\040').replace(/\t/g, '\\011').replace(/\n/g, '\\012');

/**
 * Unmount in the guest every mount point under `root` that `keep` does not
 * name, nested ones first: a VM resumed from memory keeps the mounts its
 * kernel had, which Platinum no longer lists. Throws when one stays mounted.
 */
export async function unmountGuestMountsExcept(externalId: string, root: string, keep: readonly string[]): Promise<void> {
  await execInSandbox(externalId, guestUnmountScript(root, keep));
}

/**
 * The script of {@link unmountGuestMountsExcept}. It reads the mount points
 * from `mountinfo` (the kernel's table; a test passes a file), unmounts each
 * one under `root` that `keep` does not name, deepest first, and exits 1 when
 * one stays mounted.
 */
export function guestUnmountScript(root: string, keep: readonly string[], mountinfo = '/proc/self/mountinfo'): string {
  return (
    `keep=${shellQuote(keep.map(mountinfoPath).join('\n'))}; ` +
    `awk -v r=${shellQuote(`${root}/`)} 'index($5, r) == 1 { print $5 }' ${shellQuote(mountinfo)} | LC_ALL=C sort -r | { rc=0; while IFS= read -r p; do ` +
    `printf '%s\\n' "$keep" | grep -Fxq -- "$p" && continue; ` +
    // The mount point as the kernel escaped it: `\NNN` becomes `\0NNN`, which `printf %b` reads as one octal byte.
    `t=$(printf '%b' "$(printf '%s' "$p" | sed 's/\\\\\\([0-7][0-7][0-7]\\)/\\\\0\\1/g')"); ` +
    `umount "$t" 2>/dev/null || umount -l "$t" || rc=1; done; exit $rc; }`
  );
}

/**
 * Run a short script as root in a running sandbox (the sandbox exec runs as
 * the runtime user, which has passwordless sudo). Throws on any failure.
 */
export async function execInSandbox(externalId: string, script: string, timeoutMs = 20_000): Promise<void> {
  const backend = getDriveStorageBackend('platinum') as PlatinumDriveStorageBackend;
  return backend.execInSandbox(externalId, script, timeoutMs);
}
