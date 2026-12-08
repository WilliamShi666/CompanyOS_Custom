/**
 * The first config volume version of a workspace created with no repository
 * (Config Volume Plan P7.4): the starter's config files, saved by Kortix.
 *
 * `provision-core.ts` creates such a workspace on a server with no managed git
 * backend while config volumes serve new workspaces. The starter's files that
 * are no config path (`README.md`, `.gitignore`, `memory/`) stay out, as a git
 * import leaves them out: the volume holds config only.
 */
import { parseManifestText } from '@kortix/manifest-schema';
import type { StarterTemplateId } from '@kortix/starter';
import { configReferences, isConfigPath } from '../config-source/config-paths';
import { buildProjectSeedFiles, defaultAgentFromSeedFiles } from '../seed-files';
import { ensureConfigVolume, saveConfigVersion } from './index';
import { recordVersionPaths } from './paths';

/** The author of a starter version. */
export const CONFIG_STARTER_AUTHOR = { kind: 'system', id: 'starter', label: 'Kortix' } as const;

/** The message of a starter version. */
export function starterVersionMessage(template: StarterTemplateId): string {
  return `Create the workspace from the ${template} starter`;
}

/**
 * Create the workspace's config volume and save the starter's config files as
 * its first version, recorded in the path index with its author and message
 * (Platinum stores neither). Answers the version and the starter manifest's
 * `default_agent`. Throws when Platinum or the save fails: the caller removes
 * the workspace row, and the row's removal queues the volume's deletion.
 *
 * The save names no `base`. This request made the volume, so it holds no
 * version a base would protect. A Platinum that does not echo `base_id`
 * (production until Platinum PR #4027 ships) refuses every save with a base
 * (`ConfigBaseUnsupportedError`). With no base, a second writer merges
 * instead of failing the create.
 */
export async function saveStarterConfigVersion(input: {
  projectId: string;
  projectName: string;
  repoFullName: string;
  template: StarterTemplateId;
  manifestPath: string;
}): Promise<{ versionId: string; defaultAgent: string | null }> {
  const seed = await buildProjectSeedFiles({ projectName: input.projectName, repoFullName: input.repoFullName, template: input.template });
  const manifest = seed.files.find((f) => f.path === input.manifestPath);
  const references = configReferences(manifest ? parseManifestText(manifest.content) : {});
  const rules = { manifestPath: input.manifestPath, references: { files: references.files, folders: [...references.folders] } };
  const files = seed.files.filter((f) => isConfigPath(f.path, rules));
  const message = starterVersionMessage(input.template);

  const cv = await ensureConfigVolume(input.projectId);
  const saved = await saveConfigVersion(cv, { files, removes: [], author: CONFIG_STARTER_AUTHOR, message });
  // A save with no base never answers head_moved; this narrows the type.
  if (saved.status !== 'applied') throw new Error(`The starter save of project ${input.projectId} answered ${saved.status}`);
  await recordVersionPaths(input.projectId, saved.version.id, files.map((f) => f.path), CONFIG_STARTER_AUTHOR, message, new Date(saved.version.created_at));
  return { versionId: saved.version.id, defaultAgent: defaultAgentFromSeedFiles(files, input.manifestPath) };
}
