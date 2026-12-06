---
title: Phase 2 Implementation Spec — Drives & Memory Full Platinum Decoupling (ObjectStore + Postgres)
phase: 2
status: locked-to-contract-lock-7
baseline: dev @ 09b39d6ac0
decision_ref: D2 (full Platinum decoupling, zero cross-border data)
---

# Phase 2 Implementation Spec: Drives, Memory & Dictation Platinum Decoupling

## 1. Objective & Architecture Overview

Phase 2 eliminates the remaining runtime dependency on Platinum Volumes for **Drives (Files)**, **My Kortix Personal Memory**, **Session Drive Sync (`KORTIX_DRIVE_SYNC=1`)**, and **Dictation** on domestic deployments — while keeping Platinum's existing volume path 100% untouched when Platinum is active.

Key design choices:
1. **Reuse existing `ObjectStore` (`apps/api/src/object-store/s3.ts`)**: Never hand-sign S3/OSS requests or add a second S3 SDK. `ObjectStore` already wraps `@aws-sdk/client-s3` (`^3.1131.0`), supports custom S3-compatible endpoints (Alibaba Cloud OSS S3-compatible endpoint, Tencent COS, Huawei OBS, local MinIO, Supabase Storage), handles `forcePathStyle`, and handles `If-None-Match: *` vs `head-then-put`.
2. **Facade preservation (`apps/api/src/drives/volumes.ts`)**: Keep every exported function signature in `apps/api/src/drives/volumes.ts` intact so all callers (`drives/routes.ts`, `drives/service.ts`, `drives/limits.ts`, `memory/volume-ops.ts`, `projects/routes/session-drive-sync.ts`) automatically work across both backends with zero API contract changes.
3. **Zero cross-border data**: On domestic deployments (`KORTIX_DRIVE_STORAGE_BACKEND=object` or `auto` without Platinum), every file byte stays in domestic OSS/MinIO and every metadata row stays in domestic Postgres. Zero HTTP requests leave to `api.platinum.dev`.

```text
+-------------------------------------------------------------------+
| Callers (unchanged public API):                                   |
|  drives/routes.ts | drives/service.ts | drives/limits.ts          |
|  memory/volume-ops.ts | projects/routes/session-drive-sync.ts     |
+--------------------------------+----------------------------------+
                                 |
                                 v
+-------------------------------------------------------------------+
| apps/api/src/drives/volumes.ts (Public Facade — delegates)        |
|  calls getDriveStorageBackend(volumeOrKind)                       |
+---------------+----------------------------------+----------------+
                |                                  |
                v                                  v
+-------------------------------+  +--------------------------------+
| PlatinumDriveStorageBackend   |  | ObjectDriveStorageBackend      |
| (platinum-storage-backend.ts) |  | (object-storage-backend.ts)    |
|                               |  |                                |
| Exact existing Platinum       |  | - apps/api/src/object-store/   |
| /v1/volumes/* HTTP calls      |  |   s3.ts (ObjectStore -> OSS /  |
| (0 behavior change)           |  |   COS / MinIO)                 |
|                               |  | - Postgres tables:             |
|                               |  |   drive_entries, drive_commits,|
|                               |  |   drive_entry_versions,        |
|                               |  |   drive_uploads                |
+-------------------------------+  +--------------------------------+
                                                   ^
                                                   | HTTP over KORTIX_API_URL
                                                   | (session sandbox token)
                                   +--------------------------------+
                                   | In-Sandbox kortix-agent:8000   |
                                   | KORTIX_DRIVE_SYNC=1            |
                                   | drive-sync/drive-sync.ts       |
                                   | (already built — 0 Platinum!)  |
                                   +--------------------------------+
```

---

## 2. Configuration & Environment Variables

Add to `envSchema` and exported `config` in `apps/api/src/config.ts`:

| Env Var | Type / Default | Purpose |
|---|---|---|
| `KORTIX_DRIVE_STORAGE_BACKEND` | `z.enum(['auto', 'platinum', 'object']).optional().default('auto')` | `'auto'`: use `'platinum'` if `isPlatinumConfigured()`, else `'object'` if `KORTIX_DRIVE_S3_BUCKET` is set |
| `KORTIX_DRIVE_S3_BUCKET` | `optStr` | Bucket name (OSS / COS / MinIO) for Drives & Memory blobs |
| `KORTIX_DRIVE_S3_REGION` | `optStrDefault('cn-hangzhou')` | S3 signing region (e.g. `oss-cn-hangzhou` or `us-east-1` for MinIO) |
| `KORTIX_DRIVE_S3_ENDPOINT` | `optUrl('')` | S3-compatible endpoint URL (e.g. `https://oss-cn-hangzhou.aliyuncs.com` or `http://127.0.0.1:9000`) |
| `KORTIX_DRIVE_S3_PUBLIC_ENDPOINT` | `optUrl('')` | Optional public endpoint for presigned downloads |
| `KORTIX_DRIVE_S3_FORCE_PATH_STYLE` | `optBoolFalse` (`false`) | `true` for MinIO / local S3; `false` for OSS virtual-hosted style |
| `KORTIX_DRIVE_S3_PREFIX` | `optStrDefault('drives/')` | Key prefix inside bucket (normalized with trailing `/`) |
| `KORTIX_DRIVE_S3_ACCESS_KEY_ID` | `optStr` (secret) | Object store access key |
| `KORTIX_DRIVE_S3_SECRET_ACCESS_KEY` | `optStr` (secret) | Object store secret key |
| `KORTIX_DRIVE_MAX_BYTES_PER_VOLUME` | `optInt(50 * 1024 * 1024 * 1024)` (50 GiB) | Per-drive quota cap enforced in `ObjectDriveStorageBackend` |
| `KORTIX_DRIVE_MAX_FILE_BYTES` | `optInt(10 * 1024 * 1024 * 1024)` (10 GiB) | Max single-file size enforced in `ObjectDriveStorageBackend` |
| `KORTIX_DICTATION_PROVIDER` | `z.enum(['platinum', 'openai-compatible', 'disabled']).optional().default('platinum')` | Selects dictation transcription backend |
| `KORTIX_DICTATION_API_URL` | `optUrl('')` | OpenAI-compatible `/audio/transcriptions` base URL (e.g. domestic Whisper / DashScope proxy) |
| `KORTIX_DICTATION_API_KEY` | `optStr` (secret) | Bearer key for `openai-compatible` dictation |
| `KORTIX_DICTATION_MODEL` | `optStrDefault('whisper-1')` | Model name sent in `FormData` for `openai-compatible` dictation |

---

## 3. Database Schema & Additive Migration

### 3.1 Drizzle Schema (`packages/db/src/schema/kortix.ts`)

1. **Extend `kortix.drives`** (`packages/db/src/schema/kortix.ts:9477-9524`) with one nullable column:
   ```ts
   /** 'platinum' (or null for legacy rows) vs 'object' (ObjectStore + Postgres). */
   storageBackend: text('storage_backend'),
   ```
   - Nullable with no `NOT NULL` -> zero-downtime safe (`MIGRATIONS.md`). Existing rows stay `null` (interpreted as `'platinum'`).

2. **Add 4 new tables** in `kortix` schema (RLS enabled, no public policy — API service role only, matching `drive_folder_admin_reads`):

   - **`kortix.drive_entries`** — live file/folder index per drive volume:
     ```ts
     export const driveEntries = kortixSchema.table('drive_entries', {
       driveId: uuid('drive_id').notNull().references(() => drives.driveId, { onDelete: 'cascade' }),
       path: text('path').notNull(), // canonical absolute path starting with '/', no trailing slash except '/'
       parentDir: text('parent_dir').notNull(), // immediate parent folder (e.g. '/', '/Users', '/Users/alice') for O(folder) non-recursive listing
       entryType: text('entry_type').notNull(), // 'file' | 'dir'
       sizeBytes: bigint('size_bytes', { mode: 'number' }).default(0).notNull(),
       blobKey: text('blob_key'), // S3 key: `${prefix}volumes/<volumeName>/blobs/<sha256>` (null for dir or 0-byte)
       contentSha256: text('content_sha256'), // 64-char lowercase hex
       etag: text('etag').notNull(), // version tag for If-Match optimistic concurrency
       mode: integer('mode').default(0o644).notNull(),
       mtimeMs: bigint('mtime_ms', { mode: 'number' }).notNull(),
       updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
     }, (table) => [
       primaryKey({ columns: [table.driveId, table.path] }),
       index('idx_drive_entries_drive_parent').on(table.driveId, table.parentDir, table.path),
       index('idx_drive_entries_drive_prefix').on(table.driveId, table.path),
       check('drive_entries_type', sql`${table.entryType} in ('file', 'dir')`),
     ]);
     ```

   - **`kortix.drive_commits`** — append-only commit log per drive (supports `listVolumeCommits`, `getVolumeCommit`, `driveVolumeHead`, `restoreVolume`):
     ```ts
     export const driveCommits = kortixSchema.table('drive_commits', {
       commitId: uuid('commit_id').defaultRandom().primaryKey(),
       driveId: uuid('drive_id').notNull().references(() => drives.driveId, { onDelete: 'cascade' }),
       parentId: uuid('parent_id'),
       kind: text('kind').notNull().default('api_write'), // 'api_write' | 'sync_write' | 'restore'
       authorKind: text('author_kind').notNull().default('system'),
       authorId: text('author_id'),
       changedPaths: integer('changed_paths').default(0).notNull(),
       deletedPaths: integer('deleted_paths').default(0).notNull(),
       createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
     }, (table) => [
       index('idx_drive_commits_drive_created').on(table.driveId, table.createdAt),
     ]);
     ```

   - **`kortix.drive_entry_versions`** — point-in-time file snapshots per commit (supports `readVolumeFile(..., at)`, `statVolumeFile(..., at)`, `listVolumeFiles(..., at)`, and `restoreVolume(..., to)`):
     ```ts
     export const driveEntryVersions = kortixSchema.table('drive_entry_versions', {
       commitId: uuid('commit_id').notNull().references(() => driveCommits.commitId, { onDelete: 'cascade' }),
       driveId: uuid('drive_id').notNull().references(() => drives.driveId, { onDelete: 'cascade' }),
       path: text('path').notNull(),
       op: text('op').notNull(), // 'put' | 'delete' | 'mkdir'
       entryType: text('entry_type').notNull(), // 'file' | 'dir'
       sizeBytes: bigint('size_bytes', { mode: 'number' }).default(0).notNull(),
       blobKey: text('blob_key'),
       contentSha256: text('content_sha256'),
       etag: text('etag'),
       mode: integer('mode').default(0o644).notNull(),
       mtimeMs: bigint('mtime_ms', { mode: 'number' }).notNull(),
     }, (table) => [
       primaryKey({ columns: [table.commitId, table.path] }),
       index('idx_drive_entry_versions_drive_path').on(table.driveId, table.path),
       check('drive_entry_versions_op', sql`${table.op} in ('put', 'delete', 'mkdir')`),
     ]);
     ```

   - **`kortix.drive_uploads`** — stateful chunked/block upload sessions (`planVolumeUpload` -> `putVolumeUploadBlock` -> `commitVolumeUpload`):
     ```ts
     export const driveUploads = kortixSchema.table('drive_uploads', {
       uploadId: text('upload_id').primaryKey(), // `obj-<ulid/uuid>`
       driveId: uuid('drive_id').notNull().references(() => drives.driveId, { onDelete: 'cascade' }),
       planJson: jsonb('plan_json').notNull(), // { files: Array<{ path, size, blocks: string[] }>, overwrite: boolean }
       receivedBlocks: jsonb('received_blocks').$type<Record<string, number>>().default({}).notNull(), // sha256 -> bytes
       expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
       createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
     }, (table) => [
       index('idx_drive_uploads_expires').on(table.expiresAt),
     ]);
     ```

### 3.2 Migration SQL Rules

Generate via `pnpm migrate:generate add_object_drive_storage` (creates `packages/db/migrations/<ts>_add_object_drive_storage.sql` + updates `packages/db/drizzle/`):
- Begins with `SET lock_timeout = '5s'; SET statement_timeout = '30s';`.
- `ALTER TABLE "kortix"."drives" ADD COLUMN IF NOT EXISTS "storage_backend" text;` (nullable -> zero lock rewrite).
- `CREATE TABLE IF NOT EXISTS` for the 4 brand-new tables + their inline indexes (indexes on brand-new empty tables in the same migration are zero-downtime safe and pass squawk).
- Run `pnpm --filter @kortix/db lint` -> must pass with 0 errors and 0 squawk warnings.

---

## 4. `DriveStorageBackend` Interface & Implementations

### 4.1 Backend Contract (`apps/api/src/drives/storage-backend.ts`)

```ts
export type DriveStorageBackendKind = 'platinum' | 'object';

export interface DriveStorageBackend {
  readonly kind: DriveStorageBackendKind;
  isAvailable(): boolean;

  openVolume(volume: DriveVolume, signal?: AbortSignal, opts?: { preferShared?: boolean }): Promise<VolumeInfo>;
  getVolume(volume: DriveVolume, signal?: AbortSignal): Promise<VolumeInfo>;
  deleteVolume(volume: DriveVolume): Promise<void>;
  getVolumeHead(volume: DriveVolume, signal?: AbortSignal): Promise<DriveVolumeHead>;
  getVolumeFolderUsage(volume: DriveVolume, path: string): Promise<{ bytes: number; complete: boolean } | null>;
  getVolumeHealth(volume: DriveVolume): Promise<{ status: string; reason: string | null }>;

  listFiles(volume: DriveVolume, path: string, recursive: boolean, signal?: AbortSignal, at?: string): Promise<VolumeEntry[]>;
  listFilesPage(volume: DriveVolume, path: string, opts: { recursive: boolean; cursor?: string; signal?: AbortSignal; at?: string }): Promise<{ entries: VolumeEntry[]; next_cursor: string | null }>;
  readFile(volume: DriveVolume, path: string, range?: string, at?: string): Promise<Response>;
  writeFile(volume: DriveVolume, path: string, body: Uint8Array<ArrayBuffer>, opts: { overwrite: boolean; ifMatch?: string; mode?: number }): Promise<{ path: string; size: number; version?: string; commit?: VolumeWriteCommit }>;
  writeFiles(volume: DriveVolume, files: Array<{ path: string; bytes: Uint8Array<ArrayBuffer> }>, opts: { overwrite: boolean }): Promise<VolumeWriteCommit | undefined>;
  statFile(volume: DriveVolume, path: string, at?: string): Promise<VolumeFileStat>;
  makeFolder(volume: DriveVolume, path: string): Promise<void>;
  moveFile(volume: DriveVolume, src: string, dst: string): Promise<void>;
  removeFile(volume: DriveVolume, path: string, recursive: boolean): Promise<void>;

  planUpload(volume: DriveVolume, plan: unknown): Promise<unknown>;
  putUploadBlock(volume: DriveVolume, uploadId: string, sha: string, body: Uint8Array<ArrayBuffer>): Promise<void>;
  commitUpload(volume: DriveVolume, uploadId: string): Promise<unknown>;

  listCommits(volume: DriveVolume, limit?: number, opts?: { includeSide?: boolean; before?: string }): Promise<VolumeCommit[]>;
  getCommit(volume: DriveVolume, commitId: string): Promise<VolumeCommit>;
  restoreVolume(volume: DriveVolume, to: string): Promise<void>;

  getMountLimits(): Promise<PlatinumMountLimits>;
  listVolumeMounts(volume: DriveVolume): Promise<VolumeMount[]>;

  // Optional Platinum-only native VM mount operations (implemented on
  // PlatinumDriveStorageBackend; omitted on ObjectDriveStorageBackend, which
  // uses HTTP KORTIX_DRIVE_SYNC=1 instead).
  sandboxMounts?(externalId: string): Promise<SandboxVolumeMount[] | null>;
  attachSandboxVolume?(externalId: string, mountPath: string, input: { volume: DriveVolume; readOnly: boolean; subdir?: string }): Promise<void>;
  detachSandboxVolume?(externalId: string, mountPath: string): Promise<void>;
  unmountInGuest?(externalId: string, mountPath: string): Promise<void>;
}

export function resolveDriveStorageBackendKind(): DriveStorageBackendKind | null;
export function getDriveStorageBackend(kind?: DriveStorageBackendKind | null): DriveStorageBackend;
```

Resolution rules in `resolveDriveStorageBackendKind()`:
- `'platinum'`: returns `'platinum'` if `isPlatinumConfigured()`, else `null`.
- `'object'`: returns `'object'` if `Boolean(config.KORTIX_DRIVE_S3_BUCKET.trim())`, else `null`.
- `'auto'` (default):
  - If ONLY Platinum is configured -> `'platinum'`.
  - If ONLY `KORTIX_DRIVE_S3_BUCKET` is configured -> `'object'`.
  - If BOTH Platinum and `KORTIX_DRIVE_S3_BUCKET` are configured -> `'platinum'` if `config.getDefaultProvider() === 'platinum'`, else `'object'` (existing drive rows always honor their persisted `drives.storage_backend`).
  - If neither is configured -> `null`.

Per-drive routing:
- Add optional `backend?: DriveStorageBackendKind` field to `DriveVolume` (`apps/api/src/drives/volumes.ts:189`).
- `driveVolume(drive)` in `apps/api/src/drives/service.ts:174` populates `backend: (drive.storageBackend as DriveStorageBackendKind | null) ?? undefined`.
- `ensureProjectDrive()` sets `storageBackend: resolveDriveStorageBackendKind() ?? 'platinum'` on newly inserted rows so mixed deployments (old Platinum drives + new domestic drives) route each drive to its own authoritative backend!

### 4.2 `PlatinumDriveStorageBackend` (`apps/api/src/drives/platinum-storage-backend.ts`)

- Mechanical extraction of the existing Platinum `/v1/volumes/*` HTTP logic currently in `apps/api/src/drives/volumes.ts`.
- Zero behavioral changes; all existing `volumes-*.test.ts` tests remain green.

### 4.3 `ObjectDriveStorageBackend` (`apps/api/src/drives/object-storage-backend.ts`)

Uses one lazy `ObjectStore` instance (`apps/api/src/object-store/s3.ts`):
```ts
const driveObjectStore = new ObjectStore(() => ({
  name: 'drive-storage',
  bucket: config.KORTIX_DRIVE_S3_BUCKET,
  region: config.KORTIX_DRIVE_S3_REGION,
  endpoint: config.KORTIX_DRIVE_S3_ENDPOINT,
  publicEndpoint: config.KORTIX_DRIVE_S3_PUBLIC_ENDPOINT,
  forcePathStyle: config.KORTIX_DRIVE_S3_FORCE_PATH_STYLE,
  accessKeyId: config.KORTIX_DRIVE_S3_ACCESS_KEY_ID,
  secretAccessKey: config.KORTIX_DRIVE_S3_SECRET_ACCESS_KEY,
}));
```

#### S3 Object Key Layout (Content-Addressed Deduplication)
- Blob key: `${prefix}volumes/${volume.name}/blobs/${sha256}` (immutable, content-addressed; written via `putIfAbsent`, so identical files and historical versions deduplicate automatically and never overwrite an active reader's bytes!).
- Staged upload block key: `${prefix}volumes/${volume.name}/uploads/${uploadId}/${sha256}`.

#### Exact Operation Semantics
1. **`openVolume` / `getVolume`**:
   - Look up `drives` row by `platinumVolumeName = volume.name`.
   - Compute stats via SQL aggregate on `drive_entries` (`SUM(size_bytes)`, `COUNT(*) FILTER (WHERE entry_type = 'file')`) + newest `drive_commits` row (`commit_id`, `created_at`).
   - Return `VolumeInfo` with `id: `obj:${drive.driveId}``, `type: 'block'`, `head_commit_id: latestCommitId`, `size_limit_bytes: config.KORTIX_DRIVE_MAX_BYTES_PER_VOLUME`.
2. **`writeFile(volume, path, body, opts)`**:
   - Validate `body.byteLength <= config.KORTIX_DRIVE_MAX_FILE_BYTES` (throw `DriveStorageError(413, ..., 'file_too_large')`).
   - Check volume quota (`usedBytes + delta <= config.KORTIX_DRIVE_MAX_BYTES_PER_VOLUME`, throw `DriveStorageError(403, ..., 'storage_limit_exceeded')`).
   - Compute `sha256 = createHash('sha256').update(body).digest('hex')`, `etag = `"${sha256.slice(0, 16)}-${Date.now()}"``.
   - Upload bytes to `${prefix}volumes/${volume.name}/blobs/${sha256}` via `driveObjectStore.putIfAbsent(...)` (outside DB tx so S3 latency never holds PG locks!).
   - Inside one Postgres transaction (`withDbTransaction`):
     - Acquire `pg_advisory_xact_lock(hashtext(driveId))` to serialize head commits for this drive.
     - Check existing `drive_entries` row at `(driveId, path)`:
       - If exists and `entryType === 'dir'`: throw `DriveStorageError(409, 'A folder with that name already exists', 'path_exists')`.
       - If exists and `!opts.overwrite`: throw `DriveStorageError(409, 'A file or folder with that name already exists', 'path_exists')`.
       - If `opts.ifMatch` is provided and `existing?.etag !== opts.ifMatch`: throw `DriveStorageError(409, FILE_CHANGED_MESSAGE, 'file_changed')`.
     - Ensure parent `dir` rows exist in `drive_entries`.
     - Insert `drive_commits` row (`parent_id = prevHead`).
     - Upsert `drive_entries` row + insert `drive_entry_versions` row (`op = 'put'`).
   - Bust `volumeListMemo` (`bustVolumeListCache(volume.name)`).
   - Return `{ path, size: body.byteLength, version: etag, commit: { id: commitId, created_at } }`.
3. **`readFile(volume, path, range, at)`**:
   - If `at` is specified, resolve latest `drive_entry_versions` row for `(driveId, path)` at or before commit `at` (using commit `created_at` ordering); if `op === 'delete'` or missing -> throw `DriveStorageError(404, ...)`.
   - Else read `drive_entries` row at `(driveId, path)`.
   - Fetch bytes from `driveObjectStore.getBytes(blobKey)` (or handle empty 0-byte file without S3 call).
   - Honor HTTP `Range: bytes=start-end` header (used by `memory/volume-ops.ts` `headBytes` reads!):
     - On 0-byte file with range request -> return `new Response(null, { status: 416, headers: { etag } })` (exact match for `volume-ops.ts:68`!).
     - On valid range -> return `206 Partial Content` with `Content-Range`, `ETag`, `Content-Length`.
     - On full read -> return `200 OK` with `ETag`, `Content-Length`, `Content-Type: application/octet-stream`.
4. **`listFiles` / `listFilesPage`**:
   - Query `drive_entries` by `driveId` and path prefix (`/` lists direct children if `!recursive`, or all descendants if `recursive`).
   - Filter out `isKortixInternalPath` when callers expect it (preserve raw listing semantics matching Platinum).
   - Cursor pagination via lexicographic `path > cursor` with `LIMIT 5000`.
5. **Chunked Block Upload (`planUpload` / `putUploadBlock` / `commitUpload`)**:
   - `planUpload`: validate 1 MiB (`1048576`) block plan, check `drive_entries` / S3 for already-present single-block blobs (or report all unique block SHAs as `missing`), insert `drive_uploads` row with `upload_id = obj-<uuid>` and 6 h TTL, sweep expired `drive_uploads`.
   - `putUploadBlock`: validate SHA-256 of body matches `sha` (`400 block_mismatch`), verify `sha` is in `plan_json`, write block to `${prefix}volumes/${volume.name}/uploads/${uploadId}/${sha}`, atomically record `received_blocks[sha] = body.byteLength` in Postgres.
   - `commitUpload`: verify every planned block is present and total size matches; assemble each file (streaming/concatenating blocks, computing whole-file SHA-256, uploading final blob to `blobs/<sha256>`), commit ALL files atomically in one `drive_commits` transaction, delete `drive_uploads` row and async-delete staged block keys from S3.
6. **`moveFile` / `removeFile` / `makeFolder` / `restoreVolume`**:
   - `moveFile`: inside advisory-locked tx, move file or subtree (`path = src OR path LIKE src || '/%'`), reject `409` if destination exists, record commit + version rows (`delete` old, `put` new).
   - `removeFile`: reject `409` if non-empty dir and `!recursive`; otherwise delete matching `drive_entries` and record commit + `delete` version rows. (Blob garbage collection is async/deferred so historical commits remain readable!)
   - `restoreVolume(volume, to)`: reconstruct full tree state as of commit `to`, replace `drive_entries` inside advisory-locked tx, append a new `'restore'` commit (non-destructive history, matching Platinum).
7. **`getMountLimits()` & `listVolumeMounts()`**:
   - `getMountLimits()` returns `{ max_mounts_per_sandbox: 32, max_total_mounts_per_sandbox: 32, node_share: true, max_bytes_per_volume: config.KORTIX_DRIVE_MAX_BYTES_PER_VOLUME, sub_path_max_bytes: config.KORTIX_DRIVE_MAX_FILE_BYTES, max_file_bytes: config.KORTIX_DRIVE_MAX_FILE_BYTES }` — zero Platinum calls!
   - `listVolumeMounts()` returns `[]` (object backend uses HTTP `KORTIX_DRIVE_SYNC=1`, not Platinum block mounts).

---

## 5. Call-Site Decoupling (Memory, Drive Sync & Dictation)

### 5.1 My Kortix Personal Memory (`apps/api/src/sandbox-proxy/forward/turn-start.ts:415` & `memory/volume-ops.ts`)

- **File**: `apps/api/src/sandbox-proxy/forward/turn-start.ts:47,415`
  - Replace `import { isPlatinumConfigured } from '../../shared/platinum'` with `import { driveStorageAvailable } from '../../drives/volumes'`.
  - Change line 415 from `isPlatinumConfigured()` to `driveStorageAvailable()`.
- **File**: `apps/api/src/memory/volume-ops.ts`
  - Already delegates 100% through `drives/volumes.ts` (`driveStorageAvailable`, `listVolumeFiles`, `readVolumeFile`, `statVolumeFile`, `writeVolumeFile`, `removeVolumeFile`, `listVolumeCommits`).
  - Once `drives/volumes.ts` routes to `ObjectDriveStorageBackend`, My Kortix Memory works end-to-end with zero Platinum dependency!

### 5.2 Session Drive Sync (`apps/api/src/drives/sync.ts` & `platform/services/session-sandbox.ts`)

- **File**: `apps/api/src/drives/sync.ts:23-26`
  - Update `driveSyncEnabled()`:
    ```ts
    export function driveSyncEnabled(): boolean {
      const raw = (config.KORTIX_DRIVES_SYNC ?? '').trim().toLowerCase();
      if (raw === '0' || raw === 'off' || raw === 'false' || raw === 'no') return false;
      if (raw === '1' || raw === 'on' || raw === 'true' || raw === 'yes') return true;
      // Auto-enable HTTP drive sync when the object storage backend is active
      // (non-Platinum boxes cannot mount Platinum volumes natively).
      return resolveDriveStorageBackendKind() === 'object';
    }
    ```
- **File**: `apps/api/src/platform/services/session-sandbox.ts:860-905`
  - Verify `prepareAttemptVolumes()` sets `KORTIX_DRIVE_SYNC=1` and `metadata.driveSync = true` for `cn-e2b` sessions (both regular sessions AND My Kortix Space sessions when `myKortixSpaceDrives` is true — currently line 874/889 only checks `drivesRequirePlatinum`; extend to include `myKortixSpaceDrives` when `providerName !== 'platinum' && drivesSyncAllowed` so My Kortix Space threads also sync `/drives`!).
  - Confirm `apps/kortix-sandbox-agent-server/src/services/drive-sync/drive-sync.ts` needs ZERO changes: it already calls `GET/PUT/DELETE` on `KORTIX_API_URL` (`projects/routes/session-drive-sync.ts`) using `KORTIX_TOKEN`!

### 5.3 Domestic Dictation (`apps/api/src/projects/dictation/transcribe.ts`)

- Update `dictationAvailable()`:
  - `'platinum'`: `Boolean(config.KORTIX_MANAGED_PROVIDER_ENABLED && config.PLATINUM_INFERENCE_API_KEY)` (unchanged).
  - `'openai-compatible'`: `Boolean(config.KORTIX_DICTATION_API_URL && config.KORTIX_DICTATION_API_KEY)`.
  - `'disabled'`: `false`.
- Update `callWhisper()`:
  - When `KORTIX_DICTATION_PROVIDER === 'openai-compatible'`, POST `FormData` (`file`, `model: config.KORTIX_DICTATION_MODEL`, `response_format: 'json'`) to `${config.KORTIX_DICTATION_API_URL.replace(/\/+$/, '')}/audio/transcriptions` with `Authorization: Bearer ${config.KORTIX_DICTATION_API_KEY}`.
  - Tolerate absent `usage.seconds`/`usage.cost` when `KORTIX_BILLING_INTERNAL_ENABLED === false` (internal self-use: default `seconds = 0, upstreamCostUsd = 0`).

---

## 6. Edge Cases & Failure Modes

| Edge Case | Handling |
|---|---|
| Two concurrent writes to the same Drive file | Advisory lock + `If-Match` `etag` check rejects loser with `409 file_changed` (`FILE_CHANGED_MESSAGE`), matching Platinum exact error contract. |
| S3/OSS upload succeeds, Postgres transaction fails | Content-addressed blob stays orphaned harmlessly (next retry deduplicates via `putIfAbsent`); DB remains consistent with zero half-written file entries. |
| MinIO / local S3 vs Aliyun OSS `If-None-Match` | Handled natively by `ObjectStore.putIfAbsent()` (`apps/api/src/object-store/s3.ts:89-92`). |
| `0`-byte file read with `Range: bytes=0-4095` (Memory `headBytes`) | Returns `416` with `ETag` header, matching `volume-ops.ts:68`. |
| Abandoned chunk upload (client disconnects after uploading 3/5 blocks) | `drive_uploads.expires_at` expires after 6 h; next `planUpload` sweeps expired rows and removes staged S3 prefix. |
| Mixed deployment: old drive (`storage_backend = null`) + new drive (`storage_backend = 'object'`) | `driveVolume(drive)` carries per-row `backend`; old Platinum drives keep calling `PlatinumDriveStorageBackend` while new drives use `ObjectDriveStorageBackend`. |
| Platinum-only deployment (`KORTIX_DRIVE_STORAGE_BACKEND=auto`, `PLATINUM_API_KEY` set) | `resolveDriveStorageBackendKind()` returns `'platinum'`; zero S3 calls, zero queries against `drive_entries`. |

---

## 7. Parallel Worker File Ownership (`impl-drives`)

In Stages 1–2 (after Phase 0 merges), worker `impl-drives` exclusively owns:
- `packages/db/src/schema/kortix.ts` (Phase 2 additive `storage_backend` column + 4 `drive_*` tables)
- `packages/db/migrations/<ts>_add_object_drive_storage.sql` + `packages/db/drizzle/*`
- `apps/api/src/drives/storage-backend.ts` (new)
- `apps/api/src/drives/platinum-storage-backend.ts` (new)
- `apps/api/src/drives/object-storage-backend.ts` (new)
- `apps/api/src/drives/object-storage-backend.test.ts` (new)
- `apps/api/src/drives/volumes.ts` (delegate to `DriveStorageBackend`)
- `apps/api/src/drives/service.ts` (attach `storageBackend` on insert & `driveVolume`)
- `apps/api/src/drives/sync.ts` (auto-enable when object backend active)
- `apps/api/src/memory/volume-ops.ts` (verify/test against `ObjectDriveStorageBackend`)
- `apps/api/src/sandbox-proxy/forward/turn-start.ts` (line 415 `driveStorageAvailable()`)
- `apps/api/src/projects/dictation/transcribe.ts` (`openai-compatible` provider)
- `apps/api/src/platform/services/session-sandbox.ts` (My Kortix Space `KORTIX_DRIVE_SYNC=1` support for non-Platinum)

Zero overlap with `impl-cne2b` or `impl-ui-cli`.
