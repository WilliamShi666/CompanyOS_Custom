import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CanUseTool, Options as ClaudeSdkOptions, PermissionResult, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { COMPILED_AGENT_CONFIG_ENV } from '@kortix/api-contract/compiled-agent-config-env'
import type { CompiledAgentSet } from '@kortix/api-contract/runtime-relay'
import { ClaudeCodeRuntime } from '@/harness/claude-code/runtime'
import { CodexRuntime, type CodexJsonRpcTransport } from '@/harness/codex/runtime'
import { DeepSeekHarnessRuntime, type DshTransport } from '@/harness/deepseek-harness/runtime'
import { HermesRuntime, type HermesAcpTransport } from '@/harness/hermes/runtime'
import { ExternalAskBroker } from '@/harness/shared/external-asks'
import { admitExternalInitialTurn } from '@/harness/shared/external-boot'
import {
  createExternalControlService,
  createExternalTurnService,
  type ExternalRuntimeHandle,
} from '@/harness/shared/external-service'
import { ExternalSessionLogAdapter } from '@/harness/shared/external-session-log'
import { NON_PERSON_GOAL_STOP_RULE, type ChatGoal } from '@/harness/shared/external-turn-guards'
import { HarnessMcpBridge } from '@/harness/shared/mcp-bridge'
import { resetTurnBeginRelaysForTests } from '@/harness/shared/turn-relay'
import { createExternalWorkflowController, type ExternalWorkflowController } from '@/harness/shared/workflow'
import { loadHostConfig } from '@/lib/config/config'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { createProjectEnvStore } from '@/services/sandbox-env/project-env'

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeSkill(dir: string, name: string, description: string, body = `# ${name}\n\nInstructions for ${name}.`): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    ['---', `name: ${name}`, `description: ${JSON.stringify(description)}`, '---', '', body, ''].join('\n'),
    'utf8',
  )
  return dir
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await Bun.sleep(10)
  }
}

function makeStubRuntime(overrides: Partial<ExternalRuntimeHandle> & { rootId: string; sessionLog: ExternalSessionLogAdapter }): ExternalRuntimeHandle {
  return {
    harnessId: 'claude-code',
    harnessVersion: '1.0.0',
    asks: new ExternalAskBroker(),
    getState: () => 'ok',
    busy: () => false,
    pid: () => null,
    selectedModel: () => null,
    admit: async () => ({ messageId: 'm-stub', done: Promise.resolve('completed') }),
    steer: async () => 'no_turn',
    abort: async () => {},
    compact: async () => {},
    reconfigure: async () => {},
    stateDoc: () => ({}),
    stateEtag: () => '"stub"',
    turnProbe: () => ({ inFlight: false, end: null, orphanedPrompt: false }),
    ...overrides,
  }
}

const makeGoal = (sessionId: string, patch: Partial<ChatGoal> = {}): ChatGoal => ({
  goal_id: 'goal-p3-1',
  title: 'Deliver Phase 3 integration',
  state: 'active',
  slug: 'deliver-phase-3',
  folder: '/Users/u1/Goals/deliver-phase-3',
  owner_session_id: sessionId,
  paused_at: null,
  waiting_on: null,
  next_wake_at: null,
  criteria: [{ id: 'c1', text: 'Wire all guards', reported_met: false }],
  ...patch,
})

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
  resetTurnBeginRelaysForTests()
  resetKortixEventBusForTests()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Phase 3 integration: workflows, commands/skills, applyEnvironment, and turn guards', () => {
  test('workflows() lists live runs from ExternalWorkflowController and controlWorkflow() pauses/resumes and 404s unknown IDs', async () => {
    const dir = makeTempDir('p3-wf-')
    let releaseChild!: () => void
    const childGate = new Promise<void>((resolve) => {
      releaseChild = resolve
    })

    const wf: ExternalWorkflowController = createExternalWorkflowController({
      sessionId: 'sess-wf-int',
      directory: dir,
      stateDir: join(dir, 'workflows'),
      env: { KORTIX_SESSION_ID: 'sess-wf-int' },
      cloudTeam: false,
      asks: new ExternalAskBroker(),
      relayQuestion: async () => ({ answers: [['Run it']] }),
      spawnSession: async (input) => {
        input.onSession?.({ sessionId: 'child-wf-1', model: { providerID: 'kortix', modelID: 'default' } })
        await new Promise<void>((resolve) => {
          const onDone = () => resolve()
          void childGate.then(onDone)
          input.signal?.addEventListener('abort', onDone, { once: true })
        })
        return {
          sessionId: 'child-wf-1',
          status: input.signal?.aborted ? 'aborted' : 'completed',
          text: 'ok',
          model: { providerID: 'kortix', modelID: 'test-model' },
        }
      },
    })
    cleanups.push(() => {
      releaseChild()
      wf.dispose()
    })

    const bridge = new HarnessMcpBridge({
      sessionId: 'sess-wf-int',
      agentName: 'coder',
      directory: dir,
      stateDir: join(dir, 'mcp'),
      hostedTools: [],
      cloudTeam: false,
      workflows: wf,
    })
    cleanups.push(() => bridge.stop())
    await bridge.start()
    expect(bridge.currentWorkflows).toBe(wf)

    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: 'sess-wf-int',
      rootThreadId: 'sess-wf-int',
      harness: 'claude-code',
      harnessVersion: '1.0.0',
    })
    const rt = makeStubRuntime({ rootId: 'sess-wf-int', sessionLog, mcpBridge: bridge })
    const turns = createExternalTurnService(() => rt)

    const execPromise = wf.execute({
      script: `
        const res = await agent('Wait on gate');
        return res;
      `,
      description: 'Integration test workflow',
    })
    await waitFor(() => wf.listRuns().length === 1)
    const runId = wf.listRuns()[0]!.runId

    const listRes = await turns.workflows()
    expect(listRes.status).toBe(200)
    const listed = (listRes.body as { runs: Array<{ runId: string; status: string }> }).runs
    expect(listed.some((r) => r.runId === runId && r.status === 'running')).toBe(true)

    const pauseRes = await turns.controlWorkflow(runId, { action: 'pause' })
    expect(pauseRes.status).toBe(200)
    expect(pauseRes.body).toMatchObject({ ok: true, paused: true, run: { runId } })

    const resumeRes = await turns.controlWorkflow(runId, { action: 'resume' })
    expect(resumeRes.status).toBe(200)
    expect(resumeRes.body).toMatchObject({ ok: true, paused: false, run: { runId } })

    const unknownRes = await turns.controlWorkflow('run-unknown-404', { action: 'stop' })
    expect(unknownRes.status).toBe(404)
    expect((unknownRes.body as { error?: string }).error).toBeTruthy()

    releaseChild()
    await execPromise
  })

  test('commands() lists compiled commands, granted skills, and saved workflows; command() expands command and skill prompts before admitting', async () => {
    const managedDir = makeTempDir('p3-cmd-managed-')
    const workspace = makeTempDir('p3-cmd-ws-')
    const stateRoot = makeTempDir('p3-cmd-state-')

    mkdirSync(join(workspace, '.git'), { recursive: true })
    mkdirSync(join(workspace, 'workflows'), { recursive: true })
    writeFileSync(join(workspace, 'workflows', 'deploy-flow.js'), 'return "deployed";\n', 'utf8')

    const cliDir = writeSkill(join(managedDir, 'kortix-cli'), 'kortix-cli', 'Kortix CLI helper', '# Kortix CLI\nRun `kortix --help`.')
    writeSkill(join(workspace, '.kortix/skills/team-skill'), 'team-skill', 'Granted workspace skill')
    writeSkill(join(workspace, '.kortix/skills/denied-skill'), 'denied-skill', 'Denied workspace skill')

    const compiled: CompiledAgentSet = {
      default_agent: 'coder',
      agent: {
        coder: {
          mode: 'primary',
          permission: { skill: { 'denied-skill': 'deny', '*': 'allow' } },
        },
      },
      skills: {
        'team-skill': '.kortix/skills/team-skill',
        'denied-skill': '.kortix/skills/denied-skill',
      },
      commands: {
        review: {
          description: 'Review target path',
          template: 'Review $1 ($2) with args: $ARGUMENTS',
          agents: ['coder'],
        },
      },
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_SESSION_ID: 'sess-cmd-int',
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_MANAGED_SKILLS_DIR: managedDir,
      [COMPILED_AGENT_CONFIG_ENV]: JSON.stringify(compiled),
    }

    const wf = createExternalWorkflowController({
      sessionId: 'sess-cmd-int',
      directory: workspace,
      stateDir: join(stateRoot, 'workflows'),
      env,
      cloudTeam: false,
      getAllowedTools: () => ['kortix_workflow'],
    })
    cleanups.push(() => wf.dispose())

    const bridge = new HarnessMcpBridge({
      sessionId: 'sess-cmd-int',
      agentName: 'coder',
      directory: workspace,
      stateDir: join(stateRoot, 'mcp'),
      hostedTools: [],
      cloudTeam: false,
      workflows: wf,
      env,
    })
    cleanups.push(() => bridge.stop())
    await bridge.start()

    const capturedPrompts: Array<{ prompt: string; model?: string; append?: string }> = []
    const rt = new ClaudeCodeRuntime({
      cfg: loadHostConfig({ ...env, KORTIX_HARNESS: 'claude-code' }),
      sessionId: 'sess-cmd-int',
      mcpBridge: bridge,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        queryFn: ({ prompt, options }) => {
          capturedPrompts.push({
            prompt,
            model: options?.model,
            append: (options?.systemPrompt as { append?: string } | undefined)?.append,
          })
          async function* stream(): AsyncGenerator<SDKMessage> {
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'ok',
              uuid: '00000000-0000-0000-0000-000000000010',
              session_id: 'cc-cmd-1',
            } as unknown as SDKMessage
          }
          return stream()
        },
      },
    })
    cleanups.push(() => rt.stop())
    await rt.start()

    const turns = createExternalTurnService(() => rt)
    const listRes = await turns.commands()
    expect(listRes.status).toBe(200)
    const commands = (
      listRes.body as {
        commands: Array<{ name: string; description?: string | null; source: string; agents?: string[] }>
      }
    ).commands
    expect(commands).toContainEqual({ name: 'review', description: 'Review target path', source: 'command', agents: ['coder'] })
    expect(commands).toContainEqual({ name: 'kortix-cli', description: 'Kortix CLI helper', source: 'skill' })
    expect(commands).toContainEqual({ name: 'team-skill', description: 'Granted workspace skill', source: 'skill' })
    expect(commands.some((c) => c.name === 'deploy-flow' && c.source === 'workflow')).toBe(true)
    expect(commands.some((c) => c.name === 'denied-skill')).toBe(false)

    // 1. Expand compiled command template + pass through model & system
    const cmdRes = await turns.command(rt.rootId, {
      name: 'review',
      arguments: 'src/index.ts --strict',
      agent: 'coder',
      model: 'anthropic/claude-sonnet-4-6',
      variant: 'high',
      system: 'Keep review terse.',
    } as Parameters<typeof turns.command>[1])
    expect(cmdRes.status).toBe(202)
    await waitFor(() => capturedPrompts.length === 1 && !rt.busy())
    expect(capturedPrompts[0]?.prompt).toBe('Review src/index.ts (--strict) with args: src/index.ts --strict')
    expect(capturedPrompts[0]?.model).toBe('anthropic/claude-sonnet-4-6')
    expect(capturedPrompts[0]?.append).toContain('Keep review terse.')

    // 2. Expand granted skill into <skill ...> block
    const skillRes = await turns.command(rt.rootId, {
      name: 'kortix-cli',
      arguments: 'list sessions',
    })
    expect(skillRes.status).toBe(202)
    await waitFor(() => capturedPrompts.length === 2 && !rt.busy())
    expect(capturedPrompts[1]?.prompt).toContain(`<skill name="kortix-cli" location="${join(cliDir, 'SKILL.md')}">`)
    expect(capturedPrompts[1]?.prompt).toContain('# Kortix CLI')
    expect(capturedPrompts[1]?.prompt).toContain('list sessions')

    // 3. Fallback for unknown command
    const unknownRes = await turns.command(rt.rootId, {
      name: 'custom-slash',
      arguments: 'hello',
    })
    expect(unknownRes.status).toBe(202)
    await waitFor(() => capturedPrompts.length === 3 && !rt.busy())
    expect(capturedPrompts[2]?.prompt).toBe('/custom-slash hello')
  })

  test('applyEnvironment() triggers reloadSkills() even when runtime is busy', async () => {
    const managedDir = makeTempDir('p3-env-managed-')
    const workspace = makeTempDir('p3-env-ws-')
    const stateRoot = makeTempDir('p3-env-state-')
    writeSkill(join(managedDir, 'kortix-cli'), 'kortix-cli', 'Core CLI')
    writeSkill(join(workspace, '.kortix/skills/extra-skill'), 'extra-skill', 'Extra skill')

    const initialCompiled: CompiledAgentSet = {
      default_agent: 'coder',
      agent: {
        coder: {
          mode: 'primary',
          permission: { skill: { 'extra-skill': 'deny', '*': 'allow' } },
        },
      },
      skills: { 'extra-skill': '.kortix/skills/extra-skill' },
    }
    const updatedCompiled: CompiledAgentSet = {
      default_agent: 'coder',
      agent: {
        coder: {
          mode: 'primary',
          permission: { skill: 'allow' },
        },
      },
      skills: { 'extra-skill': '.kortix/skills/extra-skill' },
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_MANAGED_SKILLS_DIR: managedDir,
      [COMPILED_AGENT_CONFIG_ENV]: JSON.stringify(initialCompiled),
    }

    const cfg = loadHostConfig({ ...env, KORTIX_HARNESS: 'claude-code' })
    const rt = new ClaudeCodeRuntime({
      cfg,
      sessionId: 'sess-env-skills',
      env,
    })
    cleanups.push(() => rt.stop())
    await rt.start()
    expect(rt.getProjectedSkills().map((s) => s.name)).toEqual(['kortix-cli'])
    expect(existsSync(join(rt.projectedSkillsDir(), 'extra-skill'))).toBe(false)

    // Spy on reloadSkills while simulating busy runtime so reconfigure() is deferred.
    let reloadCalls = 0
    const origReload = rt.reloadSkills.bind(rt)
    rt.reloadSkills = async () => {
      reloadCalls += 1
      await origReload()
    }
    rt.busy = () => true

    const projectEnv = createProjectEnvStore({})
    const control = createExternalControlService(() => rt).bind({
      cfg,
      projectEnv,
      agentEnvFile: join(stateRoot, 'agent-env.sh'),
    })

    const res = await control.applyEnvironment({
      revision: 'rev-skills-1',
      env: {},
      runtimeEnv: {
        [COMPILED_AGENT_CONFIG_ENV]: JSON.stringify(updatedCompiled),
      },
    })
    expect(res.ok).toBe(true)
    expect(res.runtime_reload).toBe('kept-old')
    expect(reloadCalls).toBe(1)
    expect(rt.getProjectedSkills().map((s) => s.name)).toEqual(['extra-skill', 'kortix-cli'])
    expect(existsSync(join(rt.projectedSkillsDir(), 'extra-skill', 'SKILL.md'))).toBe(true)
  })

  test('prompt() injects Goal mode, triggers hidden continuation nudges, omits hidden prompts from sessionLog.getMessages(), and preserves assistant replies', async () => {
    const workspace = makeTempDir('p3-guard-ws-')
    const stateRoot = makeTempDir('p3-guard-state-')
    const sessionId = 'sess-guard-goal'
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_SESSION_ID: sessionId,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_FEATURE_FLAGS: 'goal_mode,reminders',
    }

    const activeGoal = makeGoal(sessionId)
    const calls: Array<{ prompt: string; append?: string }> = []
    const rt = new ClaudeCodeRuntime({
      cfg: loadHostConfig({ ...env, KORTIX_HARNESS: 'claude-code' }),
      sessionId,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        queryFn: ({ prompt, options }) => {
          calls.push({
            prompt,
            append: (options?.systemPrompt as { append?: string } | undefined)?.append,
          })
          const turnIndex = calls.length
          async function* stream(): AsyncGenerator<SDKMessage> {
            if (turnIndex === 1) {
              // First turn: no goal recording tool call -> triggers goal-mode hidden continuation.
              yield {
                type: 'assistant',
                message: { content: [{ type: 'text', text: 'Inspected workspace files.' }] },
              } as unknown as SDKMessage
              yield {
                type: 'result',
                subtype: 'success',
                is_error: false,
                result: 'Inspected workspace files.',
                uuid: '00000000-0000-0000-0000-000000000101',
                session_id: 'cc-guard-1',
              } as unknown as SDKMessage
              return
            }
            // Second turn (hidden continuation): records goal progress -> settles.
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: 'tc-goal-1',
                    name: 'Bash',
                    input: { command: 'kortix goals progress --summary "Inspected files"' },
                  },
                  { type: 'text', text: 'Recorded goal progress.' },
                ],
              },
            } as unknown as SDKMessage
            yield {
              type: 'user',
              message: {
                content: [{ type: 'tool_result', tool_use_id: 'tc-goal-1', content: 'recorded', is_error: false }],
              },
            } as unknown as SDKMessage
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'Recorded goal progress.',
              uuid: '00000000-0000-0000-0000-000000000102',
              session_id: 'cc-guard-1',
            } as unknown as SDKMessage
          }
          return stream()
        },
      },
    })
    cleanups.push(() => rt.stop())
    await rt.start()

    const turns = createExternalTurnService(() => rt, {
      fetchGoals: async () => [activeGoal],
      hasActiveReminder: async () => false,
    })

    const res = await turns.prompt(rt.rootId, {
      parts: [{ type: 'text', text: 'Work on the milestone' }],
    })
    expect(res.status).toBe(202)

    await waitFor(() => calls.length === 2 && !rt.busy())
    // Give the post-turn guard loop a tick to evaluate and settle after turn 2.
    await Bun.sleep(20)
    expect(calls).toHaveLength(2)

    expect(calls[0]?.append).toContain('## Goal mode')
    expect(calls[0]?.append).toContain('Deliver Phase 3 integration')
    expect(calls[1]?.prompt).toContain('[goal]')

    // User-visible session log omits the hidden continuation prompt while keeping both assistant turns.
    const visible = rt.sessionLog.getMessages()
    expect(visible.filter((m) => m.role === 'user').map((m) => (m.blocks[0] as { text?: string })?.text)).toEqual([
      'Work on the milestone',
    ])
    expect(visible.filter((m) => m.role === 'assistant')).toHaveLength(2)
    expect(visible.some((m) => JSON.stringify(m).includes('[goal]'))).toBe(false)
    expect(visible.some((m) => JSON.stringify(m).includes('Recorded goal progress.'))).toBe(true)

    const logRes = await turns.readLog({ threadId: null, afterSeq: null, beforeSeq: null, limit: 50 })
    expect(logRes.status).toBe(200)
    const logMessages = (logRes.body as { messages: Array<{ role: string }> }).messages
    expect(logMessages.filter((m) => m.role === 'user')).toHaveLength(1)
    expect(logMessages.filter((m) => m.role === 'assistant')).toHaveLength(2)
  })

  test('prompt() triggers hidden kortix-follow-through continuation on an open wait and omits hidden note from sessionLog', async () => {
    const workspace = makeTempDir('p3-ft-ws-')
    const stateRoot = makeTempDir('p3-ft-state-')
    const sessionId = 'sess-guard-ft'
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_SESSION_ID: sessionId,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_FEATURE_FLAGS: 'reminders',
    }

    const calls: string[] = []
    const rt = new ClaudeCodeRuntime({
      cfg: loadHostConfig({ ...env, KORTIX_HARNESS: 'claude-code' }),
      sessionId,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        queryFn: ({ prompt }) => {
          calls.push(prompt)
          const idx = calls.length
          async function* stream(): AsyncGenerator<SDKMessage> {
            const text = idx === 1 ? 'Done. Want me to check back tomorrow?' : '⏳ I will check tomorrow at 09:00.'
            yield { type: 'assistant', message: { content: [{ type: 'text', text }] } } as unknown as SDKMessage
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: text,
              uuid: `00000000-0000-0000-0000-00000000020${idx}`,
              session_id: 'cc-ft-1',
            } as unknown as SDKMessage
          }
          return stream()
        },
      },
    })
    cleanups.push(() => rt.stop())
    await rt.start()

    const turns = createExternalTurnService(() => rt, {
      hasActiveReminder: async () => false,
    })

    const res = await turns.prompt(rt.rootId, {
      parts: [{ type: 'text', text: 'Send the status update' }],
    })
    expect(res.status).toBe(202)
    await waitFor(() => calls.length === 2 && !rt.busy())
    await Bun.sleep(20)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toContain('[follow-through]')

    const visible = rt.sessionLog.getMessages()
    expect(visible.filter((m) => m.role === 'user')).toHaveLength(1)
    expect(visible.filter((m) => m.role === 'assistant')).toHaveLength(2)
    expect(visible.some((m) => JSON.stringify(m).includes('[follow-through]'))).toBe(false)
    expect(visible.some((m) => JSON.stringify(m).includes('I will check tomorrow at 09:00.'))).toBe(true)
  })

  test('claude-code canUseTool denies kortix goals stop on non-person (Goal wake) turns and allows it on human turns', async () => {
    const workspace = makeTempDir('p3-stop-ws-')
    const stateRoot = makeTempDir('p3-stop-state-')
    const sessionId = 'sess-guard-stop'
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_SESSION_ID: sessionId,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_FEATURE_FLAGS: 'goal_mode',
    }

    const permissionOutcomes: PermissionResult[] = []
    const appends: Array<string | undefined> = []
    const rt = new ClaudeCodeRuntime({
      cfg: loadHostConfig({ ...env, KORTIX_HARNESS: 'claude-code' }),
      sessionId,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        queryFn: ({ options }) => {
          appends.push((options?.systemPrompt as { append?: string } | undefined)?.append)
          const canUseTool: CanUseTool | undefined = options?.canUseTool
          async function* stream(): AsyncGenerator<SDKMessage> {
            if (canUseTool) {
              const res = await canUseTool(
                'Bash',
                { command: 'kortix goals stop --reason "done"' },
                {
                  signal: new AbortController().signal,
                  toolUseID: `tu-${permissionOutcomes.length + 1}`,
                  requestId: `req-${permissionOutcomes.length + 1}`,
                },
              )
              if (res) permissionOutcomes.push(res)
            }
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: 'tc-prog',
                    name: 'Bash',
                    input: { command: 'kortix goals progress --summary "checked"' },
                  },
                  { type: 'text', text: 'Handled turn.' },
                ],
              },
            } as unknown as SDKMessage
            yield {
              type: 'user',
              message: {
                content: [{ type: 'tool_result', tool_use_id: 'tc-prog', content: 'ok', is_error: false }],
              },
            } as unknown as SDKMessage
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'Handled turn.',
              uuid: '00000000-0000-0000-0000-000000000301',
              session_id: 'cc-stop-1',
            } as unknown as SDKMessage
          }
          return stream()
        },
      },
    })
    cleanups.push(() => rt.stop())
    await rt.start()
    rt.asks.setGrants(['Bash'])

    const turns = createExternalTurnService(() => rt, {
      fetchGoals: async () => [makeGoal(sessionId)],
    })

    // 1. Non-person turn (`Goal wake: ...`) must deny `kortix goals stop`
    const wakeRes = await turns.prompt(rt.rootId, {
      parts: [{ type: 'text', text: 'Goal wake: /drives/me/Goals/deliver-phase-3. Continue.' }],
    })
    expect(wakeRes.status).toBe(202)
    await waitFor(() => permissionOutcomes.length === 1 && !rt.busy())
    expect(appends[0]).toContain(NON_PERSON_GOAL_STOP_RULE)
    expect(permissionOutcomes[0]).toMatchObject({
      behavior: 'deny',
      message: expect.stringContaining('Only the person stops this goal'),
    })

    // 2. Human turn must allow `kortix goals stop`
    const humanRes = await turns.prompt(rt.rootId, {
      parts: [{ type: 'text', text: 'Please stop the goal now.' }],
    })
    expect(humanRes.status).toBe(202)
    await waitFor(() => permissionOutcomes.length === 2 && !rt.busy())
    expect(appends[1]).not.toContain(NON_PERSON_GOAL_STOP_RULE)
    expect(permissionOutcomes[1]).toMatchObject({
      behavior: 'allow',
    })
  })

  test('codex, deepseek-harness, and hermes runtimes expose workspace and forward hiddenNoteType to sessionLog', async () => {
    const workspace = makeTempDir('p3-all4-ws-')
    const stateRoot = makeTempDir('p3-all4-state-')
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
    }

    // Codex
    const cx = new CodexRuntime({
      cfg: loadHostConfig({ ...baseEnv, KORTIX_HARNESS: 'codex', KORTIX_CODEX_PATH: '/usr/bin/env' }),
      sessionId: 'sess-cx-p3',
      env: { ...baseEnv, KORTIX_HARNESS: 'codex', KORTIX_CODEX_PATH: '/usr/bin/env' },
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        createTransport: async () =>
          ({
            pid: 101,
            async sendRequest(method) {
              return method === 'thread/start' ? { thread: { id: 'cx-t-1' } } : {}
            },
            async sendNotification() {},
            async sendResponse() {},
            onNotification() {},
            onServerRequest() {},
            onExit() {},
            async close() {},
          }) satisfies CodexJsonRpcTransport,
      },
    })
    cleanups.push(() => cx.stop())
    await cx.start()
    expect(cx.workspace).toBeTruthy()
    await cx.admit({ messageId: 'm-cx-vis', parts: [{ type: 'text', text: 'visible' }], noReply: true })
    await cx.admit({ messageId: 'm-cx-hid', parts: [{ type: 'text', text: '[goal] hidden' }], noReply: true, hiddenNoteType: 'kortix-goal' })
    expect(cx.sessionLog.getMessages().map((m) => m.message_id)).toEqual(['m-cx-vis'])

    // DeepSeek Harness
    const dsh = new DeepSeekHarnessRuntime({
      cfg: loadHostConfig({ ...baseEnv, KORTIX_HARNESS: 'deepseek-harness', KORTIX_DSH_PATH: '/usr/bin/env' }),
      sessionId: 'sess-dsh-p3',
      env: { ...baseEnv, KORTIX_HARNESS: 'deepseek-harness', KORTIX_DSH_PATH: '/usr/bin/env' },
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        createTransport: async () =>
          ({
            pid: 102,
            async sendRequest() {
              return { sessionId: 'dsh-s-1' }
            },
            async sendNotification() {},
            async sendResponse() {},
            onEvent() {},
            onServerRequest() {},
            onExit() {},
            async close() {},
          }) satisfies DshTransport,
      },
    })
    cleanups.push(() => dsh.stop())
    await dsh.start()
    expect(dsh.workspace).toBeTruthy()
    await dsh.admit({ messageId: 'm-dsh-vis', parts: [{ type: 'text', text: 'visible' }], noReply: true })
    await dsh.admit({
      messageId: 'm-dsh-hid',
      parts: [{ type: 'text', text: '[follow-through] hidden' }],
      noReply: true,
      hiddenNoteType: 'kortix-follow-through',
    })
    expect(dsh.sessionLog.getMessages().map((m) => m.message_id)).toEqual(['m-dsh-vis'])

    // Hermes
    const hm = new HermesRuntime({
      cfg: loadHostConfig({ ...baseEnv, KORTIX_HARNESS: 'hermes', KORTIX_HERMES_PATH: '/usr/bin/env' }),
      sessionId: 'sess-hm-p3',
      env: { ...baseEnv, KORTIX_HARNESS: 'hermes', KORTIX_HERMES_PATH: '/usr/bin/env' },
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        createTransport: async () =>
          ({
            pid: 103,
            async sendRequest() {
              return { sessionId: 'hm-s-1' }
            },
            async sendNotification() {},
            async sendResponse() {},
            onNotification() {},
            onServerRequest() {},
            onExit() {},
            async close() {},
          }) satisfies HermesAcpTransport,
      },
    })
    cleanups.push(() => hm.stop())
    await hm.start()
    expect(hm.workspace).toBeTruthy()
    await hm.admit({ messageId: 'm-hm-vis', parts: [{ type: 'text', text: 'visible' }], noReply: true })
    await hm.admit({ messageId: 'm-hm-hid', parts: [{ type: 'text', text: '[goal] hidden' }], noReply: true, hiddenNoteType: 'kortix-goal' })
    expect(hm.sessionLog.getMessages().map((m) => m.message_id)).toEqual(['m-hm-vis'])
  })

  test('admitExternalInitialTurn routes through service.turns.prompt, preserves claim.messageId, runs guards + workflows.turnStarted, and throws on error status', async () => {
    const workspace = makeTempDir('p3-init-ws-')
    const stateRoot = makeTempDir('p3-init-state-')
    const sessionId = 'sess-init-turn'
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_SESSION_ID: sessionId,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_FEATURE_FLAGS: 'goal_mode',
    }

    const wf = createExternalWorkflowController({
      sessionId,
      directory: workspace,
      stateDir: join(stateRoot, 'workflows'),
      env,
      cloudTeam: false,
    })
    cleanups.push(() => wf.dispose())

    const turnStartedPrompts: string[] = []
    const origTurnStarted = wf.turnStarted.bind(wf)
    wf.turnStarted = (prompt: string) => {
      turnStartedPrompts.push(prompt)
      return origTurnStarted(prompt)
    }

    const bridge = new HarnessMcpBridge({
      sessionId,
      agentName: 'coder',
      directory: workspace,
      stateDir: join(stateRoot, 'mcp'),
      hostedTools: [],
      cloudTeam: false,
      workflows: wf,
      env,
    })
    cleanups.push(() => bridge.stop())
    await bridge.start()

    const captured: Array<{ prompt: string; append?: string }> = []
    const rt = new ClaudeCodeRuntime({
      cfg: loadHostConfig({ ...env, KORTIX_HARNESS: 'claude-code' }),
      sessionId,
      mcpBridge: bridge,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        queryFn: ({ prompt, options }) => {
          captured.push({
            prompt,
            append: (options?.systemPrompt as { append?: string } | undefined)?.append,
          })
          const turnIdx = captured.length
          async function* stream(): AsyncGenerator<SDKMessage> {
            if (turnIdx === 1) {
              yield {
                type: 'assistant',
                message: { content: [{ type: 'text', text: 'Initial step without goal progress.' }] },
              } as unknown as SDKMessage
              yield {
                type: 'result',
                subtype: 'success',
                is_error: false,
                result: 'Initial step without goal progress.',
                uuid: '00000000-0000-0000-0000-000000000401',
                session_id: 'cc-init-1',
              } as unknown as SDKMessage
              return
            }
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: 'tc-init-goal',
                    name: 'Bash',
                    input: { command: 'kortix goals progress --summary "boot turn tracked"' },
                  },
                  { type: 'text', text: 'Goal updated.' },
                ],
              },
            } as unknown as SDKMessage
            yield {
              type: 'user',
              message: {
                content: [{ type: 'tool_result', tool_use_id: 'tc-init-goal', content: 'ok', is_error: false }],
              },
            } as unknown as SDKMessage
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'Goal updated.',
              uuid: '00000000-0000-0000-0000-000000000402',
              session_id: 'cc-init-1',
            } as unknown as SDKMessage
          }
          return stream()
        },
      },
    })
    cleanups.push(() => rt.stop())
    await rt.start()

    const turns = createExternalTurnService(() => rt, {
      fetchGoals: async () => [makeGoal(sessionId)],
    })

    // 1. admitExternalInitialTurn forwards claim.messageId, claim.prompt, and claim.context via turns.prompt
    await admitExternalInitialTurn(
      { runtime: () => rt, turns },
      {
        messageId: 'msg-claim-init-1',
        prompt: 'Start working on the milestone',
        context: 'Boot context instructions.',
      },
    )

    await waitFor(() => captured.length === 2 && !rt.busy())
    await Bun.sleep(20)

    expect(turnStartedPrompts).toEqual(['Start working on the milestone'])
    expect(captured[0]?.prompt).toBe('Start working on the milestone')
    expect(captured[0]?.append).toContain('Boot context instructions.')
    expect(captured[0]?.append).toContain('## Goal mode')
    expect(captured[1]?.prompt).toContain('[goal]')

    const visibleUsers = rt.sessionLog.getMessages().filter((m) => m.role === 'user')
    expect(visibleUsers.map((m) => m.message_id)).toEqual(['msg-claim-init-1'])

    // 2. Also verify turns.prompt directly accepts `messageID` alias
    const aliasRes = await turns.prompt(rt.rootId, {
      messageID: 'msg-claim-alias-2',
      parts: [{ type: 'text', text: 'Second turn via messageID' }],
      noReply: true,
    })
    expect(aliasRes.status).toBe(202)
    expect(aliasRes.body).toEqual({ message_id: 'msg-claim-alias-2' })

    // 3. admitExternalInitialTurn throws when turns.prompt fails (e.g. empty prompt -> 400)
    await expect(
      admitExternalInitialTurn(
        { runtime: () => rt, turns },
        { messageId: 'msg-bad', prompt: '   ' },
      ),
    ).rejects.toThrow()
  })

  test('queued human turn during running Goal wake turn does not flip Turn 1 isPersonTurn or leak post-turn nudges', async () => {
    const workspace = makeTempDir('p3-race-ws-')
    const stateRoot = makeTempDir('p3-race-state-')
    const sessionId = 'sess-race-queue'
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_SESSION_ID: sessionId,
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      KORTIX_FEATURE_FLAGS: 'goal_mode,reminders',
    }

    let releaseTurn1Tool!: () => void
    const turn1ToolGate = new Promise<void>((resolve) => {
      releaseTurn1Tool = resolve
    })
    let notifyTurn1InFlight!: () => void
    const turn1InFlight = new Promise<void>((resolve) => {
      notifyTurn1InFlight = resolve
    })

    const capturedPrompts: string[] = []
    const permissionOutcomes: PermissionResult[] = []
    const rt = new ClaudeCodeRuntime({
      cfg: loadHostConfig({ ...env, KORTIX_HARNESS: 'claude-code' }),
      sessionId,
      env,
      hooks: {
        onTurnBegin: async () => {},
        onTurnEnd: async () => true,
        queryFn: ({ prompt, options }) => {
          capturedPrompts.push(prompt)
          const idx = capturedPrompts.length
          const canUseTool = options?.canUseTool
          async function* stream(): AsyncGenerator<SDKMessage> {
            if (idx === 1) {
              // Wait until the human turn is queued before calling `kortix goals stop`.
              notifyTurn1InFlight()
              await turn1ToolGate
            }
            if (canUseTool) {
              const res = await canUseTool(
                'Bash',
                { command: 'kortix goals stop --reason "trying to stop"' },
                {
                  signal: new AbortController().signal,
                  toolUseID: `tu-race-${idx}`,
                  requestId: `req-race-${idx}`,
                },
              )
              if (res) permissionOutcomes.push(res)
            }
            // Deliberately emit no `kortix goals progress` in Turn 1 so Turn 1 WOULD have nudged
            // if Turn 2 had not superseded it.
            yield {
              type: 'assistant',
              message: { content: [{ type: 'text', text: `Turn ${idx} finished.` }] },
            } as unknown as SDKMessage
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: `Turn ${idx} finished.`,
              uuid: `00000000-0000-0000-0000-00000000050${idx}`,
              session_id: 'cc-race-1',
            } as unknown as SDKMessage
          }
          return stream()
        },
      },
    })
    cleanups.push(() => rt.stop())
    await rt.start()
    rt.asks.setGrants(['Bash'])

    const turns = createExternalTurnService(() => rt, {
      fetchGoals: async () => [makeGoal(sessionId)],
      hasActiveReminder: async () => false,
    })

    // 1. Start non-person Turn 1 (`Goal wake: ...`)
    const wakeRes = await turns.prompt(rt.rootId, {
      messageId: 'msg-race-wake-1',
      parts: [{ type: 'text', text: 'Goal wake: /drives/me/Goals/deliver-phase-3. Continue.' }],
    })
    expect(wakeRes.status).toBe(202)
    await turn1InFlight

    // 2. Queue human Turn 2 while Turn 1 is actively in flight
    const humanRes = await turns.prompt(rt.rootId, {
      messageId: 'msg-race-human-2',
      parts: [{ type: 'text', text: 'Please stop the goal now.' }],
    })
    expect(humanRes.status).toBe(202)

    // 3. Unblock Turn 1 -> Turn 1 must STILL deny `kortix goals stop`, and Turn 1's guard loop
    //    must abort cleanly when Turn 2 supersedes it (never emitting a `[goal]` nudge for Turn 1).
    releaseTurn1Tool()
    await waitFor(() => capturedPrompts.length >= 2 && !rt.busy())
    await Bun.sleep(30)

    expect(permissionOutcomes[0]).toMatchObject({
      behavior: 'deny',
      message: expect.stringContaining('Only the person stops this goal'),
    })
    expect(permissionOutcomes[1]).toMatchObject({
      behavior: 'allow',
    })
    // Turn 1's guard loop was superseded by Turn 2, so only Turn 1, Turn 2, and any Turn 2 guard nudge ran —
    // Turn 1 never nudged in between Turn 1 and Turn 2.
    expect(capturedPrompts[0]).toContain('Goal wake:')
    expect(capturedPrompts[1]).toBe('Please stop the goal now.')
  })

  test('readLogMessage returns 404 for hidden guard prompts and command() returns 403 command_not_enabled for excluded agent', async () => {
    const workspace = makeTempDir('p3-polish-ws-')
    const stateRoot = makeTempDir('p3-polish-state-')
    const compiled: CompiledAgentSet = {
      default_agent: 'coder',
      agent: {
        coder: { mode: 'primary' },
        reviewer: { mode: 'primary' },
      },
      commands: {
        deploy: {
          description: 'Deploy build',
          template: 'Run deploy for $ARGUMENTS',
          agents: ['reviewer'],
        },
      },
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KORTIX_SESSION_ID: 'sess-polish-1',
      KORTIX_WORKSPACE: workspace,
      KORTIX_PROJECT_TARGET: workspace,
      KORTIX_RUNTIME_STATE_DIR: stateRoot,
      [COMPILED_AGENT_CONFIG_ENV]: JSON.stringify(compiled),
    }

    const sessionLog = new ExternalSessionLogAdapter({
      sessionId: 'sess-polish-1',
      rootThreadId: 'sess-polish-1',
      harness: 'claude-code',
      harnessVersion: '1.0.0',
    })
    sessionLog.recordUserPrompt({
      messageId: 'm-vis-1',
      text: 'Visible prompt',
    })
    sessionLog.recordUserPrompt({
      messageId: 'm-hid-1',
      text: '[goal] Hidden guard note',
      hiddenNoteType: 'kortix-goal',
    })

    const rt = makeStubRuntime({
      rootId: 'sess-polish-1',
      sessionLog,
      env,
      activeAgentName: () => 'coder',
    })
    const turns = createExternalTurnService(() => rt)

    const visMsgRes = await turns.readLogMessage('m-vis-1')
    expect(visMsgRes.status).toBe(200)

    const hidMsgRes = await turns.readLogMessage('m-hid-1')
    expect(hidMsgRes.status).toBe(404)

    const deniedCmdRes = await turns.command(rt.rootId, {
      name: 'deploy',
      arguments: 'prod',
      agent: 'coder',
    })
    expect(deniedCmdRes.status).toBe(403)
    expect(deniedCmdRes.body).toEqual({
      error: 'command_not_enabled',
      command: 'deploy',
      agent: 'coder',
    })

    const allowedCmdRes = await turns.command(rt.rootId, {
      name: 'deploy',
      arguments: 'staging',
      agent: 'reviewer',
    })
    expect(allowedCmdRes.status).toBe(202)
  })
})
