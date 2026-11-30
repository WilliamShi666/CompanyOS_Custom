import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { sandboxRelayContext } from '@/lib/kortix-api/relay-context'
import { kortixApiFetch } from '@/lib/kortix-api/workspace-routes'
import { logger } from '@/lib/log/logger'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const KORTIX_BLOB_REF_RE = /^kortix-blob:\/\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._%-]+)*\/([0-9a-f]{64})$/i
const DEFAULT_REMOTE_UPLOAD_TIMEOUT_MS = 30_000

export interface ExternalBlobWriteMeta {
  sessionId?: string
  checkpointId?: string
  contentType?: string
  sha256?: string
}

export interface ExternalBlobRemoteUploadMeta {
  sha256: string
  contentType: string
  bytes: number
  sessionId?: string
  checkpointId?: string
}

export type ExternalBlobRemoteUploadHook = (
  bytes: Uint8Array,
  meta: ExternalBlobRemoteUploadMeta,
) => Promise<string | null | undefined>

export interface ExternalBlobStoreOptions {
  runtimeStateDir?: string
  uploadRemote?: ExternalBlobRemoteUploadHook
  enableControlPlaneUpload?: boolean
}

export interface ExternalBlobStore {
  readonly blobsDir: string
  put(bytes: Uint8Array, meta?: ExternalBlobWriteMeta): Promise<{ sha256: string; ref: string; bytes: number }>
  get(blobId: string): Promise<{ sha256: string; bytes: Uint8Array; mime: string } | null>
  has(blobId: string): boolean
}

interface StoredBlobMetadata {
  sha256: string
  contentType: string
  bytes: number
  ref: string
  remoteRef?: string
  sessionId?: string
  checkpointId?: string
  createdAt: string
}

/**
 * Parse and strictly validate a blob identifier or ref into a lowercase 64-char
 * SHA-256 hex digest. Rejects path traversal, query strings, and non-hex IDs.
 */
export function parseBlobSha256(blobId: string): string | null {
  if (typeof blobId !== 'string' || blobId.length === 0) return null
  if (SHA256_HEX_RE.test(blobId)) return blobId.toLowerCase()
  if (blobId.startsWith('blob:')) {
    const hex = blobId.slice('blob:'.length)
    return SHA256_HEX_RE.test(hex) ? hex.toLowerCase() : null
  }
  if (blobId.startsWith('kortix-blob://')) {
    if (blobId.includes('..') || blobId.includes('\\')) return null
    const match = blobId.match(KORTIX_BLOB_REF_RE)
    return match ? match[1]!.toLowerCase() : null
  }
  return null
}

function safeBlobPaths(blobsDir: string, sha256: string): { binPath: string; metaPath: string } {
  if (!SHA256_HEX_RE.test(sha256)) {
    throw new Error(`Invalid SHA-256 blob identifier: ${sha256}`)
  }
  const normalized = sha256.toLowerCase()
  const root = resolve(blobsDir)
  const binPath = resolve(root, `${normalized}.bin`)
  const metaPath = resolve(root, `${normalized}.meta.json`)
  if (!binPath.startsWith(`${root}${sep}`) || !metaPath.startsWith(`${root}${sep}`)) {
    throw new Error(`Blob path escapes store directory: ${sha256}`)
  }
  return { binPath, metaPath }
}

async function atomicWriteFile(targetPath: string, data: Uint8Array | string, mode = 0o600): Promise<void> {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID()}`
  try {
    await writeFile(tmpPath, data, { mode })
    await rename(tmpPath, targetPath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }
}

/** Optional remote upload hook that pushes blobs to the control plane when `sandboxRelayContext()` is active. */
export function createControlPlaneBlobUploadHook(opts: { timeoutMs?: number } = {}): ExternalBlobRemoteUploadHook {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_REMOTE_UPLOAD_TIMEOUT_MS
  return async (bytes, meta) => {
    const ctx = sandboxRelayContext()
    if (!ctx) return null
    const url = `${ctx.apiRoot}/workspaces/${encodeURIComponent(ctx.projectId)}/sessions/${encodeURIComponent(ctx.sessionId)}/log/blobs/${meta.sha256}`
    const res = await kortixApiFetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${ctx.token}`,
        'Content-Type': meta.contentType,
      },
      body: bytes,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    const body = (await res.json().catch(() => null)) as { ref?: unknown } | null
    return typeof body?.ref === 'string' && body.ref.trim() ? body.ref.trim() : null
  }
}

/**
 * Content-addressed local blob store under `<runtimeStateDir>/blobs/<sha256>.bin`,
 * with atomic writes, strict SHA-256 hex validation, and an optional remote upload hook.
 */
export function createExternalBlobStore(options: ExternalBlobStoreOptions = {}): ExternalBlobStore {
  const stateDir = options.runtimeStateDir?.trim() || resolveKortixRuntimeStateDirectory()
  const blobsDir = join(stateDir, 'blobs')
  const uploadRemote =
    options.uploadRemote ?? (options.enableControlPlaneUpload ? createControlPlaneBlobUploadHook() : undefined)

  return {
    blobsDir,

    async put(bytes, meta = {}) {
      const actualSha = createHash('sha256').update(bytes).digest('hex')
      if (meta.sha256 !== undefined) {
        const expected = parseBlobSha256(meta.sha256)
        if (!expected || expected !== actualSha) {
          throw new Error(`Blob SHA-256 mismatch: expected ${meta.sha256}, computed ${actualSha}`)
        }
      }

      const contentType = meta.contentType?.trim() || 'application/octet-stream'
      await mkdir(blobsDir, { recursive: true, mode: 0o700 })
      const { binPath, metaPath } = safeBlobPaths(blobsDir, actualSha)
      await atomicWriteFile(binPath, bytes, 0o600)

      let remoteRef: string | undefined
      if (uploadRemote) {
        try {
          const uploaded = await uploadRemote(bytes, {
            sha256: actualSha,
            contentType,
            bytes: bytes.byteLength,
            ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
            ...(meta.checkpointId ? { checkpointId: meta.checkpointId } : {}),
          })
          if (typeof uploaded === 'string' && uploaded.trim()) {
            remoteRef = uploaded.trim()
          }
        } catch (err) {
          logger.warn('[blob-store] remote upload failed; keeping local blob', {
            sha256: actualSha,
            err: err instanceof Error ? err.message : String(err),
          })
        }
      }

      const ref = remoteRef ?? `kortix-blob://local/${actualSha}`
      const record: StoredBlobMetadata = {
        sha256: actualSha,
        contentType,
        bytes: bytes.byteLength,
        ref,
        ...(remoteRef ? { remoteRef } : {}),
        ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
        ...(meta.checkpointId ? { checkpointId: meta.checkpointId } : {}),
        createdAt: new Date().toISOString(),
      }
      await atomicWriteFile(metaPath, JSON.stringify(record), 0o600)

      return { sha256: actualSha, ref, bytes: bytes.byteLength }
    },

    async get(blobId) {
      const sha256 = parseBlobSha256(blobId)
      if (!sha256) return null
      const { binPath, metaPath } = safeBlobPaths(blobsDir, sha256)
      let buf: Buffer
      try {
        buf = await readFile(binPath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw err
      }

      let mime = 'application/octet-stream'
      try {
        const rawMeta = await readFile(metaPath, 'utf8')
        const parsed = JSON.parse(rawMeta) as Partial<StoredBlobMetadata>
        if (typeof parsed.contentType === 'string' && parsed.contentType.trim()) {
          mime = parsed.contentType.trim()
        }
      } catch {
        // Metadata sidecar is optional; raw blob bytes still resolve cleanly.
      }

      return {
        sha256,
        bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        mime,
      }
    },

    has(blobId) {
      const sha256 = parseBlobSha256(blobId)
      if (!sha256) return false
      return existsSync(safeBlobPaths(blobsDir, sha256).binPath)
    },
  }
}
