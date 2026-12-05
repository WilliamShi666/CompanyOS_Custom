import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { CompiledAgentSet } from '@kortix/api-contract/runtime-relay'
import { discoverExternalSkills, stripSkillFrontmatter } from './external-skills'

export interface ExternalCommandDescriptor {
  name: string
  description: string
  source: 'command' | 'skill' | 'workflow'
  agents?: string[]
}

/**
 * Expand a compiled command template with arguments matching `pi/runtime.ts`:
 * - `$1`, `$2`, … take quoted/space-delimited words in order; the highest
 *   numbered placeholder takes all remaining words; missing ones expand to `''`.
 * - `$ARGUMENTS` and `$@` take the raw `rawArgs` string.
 * - If the template has no placeholders and `rawArgs` is non-empty, appends `rawArgs`.
 */
export function expandExternalCommandTemplate(template: string, rawArgs: string): string {
  const words = (rawArgs.match(/(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi) ?? []).map((word) =>
    word.replace(/^["']|["']$/g, ''),
  )
  const placeholders = template.match(/\$(\d+)/g) ?? []
  const last = Math.max(0, ...placeholders.map((item) => Number(item.slice(1))))
  let text = template
    .replaceAll(/\$(\d+)/g, (_, n: string) => {
      const index = Number(n) - 1
      if (index >= words.length) return ''
      return Number(n) === last ? words.slice(index).join(' ') : words[index]!
    })
    .replaceAll('$ARGUMENTS', rawArgs)
    .replaceAll('$@', rawArgs)
  if (placeholders.length === 0 && !template.includes('$ARGUMENTS') && !template.includes('$@') && rawArgs.trim()) {
    text += `\n\n${rawArgs}`
  }
  return text.trim()
}

/**
 * List available slash commands for an external harness, deduplicated by name in
 * priority order: compiled `commands` → granted skills → `workflowCommands`.
 */
export async function listExternalCommands(options: {
  compiled: Partial<CompiledAgentSet> | null | undefined
  agentName: string
  workspace: string
  env?: NodeJS.ProcessEnv
  workflowCommands?: readonly ExternalCommandDescriptor[]
}): Promise<ExternalCommandDescriptor[]> {
  const seen = new Set<string>()
  const out: ExternalCommandDescriptor[] = []

  for (const [name, command] of Object.entries(options.compiled?.commands ?? {})) {
    if (!command || seen.has(name)) continue
    seen.add(name)
    out.push({
      name,
      description: command.description ?? '',
      source: 'command',
      ...(Array.isArray(command.agents) ? { agents: [...command.agents] } : {}),
    })
  }

  const skills = await discoverExternalSkills({
    compiled: options.compiled,
    agentName: options.agentName,
    workspace: options.workspace,
    env: options.env,
  })
  for (const skill of skills) {
    if (seen.has(skill.name)) continue
    seen.add(skill.name)
    out.push({
      name: skill.name,
      description: skill.description,
      source: 'skill',
    })
  }

  for (const workflow of options.workflowCommands ?? []) {
    if (!workflow.name || seen.has(workflow.name)) continue
    seen.add(workflow.name)
    out.push({
      name: workflow.name,
      description: workflow.description ?? '',
      source: 'workflow',
    })
  }

  return out
}

/**
 * Resolve a slash command invocation into its expanded prompt text:
 * 1. Compiled command template (`expandExternalCommandTemplate`)
 * 2. Granted skill `<skill name="..." location="...">...</skill>` body + arguments
 * 3. Workflow trigger prompt for a workflow command
 * Returns `null` when unknown so the caller can fall back to `/${name} ${argumentsText}`.
 */
export async function resolveExternalCommandPrompt(options: {
  name: string
  argumentsText: string
  compiled: Partial<CompiledAgentSet> | null | undefined
  agentName: string
  workspace: string
  env?: NodeJS.ProcessEnv
  workflowCommands?: readonly ExternalCommandDescriptor[]
}): Promise<string | null> {
  const name = options.name.trim()
  if (!name) return null
  const args = options.argumentsText.trim()

  const compiledCmd = options.compiled?.commands?.[name]
  if (compiledCmd) {
    return expandExternalCommandTemplate(compiledCmd.template, args)
  }

  const skills = await discoverExternalSkills({
    compiled: options.compiled,
    agentName: options.agentName,
    workspace: options.workspace,
    env: options.env,
  })
  const skill = skills.find((s) => s.name === name)
  if (skill) {
    const body = stripSkillFrontmatter(readFileSync(skill.skillMdPath, 'utf8'))
    const baseDir = dirname(skill.skillMdPath)
    const block = `<skill name="${skill.name}" location="${skill.skillMdPath}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>`
    return args ? `${block}\n\n${args}` : block
  }

  const workflow = (options.workflowCommands ?? []).find((w) => w.name === name)
  if (workflow) {
    const argsText = args ? `the JSON value the workflow reads, built from: ${JSON.stringify(args)}` : 'none'
    return [
      `/${workflow.name}${args ? ` ${args}` : ''}`,
      '',
      `Run the workflow "${workflow.name}" now: call the \`kortix_workflow\` tool with script "", name "${workflow.name}", args ${argsText}. Say in one line what will run first. Do not do the work yourself.`,
    ].join('\n')
  }

  return null
}
