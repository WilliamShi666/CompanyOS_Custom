import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CompiledAgentSet } from '@kortix/api-contract/runtime-relay'
import { ClaudeCodeRuntime } from '@/harness/claude-code/runtime'
import type { JsonRpcNotification } from '@/harness/codex/mapper'
import { CodexRuntime, type CodexJsonRpcTransport } from '@/harness/codex/runtime'
import { buildDshCordisPatchEntries, escapeDshPromptTemplate } from '@/harness/deepseek-harness/profile-config'
import { DeepSeekHarnessRuntime } from '@/harness/deepseek-harness/runtime'
import type { HermesJsonRpcNotification } from '@/harness/hermes/mapper'
import { HermesRuntime, type HermesAcpTransport } from '@/harness/hermes/runtime'
import { resolveExternalBridgeBootConfig } from '@/harness/shared/external-boot'
import {
  buildExternalSystemPrompt,
  DEFAULT_EXTERNAL_SYSTEM_PROMPT,
  EXTERNAL_ACT_BEFORE_YOU_ASK,
  EXTERNAL_HOW_YOU_WRITE,
  EXTERNAL_PROMPT_AUTHOR_SECTION,
  EXTERNAL_REPORT_RULE,
  parseExternalCompiledConfig,
  prependTurnSystem,
  resolveExternalAgentName,
} from '@/harness/shared/external-prompt'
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

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn()
  }
  resetTurnBeginRelaysForTests()
  resetKortixEventBusForTests()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const MY_KORTIX_TEST_PROMPT = 'You are My Kortix, personal AI assistant across workspace and tools.'

describe('external-prompt', () => {
  test('parseExternalCompiledConfig and resolveExternalBridgeBootConfig preserve full CompiledAgentSet', () => {
    const compiled: CompiledAgentSet = {
      schema: 3,
      default_agent: 'mykortix',
      agent: {
        mykortix: { mode: 'primary', prompt: MY_KORTIX_TEST_PROMPT },
        researcher: { mode: 'subagent', prompt: 'Research specialist' },
      },
      skills: { 'custom-skill': '.kortix/skills/custom-skill' },
      commands: { audit: { template: 'Run audit $ARGUMENTS', agents: ['mykortix'] } },
      project_tools: { custom_tool: 'tools/custom.ts' },
      kortix_tools: ['web_search', 'kortix_agent'],
    }
    const env = {
      KORTIX_COMPILED_AGENT_CONFIG: JSON.stringify(compiled),
      KORTIX_HARNESS_OPTIONS: JSON.stringify({ subagent_isolation: 'separate' }),
      KORTIX_MODEL: 'openai/gpt-5.4',
    } as NodeJS.ProcessEnv

    expect(parseExternalCompiledConfig(env)).toEqual(compiled)
    const bootCfg = resolveExternalBridgeBootConfig('codex', env)
    expect(bootCfg.compiledConfig).toEqual(compiled)
    expect(bootCfg.compiledConfig?.agent?.mykortix?.prompt).toBe(MY_KORTIX_TEST_PROMPT)
    expect(bootCfg.compiledConfig?.skills).toEqual({ 'custom-skill': '.kortix/skills/custom-skill' })
    expect(bootCfg.compiledConfig?.commands).toEqual(compiled.commands)
    expect(parseExternalCompiledConfig({ KORTIX_COMPILED_AGENT_CONFIG: '{broken-json' } as NodeJS.ProcessEnv)).toBeNull()
  })

  test('resolveExternalAgentName respects override, KORTIX_AGENT_NAME, KORTIX_META_AGENT, primary fallback, and default', () => {
    const compiled: CompiledAgentSet = {
      agent: {
        disabled_one: { mode: 'primary', disable: true, prompt: 'Disabled' },
        helper: { mode: 'subagent', prompt: 'Subagent only' },
        builder: { mode: 'primary', prompt: 'Builder prompt' },
        mykortix: { mode: 'primary', prompt: MY_KORTIX_TEST_PROMPT },
      },
    }

    expect(resolveExternalAgentName(compiled, { KORTIX_AGENT_NAME: 'mykortix' }, 'builder')).toBe('builder')
    expect(resolveExternalAgentName(compiled, { KORTIX_AGENT_NAME: 'mykortix' }, 'nonexistent')).toBe('mykortix')
    expect(resolveExternalAgentName(compiled, { KORTIX_AGENT_NAME: 'disabled_one', KORTIX_META_AGENT: '1' })).toBe('mykortix')
    expect(resolveExternalAgentName(compiled, { KORTIX_META_AGENT: '1' })).toBe('mykortix')
    expect(resolveExternalAgentName(compiled, {})).toBe('builder')
    expect(resolveExternalAgentName(null, {})).toBe('default')
  })

  test('buildExternalSystemPrompt injects compiled agent prompt, inline override, project instructions, and Kortix rules', () => {
    const workspace = makeTempDir('ext-prompt-ws-')
    writeFileSync(join(workspace, 'AGENTS.md'), 'Always run focused tests first.', 'utf8')
    writeFileSync(join(workspace, 'CLAUDE.md'), 'Fallback CLAUDE instructions.', 'utf8')

    const extraDir = makeTempDir('ext-prompt-notes-')
    const secretPath = join(extraDir, 'secret-capabilities.md')
    const setupPath = join(extraDir, 'workspace-setup.md')
    writeFileSync(secretPath, '# Session secret capabilities\n- `MY_API_KEY`: sandbox env.', 'utf8')
    writeFileSync(setupPath, '## Workspace setup\nCloning in background.', 'utf8')

    const compiled: CompiledAgentSet = {
      agent: {
        mykortix: { mode: 'primary', prompt: MY_KORTIX_TEST_PROMPT },
      },
    }

    const rootPrompt = buildExternalSystemPrompt({
      cwd: workspace,
      compiled,
      subagentIsolation: 'separate',
      skillsPrompt: '## Skills\n- `skill-a`: Use when needed.',
      now: Date.UTC(2026, 11, 5, 18, 0, 0),
      secretCapabilitiesPath: secretPath,
      workspaceSetupNotePath: setupPath,
      env: {
        KORTIX_META_AGENT: '1',
        KORTIX_SESSION_ID: 'sess-root-1',
        KORTIX_PROJECT_ID: 'proj-1',
      } as NodeJS.ProcessEnv,
    })

    expect(rootPrompt).toContain(MY_KORTIX_TEST_PROMPT)
    expect(rootPrompt).toContain('<project_instructions path="AGENTS.md">\nAlways run focused tests first.\n</project_instructions>')
    expect(rootPrompt).not.toContain('Fallback CLAUDE instructions.')
    expect(rootPrompt).toContain(`Working directory: ${workspace}\nToday is 2026-12-05 (UTC).`)
    expect(rootPrompt).toContain('# Session secret capabilities')
    expect(rootPrompt).toContain('## Workspace setup')
    expect(rootPrompt).toContain('- session_id: sess-root-1 (this session)')
    expect(rootPrompt).toContain('- project_id: proj-1')
    expect(rootPrompt).toContain('[Kortix Subagent Policy: separate]')
    expect(rootPrompt).toContain('## Skills\n- `skill-a`: Use when needed.')
    expect(rootPrompt).toContain(EXTERNAL_HOW_YOU_WRITE)
    expect(rootPrompt).toContain(EXTERNAL_ACT_BEFORE_YOU_ASK)
    expect(rootPrompt).toContain(EXTERNAL_PROMPT_AUTHOR_SECTION)

    // Inline colleague instructions override compiled agent prompt; child sessions include REPORT_RULE and omit PROMPT_AUTHOR_SECTION.
    const childPrompt = buildExternalSystemPrompt({
      cwd: workspace,
      compiled,
      skipProjectInstructions: true,
      secretCapabilitiesPath: join(extraDir, 'missing-secret.md'),
      workspaceSetupNotePath: join(extraDir, 'missing-setup.md'),
      env: {
        KORTIX_META_AGENT: '1',
        KORTIX_SESSION_ID: 'sess-child-1',
        KORTIX_PARENT_SESSION_ID: 'sess-root-1',
        KORTIX_SESSION_CONTEXT: JSON.stringify({
          'kortix.agent.instructions': 'You are the inline colleague reviewer.',
          'kortix.subagent.depth': 1,
        }),
      } as NodeJS.ProcessEnv,
    })

    expect(childPrompt).toContain('You are the inline colleague reviewer.')
    expect(childPrompt).not.toContain(MY_KORTIX_TEST_PROMPT)
    expect(childPrompt).not.toContain('<project_instructions')
    expect(childPrompt).toContain('- parent_session_id: sess-root-1 (the session that started you)')
    expect(childPrompt).toContain(EXTERNAL_REPORT_RULE)
    expect(childPrompt).not.toContain(EXTERNAL_PROMPT_AUTHOR_SECTION)

    // Falls back to default Kortix identity when no compiled or inline prompt exists.
    const fallbackPrompt = buildExternalSystemPrompt({
      cwd: workspace,
      compiled: null,
      skipProjectInstructions: true,
      secretCapabilitiesPath: join(extraDir, 'missing-secret.md'),
      workspaceSetupNotePath: join(extraDir, 'missing-setup.md'),
      env: {} as NodeJS.ProcessEnv,
    })
    expect(fallbackPrompt).toContain(DEFAULT_EXTERNAL_SYSTEM_PROMPT)
  })

  test('prependTurnSystem preserves per-turn system instructions and passes through empty system', () => {
    expect(prependTurnSystem('Check status', '## Where you are\nIn space Alpha.\n\n## Memories\n- Prefer bun')).toBe(
      '[System instructions]\n## Where you are\nIn space Alpha.\n\n## Memories\n- Prefer bun\n\nCheck status',
    )
    expect(prependTurnSystem('Check status', '')).toBe('Check status')
    expect(prependTurnSystem('Check status', '   \n\t  ')).toBe('Check status')
    expect(prependTurnSystem('Check status', null)).toBe('Check status')
    expect(prependTurnSystem('Check status', undefined)).toBe('Check status')
  })

  test('ClaudeCodeRuntime.buildSdkOptions injects unified prompt (skipping project instructions) and per-turn system', () => {
    const workspace = makeTempDir('cc-ext-prompt-ws-')
    const stateRoot = makeTempDir('cc-ext-prompt-state-')
    writeFileSync(join(workspace, 'CLAUDE.md'), 'Native CLAUDE.md instructions', 'utf8')

    const compiled: CompiledAgentSet = {
      agent: { mykortix: { mode: 'primary', prompt: MY_KORTIX_TEST_PROMPT } },
    }
    const env: NodeJS.ProcessEnv = {
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'claude-code',
      KORTIX_META_AGENT: '1',
      KORTIX_COMPILED_AGENT_CONFIG: JSON.stringify(compiled),
      KORTIX_HARNESS_OPTIONS: JSON.stringify({ subagent_isolation: 'separate' }),
    }
    const rt = new ClaudeCodeRuntime({
      cfg: loadHostConfig(env),
      sessionId: 'sess-cc-prompt',
      env,
    })

    const sdkOptions = rt.buildSdkOptions({
      promptInput: {
        parts: [{ type: 'text', text: 'Hello' }],
        system: '## Where you are\nRoom 42',
      },
      assistantMessageId: 'msg-asst-1',
      abortController: new AbortController(),
      traceparent: '00-0123456789abcdef0123456789abcdef-1111111111111111-01',
    })

    const append = (sdkOptions.systemPrompt as { append?: string }).append ?? ''
    expect(append).toContain(MY_KORTIX_TEST_PROMPT)
    expect(append).not.toContain('Native CLAUDE.md instructions')
    expect(append).toContain('[Kortix Subagent Policy: separate]')
    expect(append).toContain(EXTERNAL_HOW_YOU_WRITE)
    expect(append).toContain(EXTERNAL_ACT_BEFORE_YOU_ASK)
    expect(append).toContain('## Where you are\nRoom 42')
  })

  test('CodexRuntime sends unified developerInstructions on thread/start and prepends input.system on turn/start', async () => {
    const workspace = makeTempDir('cx-ext-prompt-ws-')
    const stateRoot = makeTempDir('cx-ext-prompt-state-')
    writeFileSync(join(workspace, 'AGENTS.md'), 'Codex AGENTS instructions', 'utf8')

    const compiled: CompiledAgentSet = {
      agent: { mykortix: { mode: 'primary', prompt: MY_KORTIX_TEST_PROMPT } },
    }
    const env: NodeJS.ProcessEnv = {
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'codex',
      KORTIX_CODEX_PATH: '/usr/bin/env',
      KORTIX_META_AGENT: '1',
      KORTIX_SESSION_ID: 'sess-cx-prompt',
      KORTIX_COMPILED_AGENT_CONFIG: JSON.stringify(compiled),
      KORTIX_HARNESS_OPTIONS: JSON.stringify({ subagent_isolation: 'separate' }),
    }

    const threadStartParams: Array<Record<string, unknown> | undefined> = []
    const turnStartParams: Array<Record<string, unknown> | undefined> = []
    let notifHandler: ((n: JsonRpcNotification) => void) | null = null
    let resolveTurn!: () => void
    let turnDone = new Promise<void>((resolve) => {
      resolveTurn = resolve
    })

    const rt = new CodexRuntime({
      cfg: loadHostConfig(env),
      sessionId: 'sess-cx-prompt',
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => {
          resolveTurn()
          return true
        },
        createTransport: async () => {
          const transport: CodexJsonRpcTransport = {
            pid: 4141,
            async sendRequest(method, params) {
              if (method === 'thread/start') {
                threadStartParams.push(params)
                return { thread: { id: 'thr-cx-prompt' } }
              }
              if (method === 'turn/start') {
                turnStartParams.push(params)
                queueMicrotask(() => {
                  notifHandler?.({ method: 'turn/completed', params: { turn: { id: `t-${turnStartParams.length}`, status: 'completed' } } })
                })
                return { turn: { id: `t-${turnStartParams.length}` } }
              }
              return {}
            },
            async sendNotification() {},
            async sendResponse() {},
            onNotification(h) {
              notifHandler = h
            },
            onServerRequest() {},
            onExit() {},
            async close() {},
          }
          return transport
        },
      },
    })
    cleanups.push(() => rt.stop())

    await rt.start()
    const devInstr = String(threadStartParams[0]?.developerInstructions ?? '')
    expect(devInstr).toContain(MY_KORTIX_TEST_PROMPT)
    expect(devInstr).toContain('<project_instructions path="AGENTS.md">\nCodex AGENTS instructions\n</project_instructions>')
    expect(devInstr).toContain('[Kortix Subagent Policy: separate]')
    expect(devInstr).toContain(EXTERNAL_HOW_YOU_WRITE)
    expect(devInstr).toContain(EXTERNAL_ACT_BEFORE_YOU_ASK)

    await rt.admit({
      messageId: 'msg-cx-sys-1',
      parts: [{ type: 'text', text: 'Summarize board' }],
      system: '## Board\nTask A is blocked',
    })
    await turnDone

    turnDone = new Promise<void>((resolve) => {
      resolveTurn = resolve
    })
    await rt.admit({
      messageId: 'msg-cx-sys-2',
      parts: [{ type: 'text', text: 'Plain follow-up' }],
    })
    await turnDone

    expect(turnStartParams[0]?.input).toEqual([
      { type: 'text', text: '[System instructions]\n## Board\nTask A is blocked\n\nSummarize board' },
    ])
    expect(turnStartParams[1]?.input).toEqual([{ type: 'text', text: 'Plain follow-up' }])
  })

  test('HermesRuntime sends unified developerInstructions on session/new and prepends input.system on session/prompt', async () => {
    const workspace = makeTempDir('hm-ext-prompt-ws-')
    const stateRoot = makeTempDir('hm-ext-prompt-state-')
    writeFileSync(join(workspace, 'AGENTS.md'), 'Hermes AGENTS instructions', 'utf8')

    const compiled: CompiledAgentSet = {
      agent: { mykortix: { mode: 'primary', prompt: MY_KORTIX_TEST_PROMPT } },
    }
    const env: NodeJS.ProcessEnv = {
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'hermes',
      KORTIX_HERMES_PATH: '/usr/bin/env',
      KORTIX_META_AGENT: '1',
      KORTIX_SESSION_ID: 'sess-hm-prompt',
      KORTIX_COMPILED_AGENT_CONFIG: JSON.stringify(compiled),
      KORTIX_HARNESS_OPTIONS: JSON.stringify({ subagent_isolation: 'separate' }),
    }

    const sessionNewParams: Array<Record<string, unknown> | undefined> = []
    const sessionPromptParams: Array<Record<string, unknown> | undefined> = []
    let resolveTurn!: () => void
    let turnDone = new Promise<void>((resolve) => {
      resolveTurn = resolve
    })

    const rt = new HermesRuntime({
      cfg: loadHostConfig(env),
      sessionId: 'sess-hm-prompt',
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => {
          resolveTurn()
          return true
        },
        createTransport: async () => {
          const transport: HermesAcpTransport = {
            pid: 5151,
            async sendRequest(method, params) {
              if (method === 'session/new') {
                sessionNewParams.push(params)
                return { sessionId: 'hm-sess-prompt' }
              }
              if (method === 'session/prompt') {
                sessionPromptParams.push(params)
                return { stopReason: 'end_turn' }
              }
              return {}
            },
            async sendNotification() {},
            async sendResponse() {},
            onNotification(_h: (n: HermesJsonRpcNotification) => void) {},
            onServerRequest() {},
            onExit() {},
            async close() {},
          }
          return transport
        },
      },
    })
    cleanups.push(() => rt.stop())

    await rt.start()
    const devInstr = String(sessionNewParams[0]?.developerInstructions ?? '')
    expect(devInstr).toContain(MY_KORTIX_TEST_PROMPT)
    expect(devInstr).toContain('<project_instructions path="AGENTS.md">\nHermes AGENTS instructions\n</project_instructions>')
    expect(devInstr).toContain('[Kortix Subagent Policy: separate]')
    expect(devInstr).toContain(EXTERNAL_HOW_YOU_WRITE)
    expect(devInstr).toContain(EXTERNAL_ACT_BEFORE_YOU_ASK)

    await rt.admit({
      messageId: 'msg-hm-sys-1',
      parts: [{ type: 'text', text: 'Check memories' }],
      system: '## Memories\n- User prefers UTC',
    })
    await turnDone

    turnDone = new Promise<void>((resolve) => {
      resolveTurn = resolve
    })
    await rt.admit({
      messageId: 'msg-hm-sys-2',
      parts: [{ type: 'text', text: 'No system prompt' }],
    })
    await turnDone

    expect(sessionPromptParams[0]?.prompt).toEqual([
      { type: 'text', text: '[System instructions]\n## Memories\n- User prefers UTC\n\nCheck memories' },
    ])
    expect(sessionPromptParams[1]?.prompt).toEqual([{ type: 'text', text: 'No system prompt' }])
  })

  test('buildDshCordisPatchEntries and DeepSeekHarnessRuntime inject unified personaPrefix', () => {
    const defaultEntries = buildDshCordisPatchEntries({
      llmProxyPort: 4419,
      subagentIsolation: 'auto',
    })
    const defaultSys = defaultEntries.find((e) => e.id === 'system-prompt') as { config: { personaPrefix: string } }
    expect(defaultSys.config.personaPrefix).toContain('You are a coding agent powered by the {{model}} model.')

    const customEntries = buildDshCordisPatchEntries({
      llmProxyPort: 4419,
      subagentIsolation: 'separate',
      systemPrompt: 'Custom unified personaPrefix',
    })
    const customSys = customEntries.find((e) => e.id === 'system-prompt') as { config: { personaPrefix: string } }
    expect(customSys.config.personaPrefix).toBe('Custom unified personaPrefix')

    const workspace = makeTempDir('dsh-ext-prompt-ws-')
    const stateRoot = makeTempDir('dsh-ext-prompt-state-')
    writeFileSync(join(workspace, 'AGENTS.md'), 'DSH AGENTS instructions', 'utf8')
    const compiled: CompiledAgentSet = {
      agent: { mykortix: { mode: 'primary', prompt: MY_KORTIX_TEST_PROMPT } },
    }
    const env: NodeJS.ProcessEnv = {
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_HARNESS: 'deepseek-harness',
      KORTIX_META_AGENT: '1',
      KORTIX_COMPILED_AGENT_CONFIG: JSON.stringify(compiled),
    }
    const rt = new DeepSeekHarnessRuntime({
      cfg: loadHostConfig(env),
      sessionId: 'sess-dsh-prompt',
      env,
    })
    const written = rt.writeConfig()
    const yaml = readFileSync(written.path, 'utf8')
    const parsed = Bun.YAML.parse(yaml) as Array<{ id: string; config?: { personaPrefix?: string } }>
    const personaPrefix = parsed.find((e) => e.id === 'system-prompt')?.config?.personaPrefix ?? ''
    expect(personaPrefix).toContain(MY_KORTIX_TEST_PROMPT)
    expect(personaPrefix).toContain('<project_instructions path="AGENTS.md">\nDSH AGENTS instructions\n</project_instructions>')
    expect(personaPrefix).toContain(EXTERNAL_HOW_YOU_WRITE)
    expect(personaPrefix).toContain(EXTERNAL_ACT_BEFORE_YOU_ASK)
  })

  test('buildDshCordisPatchEntries escapes {{ ... }} in supplied systemPrompt while preserving default {{model}}', () => {
    expect(escapeDshPromptTemplate('Hello {{ event.data.thread_id }} world')).toBe('Hello { { event.data.thread_id } } world')

    const customEntries = buildDshCordisPatchEntries({
      llmProxyPort: 4419,
      subagentIsolation: 'separate',
      systemPrompt: 'Trigger payload uses {{ event.data.thread_id }} and {{ item.id }}.',
    })
    const customSys = customEntries.find((e) => e.id === 'system-prompt') as { config: { personaPrefix: string } }
    expect(customSys.config.personaPrefix).toBe('Trigger payload uses { { event.data.thread_id } } and { { item.id } }.')
    expect(customSys.config.personaPrefix).not.toContain('{{')
    expect(customSys.config.personaPrefix).not.toContain('}}')

    const defaultEntries = buildDshCordisPatchEntries({
      llmProxyPort: 4419,
      subagentIsolation: 'auto',
    })
    const defaultSys = defaultEntries.find((e) => e.id === 'system-prompt') as { config: { personaPrefix: string } }
    expect(defaultSys.config.personaPrefix).toContain('You are a coding agent powered by the {{model}} model.')
  })
})
