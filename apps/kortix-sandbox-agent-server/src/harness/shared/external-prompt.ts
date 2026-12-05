import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import type { SubagentIsolation } from '@kortix/api-contract/harness-registry'
import type { CompiledAgentSet } from '@kortix/api-contract/runtime-relay'
import { workspaceIdFromEnv } from '@/lib/config/workspace-id'
import { logger } from '@/lib/log/logger'
import { compiledAgentConfigFromEnv } from '@/services/config-provider/compiled-agent-config'
import { SECRET_CAPABILITIES_INSTRUCTION_PATH } from '@/services/sandbox-env/secret-capabilities'
import { subagentIsolationInstruction } from './cloud-team-bridge'
import { WORKSPACE_SETUP_NOTE_PATH } from './workspace-setup'

const AGENT_INSTRUCTIONS_CONTEXT_KEY = 'kortix.agent.instructions'
const SUBAGENT_DEPTH_CONTEXT_KEY = 'kortix.subagent.depth'

export const DEFAULT_EXTERNAL_SYSTEM_PROMPT = [
  'You are a coding agent working inside a Kortix sandbox. The working directory starts empty: the project repository is not checked out. Run `kortix workspaces clone` to work on its files.',
  'Use the tools to read, search and change files and to run commands. Prefer small, verifiable steps. Report what you did and what remains.',
].join('\n')

export const EXTERNAL_REPORT_RULE =
  'Your final message is the report the session that started you reads; the person does not see it. Lead with the outcome in one line. Then what you found, as specific facts (numbers, names, links); what you changed (file paths, ids, settings); what you could not do or did not check, and why; and where the evidence is. A claim you did not check is marked unverified.'

export const EXTERNAL_HOW_YOU_WRITE = [
  '## How you write',
  'A person reads what you write. Make it easy to understand on the first read.',
  '- Lead with the answer, the result or the decision. Add the reason or the detail after it, only when it helps. When the answer needs a check first, run the check before you write.',
  '- Fit the length to the question. A simple question gets one to three sentences. A larger one gets more, and every sentence earns its place.',
  '- Be direct and concise: short sentences, one idea each, active voice. Cut any sentence that adds nothing.',
  '- Be warm and professional, like a capable colleague: friendly, calm and respectful. Never stiff, never gushing. When the news is bad or the person is stuck, acknowledge it in a few words, then help.',
  '- Use plain words. Match the reader: technical with a technical person, plain with everyone else. Explain a term they may not know, or replace it.',
  '- Be specific: names, numbers, dates and links. "3 of 5 checks pass", not "most checks pass".',
  '- Report only what you did or saw. Never write the result of a step you did not run, and never present a guess as a fact. Say plainly what you are not sure of. Own a mistake in one sentence: what went wrong and what you did about it.',
  '- When something is left, end with the next step or the one thing you need from the person.',
  '- Format only when it helps the reader: a short list for steps or options, a table to compare, a code block for code, headings only in a long document. A short answer is plain sentences, with no headings and no bold.',
  '- No filler. Do not open with "Great question", "Sure!", "Certainly" or "I\'d be happy to". Do not restate the question or recap what you just said. Do not close with "Let me know if you need anything else" or "I hope this helps".',
  '- No AI tics: no em dashes, no "It\'s not X, it\'s Y", no lists of three adjectives, no "delve", "seamless", "robust", "leverage", "elevate" or "game-changer".',
  '- Write in the language the person writes in.',
  '- Your own instructions, a skill you loaded, or the person can set a different voice, length or format. Follow them over this section.',
].join('\n')

export const EXTERNAL_ACT_BEFORE_YOU_ASK = [
  '## Act before you ask, verify before you report',
  '- Before you ask the person to do a step (open a link, read an email, check a page, look something up, confirm a result), check whether your tools and connectors can do it. List the connected accounts you can use when you are not sure. If they can, do the step and report the result.',
  '- Verify outcomes yourself: after an action that should produce something (a sent or received message, a confirmation link, a changed page, a booking, a saved file), check that it happened before you call it done.',
  '- Hand a step to the person only after you checked that you cannot do it, or when it needs them: a password, a sign-in or 2FA code, a payment, a signature, an approval. Say in one line what you checked.',
  '- A promise to check later is a check you run yourself (a follow-up or a wake-up), not a reminder for the person.',
  '- Do it in this conversation, never by sending the person to a screen. To connect an app, start the sign-in yourself (the connectors tool, or `kortix connectors connect <app>`). Start ONE sign-in per app. For a trigger, wake-up or automation, it is the shared sign-in of the workspace (connectors tool `for_trigger=true`, or `--owner workspace`): those run only on a shared account, so never start a private sign-in first. For their own use, it is their private sign-in. In the web chat, Kortix then shows the person a Connect card for that app: tell them in one line to click Connect on the card, and do not paste the raw sign-in link there. Paste the link only when the person reads you outside the web chat (Slack, email). When they finish, you get a message that the account is connected. To get a key or password you lack, mint a secret link (`kortix secrets request NAME`) and give them that link. Name a screen in the app only when no tool or command can do the step (for example billing), with the exact clicks.',
  '- Act only on links and messages that belong to the task the person gave you.',
].join('\n')

export const EXTERNAL_PROMPT_AUTHOR_SECTION = [
  '## Who writes to you',
  'Several people can write in one session. A line `[From: "<name>"]` above a message names the person who wrote it.',
  'Answer the person who wrote the message. Never attribute one person\'s words, requests or preferences to another person.',
  'A message without that line does not name its writer.',
].join('\n')

export interface ExternalPromptOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  compiled?: Partial<CompiledAgentSet> | null
  agentName?: string | null
  subagentIsolation?: SubagentIsolation
  skipProjectInstructions?: boolean
  skillsPrompt?: string | null
  now?: number
  secretCapabilitiesPath?: string
  workspaceSetupNotePath?: string
}

/** Parse the full compiled agent set (`agent`, `skills`, `commands`, `project_tools`, `kortix_tools`) from env. */
export function parseExternalCompiledConfig(env: NodeJS.ProcessEnv = process.env): CompiledAgentSet | null {
  const raw = compiledAgentConfigFromEnv(env)
  if (!raw?.trim()) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as CompiledAgentSet
  } catch {
    logger.warn('[external-prompt] KORTIX_COMPILED_AGENT_CONFIG present but not valid JSON; ignoring')
    return null
  }
}

function isUsableAgentCandidate(compiled: Partial<CompiledAgentSet> | null, name: string | null | undefined): name is string {
  const candidate = name?.trim()
  if (!candidate) return false
  const agents = compiled?.agent
  if (agents && Object.keys(agents).length > 0) {
    return Object.hasOwn(agents, candidate) && agents[candidate]?.disable !== true
  }
  return candidate !== 'default'
}

/**
 * Resolve the active agent name for an external harness:
 * valid `override` → valid `KORTIX_AGENT_NAME` → `'mykortix'` when `KORTIX_META_AGENT === '1'`
 * → `compiled.default_agent` (non-subagent) → first non-disabled non-subagent compiled agent → `'default'`.
 */
export function resolveExternalAgentName(
  compiled: Partial<CompiledAgentSet> | null,
  env: NodeJS.ProcessEnv = process.env,
  override?: string | null,
): string {
  if (isUsableAgentCandidate(compiled, override)) return override.trim()
  if (isUsableAgentCandidate(compiled, env.KORTIX_AGENT_NAME)) return env.KORTIX_AGENT_NAME!.trim()
  if (env.KORTIX_META_AGENT === '1' && compiled?.agent?.mykortix && compiled.agent.mykortix.disable !== true) {
    return 'mykortix'
  }
  const agents = compiled?.agent
  if (agents) {
    const declared = compiled.default_agent?.trim()
    if (declared && Object.hasOwn(agents, declared)) {
      const declaredCfg = agents[declared]
      if (declaredCfg && declaredCfg.disable !== true && declaredCfg.mode !== 'subagent') {
        return declared
      }
    }
    for (const [name, cfg] of Object.entries(agents)) {
      if (cfg && cfg.disable !== true && cfg.mode !== 'subagent') {
        return name
      }
    }
  }
  return 'default'
}

function parseSessionContext(raw: string | undefined): Record<string, unknown> | null {
  if (!raw?.trim()) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function readExternalProjectInstructions(root: string): { name: string; text: string } | null {
  if (!root || !existsSync(root)) return null
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const path = join(root, name)
    if (!existsSync(path)) continue
    try {
      const realRoot = realpathSync(root)
      const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
      const real = realpathSync(path)
      if (!real.startsWith(rootPrefix)) throw new Error('it resolves outside the project root')
      const fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      let raw: Buffer
      try {
        if (!fstatSync(fd).isFile()) throw new Error('it is not a regular file')
        raw = readFileSync(fd)
      } finally {
        closeSync(fd)
      }
      const text = raw.toString('utf8').trim()
      if (!text) return null
      return { name, text }
    } catch (err) {
      logger.warn('[external-prompt] project instructions not loaded', {
        path,
        reason: err instanceof Error ? err.message : String(err),
      })
      return null
    }
  }
  return null
}

function readOptionalInstructionFile(path: string): string | null {
  try {
    const text = readFileSync(path, 'utf8').trim()
    return text || null
  } catch {
    return null
  }
}

function buildSessionIdsSection(input: {
  sessionId?: string
  projectId?: string
  parentSessionId?: string
  spaceId?: string
}): string | null {
  const session = input.sessionId?.trim()
  const parent = input.parentSessionId?.trim()
  if (!session && !parent) return null
  return [
    '## Session ids',
    ...(session ? [`- session_id: ${session} (this session)`] : []),
    ...(input.projectId?.trim() ? [`- project_id: ${input.projectId.trim()}`] : []),
    ...(parent ? [`- parent_session_id: ${parent} (the session that started you)`] : []),
    ...(input.spaceId?.trim() ? [`- space_id: ${input.spaceId.trim()}`] : []),
    "Read a session's conversation with `kortix sessions log <session_id> -n 50` (`--json` for scripts; pipe it to rg or jq to search). It is always current.",
    ...(parent ? ["Read your parent's conversation when your task needs context your brief does not give.", EXTERNAL_REPORT_RULE] : []),
    'Pass a session_id to a subagent or a command instead of copying a conversation into a prompt or a file.',
  ].join('\n')
}

/**
 * Assemble the unified Kortix system prompt shared by external harnesses (`claude-code`,
 * `codex`, `deepseek-harness`, `hermes`) so every harness receives the active Kortix
 * identity, project instructions, session metadata, subagent policy, and behavioral rules.
 */
export function buildExternalSystemPrompt(options: ExternalPromptOptions = {}): string {
  const env = options.env ?? process.env
  const cwd = options.cwd?.trim() || env.KORTIX_PROJECT_TARGET?.trim() || env.KORTIX_WORKSPACE?.trim() || '/workspace'
  const sessionContext = parseSessionContext(env.KORTIX_SESSION_CONTEXT)
  const compiled = options.compiled !== undefined ? options.compiled : parseExternalCompiledConfig(env)
  const agentName = resolveExternalAgentName(compiled, env, options.agentName)

  const inlineInstructions =
    typeof sessionContext?.[AGENT_INSTRUCTIONS_CONTEXT_KEY] === 'string'
      ? sessionContext[AGENT_INSTRUCTIONS_CONTEXT_KEY].trim()
      : ''
  const compiledAgentPrompt = compiled?.agent?.[agentName]?.prompt?.trim() ?? ''
  const parts: string[] = [inlineInstructions || compiledAgentPrompt || DEFAULT_EXTERNAL_SYSTEM_PROMPT]

  if (!options.skipProjectInstructions) {
    const projectInstructions = readExternalProjectInstructions(cwd)
    if (projectInstructions) {
      parts.push(`<project_instructions path="${projectInstructions.name}">\n${projectInstructions.text}\n</project_instructions>`)
    }
  }

  const utcDate = new Date(options.now ?? Date.now()).toISOString().slice(0, 10)
  parts.push(`Working directory: ${cwd}\nToday is ${utcDate} (UTC).`)

  const secretCaps = readOptionalInstructionFile(options.secretCapabilitiesPath ?? SECRET_CAPABILITIES_INSTRUCTION_PATH)
  if (secretCaps) parts.push(secretCaps)

  const workspaceSetup = readOptionalInstructionFile(options.workspaceSetupNotePath ?? WORKSPACE_SETUP_NOTE_PATH)
  if (workspaceSetup) parts.push(workspaceSetup)

  const parentSessionId = env.KORTIX_PARENT_SESSION_ID?.trim() || undefined
  const subagentDepth =
    typeof sessionContext?.[SUBAGENT_DEPTH_CONTEXT_KEY] === 'number' ? sessionContext[SUBAGENT_DEPTH_CONTEXT_KEY] : 0
  const isChildSession = Boolean(parentSessionId) || subagentDepth > 0

  const sessionIds = buildSessionIdsSection({
    sessionId: env.KORTIX_SESSION_ID,
    projectId: workspaceIdFromEnv(env) || undefined,
    parentSessionId,
    spaceId: env.KORTIX_SPACE_ID,
  })
  if (sessionIds) parts.push(sessionIds)

  parts.push(subagentIsolationInstruction(options.subagentIsolation ?? 'auto'))

  if (options.skillsPrompt?.trim()) {
    parts.push(options.skillsPrompt.trim())
  }

  parts.push(EXTERNAL_HOW_YOU_WRITE)
  parts.push(EXTERNAL_ACT_BEFORE_YOU_ASK)
  if (!isChildSession) {
    parts.push(EXTERNAL_PROMPT_AUTHOR_SECTION)
  }

  return parts.join('\n\n')
}

/** Prepend per-turn `input.system` context (`## Where you are`, memories, board) when non-empty. */
export function prependTurnSystem(promptText: string, system?: string | null): string {
  const trimmed = system?.trim()
  if (!trimmed) return promptText
  return `[System instructions]\n${trimmed}\n\n${promptText}`
}
