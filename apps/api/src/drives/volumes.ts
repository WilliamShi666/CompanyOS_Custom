// The storage behind a drive: public facade delegating to the drive's
// resolved `DriveStorageBackend` (`PlatinumDriveStorageBackend` or
// `ObjectDriveStorageBackend`). Nothing above this file speaks directly to
// Platinum or S3.

import { parseVolumeWriteCommit, type VolumeWriteCommit } from './volume-commit';
import {
  assertDriveWritable,
  bustVolumeListCache,
  DRIVE_MOVING_MESSAGE,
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
  type VolumeCommit,
  type VolumeEntry,
  type VolumeFileStat,
  type VolumeInfo,
  volumeListLoader,
  volumeListMemo,
  type VolumeMount,
  type VolumeType,
} from './storage-backend';
import type { PlatinumDriveStorageBackend } from './platinum-storage-backend';

export { parseVolumeWriteCommit, type VolumeWriteCommit } from './volume-commit';
export {
  assertDriveWritable,
  bustVolumeListCache,
  DRIVE_MOVING_MESSAGE,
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
  type VolumeCommit,
  type VolumeEntry,
  type VolumeFileStat,
  type VolumeInfo,
  volumeListLoader,
  type VolumeMount,
  type VolumeType,
};

export async function volumeFolderUsage(volume: DriveVolume, path: string): Promise<{ bytes: number; complete: boolean } | null> {
  return getDriveStorageBackend(volume.backend).getVolumeFolderUsage(volume, path);
}

export async function openDriveVolume(
  volume: DriveVolume,
  signal?: AbortSignal,
  opts: { preferShared?: boolean } = {},
): Promise<VolumeInfo> {
  return getDriveStorageBackend(volume.backend).openVolume(volume, signal, opts);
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

export async function readVolumeFile(volume: DriveVolume, path: string, range?: string, at?: string): Promise<Response> {
  return getDriveStorageBackend(volume.backend).readFile(volume, path, range, at);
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
  opts: { recursive: boolean; cursor?: string; signal?: AbortSignal; at?: string },
): Promise<{ entries: VolumeEntry[]; next_cursor: string | null }> {
  return getDriveStorageBackend(volume.backend).listFilesPage(volume, path, opts);
}

export async function statVolumeFile(volume: DriveVolume, path: string, at?: string): Promise<VolumeFileStat> {
  return getDriveStorageBackend(volume.backend).statFile(volume, path, at);
}

export async function planVolumeUpload(volume: DriveVolume, plan: unknown): Promise<unknown> {
  return getDriveStorageBackend(volume.backend).planUpload(volume, plan);
}

export async function putVolumeUploadBlock(volume: DriveVolume, uploadId: string, sha: string, body: Uint8Array<ArrayBuffer>): Promise<void> {
  return getDriveStorageBackend(volume.backend).putUploadBlock(volume, uploadId, sha, body);
}

export async function commitVolumeUpload(volume: DriveVolume, uploadId: string): Promise<unknown> {
  return getDriveStorageBackend(volume.backend).commitUpload(volume, uploadId);
}

export async function writeVolumeFiles(
  volume: DriveVolume,
  files: Array<{ path: string; bytes: Uint8Array<ArrayBuffer> }>,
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
  opts: { includeSide?: boolean; before?: string } = {},
): Promise<VolumeCommit[]> {
  return getDriveStorageBackend(volume.backend).listCommits(volume, limit, opts);
}

export async function getVolumeCommit(volume: DriveVolume, commitId: string): Promise<VolumeCommit> {
  return getDriveStorageBackend(volume.backend).getCommit(volume, commitId);
}

export async function volumeHealth(volume: DriveVolume): Promise<{ status: string; reason: string | null }> {
  return getDriveStorageBackend(volume.backend).getVolumeHealth(volume);
}

export async function listVolumeMounts(volume: DriveVolume): Promise<VolumeMount[]> {
  return getDriveStorageBackend(volume.backend).listVolumeMounts(volume);
}

export async function restoreVolume(volume: DriveVolume, to: string): Promise<void> {
  return getDriveStorageBackend(volume.backend).restoreVolume(volume, to);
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

export async function execInSandbox(externalId: string, script: string, timeoutMs = 20_000): Promise<void> {
  const backend = getDriveStorageBackend('platinum') as PlatinumDriveStorageBackend;
  return backend.execInSandbox(externalId, script, timeoutMs);
}
