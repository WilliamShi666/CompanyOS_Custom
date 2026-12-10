import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Config } from '@/lib/config/config'
import { logger } from '@/lib/log/logger'
import {
  configReleaseApiFrom,
  fetchConfigReleaseDescriptor,
  isFeatureDisabledError,
  type ConfigReleaseApi,
} from '@/services/config-provider/api-client'
import {
  activateBootConfig,
  bootConfigRoot,
  pruneBootConfigs,
  readBootConfigPointer,
  verifyRelease,
  type BootConfigPointer,
} from '@/services/config-provider/boot-config'
import type { ConfigReleaseDescriptor } from '@/services/config-provider/descriptor'
import { obtainRelease } from '@/services/config-provider/obtain'
import { readPublishedRelease } from '@/services/config-provider/published'
import { deliverGovernance, effectiveReleaseId, manifestFromDescriptor } from '@/services/config-provider/release'
import type { ConfigReleaseReport } from '@/types/config-release'

const DEFAULT_DESCRIPTOR_TIMEOUT_MS = 10_000

const IMAGE_DEFAULT_REPORT: ConfigReleaseReport = {
  release_id: null,
  desired_release_id: null,
  source: 'image-default',
  mode: null,
  proven: true,
  fallback_reason: null,
  failed_release_id: null,
}

/**
 * Synchronously resolve the active materialized config release directory from
 * `<bootConfigRoot>/current.json`, or `null` when absent/unreadable.
 */
export function resolveActiveConfigReleaseDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const root = (env.KORTIX_BOOT_CONFIG_ROOT ?? '').trim() || bootConfigRoot()
  const pointerPath = join(root, 'current.json')
  if (!existsSync(pointerPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(pointerPath, 'utf8')) as Partial<BootConfigPointer> | null
    const dir = typeof parsed?.dir === 'string' ? parsed.dir.trim() : ''
    if (!dir || !existsSync(dir)) return null
    return statSync(dir).isDirectory() ? dir : null
  } catch {
    return null
  }
}

export interface ExternalConfigReleaseBootOptions {
  cfg: Config
  env?: NodeJS.ProcessEnv
  root?: string
  api?: ConfigReleaseApi | null
  managedSkillsDir?: string
  descriptorTimeoutMs?: number
  bootMark?: (label: string) => void
}

export interface ExternalConfigReleaseBootResult {
  dir: string | null
  report: ConfigReleaseReport
}

/**
 * Materialize the session's config release for external harnesses (`deepseek-harness`,
 * `claude-code`, `codex`, `hermes`) before runtime start so workspace custom skills
 * registered in `kortix.yaml` exist on disk even when `/workspace` has no git clone.
 *
 * Non-fatal by design: when no config release or API is configured (local dev, tests),
 * returns `{ dir: null, report }` cleanly so boot continues against `/workspace`.
 */
export async function bootExternalConfigRelease(
  options: ExternalConfigReleaseBootOptions,
): Promise<ExternalConfigReleaseBootResult> {
  const env = options.env ?? process.env
  const root = options.root ?? ((env.KORTIX_BOOT_CONFIG_ROOT ?? '').trim() || bootConfigRoot())
  const api =
    options.api === undefined
      ? configReleaseApiFrom({
          apiUrl: options.cfg.apiUrl,
          projectId: options.cfg.projectId,
          sandboxToken: options.cfg.sandboxToken,
          sessionId: env.KORTIX_SESSION_ID,
        })
      : options.api

  const published = await readPublishedRelease(options.cfg.configRelease)
  let descriptor: ConfigReleaseDescriptor | null = published?.descriptor ?? null
  if (published) options.bootMark?.('config-release-published')

  if (api && !published) {
    try {
      descriptor = await fetchConfigReleaseDescriptor(api, {
        timeoutMs: options.descriptorTimeoutMs ?? DEFAULT_DESCRIPTOR_TIMEOUT_MS,
        baseSha: options.cfg.baseSha,
      })
      options.bootMark?.('config-release-fetched')
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        return { dir: null, report: { ...IMAGE_DEFAULT_REPORT } }
      }
      logger.warn('[external-config-release] descriptor fetch failed; continuing without config release', {
        err: err instanceof Error ? err.message : String(err),
      })
    }
  }

  if (!descriptor) {
    const existingDir = resolveActiveConfigReleaseDir(env)
    return { dir: existingDir, report: { ...IMAGE_DEFAULT_REPORT } }
  }

  const releaseId = effectiveReleaseId(descriptor)
  if (descriptor.compiled_governance !== null) {
    deliverGovernance(descriptor.compiled_governance, descriptor.compiled_governance_etag, env)
  }

  if (!releaseId || !descriptor.files || !descriptor.source_commit || !descriptor.config_tree_id) {
    return {
      dir: resolveActiveConfigReleaseDir(env),
      report: {
        release_id: releaseId,
        desired_release_id: releaseId,
        source: releaseId ? 'release' : 'image-default',
        mode: descriptor.mode ?? null,
        proven: true,
        fallback_reason: descriptor.reason ?? null,
        failed_release_id: null,
      },
    }
  }

  const manifest = manifestFromDescriptor(descriptor, releaseId)
  try {
    const previous = await readBootConfigPointer(root).catch(() => null)
    const obtained = await obtainRelease({
      root,
      manifest,
      snapshot: descriptor.snapshot,
      api,
      signedArchive: published?.archive,
      git: options.cfg,
      managedSkillsDir: options.managedSkillsDir,
    })
    const verified = await verifyRelease({
      dir: obtained.dir,
      files: manifest.files,
      configDir: manifest.config_dir,
      managedSkillsDir: options.managedSkillsDir,
    })
    if (!verified) {
      throw new Error(`config release ${releaseId} failed post-obtain verification`)
    }
    await activateBootConfig(root, {
      release_id: releaseId,
      source_commit: manifest.source_commit,
      config_dir: manifest.config_dir,
      dir: obtained.dir,
      proven: true,
    })
    await pruneBootConfigs(
      root,
      previous && previous.release_id !== releaseId ? [releaseId, previous.release_id] : [releaseId],
    ).catch(() => undefined)
    options.bootMark?.('config-release-ready')
    return {
      dir: obtained.dir,
      report: {
        release_id: releaseId,
        desired_release_id: releaseId,
        source: 'release',
        mode: descriptor.mode ?? null,
        proven: true,
        fallback_reason: null,
        failed_release_id: null,
      },
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    logger.warn('[external-config-release] release materialization failed; falling back to workspace', {
      releaseId,
      err: reason,
    })
    return {
      dir: resolveActiveConfigReleaseDir(env),
      report: {
        release_id: null,
        desired_release_id: releaseId,
        source: 'workspace',
        mode: descriptor.mode ?? null,
        proven: false,
        fallback_reason: reason,
        failed_release_id: releaseId,
      },
    }
  }
}
