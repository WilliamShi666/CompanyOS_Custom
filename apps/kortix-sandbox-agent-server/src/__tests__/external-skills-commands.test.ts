import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options as ClaudeSdkOptions, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { COMPILED_AGENT_CONFIG_ENV } from '@kortix/api-contract/compiled-agent-config-env'
import type { CompiledAgentSet } from '@kortix/api-contract/runtime-relay'
import { ClaudeCodeRuntime } from '@/harness/claude-code/runtime'
import { claudeCodeDefinition } from '@/harness/claude-code/service'
import type { JsonRpcNotification } from '@/harness/codex/mapper'
import { CodexRuntime, type CodexJsonRpcTransport } from '@/harness/codex/runtime'
import { codexDefinition } from '@/harness/codex/service'
import type { DshTransport } from '@/harness/deepseek-harness/runtime'
import { DeepSeekHarnessRuntime } from '@/harness/deepseek-harness/runtime'
import { deepseekHarnessDefinition } from '@/harness/deepseek-harness/service'
import type { HermesAcpTransport } from '@/harness/hermes/runtime'
import { HermesRuntime } from '@/harness/hermes/runtime'
import { hermesDefinition } from '@/harness/hermes/service'
import {
  expandExternalCommandTemplate,
  listExternalCommands,
  resolveExternalCommandPrompt,
} from '@/harness/shared/external-commands'
import {
  discoverExternalSkills,
  formatExternalSkillsForPrompt,
  isExternalSkillGranted,
  projectExternalSkills,
  resolveExternalSkillDirectories,
} from '@/harness/shared/external-skills'
import { resetTurnBeginRelaysForTests } from '@/harness/shared/turn-relay'
import { loadHostConfig } from '@/lib/config/config'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeSkill(dir: string, name: string, description: string, body = `# ${name}\n\nFollow ${name}.`, extraFrontmatter = ''): string {
  mkdirSync(dir, { recursive: true })
  const mdPath = join(dir, 'SKILL.md')
  const frontmatter = [
    '---',
    `name: ${name}`,
    `description: ${JSON.stringify(description)}`,
    ...(extraFrontmatter ? [extraFrontmatter] : []),
    '---',
    '',
    body,
    '',
  ].join('\n')
  writeFileSync(mdPath, frontmatter, 'utf8')
  return dir
}

const savedManagedDir = process.env.KORTIX_MANAGED_SKILLS_DIR
const savedCompiledConfig = process.env[COMPILED_AGENT_CONFIG_ENV]

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
  if (savedManagedDir === undefined) delete process.env.KORTIX_MANAGED_SKILLS_DIR
  else process.env.KORTIX_MANAGED_SKILLS_DIR = savedManagedDir
  if (savedCompiledConfig === undefined) delete process.env[COMPILED_AGENT_CONFIG_ENV]
  else process.env[COMPILED_AGENT_CONFIG_ENV] = savedCompiledConfig
  resetTurnBeginRelaysForTests()
  resetKortixEventBusForTests()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('external-skills', () => {
  test('withheldManagedSkills filters feature-flagged managed skills and isExternalSkillGranted enforces permission rules', async () => {
    const managedDir = makeTempDir('ext-managed-')
    const workspace = makeTempDir('ext-ws-')
    process.env.KORTIX_MANAGED_SKILLS_DIR = managedDir

    writeSkill(join(managedDir, 'kortix-cli'), 'kortix-cli', 'Core CLI skill')
    writeSkill(
      join(managedDir, 'kortix-channel-memory'),
      'kortix-channel-memory',
      'Channel memory skill',
      '# Memory',
      'metadata:\n  kortix-feature-flag: chat',
    )
    const secretDir = writeSkill(join(workspace, '.kortix/skills/secret-skill'), 'secret-skill', 'Restricted skill')
    const publicDir = writeSkill(join(workspace, '.kortix/skills/public-skill'), 'public-skill', 'Public skill')
    // Duplicate managed skill in project must lose to managed copy.
    writeSkill(join(workspace, '.kortix/skills/kortix-cli'), 'kortix-cli', 'Stale project copy')

    const compiled: CompiledAgentSet = {
      agent: {
        coder: {
          mode: 'primary',
          permission: {
            skill: {
              'secret-skill': 'deny',
              'kortix-*': 'allow',
              '*': 'allow',
            },
          },
        },
        restricted: {
          mode: 'primary',
          permission: {
            skill: {
              'kortix-*': 'allow',
              '*': 'deny',
            },
          },
        },
        asker: {
          mode: 'primary',
          permission: {
            skill: 'ask',
          },
        },
        blocked: {
          mode: 'primary',
          permission: 'deny',
        },
      },
      skills: {
        'secret-skill': '.kortix/skills/secret-skill',
        'public-skill': '.kortix/skills/public-skill',
        'kortix-cli': '.kortix/skills/kortix-cli',
      },
    }

    expect(isExternalSkillGranted(compiled, 'coder', 'secret-skill')).toBe(false)
    expect(isExternalSkillGranted(compiled, 'coder', 'public-skill')).toBe(true)
    expect(isExternalSkillGranted(compiled, 'restricted', 'kortix-cli')).toBe(true)
    expect(isExternalSkillGranted(compiled, 'restricted', 'public-skill')).toBe(false)
    expect(isExternalSkillGranted(compiled, 'asker', 'public-skill')).toBe(true)
    expect(isExternalSkillGranted(compiled, 'blocked', 'kortix-cli')).toBe(false)

    // Flag off: kortix-channel-memory withheld; secret-skill denied.
    const coderSkills = await discoverExternalSkills({
      compiled,
      agentName: 'coder',
      workspace,
      env: { KORTIX_MANAGED_SKILLS_DIR: managedDir },
    })
    expect(coderSkills.map((s) => s.name)).toEqual(['kortix-cli', 'public-skill'])
    expect(coderSkills.find((s) => s.name === 'kortix-cli')?.description).toBe('Core CLI skill')
    expect(coderSkills.find((s) => s.name === 'public-skill')?.sourceDir).toBe(realpathSync(publicDir))
    expect(coderSkills.some((s) => s.sourceDir === secretDir)).toBe(false)

    // Flag on: kortix-channel-memory included.
    const coderSkillsChat = await discoverExternalSkills({
      compiled,
      agentName: 'coder',
      workspace,
      env: { KORTIX_MANAGED_SKILLS_DIR: managedDir, KORTIX_FEATURE_FLAGS: 'chat' },
    })
    expect(coderSkillsChat.map((s) => s.name)).toEqual(['kortix-channel-memory', 'kortix-cli', 'public-skill'])

    // Restricted agent only sees kortix-* managed skills.
    const restrictedSkills = await discoverExternalSkills({
      compiled,
      agentName: 'restricted',
      workspace,
      env: { KORTIX_MANAGED_SKILLS_DIR: managedDir },
    })
    expect(restrictedSkills.map((s) => s.name)).toEqual(['kortix-cli'])
  })

  test('projectExternalSkills creates symlinks and prunes stale entries on reload', async () => {
    const srcRoot = makeTempDir('proj-src-')
    const targetDir = makeTempDir('proj-dst-')
    const alphaDir = writeSkill(join(srcRoot, 'alpha'), 'alpha', 'Alpha skill')
    const betaDir = writeSkill(join(srcRoot, 'beta'), 'beta', 'Beta skill')

    // Pre-existing stale entry that must be pruned.
    mkdirSync(join(targetDir, 'stale-skill'), { recursive: true })
    writeFileSync(join(targetDir, 'stale-skill', 'SKILL.md'), 'stale', 'utf8')

    const first = await projectExternalSkills({
      skills: [
        { name: 'alpha', description: 'Alpha skill', sourceDir: alphaDir, projectedDir: alphaDir, skillMdPath: join(alphaDir, 'SKILL.md') },
        { name: 'beta', description: 'Beta skill', sourceDir: betaDir, projectedDir: betaDir, skillMdPath: join(betaDir, 'SKILL.md') },
      ],
      targetDir,
    })
    expect(first.map((s) => s.projectedDir)).toEqual([join(targetDir, 'alpha'), join(targetDir, 'beta')])
    expect(lstatSync(join(targetDir, 'alpha')).isSymbolicLink()).toBe(true)
    expect(lstatSync(join(targetDir, 'beta')).isSymbolicLink()).toBe(true)
    expect(existsSync(join(targetDir, 'stale-skill'))).toBe(false)

    // Reload with only beta: alpha is pruned.
    const second = await projectExternalSkills({
      skills: [
        { name: 'beta', description: 'Beta skill', sourceDir: betaDir, projectedDir: betaDir, skillMdPath: join(betaDir, 'SKILL.md') },
      ],
      targetDir,
    })
    expect(second).toHaveLength(1)
    expect(existsSync(join(targetDir, 'alpha'))).toBe(false)
    expect(existsSync(join(targetDir, 'beta', 'SKILL.md'))).toBe(true)

    const prompt = formatExternalSkillsForPrompt(second)
    expect(prompt).toContain('<available_skills>')
    expect(prompt).toContain('`beta`: Beta skill')
    expect(prompt).toContain(join(targetDir, 'beta', 'SKILL.md'))
    expect(formatExternalSkillsForPrompt([])).toBe('')
  })

  test('all 4 HarnessDefinition.resolveSkillDirectories return managed + compiled skill dirs', async () => {
    const managedDir = makeTempDir('def-managed-')
    const workspace = makeTempDir('def-ws-')
    process.env.KORTIX_MANAGED_SKILLS_DIR = managedDir

    const compiled: CompiledAgentSet = {
      agent: { default: { mode: 'primary' } },
      skills: {
        deploy: '.kortix/skills/deploy',
        dup: '.kortix/skills/deploy',
      },
    }
    process.env[COMPILED_AGENT_CONFIG_ENV] = JSON.stringify(compiled)

    const expected = resolveExternalSkillDirectories(compiled, workspace)
    expect(expected).toEqual([realpathSync(managedDir), join(realpathSync(workspace), '.kortix/skills/deploy')])

    const cfg = loadHostConfig({ KORTIX_WORKSPACE: workspace, KORTIX_PROJECT_TARGET: workspace })
    for (const def of [claudeCodeDefinition, codexDefinition, deepseekHarnessDefinition, hermesDefinition]) {
      const dirs = await def.resolveSkillDirectories(cfg)
      expect(dirs).toEqual(expected)
      expect(dirs.length).toBe(2)
    }
  })

  test('external runtimes project granted skills into stateDir (never dirtying workspace) and reload on agent switch', async () => {
    const managedDir = makeTempDir('rt-managed-')
    const workspace = makeTempDir('rt-ws-')
    const stateRoot = makeTempDir('rt-state-')
    writeSkill(join(managedDir, 'kortix-cli'), 'kortix-cli', 'Kortix CLI')
    writeSkill(join(workspace, '.kortix/skills/coder-only'), 'coder-only', 'Coder only skill')

    const compiled: CompiledAgentSet = {
      default_agent: 'coder',
      agent: {
        coder: { mode: 'primary', prompt: 'Coder', permission: { skill: 'allow' } },
        reviewer: { mode: 'primary', prompt: 'Reviewer', permission: { skill: { 'kortix-*': 'allow', '*': 'deny' } } },
      },
      skills: { 'coder-only': '.kortix/skills/coder-only' },
    }
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_MANAGED_SKILLS_DIR: managedDir,
      [COMPILED_AGENT_CONFIG_ENV]: JSON.stringify(compiled),
    }

    // 1. Claude Code
    const ccPrompts: Array<{ append?: string; additionalDirs?: string[] }> = []
    const cc = new ClaudeCodeRuntime({
      cfg: loadHostConfig({ ...baseEnv, KORTIX_HARNESS: 'claude-code' }),
      sessionId: 'sess-cc-skills',
      env: { ...baseEnv, KORTIX_HARNESS: 'claude-code' },
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        queryFn: ({ options }: { prompt: string; options?: ClaudeSdkOptions }) => {
          ccPrompts.push({
            append: (options?.systemPrompt as { append?: string })?.append,
            additionalDirs: options?.additionalDirectories,
          })
          async function* stream(): AsyncGenerator<SDKMessage> {
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'ok',
              uuid: '00000000-0000-0000-0000-000000000001',
              session_id: 'cc-1',
            } as unknown as SDKMessage
          }
          return stream()
        },
      },
    })
    cleanups.push(() => cc.stop())
    await cc.start()
    expect(existsSync(join(workspace, '.claude'))).toBe(false)
    expect(existsSync(join(cc.projectedSkillsDir(), 'coder-only', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(cc.projectedSkillsDir(), 'kortix-cli', 'SKILL.md'))).toBe(true)

    await cc.admit({ messageId: 'm-cc-1', parts: [{ type: 'text', text: 'hi' }], agent: 'reviewer' })
    await Bun.sleep(20)
    expect(existsSync(join(cc.projectedSkillsDir(), 'coder-only'))).toBe(false)
    expect(existsSync(join(cc.projectedSkillsDir(), 'kortix-cli', 'SKILL.md'))).toBe(true)
    expect(ccPrompts[0]?.append).toContain('<available_skills>')
    expect(ccPrompts[0]?.append).toContain('kortix-cli')
    expect(ccPrompts[0]?.append).not.toContain('coder-only')
    expect(ccPrompts[0]?.additionalDirs).toEqual([cc.projectedSkillsDir()])

    // 2. Codex
    let codexNotif: ((n: JsonRpcNotification) => void) | null = null
    let codexDeveloperInstructions = ''
    const cx = new CodexRuntime({
      cfg: loadHostConfig({ ...baseEnv, KORTIX_HARNESS: 'codex', KORTIX_CODEX_PATH: '/usr/bin/env' }),
      sessionId: 'sess-cx-skills',
      env: { ...baseEnv, KORTIX_HARNESS: 'codex', KORTIX_CODEX_PATH: '/usr/bin/env' },
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        createTransport: async () => {
          const t: CodexJsonRpcTransport = {
            pid: 1001,
            async sendRequest(method, params) {
              if (method === 'thread/start') {
                codexDeveloperInstructions = String(params?.developerInstructions ?? '')
                return { thread: { id: 'cx-t-1' } }
              }
              return {}
            },
            async sendNotification() {},
            async sendResponse() {},
            onNotification(h) {
              codexNotif = h
            },
            onServerRequest() {},
            onExit() {},
            async close() {},
          }
          return t
        },
      },
    })
    cleanups.push(() => cx.stop())
    await cx.start()
    expect(existsSync(join(stateRoot, 'codex', 'skills', 'coder-only', 'SKILL.md'))).toBe(true)
    expect(codexDeveloperInstructions).toContain('<available_skills>')
    expect(codexDeveloperInstructions).toContain('coder-only')
    expect(codexNotif).not.toBeNull()

    // 3. DeepSeek Harness
    const dsh = new DeepSeekHarnessRuntime({
      cfg: loadHostConfig({ ...baseEnv, KORTIX_HARNESS: 'deepseek-harness', KORTIX_DSH_PATH: '/usr/bin/env' }),
      sessionId: 'sess-dsh-skills',
      env: { ...baseEnv, KORTIX_HARNESS: 'deepseek-harness', KORTIX_DSH_PATH: '/usr/bin/env' },
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        createTransport: async () => {
          const t: DshTransport = {
            pid: 1002,
            async sendRequest() {
              return { sessionId: 'dsh-s-1' }
            },
            async sendNotification() {},
            async sendResponse() {},
            onEvent() {},
            onServerRequest() {},
            onExit() {},
            async close() {},
          }
          return t
        },
      },
    })
    cleanups.push(() => dsh.stop())
    await dsh.start()
    expect(existsSync(join(stateRoot, 'deepseek-harness', 'skills', 'coder-only', 'SKILL.md'))).toBe(true)
    expect(dsh.profileConfig?.skillsDir).toBe(join(stateRoot, 'deepseek-harness', 'skills'))
    const dshYaml = readFileSync(join(stateRoot, 'deepseek-harness', 'kortix.patch.yml'), 'utf8')
    expect(dshYaml).toContain('<available_skills>')
    expect(dshYaml).toContain('coder-only')

    // 4. Hermes
    let hermesDeveloperInstructions = ''
    const hm = new HermesRuntime({
      cfg: loadHostConfig({ ...baseEnv, KORTIX_HARNESS: 'hermes', KORTIX_HERMES_PATH: '/usr/bin/env' }),
      sessionId: 'sess-hm-skills',
      env: { ...baseEnv, KORTIX_HARNESS: 'hermes', KORTIX_HERMES_PATH: '/usr/bin/env' },
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        createTransport: async () => {
          const t: HermesAcpTransport = {
            pid: 1003,
            async sendRequest(method, params) {
              if (method === 'session/new') {
                hermesDeveloperInstructions = String(params?.developerInstructions ?? '')
                return { sessionId: 'hm-s-1' }
              }
              return {}
            },
            async sendNotification() {},
            async sendResponse() {},
            onNotification() {},
            onServerRequest() {},
            onExit() {},
            async close() {},
          }
          return t
        },
      },
    })
    cleanups.push(() => hm.stop())
    await hm.start()
    expect(existsSync(join(stateRoot, 'hermes', 'skills', 'coder-only', 'SKILL.md'))).toBe(true)
    expect(hermesDeveloperInstructions).toContain('<available_skills>')
    expect(hermesDeveloperInstructions).toContain('coder-only')
  })

  test('deepseek-harness discovers workspace custom skills from materialized config-release root and .agents/skills, normalizes frontmatter, and wires skill-filesystem patch', async () => {
    const managedDir = makeTempDir('dsh-managed-')
    const emptyWorkspace = makeTempDir('dsh-empty-ws-')
    const bootConfigRoot = makeTempDir('dsh-boot-cfg-')
    const releaseId = 'a'.repeat(64)
    const releaseDir = join(bootConfigRoot, releaseId)
    const stateRoot = makeTempDir('dsh-state-')

    // Workspace is empty (standard Platinum/E2B boot without git clone); custom skills live in config release.
    writeSkill(
      join(releaseDir, 'skills', 'brand-voice'),
      'brand-voice',
      'Synthetic workspace brand voice guide',
      '# Brand Voice\nWrite concise active-voice copy.',
    )
    // Also a skill whose SKILL.md lacks frontmatter description (pi accepts it, dsh-skill-filesystem drops without description).
    const bareSkillDir = join(releaseDir, 'skills', 'bare-guide')
    mkdirSync(bareSkillDir, { recursive: true })
    writeFileSync(join(bareSkillDir, 'SKILL.md'), '# Bare Guide\nFollow the bare guide.\n', 'utf8')
    // Also a skill placed directly in workspace/.agents/skills.
    writeSkill(
      join(emptyWorkspace, '.agents', 'skills', 'local-style'),
      'local-style',
      'Workspace .agents/skills entry',
    )
    writeFileSync(
      join(bootConfigRoot, 'current.json'),
      JSON.stringify({
        release_id: releaseId,
        source_commit: 'b'.repeat(40),
        config_dir: null,
        dir: releaseDir,
        proven: true,
      }),
      'utf8',
    )

    const compiled: CompiledAgentSet = {
      default_agent: 'growth',
      agent: {
        growth: { mode: 'primary', prompt: 'Growth', permission: { skill: 'allow' } },
      },
      skills: {
        'brand-voice': 'skills/brand-voice',
        'bare-guide': 'skills/bare-guide',
      },
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: emptyWorkspace,
      KORTIX_PROJECT_TARGET: emptyWorkspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_MANAGED_SKILLS_DIR: managedDir,
      KORTIX_BOOT_CONFIG_ROOT: bootConfigRoot,
      KORTIX_HARNESS: 'deepseek-harness',
      KORTIX_DSH_PATH: '/usr/bin/env',
      [COMPILED_AGENT_CONFIG_ENV]: JSON.stringify(compiled),
    }

    const dsh = new DeepSeekHarnessRuntime({
      cfg: loadHostConfig(env),
      sessionId: 'sess-dsh-release-skills',
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        createTransport: async () => ({
          pid: 1004,
          async sendRequest() {
            return { sessionId: 'dsh-s-rel' }
          },
          async sendNotification() {},
          async sendResponse() {},
          onEvent() {},
          onServerRequest() {},
          onExit() {},
          async close() {},
        }),
      },
    })
    cleanups.push(() => dsh.stop())
    await dsh.start()

    const projectedRoot = join(stateRoot, 'deepseek-harness', 'skills')
    expect(existsSync(join(projectedRoot, 'brand-voice', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(projectedRoot, 'bare-guide', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(projectedRoot, 'local-style', 'SKILL.md'))).toBe(true)

    // Bare skill must have synthesized valid YAML frontmatter (name + description) so dsh-skill-filesystem loads it.
    const normalizedBare = readFileSync(join(projectedRoot, 'bare-guide', 'SKILL.md'), 'utf8')
    expect(normalizedBare).toMatch(/^---\n[\s\S]*name:\s*bare-guide[\s\S]*description:\s*.+[\s\S]*\n---/)
    expect(normalizedBare).toContain('Follow the bare guide.')

    // kortix.patch.yml must register skill-filesystem pointing directly at the projected directory.
    const dshYaml = readFileSync(join(stateRoot, 'deepseek-harness', 'kortix.patch.yml'), 'utf8')
    const patches = Bun.YAML.parse(dshYaml) as Array<{ id: string; config?: Record<string, unknown> }>
    const skillFsPatch = patches.find((p) => p.id === 'skill-filesystem')
    expect(skillFsPatch?.config).toEqual({
      includeDefaultRoots: false,
      customSkillDirs: [projectedRoot],
    })
  })
})

describe('external-commands', () => {
  test('expandExternalCommandTemplate expands $ARGUMENTS, $@, $1..$N, and appends bare args', () => {
    expect(expandExternalCommandTemplate('Review $1 in $2', 'src/app.ts "strict mode" extra')).toBe(
      'Review src/app.ts in strict mode extra',
    )
    expect(expandExternalCommandTemplate('Run with: $ARGUMENTS', 'foo bar')).toBe('Run with: foo bar')
    expect(expandExternalCommandTemplate('All: $@', 'one two')).toBe('All: one two')
    expect(expandExternalCommandTemplate('Summarize changes', 'last 3 commits')).toBe(
      'Summarize changes\n\nlast 3 commits',
    )
    expect(expandExternalCommandTemplate('Only $1 and $2', 'single')).toBe('Only single and')
  })

  test('listExternalCommands dedupes in priority order: compiled commands -> granted skills -> workflows', async () => {
    const managedDir = makeTempDir('cmd-managed-')
    const workspace = makeTempDir('cmd-ws-')
    writeSkill(join(managedDir, 'deploy'), 'deploy', 'Skill shadowed by command')
    writeSkill(join(managedDir, 'kortix-cli'), 'kortix-cli', 'Kortix CLI skill')
    writeSkill(join(workspace, '.kortix/skills/hidden-skill'), 'hidden-skill', 'Hidden skill')

    const compiled: CompiledAgentSet = {
      agent: {
        coder: {
          mode: 'primary',
          permission: { skill: { 'hidden-skill': 'deny', '*': 'allow' } },
        },
      },
      skills: {
        'hidden-skill': '.kortix/skills/hidden-skill',
      },
      commands: {
        deploy: { description: 'Compiled deploy command', template: 'Deploy $1', agents: ['coder'] },
      },
    }

    const list = await listExternalCommands({
      compiled,
      agentName: 'coder',
      workspace,
      env: { KORTIX_MANAGED_SKILLS_DIR: managedDir },
      workflowCommands: [
        { name: 'kortix-cli', description: 'Workflow shadowed by skill', source: 'workflow' },
        { name: 'deep-research', description: 'Deep research workflow', source: 'workflow' },
      ],
    })

    expect(list).toEqual([
      { name: 'deploy', description: 'Compiled deploy command', source: 'command', agents: ['coder'] },
      { name: 'kortix-cli', description: 'Kortix CLI skill', source: 'skill' },
      { name: 'deep-research', description: 'Deep research workflow', source: 'workflow' },
    ])
  })

  test('resolveExternalCommandPrompt expands command templates, wraps skill bodies, builds workflow triggers, and returns null for unknown', async () => {
    const managedDir = makeTempDir('prompt-managed-')
    const workspace = makeTempDir('prompt-ws-')
    const cliDir = writeSkill(join(managedDir, 'kortix-cli'), 'kortix-cli', 'Kortix CLI', '# CLI Usage\nRun `kortix --help`.')

    const compiled: CompiledAgentSet = {
      agent: { coder: { mode: 'primary' } },
      commands: {
        audit: { description: 'Audit target', template: 'Audit $1 ($2) with flags: $ARGUMENTS', agents: ['coder'] },
      },
    }
    const workflows = [{ name: 'deep-research', description: 'Deep research', source: 'workflow' as const }]

    const cmdPrompt = await resolveExternalCommandPrompt({
      name: 'audit',
      argumentsText: 'auth.ts --strict',
      compiled,
      agentName: 'coder',
      workspace,
      env: { KORTIX_MANAGED_SKILLS_DIR: managedDir },
      workflowCommands: workflows,
    })
    expect(cmdPrompt).toBe('Audit auth.ts (--strict) with flags: auth.ts --strict')

    const skillPrompt = await resolveExternalCommandPrompt({
      name: 'kortix-cli',
      argumentsText: 'list workspaces',
      compiled,
      agentName: 'coder',
      workspace,
      env: { KORTIX_MANAGED_SKILLS_DIR: managedDir },
      workflowCommands: workflows,
    })
    const expectedSkillMd = join(realpathSync(cliDir), 'SKILL.md')
    expect(skillPrompt).toContain(`<skill name="kortix-cli" location="${expectedSkillMd}">`)
    expect(skillPrompt).toContain(`References are relative to ${realpathSync(cliDir)}.`)
    expect(skillPrompt).toContain('# CLI Usage')
    expect(skillPrompt).not.toContain('description:')
    expect(skillPrompt).toContain('list workspaces')

    const wfPrompt = await resolveExternalCommandPrompt({
      name: 'deep-research',
      argumentsText: 'compare bun and node',
      compiled,
      agentName: 'coder',
      workspace,
      env: { KORTIX_MANAGED_SKILLS_DIR: managedDir },
      workflowCommands: workflows,
    })
    expect(wfPrompt).toContain('/deep-research compare bun and node')
    expect(wfPrompt).toContain('Run the workflow "deep-research" now')
    expect(wfPrompt).toContain('compare bun and node')

    const unknownPrompt = await resolveExternalCommandPrompt({
      name: 'nonexistent',
      argumentsText: 'foo',
      compiled,
      agentName: 'coder',
      workspace,
      env: { KORTIX_MANAGED_SKILLS_DIR: managedDir },
      workflowCommands: workflows,
    })
    expect(unknownPrompt).toBeNull()
  })
})
