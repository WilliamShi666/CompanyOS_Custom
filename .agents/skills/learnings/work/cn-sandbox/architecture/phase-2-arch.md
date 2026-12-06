---
title: "Phase 2 Architecture: Platinum-Free Drives, My Kortix Memory & Supporting Surfaces"
status: stage-0-design
owner: platform
baseline: "dev @ 09b39d6ac0"
updated: 2026-12-06
---

# Phase 2 Architecture: Platinum-Free Drives, My Kortix Memory & Supporting Surfaces

> **Objective**: Eliminate every runtime dependency on Platinum Volumes (`/v1/volumes/*`) for **Project Files (Drives)** and **My Kortix Personal Memory** (Decision D2: zero cross-border data), while keeping `PlatinumDriveStorageBackend` 100% intact for Platinum deployments. Reuse existing `apps/api/src/object-store/s3.ts` (`ObjectStore`, `@aws-sdk/client-s3`) — zero new S3 SDK dependencies.

---

## 1. High-Level Decoupling Topology

```text
+--------------------------------------------------------------------------------------+
| Callers (Zero API-Contract Change)                                                   |
|  - apps/api/src/drives/routes.ts     (HTTP Files UI, CLI, Uploads, Versions)         |
|  - apps/api/src/drives/service.ts    (Permissions, Folders, Conflicts, Search Index) |
|  - apps/api/src/memory/volume-ops.ts (My Kortix Personal Memory & Space Memory)      |
|  - apps/api/src/projects/routes/session-drive-sync.ts (Sandbox DriveSync HTTP API)   |
|  - apps/api/src/sandbox-proxy/forward/turn-start.ts:415 (driveStorageAvailable())    |
+------------------------------------------+-------------------------------------------+
                                           |
                                           v
+--------------------------------------------------------------------------------------+
| apps/api/src/drives/volumes.ts (Public Facade — Preserves All Exported Signatures)   |
|   Resolves backend via getDriveStorageBackend(volume):                               |
|     - volume.backend === 'platinum' -> PlatinumDriveStorageBackend                   |
|     - volume.backend === 'object'   -> ObjectDriveStorageBackend                     |
|     - unset: resolveDriveStorageBackendKind() from KORTIX_DRIVE_STORAGE_BACKEND      |
+------------------------+---------------------------------------------+---------------+
                         |                                             |
                         v                                             v
+-----------------------------------------+   +----------------------------------------+
| PlatinumDriveStorageBackend             |   | ObjectDriveStorageBackend (Domestic)   |
| (platinum-storage-backend.ts)           |   | (object-storage-backend.ts)            |
| - 100% existing Platinum /v1/volumes/*  |   | - Blobs: apps/api/src/object-store/    |
|   logic moved verbatim from volumes.ts  |   |   s3.ts (ObjectStore, @aws-sdk/s3)     |
| - Native sandbox volume mounts          |   |   -> Aliyun OSS (cn-hangzhou) / MinIO  |
|   (attach/detach/unmountInGuest)        |   | - Index & Commits: PostgreSQL          |
| - Zero behavior change                  |   |   (drive_entries, drive_commits,       |
+-----------------------------------------+   |    drive_entry_versions, drive_uploads)|
                                              | - Sandbox access: KORTIX_DRIVE_SYNC=1  |
                                              |   (zero S3 credentials in sandbox!)    |
                                              +----------------------------------------+
```

---

## 2. `DriveStorageBackend` Interface (`apps/api/src/drives/storage-backend.ts`)

`DriveVolume` gains one optional field: `backend?: 'platinum' | 'object'` (populated from `drives.storageBackend` in `drives/service.ts:driveVolume()`).

```ts
export type DriveStorageBackendKind = 'platinum' | 'object';

export interface DriveStorageBackend {
  readonly kind: DriveStorageBackendKind;
  isAvailable(): boolean;

  // Volume lifecycle & metadata
  openVolume(volume: DriveVolume, signal?: AbortSignal, opts?: { preferShared?: boolean }): Promise<VolumeInfo>;
  getVolume(volume: DriveVolume, signal?: AbortSignal): Promise<VolumeInfo>;
  getVolumeHead(volume: DriveVolume, signal?: AbortSignal): Promise<DriveVolumeHead>;
  deleteVolume(volume: DriveVolume): Promise<void>;
  getVolumeFolderUsage(volume: DriveVolume, path: string): Promise<{ bytes: number; complete: boolean } | null>;
  getVolumeHealth(volume: DriveVolume): Promise<{ status: string; reason: string | null }>;
  getMountLimits(): Promise<PlatinumMountLimits>;

  // File & directory operations
  listFiles(volume: DriveVolume, path: string, recursive: boolean, signal?: AbortSignal, at?: string): Promise<VolumeEntry[]>;
  listFilesPage(volume: DriveVolume, path: string, opts: { recursive: boolean; cursor?: string; signal?: AbortSignal; at?: string }): Promise<{ entries: VolumeEntry[]; next_cursor: string | null }>;
  readFile(volume: DriveVolume, path: string, range?: string, at?: string): Promise<Response>;
  statFile(volume: DriveVolume, path: string, at?: string): Promise<VolumeFileStat>;
  writeFile(volume: DriveVolume, path: string, body: Uint8Array<ArrayBuffer>, opts: { overwrite: boolean; ifMatch?: string; mode?: number }): Promise<{ path: string; size: number; version?: string; commit?: VolumeWriteCommit }>;
  writeFiles(volume: DriveVolume, files: Array<{ path: string; bytes: Uint8Array<ArrayBuffer> }>, opts: { overwrite: boolean }): Promise<VolumeWriteCommit | undefined>;
  makeFolder(volume: DriveVolume, path: string): Promise<void>;
  moveFile(volume: DriveVolume, src: string, dst: string): Promise<void>;
  removeFile(volume: DriveVolume, path: string, recursive: boolean): Promise<void>;

  // Chunked 1 MiB SHA-256 block upload protocol
  planUpload(volume: DriveVolume, plan: unknown): Promise<unknown>;
  putUploadBlock(volume: DriveVolume, uploadId: string, sha: string, body: Uint8Array<ArrayBuffer>): Promise<void>;
  commitUpload(volume: DriveVolume, uploadId: string): Promise<unknown>;

  // Version history & point-in-time restore (used by Memory + Files -> Versions)
  listCommits(volume: DriveVolume, limit?: number, opts?: { includeSide?: boolean; before?: string }): Promise<VolumeCommit[]>;
  getCommit(volume: DriveVolume, commitId: string): Promise<VolumeCommit>;
  restoreVolume(volume: DriveVolume, to: string): Promise<void>;

  // Mount listing (empty array on ObjectDriveStorageBackend) & optional Platinum-only native VM mount ops
  listVolumeMounts(volume: DriveVolume): Promise<VolumeMount[]>;
  sandboxMounts?(externalId: string): Promise<SandboxVolumeMount[] | null>;
  attachSandboxVolume?(externalId: string, mountPath: string, input: { volume: DriveVolume; readOnly: boolean; subdir?: string }): Promise<void>;
  detachSandboxVolume?(externalId: string, mountPath: string): Promise<void>;
  unmountInGuest?(externalId: string, mountPath: string): Promise<void>;
}
```

### Backend Resolution Policy (`resolveDriveStorageBackendKind()`)

| `KORTIX_DRIVE_STORAGE_BACKEND` | Platinum Key Set? | `KORTIX_DRIVE_S3_BUCKET` Set? | Selected Backend for New Drives |
|---|---|---|---|
| `'object'` | Yes or No | Yes | **`'object'`** (guarantees 0 Platinum calls even in mixed env) |
| `'platinum'` | Yes | Yes or No | **`'platinum'`** |
| `'auto'` *(default)* | Yes | No | **`'platinum'`** (100% backward compatible) |
| `'auto'` *(default)* | No | Yes | **`'object'`** (CN-only mode auto-activates!) |
| `'auto'` *(default)* | Yes | Yes | `'platinum'` if `getDefaultProvider() === 'platinum'`, else `'object'` |

Existing rows in `kortix.drives` always honor their own `storage_backend` column (`null` or `'platinum'` -> Platinum; `'object'` -> Object), so Platinum drives and domestic OSS drives coexist cleanly in the same database without data migration.

---

## 3. `ObjectDriveStorageBackend` Data Model & Storage Engine

### 3.1 PostgreSQL Schema (`packages/db/src/schema/kortix.ts`, Phase 2 Additive Migration)

```text
+--------------------------------------+       1:N       +----------------------------------------+
| kortix.drives (existing table)       |---------------->| kortix.drive_entries (live HEAD tree)  |
|  PK drive_id uuid                    |  ON DELETE      |  PK (drive_id, path)                   |
|  + storage_backend text (nullable)   |  CASCADE        |  drive_id uuid FK -> drives(drive_id)  |
|    NULL/'platinum' | 'object'        |                 |  parent_dir text NOT NULL              |
+------------------+-------------------+                 |  entry_type text ('file' | 'dir')      |
                   |                                     |  size_bytes bigint NOT NULL DEFAULT 0  |
                   | 1:N (ON DELETE CASCADE)             |  blob_key text (NULL for dir/0-byte)   |
                   |                                     |  content_sha256 text (64-char hex)     |
                   |                                     |  etag text NOT NULL                    |
                   |                                     |  mode integer NOT NULL DEFAULT 420     |
                   |                                     |  mtime_ms bigint NOT NULL              |
                   |                                     |  updated_at timestamptz NOT NULL       |
                   |                                     |  IDX (drive_id, parent_dir, path)      |
                   |                                     |  IDX (drive_id, path)                  |
                   v                                     +----------------------------------------+
+--------------------------------------+       1:N       +----------------------------------------+
| kortix.drive_commits                 |---------------->| kortix.drive_entry_versions (history)  |
|  PK commit_id uuid                   |  ON DELETE      |  PK (commit_id, path)                  |
|  drive_id uuid FK -> drives(drive_id)|  CASCADE        |  commit_id uuid FK -> drive_commits    |
|  parent_id uuid                      |                 |  drive_id uuid FK -> drives(drive_id)  |
|  kind text NOT NULL                  |                 |  op text ('put' | 'delete' | 'mkdir')  |
|  author_kind text NOT NULL           |                 |  entry_type text ('file' | 'dir')      |
|  author_id text                      |                 |  size_bytes bigint NOT NULL DEFAULT 0  |
|  changed_paths integer DEFAULT 0     |                 |  blob_key text                         |
|  deleted_paths integer DEFAULT 0     |                 |  content_sha256 text                   |
|  created_at timestamptz NOT NULL     |                 |  etag text                             |
|  IDX (drive_id, created_at DESC)     |                 |  mode integer DEFAULT 420              |
+--------------------------------------+                 |  mtime_ms bigint NOT NULL              |
                                                         |  IDX (drive_id, path)                  |
                                                         +----------------------------------------+

+--------------------------------------+
| kortix.drive_uploads (staged chunks) |
|  PK upload_id text (`obj-<id>`)      |
|  drive_id uuid FK -> drives(drive_id)|
|  plan_json jsonb NOT NULL            |
|  received_blocks jsonb DEFAULT '{}'  |
|  expires_at timestamptz NOT NULL     |
|  created_at timestamptz NOT NULL     |
|  IDX (expires_at)                    |
+--------------------------------------+
```

**Note on indexing**: All 4 new tables are brand new in Phase 2, so their initial indexes (including `(drive_id, parent_dir, path)` on `drive_entries` for O(folder) non-recursive listing) are created inside the table-creation migration with zero lock risk on existing tables. Adding nullable `storage_backend text` to `kortix.drives` is a metadata-only Postgres operation (zero rewrite, `lock_timeout = '5s'`).

### 3.2 S3 / Aliyun OSS / MinIO Object Layout (Reusing `ObjectStore`)

Reuses `apps/api/src/object-store/s3.ts` (`ObjectStore`) configured from `KORTIX_DRIVE_S3_*`:
- **Content-addressed immutable blobs**: `${KORTIX_DRIVE_S3_PREFIX}volumes/${volumeName}/blobs/${sha256}`
  - Identical file contents deduplicate automatically via `putIfAbsent()` (and immutable blobs allow point-in-time `at=<commit_id>` reads and `restoreVolume()` without copying bytes!).
  - Aliyun OSS compatibility: `KORTIX_DRIVE_S3_FORCE_PATH_STYLE=false` (OSS requires virtual-hosted style `<bucket>.oss-cn-hangzhou.aliyuncs.com`); local MinIO sets `KORTIX_DRIVE_S3_FORCE_PATH_STYLE=true`.
- **Staged 1 MiB upload blocks**: `${KORTIX_DRIVE_S3_PREFIX}volumes/${volumeName}/uploads/${uploadId}/${sha256}`
  - `planUpload()` checks `HEAD` / existing blobs for each block SHA-256 and returns only `missing` SHAs.
  - `putUploadBlock()` verifies `body.byteLength <= 1 MiB` and `sha256(body) === sha`, writes the staged block to `${prefix}volumes/${volumeName}/uploads/${uploadId}/${sha256}`, and records `received_blocks[sha] = body.byteLength` in `kortix.drive_uploads`.
  - `commitUpload()` verifies all planned blocks exist, assembles each file into its content-addressed blob key (single `PutObject` for <= 5 MiB; S3 Multipart Upload via `@aws-sdk/client-s3` `CreateMultipartUpload` / `UploadPart` / `CompleteMultipartUpload` for > 5 MiB so API RAM stays bounded!), writes all `drive_entries` + one atomic `drive_commits` + `drive_entry_versions` inside a single Postgres transaction, deletes staged upload objects, and deletes the `drive_uploads` row.

### 3.3 Core Operations Semantics & Parity Guarantees

| Operation | `ObjectDriveStorageBackend` Behavior | Parity with Platinum |
|---|---|---|
| **Single file write (`writeFile`)** | Validates size <= `KORTIX_DRIVE_MAX_FILE_BYTES` (413 `file_too_large`) and volume total <= `KORTIX_DRIVE_MAX_BYTES_PER_VOLUME` (403 `storage_limit_exceeded`). Uploads blob to S3 first (outside DB lock). Opens PG tx with `pg_advisory_xact_lock(hashtext(volume.name))`: checks `overwrite: false` (409) and `ifMatch` vs current `etag` (409 `file_changed`), upserts `drive_entries` (`blob_key`, `content_sha256`, `parent_dir`) + auto-creates missing parent `dir` rows, inserts `drive_commits` (`changed_paths`, `deleted_paths`) + `drive_entry_versions`. | Identical HTTP status codes & `DriveStorageError` codes (`409 file_changed`, `413`, `403`). |
| **Non-recursive list (`listFiles(..., false)`)** | Indexed query `WHERE drive_id = $1 AND parent_dir = $2 ORDER BY path`. | **O(folder)** instead of Platinum's O(volume) scan! |
| **Recursive & paginated list (`listFilesPage`)** | Keyset cursor on `path > $cursor` (`WHERE drive_id = $1 AND (path = $2 OR path LIKE $2 || '/%') LIMIT 5000`). | Exact `{ entries, next_cursor }` contract for `DriveSyncService`. |
| **Range read (`readFile(..., range, at)`)** | Resolves `blob_key` from `drive_entries` (or point-in-time snapshot replay from `drive_entry_versions` when `at` is set). Sends S3 `GetObjectCommand` with `Range` header; returns `416` on range past empty file (required by `memory/volume-ops.ts:68`!) and sets `ETag` header. | Identical `Response` + `etag` + `416` semantics. |
| **Move (`moveFile`) & Remove (`removeFile`)** | Atomic PG tx updating `path`/`parent_dir` (409 if destination exists) or deleting entries + recording `delete` op in `drive_entry_versions`. Historical blobs stay intact for `restoreVolume()` until volume deletion/retention GC. | Atomic commits, zero partial states. |
| **Point-in-time restore (`restoreVolume(volume, to)`)** | Reconstructs tree state as of commit `to` from `drive_entry_versions`, writes a new head commit in one PG tx (nothing lost, forward-only history matching Platinum). | 100% compatible with Files -> Versions & Memory history. |

---

## 4. Bidirectional Sandbox Drive Sync (`KORTIX_DRIVE_SYNC=1`)

```text
+-----------------------------------+                       +------------------------------------+
| cn-e2b Sandbox (Ubuntu 24.04)     |                       | apps/api                           |
|                                   |                       |                                    |
| [kortix-agent :8000]              |  1. GET /drive-sync/  | [session-drive-sync.ts]            |
|  DriveSyncService                 |     mounts            |  - Validates KORTIX_TOKEN          |
|  (KORTIX_DRIVE_SYNC=1)            +---------------------->|  - Returns recorded mounts         |
|                                   |                       |    (/drives/<folder>, subdir, ro)  |
|  fs.watch(/drives) + 5s poll      |  2. list/read/write   |  - Enforces syncMountAllows()      |
|  (localDir: /drives/<name>)       |     via HTTP API      |    + withSyncPathLock()            |
|                                   +---------------------->|  - Calls drives/volumes.ts facade  |
|  ZERO S3/OSS credentials in box!  |                       |    -> ObjectDriveStorageBackend    |
|  ZERO Platinum calls!             |                       |       -> Postgres + Aliyun OSS     |
+-----------------------------------+                       +------------------------------------+
```

**Required Server-Side Wiring**:
1. `apps/api/src/drives/sync.ts`: `driveSyncEnabled()` returns `true` when `KORTIX_DRIVES_SYNC` is truthy **OR** `resolveDriveStorageBackendKind() === 'object'` (so non-Platinum sessions automatically get `/drives` synced without manual extra flag flipping!).
2. `apps/api/src/platform/services/session-sandbox.ts` (`:868-896`): For `cn-e2b` sessions, skip Platinum volume attach (`provider.capabilities?.nativeDriveMounts === false`), record `metadata.driveSync = true` and `recordedDriveMounts`, and inject `KORTIX_DRIVE_SYNC=1` into the sandbox env.
3. `apps/api/src/sandbox-proxy/forward/turn-start.ts:415`: Replace `isPlatinumConfigured()` with `driveStorageAvailable()` so My Kortix personal memory loads identically on `ObjectDriveStorageBackend`!
4. `apps/api/src/drives/service.ts:224`: For `object` backend drives, `platinumVolumeRegion` is `null` and `storageBackend` is `'object'`; `ensureProjectDrive()` sets `storageBackend: resolveDriveStorageBackendKind()`.

---

## 5. Supporting Decoupling: Dictation, App Domain, Self-Host CLI & UI

1. **Domestic Audio Dictation (`apps/api/src/projects/dictation/transcribe.ts`)**:
   - Currently defaults to `PLATINUM_INFERENCE_URL`.
   - Add `KORTIX_DICTATION_PROVIDER` (`'platinum' | 'openai-compatible' | 'disabled'`):
     - `'platinum'`: existing behavior untouched.
     - `'openai-compatible'`: posts multipart `audio` to `${KORTIX_DICTATION_API_URL}/v1/audio/transcriptions` with `Authorization: Bearer ${KORTIX_DICTATION_API_KEY}` and `model: KORTIX_DICTATION_MODEL` (supports domestic FunASR/Paraformer OpenAI-compatible gateways, SiliconFlow, or local Whisper).
     - `'disabled'`: returns clear 503 `'Dictation is not configured'`.
2. **Dynamic App Domain (`packages/ui/src/apps/kortix-app-url.ts`)**:
   - Read `NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN` (e.g., `apps.company-ai.cn`) in addition to `.apps.kortix.com` and `.apps.localhost` so domestic Kortix Apps stay on their direct origin and never double-hop through the generic preview proxy.
3. **UI Provider Registry (`packages/ui/src/internal/lib/sandbox-providers.ts`)**:
   - Add `cn-e2b: 'Domestic Cloud (cn-e2b)'` to `PROVIDER_LABEL`.
   - `sandboxProviderRank()`: `platinum` = `0`, `cn-e2b` = `1`, legacy `daytona` = `2`.
4. **Self-Host CLI Wizard (`apps/cli/src/commands/self-host.ts`)**:
   - Add interactive/flag option for `--sandbox-provider cn-e2b` prompting for `CN_SANDBOX_PRESET`, `CN_SANDBOX_API_KEY`, `CN_SANDBOX_API_URL`, `CN_SANDBOX_DOMAIN`, `KORTIX_DRIVE_STORAGE_BACKEND=object`, `KORTIX_DRIVE_S3_*`, and `KORTIX_PREVIEW_BASE_DOMAIN` (AliDNS/DNSPod wildcard TLS guidance).

---

## 6. Zero Cross-Border Data & Rollback Verification Matrix

| Verification Dimension | CN-Only Configuration | Expected Behavior |
|---|---|---|
| **Compute & Previews** | `ALLOWED_SANDBOX_PROVIDERS=cn-e2b`, `PLATINUM_API_KEY=""` | All sessions boot on Aliyun ACS `cn-hangzhou`; 0 calls to `api.platinum.dev`. |
| **Project Files & Memory** | `KORTIX_DRIVE_STORAGE_BACKEND=object`, `KORTIX_DRIVE_S3_ENDPOINT=https://oss-cn-hangzhou.aliyuncs.com` (or local MinIO) | Drives CRUD, chunk uploads, versions, `KORTIX_DRIVE_SYNC=1`, and My Kortix personal memory run 100% on domestic PG + OSS/MinIO; 0 calls to Platinum `/v1/volumes/*`. |
| **Maintenance & Billing** | `isPlatinumEnabled() === false` | Platinum storage billing (`storage-charges.ts`) and Platinum quota GC skip cleanly with 0 network calls. |
| **Mixed Coexistence** | `ALLOWED_SANDBOX_PROVIDERS=platinum,cn-e2b`, `KORTIX_DRIVE_STORAGE_BACKEND=auto` | Platinum projects keep Platinum compute + Platinum volumes; `cn-e2b` projects use ACS + `KORTIX_DRIVE_SYNC=1`; existing Platinum rows untouched. |
