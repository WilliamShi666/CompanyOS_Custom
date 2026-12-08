/**
 * Platinum Volumes backend for `DriveStorageBackend`.
 *
 * Mechanical extraction of the Platinum `/v1/volumes/*` and `/v1/sandboxes/*`
 * HTTP client logic previously in `drives/volumes.ts`. Behavior is unchanged.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config';
import { logger } from '../lib/logger';
import { logWindowDecision } from '../shared/log-window';
import { isPlatinumConfigured, platinumFetch, platinumRegionControlPlane } from '../shared/platinum';
import { parseVolumeWriteCommit, type VolumeWriteCommit } from './volume-commit';
import {
  assertDriveWritable,
  bustVolumeListCache,
  DriveHeadMovedError,
  type DriveStorageBackend,
  DriveStorageError,
  type DriveVolume,
  type DriveVolumeHead,
  FILE_CHANGED_MESSAGE,
  folderTooLarge,
  formatBytes,
  isMissingVolume,
  isSharedfsUnsupported,
  isSharedUploadId,
  knownVolumeType,
  limitDetail,
  noteVolumeType,
  type PlatinumMountLimits,
  type PlatinumRefusal,
  retryAfterSeconds,
  type SandboxVolumeMount,
  SHARED_UPLOAD_ID,
  SHARED_UPLOADS_DIR,
  VOLUME_DIFF_MAX_PAGES,
  VOLUME_DIFF_PAGE_LIMIT,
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

const CALL_TIMEOUT_MS = 20_000;
const FILE_TIMEOUT_MS = 5 * 60_000;
const RESENDS = 3;
const SHARED_UPLOAD_TTL_MS = 6 * 60 * 60_000;
const SHA256 = /^[0-9a-f]{64}$/;
const BLOCK_BYTES = 1024 * 1024;
const BLOCK_CONCURRENCY = 8;
const SHARED_WRITE_CONCURRENCY = 4;
const VOLUME_TYPES_MAX = 10_000;
const SHARED_UPLOAD_SWEEP_EVERY_MS = 10 * 60_000;

const PLATINUM_LIMITS_TTL_MS = 10 * 60_000;
const PLATINUM_LIMITS_RETRY_MS = 30_000;

const within = (ms: number, signal?: AbortSignal) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

const ID_PARENTS = new Set(['volumes', 'sandboxes', 'upload', 'blocks', 'commits']);

function platinumRoute(method: string, path: string): string {
  const segments = (path.split('?')[0] ?? '').split('/');
  const route = segments.map((segment, i) => (i > 0 && ID_PARENTS.has(segments[i - 1]!) && segment !== 'limits' ? ':id' : segment));
  return `${method} ${route.join('/')}`;
}

function isTransportFailure(err: unknown, signal: AbortSignal | null | undefined): boolean {
  if (signal?.aborted) return true;
  const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  return typeof code === 'string' && !code.startsWith('ERR_INVALID');
}

function logPlatinumRefusal(method: string, path: string, status: number, code: string | undefined): void {
  const route = platinumRoute(method, path);
  const { log, suppressed } = logWindowDecision(`refusal ${status} ${route}`, Date.now());
  if (log) logger.error('[drives] Platinum refused a call', { status, code: code ?? null, route, suppressed });
}

function fileTooLarge(body: PlatinumRefusal): DriveStorageError {
  const detail = limitDetail('file_bytes', body);
  const size = detail.requested !== undefined ? `This file is ${formatBytes(detail.requested)}. ` : '';
  const max = detail.max !== undefined ? `at most ${formatBytes(detail.max)}` : 'smaller';
  return new DriveStorageError(413, `${size}A file must be ${max}.`.trim(), body.code ?? 'file_too_large', detail);
}

function quotaExceeded(body: PlatinumRefusal, path: string): DriveStorageError {
  const limit = body.limit ?? 'bytes';
  if ((limit === 'bytes' || limit === 'stored_bytes') && body.scope !== 'org') {
    const detail = limitDetail('volume_bytes', body);
    const numbers = detail.max !== undefined && detail.used !== undefined ? `: ${formatBytes(detail.used)} of ${formatBytes(detail.max)} used` : '';
    return new DriveStorageError(
      403,
      `This project's Files are full${numbers}. Delete files you no longer need, then try again.`,
      'storage_limit_exceeded',
      detail,
    );
  }
  if (limit === 'volumes') {
    return new DriveStorageError(403, 'Kortix file storage cannot add more drives right now. Try again later.', 'quota_exceeded', limitDetail('volumes', body));
  }
  logger.error(`[drives] Platinum refused a write for the org-wide storage limit (${limit}): ${path}`, { body });
  return new DriveStorageError(403, 'Kortix file storage is at capacity right now. Try again later.', 'quota_exceeded', limitDetail(limit, body));
}

function volumeOrigin(volume: DriveVolume): string | undefined {
  if (!volume.region) return undefined;
  const origin = platinumRegionControlPlane(volume.region);
  if (!origin) {
    logger.warn(`[drives] no Platinum control plane is known for region ${volume.region}`);
    throw new DriveStorageError(503, 'Drive storage is not available', 'drive_storage_unavailable');
  }
  return origin;
}

function callLogKey(method: string, path: string): string {
  const [route] = path.split('?');
  return `${method} ${route.split('/').map((s) => (s.length >= 16 ? ':id' : s)).join('/')}`;
}

const v = (volume: DriveVolume) => `/v1/volumes/${encodeURIComponent(volume.name)}`;
const sandboxMount = (externalId: string, mountPath: string) =>
  `/v1/sandboxes/${encodeURIComponent(externalId)}/volumes/${encodeURIComponent(mountPath)}`;
const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

interface SharedVolumeUsage {
  used_bytes?: number | null;
  file_count?: number | null;
  last_change_at?: string | null;
  too_large?: boolean;
}

interface SharedUploadPlan {
  files: Array<{ path: string; size: number; blocks: string[] }>;
  overwrite: boolean;
}

function sharedUploadPlan(plan: unknown): SharedUploadPlan {
  const p = (plan ?? {}) as { files?: unknown; dirs?: unknown; overwrite?: unknown };
  if (Array.isArray(p.dirs) && p.dirs.length) {
    throw new DriveStorageError(400, 'An upload to these files cannot create empty folders', 'upload_dirs_unsupported');
  }
  if (!Array.isArray(p.files) || !p.files.length) throw new DriveStorageError(400, 'Invalid upload plan');
  const files = p.files.map((f) => {
    const file = (f ?? {}) as { path?: unknown; size?: unknown; blocks?: unknown };
    const blocks = Array.isArray(file.blocks) ? file.blocks : null;
    const size = Number(file.size);
    if (
      typeof file.path !== 'string' || !file.path.startsWith('/') || !Number.isSafeInteger(size) || size < 0 || !blocks
      || !blocks.every((b): b is string => typeof b === 'string' && SHA256.test(b))
      || blocks.length !== Math.ceil(size / BLOCK_BYTES)
    ) {
      throw new DriveStorageError(400, 'Invalid upload plan');
    }
    return { path: file.path, size, blocks };
  });
  return { files, overwrite: p.overwrite !== false };
}

const sharedUploadDir = (uploadId: string) => `${SHARED_UPLOADS_DIR}/${uploadId}`;

function sealPlan(base: string, planJson: string): string {
  return createHmac('sha256', config.API_KEY_SECRET).update(`shared-upload\n${base}\n${planJson}`).digest('hex').slice(0, 32);
}

function assertOwnRegion(volume: DriveVolume, info: { region?: string }): void {
  if (volume.region && info.region && info.region !== volume.region) {
    logger.warn(`[drives] volume ${volume.name} answered from ${info.region}, not ${volume.region}`);
    throw new DriveStorageError(503, 'Drive storage is not available', 'drive_storage_unavailable');
  }
}

export class PlatinumDriveStorageBackend implements DriveStorageBackend {
  readonly kind = 'platinum' as const;

  private platinumLimitsCache: { value: PlatinumMountLimits; at: number } | null = null;
  private platinumLimitsRead: Promise<PlatinumMountLimits> | null = null;
  private sharedUploadSweeps = new Map<string, number>();

  isAvailable(): boolean {
    return isPlatinumConfigured();
  }

  private async call(volume: DriveVolume | null, path: string, init: RequestInit = {}, allowRangeRefusal = false): Promise<Response> {
    if (!this.isAvailable()) throw new DriveStorageError(503, 'Drive storage is not available', 'drive_storage_unavailable');
    const method = (init.method ?? 'GET').toUpperCase();
    if (volume && method !== 'GET' && !/\/files\/upload\/[^/]+\/blocks\//.test(path)) await assertDriveWritable(volume);
    const origin = volume ? volumeOrigin(volume) : undefined;
    const resendable = !(init.body instanceof ReadableStream);
    let res: Response;
    try {
      res = await platinumFetch(path, init, origin);
      for (const delay of [2_000, 3_000]) {
        if (res.status !== 503 || !resendable || init.signal?.aborted) break;
        if (method !== 'GET') {
          const head = await res.clone().json().catch(() => ({}) as { code?: string });
          if (head.code !== 'unavailable') break;
        }
        await res.body?.cancel();
        await Bun.sleep(delay);
        init.signal?.throwIfAborted();
        res = await platinumFetch(path, init, origin);
      }
      for (let attempt = 0; attempt < RESENDS; attempt++) {
        if (res.status !== 429 || !resendable || init.signal?.aborted) break;
        const wait = Math.min(5, retryAfterSeconds(res.headers.get('retry-after'))) * 1_000;
        const head = await res.clone().json().catch(() => ({}) as { code?: string });
        const code = (head as { code?: string }).code;
        if (code !== 'transfer_limit_exceeded' && code !== 'rate_limited') break;
        await res.body?.cancel();
        await Bun.sleep(wait);
        init.signal?.throwIfAborted();
        res = await platinumFetch(path, init, origin);
      }
    } catch (err) {
      if (volume && method !== 'GET') bustVolumeListCache(volume.name);
      if (!isTransportFailure(err, init.signal)) throw err;
      const { log, suppressed } = logWindowDecision(callLogKey(init.method ?? 'GET', path), Date.now());
      if (log) logger.warn(`[drives] ${init.method ?? 'GET'} ${path} failed:`, { error: err instanceof Error ? err.message : String(err), suppressed });
      throw new DriveStorageError(503, 'Drive storage is unavailable, try again shortly', 'drive_storage_unavailable');
    }
    if (volume && method !== 'GET') bustVolumeListCache(volume.name);
    if (res.ok || (allowRangeRefusal && res.status === 416)) return res;
    const text = await res.text().catch(() => '');
    let refusal: PlatinumRefusal = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object') refusal = parsed as PlatinumRefusal;
    } catch {
      refusal = {};
    }
    const code = typeof refusal.code === 'string' ? refusal.code : undefined;
    switch (res.status) {
      case 400:
        throw new DriveStorageError(400, 'Invalid path', code);
      case 404:
        throw new DriveStorageError(404, code === 'volume_not_found' ? 'Drive not found' : 'File or folder not found', code);
      case 403:
        if (code === 'quota_exceeded') throw quotaExceeded(refusal, path);
        logPlatinumRefusal(method, path, res.status, code);
        throw new DriveStorageError(503, 'Drive storage is unavailable, try again shortly', code);
      case 409:
        if (code === 'volume_busy') throw new DriveStorageError(409, 'The drive is attached to a running session', code);
        if (code === 'head_moved') throw new DriveHeadMovedError(refusal.merge_pending === true);
        if (code === 'not_a_directory') throw new DriveStorageError(409, 'That path is a file, not a folder', code);
        if (code === 'read_point_gone') throw new DriveStorageError(404, 'That version is no longer available', code);
        if (code === 'sharedfs_writers_full') {
          throw new DriveStorageError(409, 'Too many sessions have these files open right now. Close a session that uses them, or try again in a minute.', code);
        }
        if (code === 'volume_in_other_region') {
          logger.warn(`[drives] ${init.method ?? 'GET'} ${path} -> 409 ${text.slice(0, 300)}`);
          throw new DriveStorageError(409, 'These files live in another region than this session', code);
        }
        throw new DriveStorageError(409, 'A file or folder with that name already exists', code);
      case 412:
        throw new DriveStorageError(409, FILE_CHANGED_MESSAGE, 'file_changed');
      case 413:
        throw fileTooLarge(refusal);
      case 422:
        if (code === 'sub_path_too_large') throw folderTooLarge(refusal, volume !== null);
        if (code === 'sharedfs_unsupported') {
          if (volume) noteVolumeType(volume.name, 'sharedfs');
          throw new DriveStorageError(503, 'Drive storage is unavailable, try again shortly', code);
        }
        logger.warn(`[drives] ${init.method ?? 'GET'} ${path} -> 422 ${text.slice(0, 300)}`);
        throw new DriveStorageError(503, 'Drive storage is unavailable, try again shortly', code);
      case 429:
        throw new DriveStorageError(
          429,
          'File storage is busy with other uploads to these files. Try again in a moment.',
          code ?? 'rate_limited',
          code === 'transfer_limit_exceeded' ? limitDetail('transfer_bytes', refusal) : undefined,
          retryAfterSeconds(res.headers.get('retry-after')),
        );
      default:
        if (res.status === 401 || res.status === 500) logPlatinumRefusal(method, path, res.status, code);
        else logger.warn(`[drives] ${init.method ?? 'GET'} ${path} -> ${res.status} ${text.slice(0, 300)}`);
        throw new DriveStorageError(503, 'Drive storage is unavailable, try again shortly', code);
    }
  }

  private async callJson<T>(volume: DriveVolume | null, path: string, init: RequestInit = {}): Promise<T> {
    const res = await this.call(volume, path, init);
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  private async createSharedDriveVolume(volume: DriveVolume, signal?: AbortSignal): Promise<VolumeInfo | null> {
    try {
      await this.getVolume(volume, signal);
      return null;
    } catch (err) {
      if (!isMissingVolume(err)) return null;
    }
    if (signal?.aborted || !this.isAvailable()) return null;
    await assertDriveWritable(volume);
    let res: Response;
    try {
      res = await platinumFetch(
        '/v1/volumes',
        { method: 'POST', body: JSON.stringify({ name: volume.name, type: 'sharedfs' }), ...(signal ? { signal } : {}) },
        volumeOrigin(volume),
      );
    } catch {
      return null;
    }
    bustVolumeListCache(volume.name);
    if (res.status !== 201) {
      await res.body?.cancel();
      return null;
    }
    const info = (await res.json().catch(() => null)) as (VolumeInfo & { region?: string }) | null;
    if (!info?.id) return null;
    assertOwnRegion(volume, info);
    noteVolumeType(volume.name, info.type ?? 'block');
    logger.info(`[drives] created volume ${volume.name} as ${info.type ?? 'block'}`);
    return info;
  }

  async openVolume(
    volume: DriveVolume,
    signal?: AbortSignal,
    opts: { preferShared?: boolean; create?: { type?: VolumeType } } = {},
  ): Promise<VolumeInfo> {
    if (opts.preferShared) {
      const created = await this.createSharedDriveVolume(volume, signal);
      if (created) return created;
    }
    try {
      const info = await this.callJson<VolumeInfo & { region?: string }>(volume, v(volume), {
        method: 'PUT',
        body: JSON.stringify({ sync_mode: 'drive', ...opts.create }),
        ...(signal ? { signal } : {}),
      });
      assertOwnRegion(volume, info);
      noteVolumeType(volume.name, info.type);
      return info;
    } catch (err) {
      if (err instanceof DriveStorageError && (err.status === 404 || err.status === 400)) {
        throw new DriveStorageError(503, 'Drive storage is not available', 'drive_storage_unavailable');
      }
      throw err;
    }
  }

  async setRetention(volume: DriveVolume, retention: VolumeRetention, signal?: AbortSignal): Promise<VolumeInfo> {
    return this.callJson<VolumeInfo>(volume, v(volume), {
      method: 'PATCH',
      body: JSON.stringify({ retention }),
      ...(signal ? { signal } : {}),
    });
  }

  async getVolume(volume: DriveVolume, signal?: AbortSignal): Promise<VolumeInfo> {
    const info = await this.callJson<VolumeInfo>(volume, v(volume), signal ? { signal } : {});
    noteVolumeType(volume.name, info.type);
    return info;
  }

  async deleteVolume(volume: DriveVolume): Promise<void> {
    await this.call(volume, `${v(volume)}?missing_ok=true`, { method: 'DELETE' });
  }

  async getVolumeHead(volume: DriveVolume, signal?: AbortSignal): Promise<DriveVolumeHead> {
    const info = await this.getVolume(volume, signal);
    if (info.type !== 'sharedfs') {
      const head = info.head_commit_id ?? null;
      return { token: head, commit: head };
    }
    if (typeof info.head_stamp === 'string' && info.head_stamp) return { token: `stamp:${info.head_stamp}`, commit: null };
    const [u, newest] = await Promise.all([
      this.callJson<SharedVolumeUsage>(volume, `${v(volume)}/usage`, signal ? { signal } : {}),
      this.callJson<{ commits?: Array<{ id?: string }> }>(volume, `${v(volume)}/commits?limit=1`, signal ? { signal } : {})
        .then((r) => r.commits?.[0]?.id ?? '-', () => '-'),
    ]);
    const token = u.too_large ? `live:${Date.now()}` : `live:${newest}:${u.last_change_at ?? '-'}:${u.file_count ?? '-'}:${u.used_bytes ?? '-'}`;
    return { token, commit: null };
  }

  async getVolumeFolderUsage(volume: DriveVolume, path: string): Promise<{ bytes: number; complete: boolean } | null> {
    if (knownVolumeType(volume.name) === 'sharedfs') return null;
    try {
      const r = await this.callJson<{ bytes?: number; complete?: boolean }>(volume, `${v(volume)}/files/usage?${new URLSearchParams({ path })}`, {
        signal: AbortSignal.timeout(10_000),
      });
      return Number.isFinite(Number(r.bytes)) ? { bytes: Number(r.bytes), complete: r.complete !== false } : null;
    } catch (err) {
      if (err instanceof DriveStorageError && (err.status === 404 || err.status === 400)) return null;
      if (isSharedfsUnsupported(err)) return null;
      throw err;
    }
  }

  async getVolumeHealth(volume: DriveVolume): Promise<{ status: string; reason: string | null }> {
    const r = await this.callJson<{ status?: string; reason?: string | null }>(volume, `${v(volume)}/health?probe=false`, {
      signal: AbortSignal.timeout(15_000),
    });
    return { status: r.status ?? 'unknown', reason: r.reason ?? null };
  }

  async listFiles(volume: DriveVolume, path: string, recursive: boolean, signal?: AbortSignal, at?: string): Promise<VolumeEntry[]> {
    const q = new URLSearchParams({ path, recursive: String(recursive), limit: '10000', ...(at ? { at } : {}) });
    const r = await this.callJson<{ entries: VolumeEntry[] }>(volume, `${v(volume)}/files?${q}`, signal ? { signal } : {});
    return r.entries ?? [];
  }

  async listFilesPage(
    volume: DriveVolume,
    path: string,
    opts: { recursive: boolean; cursor?: string; signal?: AbortSignal; at?: string; limit?: number },
  ): Promise<{ entries: VolumeEntry[]; next_cursor: string | null }> {
    const q = new URLSearchParams({ path, recursive: String(opts.recursive), limit: String(opts.limit ?? 5000) });
    if (opts.cursor) q.set('cursor', opts.cursor);
    if (opts.at) q.set('at', opts.at);
    const r = await this.callJson<{ entries: VolumeEntry[]; next_cursor?: string | null }>(
      volume,
      `${v(volume)}/files?${q}`,
      opts.signal ? { signal: opts.signal } : {},
    );
    return { entries: r.entries ?? [], next_cursor: r.next_cursor ?? null };
  }

  async readFile(volume: DriveVolume, path: string, range?: string, at?: string, signal?: AbortSignal): Promise<Response> {
    const q = new URLSearchParams({ path, ...(at ? { at } : {}) });
    const timeout = AbortSignal.timeout(FILE_TIMEOUT_MS);
    return this.call(
      volume,
      `${v(volume)}/files/content?${q}`,
      {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: range ? { Range: range } : {},
      },
      true,
    );
  }

  async writeFile(
    volume: DriveVolume,
    path: string,
    body: Uint8Array<ArrayBuffer>,
    opts: { overwrite: boolean; ifMatch?: string; mode?: number },
  ): Promise<{ path: string; size: number; version?: string; commit?: VolumeWriteCommit }> {
    const q = new URLSearchParams({ path, overwrite: String(opts.overwrite) });
    if (opts.mode !== undefined) q.set('mode', (opts.mode & 0o7777).toString(8));
    const r = await this.callJson<{ path: string; size: number; version?: string }>(volume, `${v(volume)}/files/content?${q}`, {
      method: 'PUT',
      body,
      signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/octet-stream', ...(opts.ifMatch ? { 'If-Match': opts.ifMatch } : {}) },
    });
    const commit = parseVolumeWriteCommit(r);
    return {
      path: r.path ?? path,
      size: Number(r.size ?? body.byteLength),
      ...(r.version ? { version: String(r.version) } : {}),
      ...(commit ? { commit } : {}),
    };
  }

  async statFile(volume: DriveVolume, path: string, at?: string, opts: { signal?: AbortSignal } = {}): Promise<VolumeFileStat> {
    const q = new URLSearchParams({ path, ...(at ? { at } : {}) });
    const r = await this.callJson<VolumeFileStat>(volume, `${v(volume)}/files/stat?${q}`, { signal: within(30_000, opts.signal) });
    return {
      path: r.path,
      type: r.type,
      size: Number(r.size ?? 0),
      mtime: Number(r.mtime ?? 0),
      version: r.version ?? null,
      ...(Number.isInteger(r.mode) ? { mode: Number(r.mode) } : {}),
    };
  }

  async planUpload(volume: DriveVolume, plan: unknown): Promise<unknown> {
    if (knownVolumeType(volume.name) !== 'sharedfs') {
      try {
        return await this.callJson<unknown>(volume, `${v(volume)}/files/upload`, {
          method: 'POST',
          body: JSON.stringify(plan),
          signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
        });
      } catch (err) {
        if (!isSharedfsUnsupported(err)) throw err;
      }
    }
    return this.planSharedUpload(volume, plan);
  }

  async putUploadBlock(volume: DriveVolume, uploadId: string, sha: string, body: Uint8Array<ArrayBuffer>): Promise<void> {
    if (isSharedUploadId(uploadId)) return this.putSharedUploadBlock(volume, uploadId, sha, body);
    await this.call(volume, `${v(volume)}/files/upload/${encodeURIComponent(uploadId)}/blocks/${encodeURIComponent(sha)}`, {
      method: 'PUT',
      body,
      signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/octet-stream' },
    });
  }

  async commitUpload(volume: DriveVolume, uploadId: string, body?: Record<string, unknown>): Promise<unknown> {
    if (isSharedUploadId(uploadId)) return this.commitSharedUpload(volume, uploadId);
    return this.callJson<unknown>(volume, `${v(volume)}/files/upload/${encodeURIComponent(uploadId)}/commit`, {
      method: 'POST',
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
    });
  }

  async cancelUpload(volume: DriveVolume, uploadId: string): Promise<void> {
    await this.call(volume, `${v(volume)}/files/upload/${encodeURIComponent(uploadId)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(30_000),
    });
  }

  private async loadSharedUploadPlan(volume: DriveVolume, uploadId: string): Promise<SharedUploadPlan> {
    const m = /^(sfs-\d{13}-[0-9a-f]{16})-([0-9a-f]{32})$/.exec(uploadId);
    if (!m) throw new DriveStorageError(404, 'Upload not found', 'upload_not_found');
    let text: string;
    try {
      text = await (await this.readFile(volume, `${sharedUploadDir(uploadId)}/plan.json`)).text();
    } catch (err) {
      if (err instanceof DriveStorageError && err.status === 404) throw new DriveStorageError(404, 'Upload not found', 'upload_not_found');
      throw err;
    }
    const want = Buffer.from(sealPlan(m[1]!, text), 'hex');
    const got = Buffer.from(m[2]!, 'hex');
    if (want.length !== got.length || !timingSafeEqual(want, got)) {
      throw new DriveStorageError(409, 'The upload changed after it was planned. Start the upload again.', 'upload_tampered');
    }
    return sharedUploadPlan(JSON.parse(text));
  }

  private async planSharedUpload(volume: DriveVolume, raw: unknown): Promise<{ upload_id: string; missing: string[]; expires_at: string }> {
    const plan = sharedUploadPlan(raw);
    const now = Date.now();
    const base = `sfs-${now}-${randomBytes(8).toString('hex')}`;
    const planJson = JSON.stringify(plan);
    const uploadId = `${base}-${sealPlan(base, planJson)}`;
    void this.sweepSharedUploads(volume, now);
    await this.writeFile(volume, `${sharedUploadDir(uploadId)}/plan.json`, new TextEncoder().encode(planJson), { overwrite: false });
    return {
      upload_id: uploadId,
      missing: [...new Set(plan.files.flatMap((f) => f.blocks))],
      expires_at: new Date(now + SHARED_UPLOAD_TTL_MS).toISOString(),
    };
  }

  private async putSharedUploadBlock(volume: DriveVolume, uploadId: string, sha: string, body: Uint8Array<ArrayBuffer>): Promise<void> {
    if (!SHA256.test(sha)) throw new DriveStorageError(400, 'A block is named by its lowercase sha256');
    if (body.byteLength > BLOCK_BYTES) throw new DriveStorageError(400, 'A block is at most 1 MiB', 'block_too_large');
    if (createHash('sha256').update(body).digest('hex') !== sha) {
      throw new DriveStorageError(400, 'The block does not match its sha256', 'block_mismatch');
    }
    const plan = await this.loadSharedUploadPlan(volume, uploadId);
    if (!plan.files.some((f) => f.blocks.includes(sha))) {
      throw new DriveStorageError(400, 'The upload plan does not name this block', 'block_not_in_plan');
    }
    await this.writeFile(volume, `${sharedUploadDir(uploadId)}/${sha}`, body, { overwrite: true });
  }

  private async commitSharedUpload(volume: DriveVolume, uploadId: string): Promise<{ outcome: 'written'; commit_id: null; files: number }> {
    const dir = sharedUploadDir(uploadId);
    const plan = await this.loadSharedUploadPlan(volume, uploadId);
    const staged = new Map<string, number>();
    let cursor: string | undefined;
    do {
      const page = await this.listFilesPage(volume, dir, { recursive: false, cursor, signal: AbortSignal.timeout(FILE_TIMEOUT_MS) });
      for (const e of page.entries) if (e.type === 'file') staged.set(e.path.slice(e.path.lastIndexOf('/') + 1), Number(e.size));
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    for (const f of plan.files) {
      const sizes = f.blocks.map((sha) => staged.get(sha));
      if (sizes.some((s) => s === undefined) || sizes.reduce<number>((a, s) => a + (s ?? 0), 0) !== f.size) {
        throw new DriveStorageError(409, 'Some blocks of the upload were not sent. Send them, then commit again.', 'upload_incomplete');
      }
    }
    for (const f of plan.files) {
      await this.callJson<unknown>(volume, `${v(volume)}/files/content?${new URLSearchParams({ path: f.path, overwrite: String(plan.overwrite) })}`, {
        method: 'PUT',
        body: f.size ? this.stagedBlocks(volume, dir, f.blocks) : new Uint8Array(),
        signal: AbortSignal.timeout(Math.max(FILE_TIMEOUT_MS, Math.ceil(f.size / (8 * BLOCK_BYTES)) * 1_000)),
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(f.size) },
      });
    }
    await this.removeFile(volume, dir, true).catch((err: unknown) => {
      logger.warn(`[drives] removing the staging folder of upload ${uploadId} failed`, { error: err instanceof Error ? err.message : String(err) });
    });
    return { outcome: 'written', commit_id: null, files: plan.files.length };
  }

  private stagedBlocks(volume: DriveVolume, dir: string, blocks: string[]): ReadableStream<Uint8Array> {
    let next = 0;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (next >= blocks.length) return controller.close();
        const res = await this.readFile(volume, `${dir}/${blocks[next++]}`);
        controller.enqueue(new Uint8Array(await res.arrayBuffer()));
      },
    });
  }

  private async sweepSharedUploads(volume: DriveVolume, now: number): Promise<void> {
    if (now - (this.sharedUploadSweeps.get(volume.name) ?? 0) < SHARED_UPLOAD_SWEEP_EVERY_MS) return;
    if (this.sharedUploadSweeps.size >= VOLUME_TYPES_MAX) this.sharedUploadSweeps.clear();
    this.sharedUploadSweeps.set(volume.name, now);
    try {
      const entries = await this.listFiles(volume, SHARED_UPLOADS_DIR, false, AbortSignal.timeout(30_000));
      for (const e of entries) {
        const m = SHARED_UPLOAD_ID.exec(e.path.slice(e.path.lastIndexOf('/') + 1));
        if (e.type === 'dir' && m && now - Number(m[1]) > SHARED_UPLOAD_TTL_MS) await this.removeFile(volume, e.path, true);
      }
    } catch (err) {
      if (err instanceof DriveStorageError && err.status === 404) return;
      logger.warn(`[drives] sweeping abandoned uploads of ${volume.name} failed`, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  async writeFiles(
    volume: DriveVolume,
    files: Array<{ path: string; bytes: Uint8Array<ArrayBuffer>; mode?: number }>,
    opts: { overwrite: boolean },
  ): Promise<VolumeWriteCommit | undefined> {
    if (!files.length) return;
    if (knownVolumeType(volume.name) === 'sharedfs') return this.writeSharedFiles(volume, files, opts);
    const blocks = new Map<string, Uint8Array<ArrayBuffer>>();
    const planned = files.map((f) => {
      const shas: string[] = [];
      for (let off = 0; off < f.bytes.byteLength; off += BLOCK_BYTES) {
        const block = f.bytes.subarray(off, Math.min(f.bytes.byteLength, off + BLOCK_BYTES));
        const sha = createHash('sha256').update(block).digest('hex');
        blocks.set(sha, block);
        shas.push(sha);
      }
      return { path: f.path, size: f.bytes.byteLength, blocks: shas, ...(f.mode !== undefined ? { mode: f.mode } : {}) };
    });
    let plan: { upload_id: string; missing?: string[] };
    try {
      plan = await this.callJson<{ upload_id: string; missing?: string[] }>(volume, `${v(volume)}/files/upload`, {
        method: 'POST',
        body: JSON.stringify({ files: planned, overwrite: opts.overwrite }),
        signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
      });
    } catch (err) {
      if (isSharedfsUnsupported(err)) return this.writeSharedFiles(volume, files, opts);
      throw err;
    }
    const missing = [...new Set(plan.missing ?? [])];
    for (let i = 0; i < missing.length; i += BLOCK_CONCURRENCY) {
      await Promise.all(missing.slice(i, i + BLOCK_CONCURRENCY).map((sha) => this.putUploadBlock(volume, plan.upload_id, sha, blocks.get(sha)!)));
    }
    return parseVolumeWriteCommit(await this.commitUpload(volume, plan.upload_id));
  }

  private async writeSharedFiles(
    volume: DriveVolume,
    files: Array<{ path: string; bytes: Uint8Array<ArrayBuffer>; mode?: number }>,
    opts: { overwrite: boolean },
  ): Promise<undefined> {
    for (let i = 0; i < files.length; i += SHARED_WRITE_CONCURRENCY) {
      await Promise.all(
        files.slice(i, i + SHARED_WRITE_CONCURRENCY).map((f) =>
          this.writeFile(volume, f.path, f.bytes, { overwrite: opts.overwrite, ...(f.mode !== undefined ? { mode: f.mode } : {}) }),
        ),
      );
    }
    return undefined;
  }

  async makeFolder(volume: DriveVolume, path: string): Promise<void> {
    try {
      await this.call(volume, `${v(volume)}/files/folder`, {
        method: 'POST',
        body: JSON.stringify({ path }),
        signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
      });
    } catch (err) {
      if (err instanceof DriveStorageError && err.code === 'path_exists') return;
      throw err;
    }
  }

  async moveFile(volume: DriveVolume, src: string, dst: string): Promise<void> {
    await this.call(volume, `${v(volume)}/files/move`, {
      method: 'POST',
      body: JSON.stringify({ src, dst, overwrite: false }),
      signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
    });
  }

  async removeFile(volume: DriveVolume, path: string, recursive: boolean): Promise<void> {
    const q = new URLSearchParams({ path, recursive: String(recursive) });
    await this.call(volume, `${v(volume)}/files?${q}`, { method: 'DELETE', signal: AbortSignal.timeout(FILE_TIMEOUT_MS) });
  }

  async listCommits(
    volume: DriveVolume,
    limit = 100,
    opts: { includeSide?: boolean; before?: string; signal?: AbortSignal } = {},
  ): Promise<VolumeCommit[]> {
    const query = new URLSearchParams({
      limit: String(limit),
      ...(opts.includeSide ? { include_side: 'true' } : {}),
      ...(opts.before ? { before: opts.before } : {}),
    });
    const r = await this.callJson<{ commits: VolumeCommit[] }>(
      volume,
      `${v(volume)}/commits?${query}`,
      opts.signal ? { signal: within(CALL_TIMEOUT_MS, opts.signal) } : {},
    );
    return r.commits ?? [];
  }

  async getCommit(volume: DriveVolume, commitId: string, opts: { signal?: AbortSignal } = {}): Promise<VolumeCommit> {
    return this.callJson<VolumeCommit>(
      volume,
      `${v(volume)}/commits/${encodeURIComponent(commitId)}`,
      opts.signal ? { signal: within(CALL_TIMEOUT_MS, opts.signal) } : {},
    );
  }

  async commitChangedPaths(
    volume: DriveVolume,
    to: string,
    opts: { pageLimit?: number; maxPages?: number; signal?: AbortSignal } = {},
  ): Promise<string[]> {
    const [pageLimit, maxPages] = [opts.pageLimit ?? VOLUME_DIFF_PAGE_LIMIT, opts.maxPages ?? VOLUME_DIFF_MAX_PAGES];
    const paths = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      const q = new URLSearchParams({ to, limit: String(pageLimit), ...(cursor ? { cursor } : {}) });
      const r = await this.callJson<{ changes?: Array<{ path: string; old_path?: string | null }>; next_cursor?: string | null }>(
        volume,
        `${v(volume)}/diff?${q}`,
        { signal: within(30_000, opts.signal) },
      );
      for (const change of r.changes ?? []) {
        for (const path of [change.path, change.old_path]) if (path) paths.add(path.replace(/^\/+/, ''));
      }
      cursor = r.next_cursor ?? null;
      if (!cursor) return [...paths];
    }
    throw new DriveStorageError(503, `The changes of commit ${to} fill more than ${maxPages} pages of ${pageLimit}`, 'diff_too_large');
  }

  async commitFirstChangedPaths(
    volume: DriveVolume,
    to: string,
    opts: { limit: number; signal?: AbortSignal },
  ): Promise<{ paths: string[]; more: boolean }> {
    const q = new URLSearchParams({ to, limit: String(opts.limit) });
    const r = await this.callJson<{ changes?: Array<{ path: string; old_path?: string | null }>; next_cursor?: string | null }>(
      volume,
      `${v(volume)}/diff?${q}`,
      { signal: within(30_000, opts.signal) },
    );
    const paths = new Set<string>();
    for (const change of r.changes ?? []) {
      for (const path of [change.path, change.old_path]) if (path) paths.add(path.replace(/^\/+/, ''));
    }
    return { paths: [...paths], more: !!r.next_cursor };
  }

  async *changesBetween(
    volume: DriveVolume,
    from: string,
    to: string,
    opts: { signal?: AbortSignal; maxPages?: number; eachPage?: <T>(call: () => Promise<T>) => Promise<T> } = {},
  ): AsyncGenerator<VolumeChange> {
    const maxPages = opts.maxPages ?? VOLUME_DIFF_MAX_PAGES;
    const eachPage: <T>(call: () => Promise<T>) => Promise<T> = opts.eachPage ?? ((call) => call());
    const strip = (path: string) => path.replace(/^\/+/, '');
    let cursor: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      if (page > 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const q = new URLSearchParams({ from, to, limit: String(VOLUME_DIFF_PAGE_LIMIT), ...(cursor ? { cursor } : {}) });
      const r = await eachPage(() =>
        this.callJson<{ changes?: VolumeChange[]; next_cursor?: string | null }>(
          volume,
          `${v(volume)}/diff?${q}`,
          { signal: within(30_000, opts.signal) },
        ),
      );
      for (const change of r.changes ?? []) {
        yield { ...change, path: strip(change.path), old_path: change.old_path ? strip(change.old_path) : null, before: change.before ?? null, after: change.after ?? null };
      }
      cursor = r.next_cursor ?? null;
      if (!cursor) return;
    }
    throw new DriveStorageError(503, `The changes between ${from} and ${to} fill more than ${maxPages} pages of ${VOLUME_DIFF_PAGE_LIMIT}`, 'diff_too_large');
  }

  async listVolumeMounts(volume: DriveVolume): Promise<VolumeMount[]> {
    const r = await this.callJson<{ mounts?: Array<Record<string, unknown>> }>(volume, `${v(volume)}/mounts`, {
      signal: AbortSignal.timeout(15_000),
    });
    return (r.mounts ?? []).map((m) => ({
      sandboxId: String(m.sandbox_id ?? ''),
      mountPath: String(m.mount_path ?? ''),
      state: String(m.state ?? ''),
    }));
  }

  async restoreVolume(volume: DriveVolume, to: string, said?: VolumeAttribution): Promise<VolumeCommit | undefined> {
    const res = await this.call(volume, `${v(volume)}/restore`, { method: 'POST', body: JSON.stringify({ to, ...said }) });
    const body = (await res.json().catch(() => null)) as Partial<VolumeCommit> | null;
    return body && typeof body.id === 'string' && body.id ? (body as VolumeCommit) : undefined;
  }

  /** Take a commit now (`POST /v1/volumes/:v/commit`). */
  async commitVolume(volume: DriveVolume): Promise<void> {
    await this.call(volume, `${v(volume)}/commit`, { method: 'POST', body: '{}' });
  }

  async getMountLimits(): Promise<PlatinumMountLimits> {
    if (this.platinumLimitsCache && Date.now() < this.platinumLimitsCache.at) return this.platinumLimitsCache.value;
    this.platinumLimitsRead ??= this.callJson<PlatinumMountLimits>(null, '/v1/volumes/limits', { signal: AbortSignal.timeout(5_000) })
      .then((value) => {
        this.platinumLimitsCache = { value, at: Date.now() + PLATINUM_LIMITS_TTL_MS };
        return value;
      })
      .catch((err: unknown) => {
        const { log, suppressed } = logWindowDecision('platinum volume limits', Date.now());
        if (log) logger.warn('[drives] reading the Platinum volume limits failed:', { error: err instanceof Error ? err.message : String(err), suppressed });
        this.platinumLimitsCache = { value: {}, at: Date.now() + PLATINUM_LIMITS_RETRY_MS };
        return {} as PlatinumMountLimits;
      })
      .finally(() => {
        this.platinumLimitsRead = null;
      });
    return this.platinumLimitsRead;
  }

  async sandboxMounts(externalId: string): Promise<SandboxVolumeMount[] | null> {
    try {
      const body = await this.callJson<{ volume_mounts?: Array<Record<string, unknown>> | Record<string, unknown> }>(
        null,
        `/v1/sandboxes/${encodeURIComponent(externalId)}`,
        { signal: AbortSignal.timeout(10_000) },
      );
      const mounts = body.volume_mounts;
      if (!mounts) return [];
      if (!Array.isArray(mounts)) {
        return Object.keys(mounts).map((mountPath) => ({ mountPath, volume: '', readOnly: false, subdir: '/' }));
      }
      return mounts.map((m) => ({
        mountPath: String(m.mount_path ?? m.path ?? ''),
        volume: String(m.volume_name ?? m.volume_id ?? ''),
        readOnly: m.read_only === true,
        subdir: typeof m.subdir === 'string' && m.subdir ? m.subdir : '/',
      }));
    } catch {
      return null;
    }
  }

  async attachSandboxVolume(
    externalId: string,
    mountPath: string,
    input: { volume: DriveVolume; readOnly: boolean; subdir?: string },
  ): Promise<void> {
    await assertDriveWritable(input.volume);
    try {
      await this.call(null, sandboxMount(externalId, mountPath), {
        method: 'POST',
        body: JSON.stringify({
          volume: input.volume.name,
          read_only: input.readOnly,
          ...(input.subdir ? { subdir: input.subdir } : {}),
          share: 'node',
        }),
        signal: AbortSignal.timeout(45_000),
      });
    } catch (err) {
      if (!(err instanceof DriveStorageError)) throw err;
      if (err.code === 'quota_exceeded') {
        throw new DriveStorageError(
          409,
          'This session already mounts as many drives as a session can. Take a drive out of it first.',
          'drive_mount_limit',
        );
      }
      if (err.code === 'sandbox_not_running') {
        throw new DriveStorageError(409, 'The session is not running; the drive mounts when it starts', err.code);
      }
      if (err.code === 'path_exists') {
        throw new DriveStorageError(409, 'Another drive is already mounted at that path', err.code);
      }
      if (err.code === 'template_lacks_volume_support') {
        throw new DriveStorageError(409, 'This session’s sandbox image cannot mount drives', err.code);
      }
      throw err;
    }
  }

  async detachSandboxVolume(externalId: string, mountPath: string): Promise<void> {
    try {
      await this.call(null, sandboxMount(externalId, mountPath), {
        method: 'DELETE',
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      if (err instanceof DriveStorageError && err.status === 404) return;
      throw err;
    }
  }

  async unmountInGuest(externalId: string, mountPath: string): Promise<void> {
    const q = shellQuote(mountPath);
    await this.execInSandbox(externalId, `if mountpoint -q ${q}; then umount ${q} 2>/dev/null || umount -l ${q}; fi`);
  }

  async execInSandbox(externalId: string, script: string, timeoutMs = 20_000): Promise<void> {
    let res: Response;
    try {
      res = await this.call(null, `/v1/sandboxes/${encodeURIComponent(externalId)}/exec`, {
        method: 'POST',
        body: JSON.stringify({ cmd: ['bash', '-c', `sudo -n bash -c ${shellQuote(script)}`], timeout_ms: timeoutMs }),
        signal: AbortSignal.timeout(timeoutMs + 10_000),
      });
    } catch (err) {
      throw new Error(`exec refused: ${err instanceof DriveStorageError ? `${err.status} ${err.code ?? ''}` : String(err)}`);
    }
    const body = (await res.json().catch(() => ({}))) as { result?: { exit_code?: number; stderr?: string; error?: string } };
    const code = body.result?.exit_code;
    if (code !== 0) throw new Error(`exec exited ${code ?? '?'}: ${(body.result?.stderr ?? body.result?.error ?? '').slice(0, 200)}`);
  }
}
