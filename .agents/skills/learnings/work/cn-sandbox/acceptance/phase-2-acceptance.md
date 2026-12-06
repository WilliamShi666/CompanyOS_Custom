---
title: Phase 2 Acceptance Criteria — ObjectDriveStorageBackend, Memory & Zero-Platinum Storage
phase: 2
status: stage-0-spec
baseline: dev @ 09b39d6ac0
owner: qa-spec
updated: 2026-12-06
---

# Phase 2 Acceptance Criteria: Drives, Memory & Complete Platinum Storage Decoupling

Phase 2 severs all remaining hard dependencies on Platinum Volumes (`/v1/volumes/*`), Platinum dictation (`PLATINUM_INFERENCE_URL`), and hardcoded `.apps.kortix.com` origins. A pure-domestic deployment (`ALLOWED_SANDBOX_PROVIDERS=cn-e2b`, `KORTIX_DRIVE_STORAGE_BACKEND=object`, `PLATINUM_API_KEY=""`) must deliver full Drives CRUD, chunk upload, versioning, My Kortix Memory persistence, and `KORTIX_DRIVE_SYNC=1` bidirectional sandbox sync with **zero outbound Platinum API calls**.

---

## 1. Architecture & Black-Box Verification Boundary

```text
+-----------------------+       +----------------------------------------+       +------------------------+
| Browser / CLI /       | HTTP  | apps/api                               |  S3   | MinIO (local/CI) or    |
| cn-e2b Sandbox        +------>|  drives/volumes.ts (public facade)     +------>| Aliyun OSS (CN live)   |
| (KORTIX_DRIVE_SYNC=1) |       |    -> getDriveStorageBackend()         |       | ${prefix}volumes/      |
|                       |       |       - PlatinumDriveStorageBackend    |       | <vol>/blobs/<sha256>   |
+-----------------------+       |       - ObjectDriveStorageBackend      |       +------------------------+
                                |           (reuses object-store/s3.ts)  |
                                |    -> memory/volume-ops.ts             |  SQL  +------------------------+
                                |    -> forward/turn-start.ts:415        +------>| PostgreSQL (kortix.*)  |
                                |       (driveStorageAvailable())        |       | - drives.storage_backend
                                +----------------------------------------+       | - drive_entries        |
                                             |                                   | - drive_commits        |
                                             X  ZERO calls to platinumFetch      | - drive_entry_versions |
                                                when backend === 'object'        | - drive_uploads        |
                                                                                 +------------------------+
```

---

## 2. T0 Static & DB Migration Gates

### 2.1 Static Checks

| Package | Command | Pass Condition |
|---|---|---|
| `@kortix/db` | `pnpm --filter @kortix/db typecheck && pnpm --filter @kortix/db lint` | Exit `0`; new Drive tables + `drives.storage_backend` pass lint & squawk. |
| `kortix-api` | `pnpm --filter kortix-api typecheck && pnpm --filter kortix-api lint` | Exit `0` |
| `@kortix/ui` | `pnpm --filter @kortix/ui typecheck && pnpm --filter @kortix/ui lint` | Exit `0` |
| `@kortix/cli` | `pnpm --filter @kortix/cli typecheck && pnpm --filter @kortix/cli lint:sdk-boundary` | Exit `0` |
| `kortixd` (if touched) | `( cd apps/kortix-sandbox-agent-server && bun run typecheck && bun run lint && bun run test:architecture )` | Exit `0` |
| Guardrails | `pnpm --filter @kortix/tests test unit/no-docs-tree.test.ts` | Exit `0` |

### 2.2 Phase 2 Additive DB Migration Gates

Verify the new migration adding:
- Nullable column `kortix.drives.storage_backend text` (null or `'platinum'` = Platinum; `'object'` = `ObjectDriveStorageBackend`).
- New tables: `kortix.drive_entries`, `kortix.drive_commits`, `kortix.drive_entry_versions`, `kortix.drive_uploads` (with indexes declared in `packages/db/src/schema/kortix.ts` and built safely).

Run all four DB migration checks from `packages/db/MIGRATIONS.md`:

```bash
pnpm --filter @kortix/db lint
git diff --diff-filter=M --name-only origin/HEAD... -- 'packages/db/migrations/*.sql'
( cd packages/db && bun scripts/generate.ts __local_schema_sync ) && \
  git status --porcelain -- packages/db/migrations packages/db/drizzle
pnpm test -- --db-only packages/db/scripts/drive-object-storage-migration.integration.test.ts
```

- [ ] No `NOT NULL` without default on existing `kortix.drives`.
- [ ] Existing `kortix.drives` rows have `storage_backend IS NULL` and continue routing to `PlatinumDriveStorageBackend` without backfill.
- [ ] `schema-contract.ts` exits `0` against a freshly migrated PostgreSQL database.

---

## 3. Targeted Unit & Real-PostgreSQL Integration Tests

### 3.1 Unit Tests (Hermetic, < 10s per File)

```bash
# Backend selector, ObjectDriveStorageBackend, PlatinumDriveStorageBackend facade
# Note: storage-backend.test.ts and object-storage-backend.test.ts are new files added in Phase 2.
pnpm --filter kortix-api test \
  src/drives/storage-backend.test.ts \
  src/drives/object-storage-backend.test.ts \
  src/drives/volumes.test.ts \
  src/drives/volumes-commits.test.ts \
  src/drives/volumes-range.test.ts \
  src/drives/volumes-limits.test.ts \
  src/drives/upload-token.test.ts \
  src/drives/sync.test.ts \
  src/object-store/s3.test.ts

# Memory & turn-start decoupling (driveStorageAvailable replacing isPlatinumConfigured)
pnpm --filter kortix-api test \
  src/memory/files.test.ts \
  src/memory/search.test.ts \
  src/memory/turn-context.test.ts \
  src/memory/thread-files.test.ts

# Dictation, App URLs, and self-host CLI
pnpm --filter kortix-api test \
  src/projects/dictation/transcribe.test.ts
pnpm --filter @kortix/ui test \
  src/apps/kortix-app-url.test.ts
pnpm --filter @kortix/cli test \
  src/commands/self-host.test.ts # (new)
```

### 3.2 Real-PostgreSQL + Real-S3 (MinIO) Integration Suite

```bash
pnpm test -- --db-only apps/api/src/drives/object-storage-backend.integration.test.ts # (new)
pnpm test -- --db-only apps/api/src/drives/space-folders.integration.test.ts
```

---

## 4. Black-Box Verification of `ObjectDriveStorageBackend`

Run against the local worktree stack with:
- `ALLOWED_SANDBOX_PROVIDERS=cn-e2b`
- `PLATINUM_API_KEY=""` (explicitly unset — proves zero Platinum dependency)
- `KORTIX_DRIVE_STORAGE_BACKEND=object`
- `KORTIX_DRIVE_S3_BUCKET`, `KORTIX_DRIVE_S3_REGION`, `KORTIX_DRIVE_S3_ENDPOINT` (local MinIO or Aliyun OSS `cn-hangzhou`), `KORTIX_DRIVE_S3_FORCE_PATH_STYLE`, `KORTIX_DRIVE_S3_PREFIX=drives/`, `KORTIX_DRIVE_S3_ACCESS_KEY_ID`, `KORTIX_DRIVE_S3_SECRET_ACCESS_KEY`

### 4.1 File & Directory CRUD + Content-Addressed Blob Storage

- [ ] **Create drive**: Creating a project/personal drive inserts a row in `kortix.drives` with `storage_backend = 'object'` and makes zero calls to Platinum `/v1/volumes`.
- [ ] **Write & Read**: `writeVolumeFile` stores blob at S3 key `${KORTIX_DRIVE_S3_PREFIX}volumes/<volumeName>/blobs/<sha256>` via `apps/api/src/object-store/s3.ts` (`ObjectStore`) and records metadata in `kortix.drive_entries`. `readVolumeFile` returns exact bytes and matching `ETag`.
- [ ] **Deduplication**: Writing identical content to two paths stores a single `<sha256>` blob in S3/OSS and two rows in `kortix.drive_entries`.
- [ ] **Range reads**: `readVolumeFile(..., 'bytes=0-15')` returns `206 Partial Content` with exact 16-byte slice; range read on an empty `0`-byte file returns `416` handled cleanly by `apps/api/src/memory/volume-ops.ts:68` (`text === ''`).
- [ ] **List & Stat**: Recursive `listVolumeFiles` returns all non-internal entries (`!isKortixInternalPath(e.path)`); `statVolumeFile` returns accurate `size`, `mtime`, and `etag`; missing path throws `DriveStorageError(404)` (mapped to `null` by `volumeOps`).
- [ ] **Rename / Delete**: Removing a file deletes/tombstones its `kortix.drive_entries` row and records a commit; reading it afterwards returns `404`.
- [ ] **Quota limits**: Defaults are `50 GiB` per volume (`KORTIX_DRIVE_MAX_BYTES_PER_VOLUME`) and `10 GiB` per file (`KORTIX_DRIVE_MAX_FILE_BYTES`). Exceeding `KORTIX_DRIVE_MAX_FILE_BYTES` throws `DriveStorageError(413, ..., 'file_too_large')` with accurate `DriveLimitDetail`; exceeding `KORTIX_DRIVE_MAX_BYTES_PER_VOLUME` refuses the write with `403`/`409` matching `DriveStorageError` semantics.

### 4.2 Chunked / Multipart Upload (`kortix.drive_uploads`)

- [ ] Initiate chunked upload -> row created in `kortix.drive_uploads` with upload session metadata.
- [ ] Upload multiple chunks (staged at `${KORTIX_DRIVE_S3_PREFIX}volumes/${volumeName}/uploads/${uploadId}/${sha256}`, including out-of-order part indices and retry of an identical chunk) -> assemble/complete commits final object at `${prefix}volumes/<volumeName>/blobs/<sha256>` and deletes/finalizes the `kortix.drive_uploads` tracking row.
- [ ] Aborted or expired chunk upload leaves no visible entry in `kortix.drive_entries` and cleans up orphan S3 multipart parts on sweep.
- [ ] Checksum mismatch on finalize returns `400` and does not overwrite an existing file.

### 4.3 Commits, Versioning & Optimistic Concurrency (`kortix.drive_commits`, `kortix.drive_entry_versions`)

- [ ] Every write/delete increments commit history in `kortix.drive_commits` and records a snapshot pointer in `kortix.drive_entry_versions`.
- [ ] `listVolumeCommits(volume, limit)` returns commits newest-first with valid commit IDs and timestamps.
- [ ] Point-in-time read `readVolumeFile(volume, path, undefined, commitId)` and `statVolumeFile(volume, path, commitId)` return the historical content/stat at `commitId` even after subsequent overwrites or deletion.
- [ ] Conditional write with `overwrite: false` on an existing path throws `DriveStorageError(409)`.
- [ ] Conditional write with stale `ifMatch` ETag throws `DriveStorageError(409)`; matching `ifMatch` succeeds and updates the ETag.

### 4.4 My Kortix Personal Memory Persistence (Zero Platinum)

- [ ] Verify `apps/api/src/sandbox-proxy/forward/turn-start.ts:415` checks `driveStorageAvailable()` instead of `isPlatinumConfigured()`.
- [ ] With `PLATINUM_API_KEY=""` and `KORTIX_DRIVE_STORAGE_BACKEND=object`:
  1. `driveStorageAvailable()` returns `true`.
  2. Turn 1 in a My Kortix personal session writes a memory note via `volumeOps().write(...)` into the personal drive (backed by `ObjectDriveStorageBackend`).
  3. Verify row persisted in `kortix.drive_entries` and blob exists in MinIO/OSS.
  4. Turn 2 (and a brand-new My Kortix session for the same user) triggers `myKortixMemoryTurn(...)` from `turn-start.ts` -> injects the persisted memory list into turn system prompt and recalls the saved fact accurately.
  5. Inspect API logs/network spies: **0** calls to `platinumFetch` or any Platinum host.

### 4.5 Bidirectional `KORTIX_DRIVE_SYNC=1` in a `cn-e2b` Sandbox (Zero Platinum)

- [ ] Verify `apps/api/src/drives/sync.ts` (`driveSyncEnabled()`) automatically enables drive sync for non-Platinum sandboxes when `KORTIX_DRIVE_STORAGE_BACKEND=object` (or `KORTIX_DRIVES_SYNC=on`).
- [ ] Boot a `cn-e2b` session attached to a project Drive:
  - Sandbox env contains `KORTIX_DRIVE_SYNC=1` and **no** raw S3/OSS credentials (`KORTIX_DRIVE_S3_SECRET_ACCESS_KEY` is never injected into the sandbox).
  - **API -> Sandbox pull**: Upload `from-web.txt` via Drive API (`POST` / upload endpoint) -> within one sync interval (`<= 10s`), `/drives/<drive>/from-web.txt` appears inside the sandbox with exact bytes.
  - **Sandbox -> API push**: Write `/drives/<drive>/from-sandbox.txt` inside the sandbox -> within one sync interval (`<= 10s`), `GET` via Drive API and MinIO/OSS blob store contain `from-sandbox.txt` with exact bytes and a new commit in `kortix.drive_commits`.
  - **Read-only mount enforcement**: Editing a file inside a read-only mount is rejected by API sync route (`403`) and `DriveSyncService` preserves unsent local changes under `/drives/.detached/` without silent data loss.
  - **Concurrent write conflict**: Simultaneous write from web API and sandbox produces a conflict record via `noteDriveWrite` without corrupting either version.
  - **Zero Platinum proof**: Confirm zero outbound requests to any Platinum endpoint across the entire sync lifecycle.

### 4.6 Secondary Decoupling Checks (App Domains, Dictation, Self-Host CLI)

- [ ] **Custom App Base Domain**: Set `KORTIX_APPS_BASE_DOMAIN=apps.company-ai.cn` and `NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN=apps.company-ai.cn` -> `isKortixAppUrl('https://demo.apps.company-ai.cn/path')` returns `true`; app deployment URLs use the configured base domain instead of hardcoded `.apps.kortix.com`.
- [ ] **Domestic Dictation**:
  - `KORTIX_DICTATION_PROVIDER=openai-compatible` with `KORTIX_DICTATION_API_URL`, `KORTIX_DICTATION_API_KEY`, `KORTIX_DICTATION_MODEL` routes audio transcription to the configured OpenAI-compatible endpoint (zero calls to `PLATINUM_INFERENCE_URL`).
  - `KORTIX_DICTATION_PROVIDER=disabled` returns a clear disabled response without throwing an unhandled Platinum error.
- [ ] **CLI Self-Host Wizard**: `apps/cli/src/commands/self-host.ts` supports configuring `cn-e2b` (`CN_SANDBOX_PRESET`, `CN_SANDBOX_API_URL`, `CN_SANDBOX_DOMAIN`, `KORTIX_DRIVE_STORAGE_BACKEND=object`, `KORTIX_PREVIEW_BASE_DOMAIN`) without forcing Platinum credentials.

---

## 5. Backend Auto-Selection & Platinum 100% Zero-Regression Check (Phase 2)

### 5.1 `resolveDriveStorageBackendKind()` Matrix

| `KORTIX_DRIVE_STORAGE_BACKEND` | `PLATINUM_API_KEY` | `KORTIX_DRIVE_S3_BUCKET` | Expected Backend |
|---|---|---|---|
| `'auto'` (default) | set | unset | `'platinum'` (`PlatinumDriveStorageBackend`) |
| `'auto'` (default) | unset | set | `'object'` (`ObjectDriveStorageBackend`) |
| `'auto'` (default) | set | set | `'platinum'` when `config.getDefaultProvider() === 'platinum'`, else `'object'` (existing rows always honor their recorded `drives.storage_backend`) |
| `'platinum'` | set | set/unset | `'platinum'` |
| `'object'` | set/unset | set | `'object'` (zero Platinum volume calls) |
| `'object'` | unset | unset | `driveStorageAvailable() === false` (clear config error, no crash) |

### 5.2 Platinum Zero-Regression Gates

- [ ] With `KORTIX_DRIVE_STORAGE_BACKEND=auto` and `PLATINUM_API_KEY` set (and no `KORTIX_DRIVE_S3_BUCKET`), `getDriveStorageBackend()` returns `PlatinumDriveStorageBackend` and delegates identically to existing `/v1/volumes/*` routes.
- [ ] All existing Platinum Drive and Memory tests pass unchanged:
  ```bash
  pnpm --filter kortix-api test \
    src/drives/volumes.test.ts \
    src/drives/volumes-retry.test.ts \
    src/drives/volumes-sharedfs.test.ts \
    src/drives/volumes-commits.test.ts \
    src/drives/volumes-range.test.ts \
    src/drives/conflicts.test.ts \
    src/drives/folders.test.ts \
    src/drives/access.test.ts \
    src/drives/session-files.test.ts \
    src/memory/files.test.ts \
    src/memory/turn-context.test.ts
  ```
- [ ] Existing `kortix.drives` rows with `storage_backend = NULL` continue reading/writing their Platinum volumes when Platinum is enabled, even in a hybrid deployment where new domestic drives have `storage_backend = 'object'`.
- [ ] Live Aliyun OSS check (when credentials available): Repeat Section 4.1-4.3 smoke against real `cn-hangzhou` OSS bucket (`KORTIX_DRIVE_S3_ENDPOINT=https://oss-cn-hangzhou.aliyuncs.com`) and clean up test prefix objects afterwards.
