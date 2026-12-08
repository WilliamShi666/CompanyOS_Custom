/**
 * Project resource registry + per-resource list filtering.
 *
 * Agents and skills are declared in kortix.yaml (`agents:`, `skills:` → a
 * folder holding SKILL.md), so their stable identity is:
 *   - agent  → its `name` (also what service_accounts.agent_name keys on);
 *   - skill  → its directory `slug` (derived from the SKILL.md path), which is
 *     stable even when the display name changes.
 *
 * `iam_resource_grants.resource_id` keys on exactly these ids. This module is the
 * one place that maps a ProjectConfigSummary → those ids, so the grant-validation
 * routes, the picker the UI renders, and the list-filter all agree on the key.
 */
import type { ProjectConfigSummary } from '../git/types';
import { filterAccessibleObjects, objectRuleFor, type ObjectRule } from '../../iam';
import type { Actor } from '../../iam/actor';
import { loadProjectConfig } from '../git';
import { configReaderAt } from '../config-source';
import type { ProjectFileEntry } from '../git/types';
import { canonicalTreePath, refreshMirror } from '../git/mirror';
import { withProjectGitAuth } from './git';
import { declaredResourcesAt, headDeclaredResources, scopeDeclarations, type DeclaredResources } from './resource-config-at';
import { savedProjectConfig } from '../config-summary/service';
import { ttlMemo } from '../../shared/ttl-memo';
import { errorMessage } from '../../shared/error-message';
import { logger } from '../../lib/logger';
import { legacyAgentPromptFiles, manifestCandidatePaths } from '@kortix/manifest-schema';

/**
 * Load a project's config WITH its repo file list: a registered skill's
 * description is read only when its SKILL.md is in that list. Every resource
 * path (the grant picker, the visibility denier) must go through this. A
 * workspace served from its config volume reads the volume head
 * (`configReaderAt`), and no git.
 */
export async function loadConfigWithFiles(
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string },
  opts: { forceRefresh?: boolean } = {},
): Promise<ProjectConfigSummary> {
  return (await loadHeadConfig(row, opts)).config;
}

/**
 * {@link loadConfigWithFiles}, with the version the config was read at: the
 * saved config summary's commit (or config volume version), or null for a
 * live read of the branch, whose commit the read does not name.
 */
async function loadHeadConfig(
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string },
  opts: { forceRefresh?: boolean },
): Promise<{ config: ProjectConfigSummary; at: string | null }> {
  // The saved config summary first: no credential, no git. It is served only
  // at the proven tip, so a forced refresh skips it and reads the branch.
  if (!opts.forceRefresh) {
    const saved = await savedProjectConfig(row);
    if (saved) return { config: saved.config, at: saved.sourceCommit };
  }
  // One store decision for every read below. Git resolves its credential
  // first, as before: a disconnected repository still throws here.
  const reader = await configReaderAt(row, row.defaultBranch, { gitAuth: 'eager' });
  // The mirror refreshes on a timer, so a resource committed seconds ago can
  // be missing from it. A caller about to answer "not found" asks for a fresh
  // read first (see the learnings entry "An action endpoint must refresh a
  // replicated mirror before returning 404"). The volume head is never stale.
  // The refresh takes the reader's credential: one resolve, as before P3.7.
  if (reader.gitProject && opts.forceRefresh) await refreshMirror(await reader.gitProject(), true);
  let files: ProjectFileEntry[] = [];
  try {
    files = await reader.listFiles();
  } catch {
    // Repo momentarily unreachable — fall back to manifest-only discovery.
  }
  return { config: await loadProjectConfig(row, files, row.defaultBranch, reader), at: null };
}

/**
 * How long a project's config (agents/skills) is reused by
 * {@link loadConfigWithFilesCached}.
 *
 * A commit's content is immutable, but this reads at the DEFAULT BRANCH, which
 * moves — so unlike `config-releases/agent-roster.ts` (memoized per commit),
 * this needs an actual TTL for freshness, not just a memory bound. 20s is short
 * enough that a just-pushed agent/skill shows up on the admin's next click, but
 * long enough to collapse the burst of near-simultaneous reads a many-project
 * enumeration (the IAM agent-identity picker) fires against the same handful of
 * frequently-open projects.
 */
export const CONFIG_WITH_FILES_TTL_MS = 20_000;

const configWithFilesMemo = ttlMemo({
  ttlMs: CONFIG_WITH_FILES_TTL_MS,
  keyFn: (row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string }) => row.projectId,
  loader: (row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string }) => loadConfigWithFiles(row),
  maxEntries: 5_000,
});

/**
 * Cached read path for {@link loadConfigWithFiles} — never forces a mirror
 * refresh (forceRefresh is a `loadConfigWithFiles` opt-in this wrapper doesn't
 * expose) and answers repeat callers within the TTL window without re-cloning
 * or re-listing the repo. Use this for a read that enumerates MANY projects per
 * request and can tolerate a config up to {@link CONFIG_WITH_FILES_TTL_MS} old
 * (e.g. the IAM agent-identity picker across an account's whole project list).
 * A caller that must see a just-pushed commit (a 404 the file might just have
 * fixed) keeps calling `loadConfigWithFiles` directly.
 */
export function loadConfigWithFilesCached(
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string },
): Promise<ProjectConfigSummary> {
  return configWithFilesMemo(row);
}

export interface ProjectResourceItem {
  /** Stable grant key — agent name / skill slug. */
  id: string;
  /** Display name (may differ from the slug for skills). */
  name: string;
  description: string | null;
}

export interface ProjectResources {
  agents: ProjectResourceItem[];
  skills: ProjectResourceItem[];
}

// `skills/<slug>/SKILL.md`, anywhere in the repository.
const SKILL_SLUG_RE = /(?:^|\/)skills\/(.+?)\/SKILL\.md$/;

/** Stable slug for a skill from its SKILL.md path; falls back to null. */
export function skillSlugFromPath(path: string): string | null {
  const m = SKILL_SLUG_RE.exec(path);
  return m ? m[1] : null;
}

/** Map a loaded project config → the grantable agent/skill resource ids. */
export function projectResourcesFromConfig(config: ProjectConfigSummary): ProjectResources {
  return {
    agents: (config.agents ?? []).map((a) => ({ id: a.name, name: a.name, description: a.description })),
    skills: (config.skills ?? []).map((s) => ({
      id: skillSlugFromPath(s.path) ?? s.name,
      name: s.name,
      description: s.description,
    })),
  };
}

/** Validate a (resourceType, resourceId) against what the project actually has. */
export function projectHasResource(
  config: ProjectConfigSummary,
  resourceType: 'agent' | 'skill',
  resourceId: string,
): boolean {
  const res = projectResourcesFromConfig(config);
  const set = resourceType === 'agent' ? res.agents : res.skills;
  return set.some((r) => r.id === resourceId);
}

/**
 * The request context every resource-access read carries: the request's own
 * actor (`loadProjectForUser`'s `actor`, from `actorOf`) and the project. The
 * actor keeps how the request authenticated: a service account bearer is a
 * service account, not a person.
 */
interface ResourceAccessContext {
  actor: Actor;
  projectId: string;
}

/** An agent's grant id is its name; a skill's is its directory slug, as the grant store keys them. */
export const skillId = (skill: { name: string; path: string }) => skillSlugFromPath(skill.path) ?? skill.name;

/**
 * Return a copy of the config with `agents`/`skills` narrowed to the ones the
 * user may access (per-resource scoping). Owner/admins/SAs see the full lists.
 * One memoized grant load per type — no N×authorize round-trips.
 */
export async function filterConfigResourcesForUser(
  config: ProjectConfigSummary,
  ctx: ResourceAccessContext,
): Promise<ProjectConfigSummary> {
  const [agents, skills] = await Promise.all([
    filterAccessibleObjects(ctx.actor, ctx.projectId, 'agent', (config.agents ?? []).map((a) => a.name)),
    filterAccessibleObjects(ctx.actor, ctx.projectId, 'skill', (config.skills ?? []).map(skillId)),
  ]);
  const okAgents = new Set(agents);
  const okSkills = new Set(skills);
  return {
    ...config,
    agents: (config.agents ?? []).filter((a) => okAgents.has(a.name)),
    skills: (config.skills ?? []).filter((s) => okSkills.has(skillId(s))),
  };
}

// ─── Visibility isolation: deny reading the FILES of scoped-out resources ────
// The list-filter above hides ungranted agents/skills from the config, but a
// member could still read the raw markdown via the file routes. This denier
// centralizes "which repo paths is this member scoped out of" so every read
// surface (file content/list/search + the Slack picker) filters consistently —
// the red-team's root-cause fix for route-by-route forgetting.

// The same canonical form the git reads use, so `.//x`, `x/` and `a//x` match `x`.
const trimPath = canonicalTreePath;

/**
 * Agent `name`'s own file, whatever its extension, or null for none. The
 * config summary names an agent with no file by its block in a manifest,
 * `<manifest>#agents.<name>` (`AgentSpec.path`): that pointer is no file.
 * Every other path is one, `#` included: git reads `agents/s#1.md`.
 */
function agentFile(name: string, path: string | null | undefined): string | null {
  const file = path ? trimPath(path) : '';
  return file && !isManifestPointer(file, name) ? file : null;
}

/** A YAML or TOML file name: the manifest part of an agent pointer. */
const MANIFEST_FILE_RE = /\.(?:ya?ml|toml)$/i;

/** `<a YAML or TOML file>#agents.<name>`: the config summary's pointer to the block of agent `name`. */
function isManifestPointer(file: string, name: string): boolean {
  const suffix = `#agents.${name}`;
  return file.endsWith(suffix) && MANIFEST_FILE_RE.test(file.slice(0, -suffix.length));
}

export interface ResourceDenier {
  /** true = this repo path belongs to an agent/skill the member is scoped out of. */
  isDenied: (path: string) => boolean;
  /** true = an archive/listing rooted at `subtree` ('' = whole repo) would
   *  INCLUDE a denied file — used to refuse a zip that can't be stripped. */
  containsDenied: (subtree: string) => boolean;
  /** The denied path prefixes/files — for logging. */
  denied: string[];
}

/** The object rules of IAM the agent and skill scope applies to one request ({@link scopeRules}). */
interface ScopeRules {
  agent: ObjectRule;
  skill: ObjectRule;
}

/**
 * IAM's agent and skill rules for this request (`objectRuleFor`), or null
 * when the scope does not apply: IAM lets the caller use every agent and
 * every skill (an owner, an admin, a service account, or a manager whom no
 * grant row leaves out). The scope asks IAM's question and no other: an
 * agent with no grant row is closed to a member-tier caller because IAM
 * closes it, in a workspace with grant rows or none. A request the scope does
 * not apply to loads no config and reads no version.
 */
async function scopeRules(ctx: ResourceAccessContext): Promise<ScopeRules | null> {
  const [agent, skill] = await Promise.all([
    objectRuleFor(ctx.actor, ctx.projectId, 'agent'),
    objectRuleFor(ctx.actor, ctx.projectId, 'skill'),
  ]);
  return agent.everyUsable && skill.everyUsable ? null : { agent, skill };
}

/** The denier of `declared` under `rules`: the files of every declared agent and skill IAM closes to the caller. */
function deniedBy(declared: DeclaredResources, rules: ScopeRules): ResourceDenier | null {
  const okAgents = new Set((declared.agents ?? []).map((a) => a.name).filter((name) => rules.agent.usable(name)));
  const okSkills = new Set((declared.skills ?? []).map(skillId).filter((slug) => rules.skill.usable(slug)));
  return buildResourceDenier(declared, okAgents, okSkills);
}

/**
 * Build a denier from an already-loaded config and the caller's object rules.
 * Returns null when nothing is denied (IAM lets the caller use every declared
 * agent and skill) so callers can skip filtering entirely.
 */
export async function denierFromConfig(
  config: DeclaredResources,
  ctx: ResourceAccessContext,
): Promise<ResourceDenier | null> {
  const rules = await scopeRules(ctx);
  return rules ? deniedBy(config, rules) : null;
}

/**
 * PURE — the path-matching core, split out so it's unit-testable without the DB/
 * engine. Given the member's ACCESSIBLE agent names / skill slugs, returns the
 * denier that blocks the files of everything NOT accessible. Returns null when
 * nothing is denied. Skill dirs are matched with a trailing-slash prefix so a
 * sibling whose slug merely prefixes a denied one (`lead-research-v2`) is safe.
 */
export function buildResourceDenier(
  config: DeclaredResources,
  okAgent: Set<string>,
  okSkill: Set<string>,
): ResourceDenier | null {
  // Denied agents → block their own prompt file (`prompt_file`), and every
  // file a legacy OpenCode folder can hold their prompt in
  // (`legacyAgentPromptFiles`), whether the conversion read it or not. The
  // block of an agent stays in the shared manifest, which stays readable.
  const deniedExact = new Set<string>();
  for (const a of config.agents ?? []) {
    if (okAgent.has(a.name)) continue;
    for (const path of [a.path, ...legacyAgentPromptFiles(a.name, config.opencodeDir)]) {
      const file = agentFile(a.name, path);
      if (file) deniedExact.add(file);
    }
  }
  // Denied skills → block the whole skill directory (SKILL.md + references/…).
  const deniedPrefixes: string[] = [];
  for (const s of config.skills ?? []) {
    if (!okSkill.has(skillId(s))) {
      const trimmed = trimPath(s.path);
      const dir = trimmed.slice(0, trimmed.lastIndexOf('/') + 1); // ".../skills/<slug>/"
      if (dir) deniedPrefixes.push(dir);
    }
  }

  if (deniedExact.size === 0 && deniedPrefixes.length === 0) return null;
  const isDenied = (path: string) => {
    const p = trimPath(path);
    if (deniedExact.has(p)) return true;
    return deniedPrefixes.some((pre) => p === pre.slice(0, -1) || p.startsWith(pre));
  };
  const containsDenied = (subtree: string) => {
    const root = trimPath(subtree || '');
    if (!root) return true; // whole-repo archive always includes the denied files
    if (isDenied(root)) return true; // the subtree root itself is/under a denied resource
    const under = root + '/';
    for (const d of deniedExact) if (d.startsWith(under)) return true;
    for (const pre of deniedPrefixes) if (pre.startsWith(under)) return true;
    return false;
  };
  return { isDenied, containsDenied, denied: [...deniedExact, ...deniedPrefixes] };
}

/**
 * The denier when the scope applies to the caller and a config the decision
 * needs cannot decide it: every path is denied (fail closed) but a manifest
 * file at the repository root. That file is config, not an agent's or a
 * skill's file, and a scoped manager reads it to fix the manifest that broke
 * the scope. A read answers as for a missing file, a listing holds the
 * manifest alone, and an archive is refused, so the answer says no more than
 * the answer for a denied path. A manifest path below the root is denied too:
 * a skill folder can hold it.
 */
export function failClosedDenier(manifestPath: string | null): ResourceDenier {
  const yaml = manifestCandidatePaths(manifestPath);
  const readable = new Set([...yaml, yaml[0]!.replace(/\.ya?ml$/i, '.toml')].map(trimPath).filter((path) => !path.includes('/')));
  return {
    isDenied: (path) => !readable.has(trimPath(path)),
    containsDenied: (subtree) => !readable.has(trimPath(subtree || '')),
    denied: [],
  };
}

/** The one warn line of a fail-closed answer: `read` names the config read that failed. */
function logFailClosed(ctx: Pick<ResourceAccessContext, 'projectId'>, read: string, err: unknown): void {
  logger.warn(`[resource-denier] ${read} could not be read; hiding every agent and skill file`, {
    projectId: ctx.projectId,
    error: errorMessage(err),
  });
}

/**
 * The file denier of a head config the caller already loaded (`GET detail`):
 * the files of what IAM closes to the caller ({@link scopeRules}), or
 * {@link failClosedDenier} when the scope applies and the config cannot
 * decide it (`headDeclaredResources` throws). The same rule as every file
 * route.
 */
export async function headFileDenier(config: ProjectConfigSummary, ctx: ResourceAccessContext, manifestPath: string | null): Promise<ResourceDenier | null> {
  const rules = await scopeRules(ctx);
  if (!rules) return null;
  let declared: DeclaredResources;
  try {
    declared = headDeclaredResources(config);
  } catch (err) {
    logFailClosed(ctx, 'the head config', err);
    return failClosedDenier(manifestPath);
  }
  return deniedBy(declared, rules);
}

type ScopedRequest = ResourceAccessContext & { row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string } };

/**
 * After {@link scopeRules}: the resources the head config declares, and the
 * version it was read at (`at`, null when unknown), or null when the head
 * config cannot be read or cannot decide the scope (`headDeclaredResources`
 * throws). The head config is the saved config summary when one may be
 * served (`loadConfigWithFiles`), and a live read only without one or with
 * `forceRefresh`. The null answer logs its one warn line here, and the caller
 * fails closed.
 */
async function headScope(ctx: ScopedRequest, opts: { forceRefresh?: boolean } = {}): Promise<{ declared: DeclaredResources; at: string | null } | null> {
  try {
    const head = await loadHeadConfig(ctx.row, opts);
    return { declared: headDeclaredResources(head.config), at: head.at };
  } catch (err) {
    logFailClosed(ctx, 'the head config', err);
    return null;
  }
}

/** The agents and skills a caller is scoped out of, by id: an agent by name, a skill by its slug. */
export interface HiddenResources {
  agent: (name: string) => boolean;
  skill: (slug: string) => boolean;
}

/**
 * The agents and skills hidden from the caller, by id, for a route that reads
 * by agent or skill name instead of a path: the ones IAM closes to the caller
 * ({@link scopeRules}), declared or not. The route answers for one as for an
 * undeclared one. IAM decides by the id alone, so no config is read and the
 * answer never fails closed: an agent IAM opens to every member (My Kortix)
 * stays readable while the config cannot decide the file scope. A route that
 * writes by name uses {@link hiddenResourcesForWrite}. Null when the scope
 * does not apply to the caller.
 */
export async function hiddenResourcesForRequest(ctx: ResourceAccessContext): Promise<HiddenResources | null> {
  const rules = await scopeRules(ctx);
  if (!rules) return null;
  return { agent: (name) => !rules.agent.usable(name), skill: (slug) => !rules.skill.usable(slug) };
}

/**
 * The agents and skills hidden from the caller, by id, for a route that
 * writes by name: the ones IAM closes to the caller that the head config or
 * `written`, the manifest the write applies to, declares. The head config can
 * be older than that manifest (a saved config summary from before a push made
 * on the upstream), so the write's own manifest decides as well. A route that
 * reads no manifest passes null, and the head config is then read fresh. A
 * name neither declares is not hidden: the route answers as for any caller
 * with its permission (`PUT agents/:name/config` creates the agent, `DELETE
 * model-defaults` clears a stale pin). When the head config or `written`
 * cannot decide the scope, every name IAM closes is hidden, as on a read
 * ({@link hiddenResourcesForRequest}). Null when the scope does not apply to
 * the caller.
 */
export async function hiddenResourcesForWrite(ctx: ScopedRequest, written: { raw: Record<string, unknown> } | null): Promise<HiddenResources | null> {
  const closed = await hiddenResourcesForRequest(ctx);
  if (!closed) return null;
  const head = (await headScope(ctx, { forceRefresh: written === null }))?.declared;
  const own: DeclaredResources | null = written ? writtenScope(written.raw) : {};
  if (!head || !own) return closed;
  const agents = new Set([head, own].flatMap((declared) => (declared.agents ?? []).map((a) => a.name)));
  const skills = new Set([head, own].flatMap((declared) => (declared.skills ?? []).map(skillId)));
  return { agent: (name) => agents.has(name) && closed.agent(name), skill: (slug) => skills.has(slug) && closed.skill(slug) };
}

/** The agents and skills the manifest a write applies to declares, or null when it cannot decide the scope (`scopeDeclarations` throws). */
function writtenScope(raw: Record<string, unknown>): DeclaredResources | null {
  try {
    return scopeDeclarations(raw);
  } catch {
    return null;
  }
}

/** The most configs {@link resourceDenierAtRef} loads besides the head config: a diff's two ends and their merge base. */
const MAX_VERSION_CONFIGS = 3;

/**
 * The file denier of a read of the repository at `refs`, for a caller the
 * agent and skill scope applies to ({@link scopeRules}; null for any other
 * caller): a path is denied when the head config or the config at any of
 * `refs` makes it the file of an agent or a skill IAM closes to the caller. A prompt file
 * moved or a skill folder renamed since that version is then denied at its old
 * path there too. `refs` is one ref, or a function that lists them (a commit
 * and its first parent), called only when the scope applies to the caller.
 * The default branch by name, and the version the head config was read at,
 * read the head config alone. Each other version reads its manifest
 * (`declaredResourcesAt`). A read decides at the version it serves: a route
 * that reads git names the commit it reads (`resolveServedCommit`), never a
 * branch the mirror can move between this call and the read. When the head
 * config, the list of refs, or the config at any ref cannot decide the scope,
 * or the refs name more than {@link MAX_VERSION_CONFIGS} versions, every path
 * is denied but the root manifest ({@link failClosedDenier}), with one warn
 * line for the request.
 */
export async function resourceDenierAtRef(
  ctx: ScopedRequest,
  refs: string | (() => Promise<Array<string | null | undefined>>),
): Promise<ResourceDenier | null> {
  const rules = await scopeRules(ctx);
  if (!rules) return null;
  const failClosed = failClosedDenier(ctx.row.manifestPath);
  const head = await headScope(ctx);
  if (!head) return failClosed;
  let versions: string[];
  try {
    const listed = typeof refs === 'string' ? [refs] : await refs();
    versions = [...new Set(listed.filter((ref): ref is string => !!ref && ref !== ctx.row.defaultBranch && ref !== head.at))];
    // Each version is one more config read. Past the cap the request fails closed: no request fans out, and none skips a version.
    if (versions.length > MAX_VERSION_CONFIGS) throw new Error(`${versions.length} versions, more than the ${MAX_VERSION_CONFIGS} one request reads`);
  } catch (err) {
    logFailClosed(ctx, 'the version list', err);
    return failClosed;
  }
  let gitProject: ReturnType<typeof withProjectGitAuth> | undefined;
  const git = () => (gitProject ??= withProjectGitAuth(ctx.row));
  const atRefs = await Promise.allSettled(versions.map(async (ref) => deniedBy(await declaredResourcesAt(ctx.row, ref, git), rules)));
  const failed = atRefs.find((result) => result.status === 'rejected');
  if (failed) {
    logFailClosed(ctx, 'the config at a version', failed.reason);
    return failClosed;
  }
  const deniers = [deniedBy(head.declared, rules), ...atRefs.map((result) => (result.status === 'fulfilled' ? result.value : null))].filter((d): d is ResourceDenier => d !== null);
  if (deniers.length <= 1) return deniers[0] ?? null;
  return {
    isDenied: (path) => deniers.some((d) => d.isDenied(path)),
    containsDenied: (subtree) => deniers.some((d) => d.containsDenied(subtree)),
    denied: deniers.flatMap((d) => d.denied),
  };
}

/** Whether the agent and skill scope applies to this caller ({@link scopeRules}): no config is read. */
export async function resourceScopeApplies(ctx: ResourceAccessContext): Promise<boolean> {
  return (await scopeRules(ctx)) !== null;
}

/** The configs {@link resourceDeniersAtVersions} reads at once. */
const VERSION_CONFIG_READS_AT_ONCE = 4;

/**
 * {@link resourceDenierAtRef} for the config versions a version route reads,
 * failing closed. The config at `head` (the version the workspace serves) and
 * at each of `refs` is read once, manifest only (`declaredResourcesAt`: the
 * stored compile record, else one compile whose listings read at most
 * `CONFIG_LIST_MAX_PAGES` pages each and `CONFIG_COMPILE_MAX_LIST_PAGES` in
 * all, and whose files hold at most `CONFIG_COMPILE_MAX_READ_BYTES`), at most
 * `max` of `refs`: no listing of the whole tree, no SKILL.md. Null when the scope does not apply to the
 * caller. `head`: the head config's denier (null when it denies no path),
 * undefined when that config failed to load. `at(ref)` answers the denier of
 * a read at that ref (the head config's and the ref's; null when neither
 * denies a path), or `undefined` when the head's or the ref's config failed
 * to load or `ref` is past `max`: the caller cannot decide that ref's paths
 * and hides them.
 */
export async function resourceDeniersAtVersions(
  ctx: ScopedRequest,
  head: string,
  refs: string[],
  max: number,
): Promise<{ head: ResourceDenier | null | undefined; at: (ref: string) => ResourceDenier | null | undefined } | null> {
  const rules = await scopeRules(ctx);
  if (!rules) return null;
  const versions = [...new Set(refs.filter((ref) => !!ref && ref !== ctx.row.defaultBranch))].slice(0, Math.max(0, max));
  let gitProject: ReturnType<typeof withProjectGitAuth> | undefined;
  const git = () => (gitProject ??= withProjectGitAuth(ctx.row));
  const loaded = new Map<string, ResourceDenier | null | undefined>();
  const toLoad = [...new Set([head, ...versions])];
  for (let i = 0; i < toLoad.length; i += VERSION_CONFIG_READS_AT_ONCE) {
    await Promise.all(toLoad.slice(i, i + VERSION_CONFIG_READS_AT_ONCE).map(async (ref) => {
      try {
        loaded.set(ref, deniedBy(await declaredResourcesAt(ctx.row, ref, git), rules));
      } catch (err) {
        logger.warn('[resource-denier] config load at a version failed; its paths stay hidden', { projectId: ctx.projectId, error: errorMessage(err) });
        loaded.set(ref, undefined);
      }
    }));
  }
  const headDenier = loaded.get(head);
  return {
    head: headDenier,
    at: (ref) => {
      if (headDenier === undefined) return undefined;
      if (ref === ctx.row.defaultBranch) return headDenier;
      const atRef = loaded.get(ref);
      if (atRef === undefined) return undefined;
      const deniers = [headDenier, atRef].filter((d): d is ResourceDenier => d !== null);
      if (deniers.length <= 1) return deniers[0] ?? null;
      return {
        isDenied: (path) => deniers.some((d) => d.isDenied(path)),
        containsDenied: (subtree) => deniers.some((d) => d.containsDenied(subtree)),
        denied: deniers.flatMap((d) => d.denied),
      };
    },
  };
}

/** A committed resource mutation must not leave the IAM picker on its old catalog. */
export function invalidateProjectResourceConfig(projectId: string): void {
  configWithFilesMemo.invalidate(projectId);
}
