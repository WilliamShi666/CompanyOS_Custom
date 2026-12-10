import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { comparePatterns } from '@kortix/api-contract/permission-rules'
import type { CompiledAgentSet } from '@kortix/api-contract/runtime-relay'
import { managedSkillsDir } from '@/lib/config/managed-skills-dir'
import { withheldManagedSkills } from '@/services/skills/managed-skills'
import { resolveActiveConfigReleaseDir } from './external-config-release'

export interface ProjectedExternalSkill {
  name: string
  description: string
  sourceDir: string
  projectedDir: string
  skillMdPath: string
}

type PermissionRule = 'allow' | 'ask' | 'deny'

const PERMISSION_RULES = new Set<string>(['allow', 'ask', 'deny'])

function isPermissionRule(value: unknown): value is PermissionRule {
  return typeof value === 'string' && PERMISSION_RULES.has(value)
}

function wildcardMatch(value: string, pattern: string): boolean {
  let escaped = pattern
    .replaceAll('\\', '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  if (escaped.endsWith(' .*')) escaped = `${escaped.slice(0, -3)}( .*)?`
  return new RegExp(`^${escaped}$`, 's').test(value.replaceAll('\\', '/'))
}

function matchPermissionPatterns(subject: string, patterns: Record<string, unknown>): PermissionRule | undefined {
  let matched: PermissionRule | undefined
  const sorted = Object.entries(patterns).sort(([a], [b]) => comparePatterns(a, b))
  for (const [pattern, rule] of sorted) {
    if (isPermissionRule(rule) && wildcardMatch(subject, pattern)) {
      matched = rule
    }
  }
  return matched
}

/**
 * Strip YAML frontmatter from a `SKILL.md` file body.
 */
export function stripSkillFrontmatter(raw: string): string {
  return raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim()
}

function parseSkillFrontmatter(raw: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!match) return {}
  const block = match[1] ?? ''
  try {
    const parsed = Bun.YAML.parse(block) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      return {
        ...(typeof rec.name === 'string' ? { name: rec.name.trim() } : {}),
        ...(typeof rec.description === 'string' ? { description: rec.description.trim() } : {}),
      }
    }
  } catch {
    // Fall back to line parsing when frontmatter contains unquoted colons.
  }
  const unquote = (val: string) => val.trim().replace(/^(['"])(.*)\1$/, '$2').trim()
  const nameMatch = /^name:\s*(.+)$/m.exec(block)
  const descMatch = /^description:\s*(.+)$/m.exec(block)
  return {
    ...(nameMatch?.[1] ? { name: unquote(nameMatch[1]) } : {}),
    ...(descMatch?.[1] ? { description: unquote(descMatch[1]) } : {}),
  }
}

/**
 * Skill directories for an external harness, most specific first:
 * `managedSkillsDir()` first (so platform `kortix-*` overrides project copies),
 * followed by `compiled.skills` entries resolved against the active materialized
 * config-release root (when present) and `workspace`, plus existing `.agents/skills`
 * roots, deduplicated.
 */
export function resolveExternalSkillDirectories(
  compiled: Partial<CompiledAgentSet> | null | undefined,
  workspace: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const releaseRoot = resolveActiveConfigReleaseDir(env)
  const workspaceRoot = workspace.trim()
  const projectRoots = [releaseRoot, workspaceRoot].filter((r): r is string => Boolean(r && r.length > 0))
  const declaredFolders = Object.values(compiled?.skills ?? {}).filter(
    (folder): folder is string => typeof folder === 'string' && folder.trim().length > 0,
  )
  const projectSkillDirs: string[] = []
  for (const root of projectRoots) {
    for (const folder of declaredFolders) {
      projectSkillDirs.push(resolve(root, folder))
    }
  }
  // Also include standard `.agents/skills` convention folders when present on disk.
  for (const root of projectRoots) {
    const agentsSkillsDir = resolve(root, '.agents', 'skills')
    if (isReadableDirectory(agentsSkillsDir)) {
      projectSkillDirs.push(agentsSkillsDir)
    }
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const dir of [managedSkillsDir(), ...projectSkillDirs]) {
    const normalized = resolve(dir)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

/**
 * Evaluate `compiled.agent[agentName].permission.skill` (and agent-level `permission`)
 * using Kortix's most-specific-pattern-wins precedence (`comparePatterns`).
 * Only `deny` hides a skill; `allow`, `ask`, and absent rules grant it.
 */
export function isExternalSkillGranted(
  compiled: Partial<CompiledAgentSet> | null | undefined,
  agentName: string,
  skillName: string,
): boolean {
  const raw = compiled?.agent?.[agentName]?.permission
  if (raw === undefined || raw === null) return true
  if (isPermissionRule(raw)) return raw !== 'deny'
  if (typeof raw !== 'object' || Array.isArray(raw)) return true

  const policy = raw as Record<string, unknown>
  const keys = Object.keys(policy)
    .filter((key) => wildcardMatch('skill', key))
    .sort((a, b) => comparePatterns(b, a))

  for (const key of keys) {
    const entry = policy[key]
    if (isPermissionRule(entry)) return entry !== 'deny'
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const matched = matchPermissionPatterns(skillName, entry as Record<string, unknown>)
      if (matched !== undefined) return matched !== 'deny'
    }
  }
  return true
}

function isReadableDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isReadableFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Discover granted skills across `resolveExternalSkillDirectories(compiled, workspace)`:
 * - First directory wins on duplicate skill names.
 * - Excludes skills in `withheldManagedSkills(env)`.
 * - Excludes skills where `!isExternalSkillGranted(compiled, agentName, name)`.
 * - Returns entries sorted alphabetically by `name`.
 */
export async function discoverExternalSkills(options: {
  compiled: Partial<CompiledAgentSet> | null | undefined
  agentName: string
  workspace: string
  env?: NodeJS.ProcessEnv
}): Promise<ProjectedExternalSkill[]> {
  const env = options.env ?? process.env
  const envManagedDir = env.KORTIX_MANAGED_SKILLS_DIR?.trim()
  const baseManaged = resolve(managedSkillsDir())
  const rawDirs = resolveExternalSkillDirectories(options.compiled, options.workspace, env)
  const dirs = envManagedDir
    ? [resolve(envManagedDir), ...rawDirs.filter((d) => d !== baseManaged && d !== resolve(envManagedDir))]
    : rawDirs
  const bakedDir = envManagedDir || managedSkillsDir()
  const withheld = new Set(await withheldManagedSkills(env, bakedDir))

  const byName = new Map<string, ProjectedExternalSkill>()

  const registerSkillDir = (skillDir: string, fallbackName: string) => {
    const skillMdPath = join(skillDir, 'SKILL.md')
    if (!isReadableFile(skillMdPath)) return
    let raw = ''
    try {
      raw = readFileSync(skillMdPath, 'utf8')
    } catch {
      return
    }
    const meta = parseSkillFrontmatter(raw)
    const name = (meta.name || fallbackName).trim()
    if (!name || byName.has(name)) return
    byName.set(name, {
      name,
      description: meta.description ?? '',
      sourceDir: skillDir,
      projectedDir: skillDir,
      skillMdPath,
    })
  }

  for (const dir of dirs) {
    if (!existsSync(dir) || !isReadableDirectory(dir)) continue
    if (isReadableFile(join(dir, 'SKILL.md'))) {
      registerSkillDir(dir, basename(dir))
      continue
    }
    let entries: import('node:fs').Dirent[] = []
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      continue
    }
    for (const entry of entries) {
      const subDir = join(dir, entry.name)
      if (!entry.isDirectory() && !(entry.isSymbolicLink() && isReadableDirectory(subDir))) continue
      registerSkillDir(subDir, entry.name)
    }
  }

  return [...byName.values()]
    .filter((skill) => !withheld.has(skill.name) && isExternalSkillGranted(options.compiled, options.agentName, skill.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

function isSafeSkillDirName(name: string, targetDir: string): boolean {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) return false
  const resolvedTarget = resolve(targetDir)
  const resolvedDest = resolve(targetDir, name)
  return resolvedDest.startsWith(`${resolvedTarget}${sep}`)
}

function hasStrictSkillFrontmatter(skillMdPath: string, expectedName: string): boolean {
  try {
    const raw = readFileSync(skillMdPath, 'utf8')
    const meta = parseSkillFrontmatter(raw)
    return Boolean(meta.name && meta.name === expectedName && meta.description && meta.description.trim().length > 0)
  } catch {
    return false
  }
}

function materializeNormalizedSkillCopy(skill: ProjectedExternalSkill, destDir: string): void {
  cpSync(skill.sourceDir, destDir, { recursive: true, dereference: true })
  const destSkillMd = join(destDir, 'SKILL.md')
  const raw = readFileSync(destSkillMd, 'utf8')
  const body = stripSkillFrontmatter(raw)
  const description = skill.description.trim() || `Workspace skill ${skill.name}`
  const normalized = [
    '---',
    `name: ${skill.name}`,
    `description: ${JSON.stringify(description)}`,
    '---',
    '',
    body,
    '',
  ].join('\n')
  writeFileSync(destSkillMd, normalized, 'utf8')
}

/**
 * Project granted skills into `targetDir` using directory symlinks (falling back to
 * recursive copy when symlinking fails) and remove any stale entries not in `skills`.
 *
 * When `ensureFrontmatter` is true (required by harnesses such as DeepSeek Harness whose
 * native skill loader ignores `SKILL.md` files missing `name` or `description` frontmatter),
 * skills lacking strict frontmatter are copied with normalized YAML frontmatter.
 */
export async function projectExternalSkills(options: {
  skills: readonly ProjectedExternalSkill[]
  targetDir: string
  ensureFrontmatter?: boolean
}): Promise<ProjectedExternalSkill[]> {
  const { skills, targetDir, ensureFrontmatter } = options
  mkdirSync(targetDir, { recursive: true, mode: 0o700 })

  const validSkills = skills.filter((skill) => isSafeSkillDirName(skill.name, targetDir))
  const wanted = new Set(validSkills.map((skill) => skill.name))

  for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
    if (!wanted.has(entry.name)) {
      rmSync(join(targetDir, entry.name), { recursive: true, force: true })
    }
  }

  const projected: ProjectedExternalSkill[] = []
  for (const skill of validSkills) {
    const destDir = join(targetDir, skill.name)
    try {
      lstatSync(destDir)
      rmSync(destDir, { recursive: true, force: true })
    } catch {
      // Destination does not exist yet.
    }
    const needsNormalizedCopy =
      ensureFrontmatter === true && !hasStrictSkillFrontmatter(skill.skillMdPath, skill.name)
    if (needsNormalizedCopy) {
      materializeNormalizedSkillCopy(skill, destDir)
    } else {
      try {
        symlinkSync(skill.sourceDir, destDir, 'dir')
      } catch {
        cpSync(skill.sourceDir, destDir, { recursive: true, dereference: true })
      }
    }
    projected.push({
      name: skill.name,
      description: skill.description,
      sourceDir: skill.sourceDir,
      projectedDir: destDir,
      skillMdPath: join(destDir, 'SKILL.md'),
    })
  }
  return projected
}

/**
 * Format a concise `<available_skills>` section listing each granted skill's
 * name, description, and `SKILL.md` path for deterministic prompt discoverability.
 */
export function formatExternalSkillsForPrompt(skills: readonly ProjectedExternalSkill[]): string {
  if (skills.length === 0) return ''
  const lines = [
    '## Available skills',
    "Read a skill's `SKILL.md` before following its instructions when a task matches its description.",
    '<available_skills>',
    ...skills.map((skill) => {
      const desc = skill.description ? `: ${skill.description}` : ''
      return `- \`${skill.name}\`${desc} (location: ${skill.skillMdPath})`
    }),
    '</available_skills>',
  ]
  return lines.join('\n')
}
