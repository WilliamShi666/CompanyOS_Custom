import { afterEach, describe, expect, test } from 'bun:test'
import { toV1 } from '@kortix/api-contract/session-log'
import { ExternalSessionLogAdapter } from '@/harness/shared/external-session-log'
import {
  FOLLOW_THROUGH_NOTE_TYPE,
  GOAL_NOTE_TYPE,
  HIDDEN_NOTE_TYPES,
  MAX_NUDGES,
  NON_PERSON_GOAL_STOP_RULE,
  REPLY_NOTE_TYPE,
  createExternalTurnGuardController,
  externalPromptOrigin,
  isHiddenNote,
  openWait,
  sessionLogMessagesToGuardMessages,
  setWakeUp,
  type ChatGoal,
} from '@/harness/shared/external-turn-guards'
import { resetKortixEventBusForTests, sessionLogEventBus } from '@/services/event-bus/kortix-event-bus'

afterEach(() => {
  resetKortixEventBusForTests()
})

const makeGoal = (patch: Partial<ChatGoal> = {}): ChatGoal => ({
  goal_id: 'goal-1',
  title: 'Ship parity milestone',
  state: 'active',
  slug: 'ship-parity',
  folder: '/Users/u1/Goals/ship-parity',
  owner_session_id: 'sess-1',
  paused_at: null,
  waiting_on: null,
  next_wake_at: null,
  criteria: [
    { id: 'c1', text: 'Implement turn guards', reported_met: false },
    { id: 'c2', text: 'Pass verification', verified: false },
  ],
  ...patch,
})

function makeAdapter(sessionId = 'sess-1'): ExternalSessionLogAdapter {
  return new ExternalSessionLogAdapter({
    sessionId,
    rootThreadId: sessionId,
    harness: 'claude-code',
    harnessVersion: '1.0.0',
  })
}

describe('sessionLogMessagesToGuardMessages', () => {
  test('converts user text, assistant text, and tool_call blocks with result.is_error', () => {
    const adapter = makeAdapter('sess-conv')
    const u1 = adapter.recordUserPrompt({ messageId: 'm_u1', text: 'Run checks and record goal progress' })
    const a1 = adapter.startAssistantMessage({ messageId: 'm_a1', replyTo: u1.message_id })
    adapter.appendTextDelta('sess-conv', a1.message_id, 'blk-t1', 'Running tool now.')
    adapter.upsertToolCall('sess-conv', a1.message_id, {
      callId: 'call-fail',
      name: 'Bash',
      input: { command: 'kortix goals progress --summary "first"' },
      status: 'running',
    })
    adapter.completeToolResult('sess-conv', a1.message_id, 'call-fail', {
      text: 'goal_conflict',
      isError: true,
    })
    adapter.upsertToolCall('sess-conv', a1.message_id, {
      callId: 'call-ok',
      name: 'mcp__kortix__kortix_schedules',
      input: { action: 'follow_up', text: 'check tomorrow' },
      status: 'running',
    })
    adapter.completeToolResult('sess-conv', a1.message_id, 'call-ok', {
      text: 'scheduled',
      isError: false,
    })
    adapter.completeAssistantMessage('sess-conv', a1.message_id, { status: 'complete' })

    const guardMessages = sessionLogMessagesToGuardMessages(adapter.getTurnMessagesSince(u1.message_id))
    expect(guardMessages).toEqual([
      { role: 'user', content: 'Run checks and record goal progress' },
      {
        role: 'assistant',
        content: [
          { type: 'text', id: 'blk-t1', text: 'Running tool now.' },
          {
            type: 'toolCall',
            id: 'call-fail',
            name: 'Bash',
            arguments: { command: 'kortix goals progress --summary "first"' },
          },
          {
            type: 'toolCall',
            id: 'call-ok',
            name: 'mcp__kortix__kortix_schedules',
            arguments: { action: 'follow_up', text: 'check tomorrow' },
          },
        ],
      },
      { role: 'toolResult', toolCallId: 'call-fail', isError: true },
      { role: 'toolResult', toolCallId: 'call-ok', isError: false },
    ])
  })
})

describe('MCP tool recognition in follow-through detectors', () => {
  const noWakeUp = async () => false

  test('setWakeUp and openWait recognize mcp__kortix__kortix_schedules without false positives', async () => {
    const adapter = makeAdapter('sess-mcp-sched')
    const u1 = adapter.recordUserPrompt({ messageId: 'm_u1', text: 'Email vendor and follow up' })
    const a1 = adapter.startAssistantMessage({ messageId: 'm_a1', replyTo: u1.message_id })
    adapter.upsertToolCall('sess-mcp-sched', a1.message_id, {
      callId: 'c1',
      name: 'Bash',
      input: { command: 'kortix connectors call mail send_email {}' },
      status: 'complete',
      result: { content: [{ type: 'text', text: 'sent' }], is_error: false },
    })
    adapter.upsertToolCall('sess-mcp-sched', a1.message_id, {
      callId: 'c2',
      name: 'mcp__kortix__kortix_schedules',
      input: { action: 'follow_up', text: 'Check reply tomorrow' },
      status: 'complete',
      result: { content: [{ type: 'text', text: 'ok' }], is_error: false },
    })
    adapter.appendTextDelta('sess-mcp-sched', a1.message_id, 't1', "⏳ I'll check tomorrow morning.")
    adapter.completeAssistantMessage('sess-mcp-sched', a1.message_id, { status: 'complete' })

    const guardMsgs = sessionLogMessagesToGuardMessages(adapter.getTurnMessagesSince(u1.message_id))
    expect(setWakeUp(guardMsgs)).toBe(true)
    expect(await openWait(guardMsgs, noWakeUp)).toBeNull()
  })

  test('failed mcp__kortix__kortix_schedules does not close an open wait', async () => {
    const run = [
      { role: 'user', content: 'Check tomorrow' },
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'c1',
            name: 'mcp__kortix__kortix_schedules',
            arguments: { action: 'follow_up', text: 'check' },
          },
          { type: 'text', text: "⏳ I'll check tomorrow morning." },
        ],
      },
      { role: 'toolResult', toolCallId: 'c1', isError: true },
    ]
    expect(await openWait(run, noWakeUp)).toMatchObject({ kind: 'promise' })
  })

  test('openWait recognizes mcp__kortix__kortix_agent, mcp__kortix__kortix_workflow, and mcp__kortix__kortix_send_message as delegating', async () => {
    for (const toolName of [
      'kortix_agent',
      'mcp__kortix__kortix_agent',
      'kortix_workflow',
      'mcp__kortix__kortix_workflow',
      'kortix_send_message',
      'mcp__kortix__kortix_send_message',
    ]) {
      const run = [
        { role: 'user', content: 'Delegate this work' },
        {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'c1', name: toolName, arguments: { name: 'worker' } },
            { type: 'text', text: "⏳ I've delegated this. I'll report back tomorrow when it finishes." },
          ],
        },
      ]
      expect(await openWait(run, noWakeUp)).toBeNull()
    }
  })

  test('openWait still catches unscheduled offers, promises, and outward actions', async () => {
    expect(
      await openWait(
        [
          { role: 'user', content: 'Send email' },
          { role: 'assistant', content: [{ type: 'text', text: 'Sent. Want me to check for a reply tomorrow?' }] },
        ],
        noWakeUp,
      ),
    ).toMatchObject({ kind: 'offer' })

    expect(
      await openWait(
        [
          { role: 'user', content: 'Send email' },
          {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'c1', name: 'Bash', arguments: { command: 'kortix connectors call mail send_email {}' } },
              { type: 'text', text: 'Email sent.' },
            ],
          },
        ],
        noWakeUp,
      ),
    ).toEqual({ kind: 'acted', actions: ['mail.send_email'] })
  })
})

describe('ExternalTurnGuardController', () => {
  test('externalPromptOrigin classifies peer, reminder/trigger, notice, and human turns', () => {
    expect(externalPromptOrigin('hello world')).toBe('human')
    expect(
      externalPromptOrigin(
        '[message from reviewer · session 1234abcd · #m_1]\n\nplease check\n\n---\nThis comes from another Kortix session',
      ),
    ).toBe('peer')
    expect(externalPromptOrigin('[REMINDER reminder.0123456789ab — recurring]\nGoal wake: ...')).toBe('trigger')
    expect(externalPromptOrigin('<trigger_event>{"type":"cron"}</trigger_event>')).toBe('trigger')
    expect(
      externalPromptOrigin(
        'A background subagent you started has finished. This message is from the platform, not from the user.',
      ),
    ).toBe('notice')
  })

  test('prepareTurn injects Goal mode section and non-person stop warning on Goal wake turns', async () => {
    const controller = createExternalTurnGuardController({
      env: { KORTIX_FEATURE_FLAGS: 'goal_mode,reminders' },
      sessionId: 'sess-1',
      isChildSession: false,
      fetchGoals: async () => [makeGoal()],
      hasActiveReminder: async () => false,
    })

    const humanPrep = await controller.prepareTurn('Continue working on the parity goal')
    expect(humanPrep.isPersonTurn).toBe(true)
    expect(humanPrep.extraSystem).toContain('## Goal mode')
    expect(humanPrep.extraSystem).toContain('Ship parity milestone')
    expect(humanPrep.extraSystem).not.toContain(NON_PERSON_GOAL_STOP_RULE)

    const wakePrep = await controller.prepareTurn('Goal wake: /drives/me/Goals/ship-parity. Run one wake.')
    expect(wakePrep.isPersonTurn).toBe(false)
    expect(wakePrep.extraSystem).toContain('## Goal mode')
    expect(wakePrep.extraSystem).toContain(NON_PERSON_GOAL_STOP_RULE)
  })

  test('checkToolCall refuses kortix goals stop on non-person turns and allows it on human turns', async () => {
    const controller = createExternalTurnGuardController({
      env: { KORTIX_FEATURE_FLAGS: 'goals' },
      sessionId: 'sess-1',
      isChildSession: false,
      fetchGoals: async () => [makeGoal()],
    })

    await controller.prepareTurn('Goal wake: /drives/me/Goals/ship-parity.')
    expect(controller.checkToolCall({ command: 'kortix goals stop --reason "done"' })).toContain(
      'Only the person stops this goal',
    )
    expect(controller.checkToolCall({ command: 'kortix goals progress --summary "worked"' })).toBeNull()

    await controller.prepareTurn('Please stop the goal now.')
    expect(controller.checkToolCall({ command: 'kortix goals stop --reason "person asked"' })).toBeNull()
  })

  test('evaluateAfterTurn nudges up to MAX_NUDGES=3, stops early on zero-tool nudge, and settles once progress succeeds', async () => {
    const goalState = makeGoal({ owner_session_id: 'sess-max' })
    const controller = createExternalTurnGuardController({
      env: { KORTIX_FEATURE_FLAGS: 'goal_mode,reminders' },
      sessionId: 'sess-max',
      isChildSession: false,
      fetchGoals: async () => [goalState],
      hasActiveReminder: async () => false,
    })

    // Case 1: Nudges up to MAX_NUDGES=3 when each nudged step runs a non-recording tool.
    await controller.prepareTurn('Work on goal')
    const adapter1 = makeAdapter('sess-max')
    const u1 = adapter1.recordUserPrompt({ messageId: 'u1', text: 'Work on goal' })
    const state1 = controller.createRunState()

    for (let step = 0; step < MAX_NUDGES; step++) {
      const a = adapter1.startAssistantMessage({ messageId: `a_${step}`, replyTo: u1.message_id })
      adapter1.upsertToolCall('sess-max', a.message_id, {
        callId: `c_${step}`,
        name: 'Bash',
        input: { command: 'ls -la' },
        status: 'complete',
        result: { content: [{ type: 'text', text: 'ok' }], is_error: false },
      })
      adapter1.appendTextDelta('sess-max', a.message_id, `t_${step}`, 'Checked workspace.')
      adapter1.completeAssistantMessage('sess-max', a.message_id, { status: 'complete' })

      const nudge = await controller.evaluateAfterTurn(adapter1.getTurnMessagesSince(u1.message_id), state1)
      expect(nudge).not.toBeNull()
      expect(nudge!.hiddenNoteType).toBe(GOAL_NOTE_TYPE)
      expect(nudge!.prompt).toContain('[goal]')
      adapter1.recordUserPrompt({
        messageId: `hidden_${step}`,
        text: nudge!.prompt,
        hiddenNoteType: nudge!.hiddenNoteType,
      })
    }
    expect(state1.goalNudges).toBe(MAX_NUDGES)

    // 4th step still has no goal progress, but MAX_NUDGES=3 has been reached so it settles.
    const aFinal = adapter1.startAssistantMessage({ messageId: 'a_final', replyTo: u1.message_id })
    adapter1.upsertToolCall('sess-max', aFinal.message_id, {
      callId: 'c_final',
      name: 'Bash',
      input: { command: 'ls' },
      status: 'complete',
      result: { content: [{ type: 'text', text: 'ok' }], is_error: false },
    })
    adapter1.completeAssistantMessage('sess-max', aFinal.message_id, { status: 'complete' })
    expect(await controller.evaluateAfterTurn(adapter1.getTurnMessagesSince(u1.message_id), state1)).toBeNull()

    // Case 2: Stops early when a nudged step uses 0 tools.
    const adapter2 = makeAdapter('sess-max')
    const u2 = adapter2.recordUserPrompt({ messageId: 'u2', text: 'Work on goal' })
    const state2 = controller.createRunState()
    const b1 = adapter2.startAssistantMessage({ messageId: 'b1', replyTo: u2.message_id })
    adapter2.appendTextDelta('sess-max', b1.message_id, 'bt1', 'I am stuck.')
    adapter2.completeAssistantMessage('sess-max', b1.message_id, { status: 'complete' })

    const firstNudge = await controller.evaluateAfterTurn(adapter2.getTurnMessagesSince(u2.message_id), state2)
    expect(firstNudge?.hiddenNoteType).toBe(GOAL_NOTE_TYPE)
    expect(state2.goalNudges).toBe(1)

    adapter2.recordUserPrompt({
      messageId: 'hidden_b1',
      text: firstNudge!.prompt,
      hiddenNoteType: firstNudge!.hiddenNoteType,
    })
    const b2 = adapter2.startAssistantMessage({ messageId: 'b2', replyTo: u2.message_id })
    adapter2.appendTextDelta('sess-max', b2.message_id, 'bt2', 'Still stuck without tools.')
    adapter2.completeAssistantMessage('sess-max', b2.message_id, { status: 'complete' })

    expect(await controller.evaluateAfterTurn(adapter2.getTurnMessagesSince(u2.message_id), state2)).toBeNull()
    expect(state2.goalNudges).toBe(1)

    // Case 3: Stops immediately once `kortix goals progress` succeeds.
    const adapter3 = makeAdapter('sess-max')
    const u3 = adapter3.recordUserPrompt({ messageId: 'u3', text: 'Record goal progress' })
    const state3 = controller.createRunState()
    const c1 = adapter3.startAssistantMessage({ messageId: 'c1', replyTo: u3.message_id })
    adapter3.appendTextDelta('sess-max', c1.message_id, 'ct1', 'Done.')
    adapter3.completeAssistantMessage('sess-max', c1.message_id, { status: 'complete' })

    const nudge3 = await controller.evaluateAfterTurn(adapter3.getTurnMessagesSince(u3.message_id), state3)
    expect(nudge3?.hiddenNoteType).toBe(GOAL_NOTE_TYPE)
    adapter3.recordUserPrompt({
      messageId: 'hidden_c1',
      text: nudge3!.prompt,
      hiddenNoteType: nudge3!.hiddenNoteType,
    })

    const c2 = adapter3.startAssistantMessage({ messageId: 'c2', replyTo: u3.message_id })
    adapter3.upsertToolCall('sess-max', c2.message_id, {
      callId: 'gc1',
      name: 'Bash',
      input: { command: 'kortix goals progress --summary "Implemented guards"' },
      status: 'complete',
      result: { content: [{ type: 'text', text: 'recorded' }], is_error: false },
    })
    adapter3.appendTextDelta('sess-max', c2.message_id, 'ct2', 'Recorded progress.')
    adapter3.completeAssistantMessage('sess-max', c2.message_id, { status: 'complete' })

    expect(await controller.evaluateAfterTurn(adapter3.getTurnMessagesSince(u3.message_id), state3)).toBeNull()
  })

  test('evaluateAfterTurn nudges at most 1x for follow-through when no reminder is active, and settles when reminder exists', async () => {
    let activeReminder = false
    const controller = createExternalTurnGuardController({
      env: { KORTIX_FEATURE_FLAGS: 'reminders' },
      sessionId: 'sess-ft',
      isChildSession: false,
      hasActiveReminder: async () => activeReminder,
    })

    await controller.prepareTurn('Email the client')
    const adapter = makeAdapter('sess-ft')
    const u1 = adapter.recordUserPrompt({ messageId: 'u1', text: 'Email the client' })
    const a1 = adapter.startAssistantMessage({ messageId: 'a1', replyTo: u1.message_id })
    adapter.upsertToolCall('sess-ft', a1.message_id, {
      callId: 'c1',
      name: 'Bash',
      input: { command: 'kortix connectors call mail send_email {}' },
      status: 'complete',
      result: { content: [{ type: 'text', text: 'sent' }], is_error: false },
    })
    adapter.appendTextDelta('sess-ft', a1.message_id, 't1', 'Email sent.')
    adapter.completeAssistantMessage('sess-ft', a1.message_id, { status: 'complete' })

    const state = controller.createRunState()
    const first = await controller.evaluateAfterTurn(adapter.getTurnMessagesSince(u1.message_id), state)
    expect(first?.hiddenNoteType).toBe(FOLLOW_THROUGH_NOTE_TYPE)
    expect(first?.prompt).toContain('[follow-through]')
    expect(state.followThroughNudged).toBe(true)

    // Second evaluation in the same run must not nudge again.
    expect(await controller.evaluateAfterTurn(adapter.getTurnMessagesSince(u1.message_id), state)).toBeNull()

    // With an active reminder, an outward action settles immediately without nudging.
    activeReminder = true
    const stateWithReminder = controller.createRunState()
    expect(
      await controller.evaluateAfterTurn(adapter.getTurnMessagesSince(u1.message_id), stateWithReminder),
    ).toBeNull()
    expect(stateWithReminder.followThroughNudged).toBe(false)
  })

  test('child sessions disable both goal-mode and follow-through guards completely', async () => {
    const controller = createExternalTurnGuardController({
      env: { KORTIX_FEATURE_FLAGS: 'goal_mode,goals,reminders' },
      sessionId: 'sess-child',
      isChildSession: true,
      fetchGoals: async () => [makeGoal({ owner_session_id: 'sess-child' })],
      hasActiveReminder: async () => false,
    })

    expect(controller.goalModeEnabled).toBe(false)
    expect(controller.followThroughEnabled).toBe(false)

    const prep = await controller.prepareTurn('Goal wake: /drives/me/Goals/ship-parity.')
    expect(prep).toEqual({
      extraSystem: null,
      isPersonTurn: false,
      origin: 'human',
      hasTriggerTag: false,
    })
    expect(controller.checkToolCall({ command: 'kortix goals stop --reason "x"' })).toBeNull()

    const adapter = makeAdapter('sess-child')
    const u1 = adapter.recordUserPrompt({ messageId: 'u1', text: 'Email vendor' })
    const a1 = adapter.startAssistantMessage({ messageId: 'a1', replyTo: u1.message_id })
    adapter.appendTextDelta('sess-child', a1.message_id, 't1', 'Want me to check tomorrow?')
    adapter.completeAssistantMessage('sess-child', a1.message_id, { status: 'complete' })

    const state = controller.createRunState()
    expect(await controller.evaluateAfterTurn(adapter.getTurnMessagesSince(u1.message_id), state)).toBeNull()
  })
})

describe('ExternalSessionLogAdapter hidden-note filtering', () => {
  test('filters hidden guard prompts from exported logs, toV1, readPage, and live events while keeping assistant replies', async () => {
    const publishedIds: string[] = []
    const sub = sessionLogEventBus().subscribe(
      (ev) => {
        if (ev.type === 'log.message') {
          const payload = ev.payload as { message?: { message_id?: string } }
          if (payload.message?.message_id) publishedIds.push(payload.message.message_id)
        }
      },
      { since: null, epoch: null },
    )

    try {
      const adapter = makeAdapter('sess-hidden')
      const u1 = adapter.recordUserPrompt({ messageId: 'msg_u1', text: 'Pay invoice and track it' })
      const a1 = adapter.startAssistantMessage({ messageId: 'msg_a1', replyTo: u1.message_id })
      adapter.appendTextDelta('sess-hidden', a1.message_id, 't1', 'Paid.')
      adapter.completeAssistantMessage('sess-hidden', a1.message_id, { status: 'complete' })

      const hiddenGoal = adapter.recordUserPrompt({
        messageId: 'msg_hidden_goal',
        text: '[goal] Goal "Pay invoice" is active...',
        hiddenNoteType: 'kortix-goal',
      })
      const a2 = adapter.startAssistantMessage({ messageId: 'msg_a2', replyTo: u1.message_id })
      adapter.upsertToolCall('sess-hidden', a2.message_id, {
        callId: 'tc_goal',
        name: 'Bash',
        input: { command: 'kortix goals progress --summary "paid"' },
        status: 'complete',
        result: { content: [{ type: 'text', text: 'ok' }], is_error: false },
      })
      adapter.appendTextDelta('sess-hidden', a2.message_id, 't2', 'Recorded goal progress.')
      adapter.completeAssistantMessage('sess-hidden', a2.message_id, { status: 'complete' })

      const hiddenFollow = adapter.recordUserPrompt({
        messageId: 'msg_hidden_follow',
        text: '[follow-through] Set wake-up...',
        hiddenNoteType: 'kortix-follow-through',
      })
      const a3 = adapter.startAssistantMessage({ messageId: 'msg_a3', replyTo: u1.message_id })
      adapter.upsertToolCall('sess-hidden', a3.message_id, {
        callId: 'tc_sched',
        name: 'mcp__kortix__kortix_schedules',
        input: { action: 'follow_up', text: 'Check confirmation' },
        status: 'complete',
        result: { content: [{ type: 'text', text: 'set' }], is_error: false },
      })
      adapter.appendTextDelta('sess-hidden', a3.message_id, 't3', '⏳ I will check tomorrow.')
      adapter.completeAssistantMessage('sess-hidden', a3.message_id, { status: 'complete' })

      // Live stream never published hidden prompt messages, while assistant replies streamed normally.
      expect(publishedIds).not.toContain(hiddenGoal.message_id)
      expect(publishedIds).not.toContain(hiddenFollow.message_id)
      expect(publishedIds).toContain(u1.message_id)
      expect(publishedIds).toContain(a2.message_id)
      expect(publishedIds).toContain(a3.message_id)

      // Snapshot log, toV1, readPage, changes, getMessages, and getLastUserPromptMessage exclude hidden notes.
      const snapshot = adapter.buildSnapshotLog()
      const snapshotIds = snapshot.threads[0]!.messages.map((m) => m.message_id)
      expect(snapshotIds).toEqual(['msg_u1', 'msg_a1', 'msg_a2', 'msg_a3'])

      const v1Ids = toV1(snapshot).rows.map((r) => r.info.id)
      expect(v1Ids).toEqual(['msg_u1', 'msg_a1', 'msg_a2', 'msg_a3'])

      const page = adapter.readPage({ threadId: null, afterSeq: null, beforeSeq: null, limit: 50 })
      expect(page?.messages.map((m) => m.message_id)).toEqual(['msg_u1', 'msg_a1', 'msg_a2', 'msg_a3'])

      const changes = await adapter.changes([])
      expect(changes.messages.map((m) => m.message.message_id)).toEqual(['msg_u1', 'msg_a1', 'msg_a2', 'msg_a3'])

      expect(adapter.getMessages().map((m) => m.message_id)).toEqual(['msg_u1', 'msg_a1', 'msg_a2', 'msg_a3'])
      expect(adapter.getLastUserPromptMessage()?.message_id).toBe('msg_u1')
      expect(adapter.live('sess-hidden', hiddenGoal.message_id)).toBeNull()
      expect(adapter.live('sess-hidden', hiddenFollow.message_id)).toBeNull()

      const held = await adapter.held()
      expect(held?.has(hiddenGoal.message_id)).toBe(false)
      expect(held?.has(hiddenFollow.message_id)).toBe(false)
      expect(held?.has('msg_a2')).toBe(true)

      // getTurnMessagesSince includes the original user prompt and all assistant turns (including hidden nudge turns' tool calls).
      const turnMessages = adapter.getTurnMessagesSince('msg_u1')
      expect(turnMessages.map((m) => m.message_id)).toEqual(['msg_u1', 'msg_a1', 'msg_a2', 'msg_a3'])

      // getTurnMessagesSince stops before any subsequent visible user message.
      const u2 = adapter.recordUserPrompt({ messageId: 'msg_u2', text: 'Next human turn' })
      const a4 = adapter.startAssistantMessage({ messageId: 'msg_a4', replyTo: u2.message_id })
      adapter.appendTextDelta('sess-hidden', a4.message_id, 't4', 'Second turn reply.')
      adapter.completeAssistantMessage('sess-hidden', a4.message_id, { status: 'complete' })
      expect(adapter.getTurnMessagesSince('msg_u1').map((m) => m.message_id)).toEqual([
        'msg_u1',
        'msg_a1',
        'msg_a2',
        'msg_a3',
      ])
      expect(adapter.getTurnMessagesSince('msg_u2').map((m) => m.message_id)).toEqual(['msg_u2', 'msg_a4'])
    } finally {
      sub.unsubscribe()
    }
  })

  test('TurnGuardRunState isolates per-turn origin/hasTriggerTag and prepareTurn({ activate: false }) preserves running turn isPersonTurn', async () => {
    const controller = createExternalTurnGuardController({
      env: { KORTIX_FEATURE_FLAGS: 'goal_mode,reminders' },
      sessionId: 'sess-iso',
      isChildSession: false,
      fetchGoals: async () => [makeGoal({ owner_session_id: 'sess-iso' })],
      hasActiveReminder: async () => false,
    })

    // Turn 1: non-person Goal wake + trigger event tag (follow-through suppressed, stop refused)
    const prep1 = await controller.prepareTurn('<trigger_event>{"k":1}</trigger_event>\nGoal wake: continue')
    const state1 = controller.createRunState(prep1)
    expect(controller.checkToolCall({ command: 'kortix goals stop --reason "x"' })).toContain(
      'Only the person stops this goal',
    )

    // Turn 2: human prompt prepared while Turn 1 is still active (activate: false)
    const prep2 = await controller.prepareTurn('Please stop the goal', { activate: false })
    expect(prep2.isPersonTurn).toBe(true)
    // Turn 1's active checkToolCall MUST remain non-person until Turn 2 activates
    expect(controller.checkToolCall({ command: 'kortix goals stop --reason "x"' })).toContain(
      'Only the person stops this goal',
    )

    // Turn 1's evaluateAfterTurn still uses Turn 1's trigger tag (so follow-through does not nudge)
    const adapter = makeAdapter('sess-iso')
    const u1 = adapter.recordUserPrompt({ messageId: 'iso_u1', text: '<trigger_event>{"k":1}</trigger_event>\nGoal wake: continue' })
    const a1 = adapter.startAssistantMessage({ messageId: 'iso_a1', replyTo: u1.message_id })
    adapter.upsertToolCall('sess-iso', a1.message_id, {
      callId: 'iso_c1',
      name: 'Bash',
      input: { command: 'kortix goals progress --summary "ok"' },
      status: 'complete',
      result: { content: [{ type: 'text', text: 'ok' }], is_error: false },
    })
    adapter.appendTextDelta('sess-iso', a1.message_id, 'iso_t1', 'Want me to check tomorrow?')
    adapter.completeAssistantMessage('sess-iso', a1.message_id, { status: 'complete' })
    expect(await controller.evaluateAfterTurn(adapter.getTurnMessagesSince(u1.message_id), state1)).toBeNull()

    // Once Turn 2 activates, checkToolCall allows stop
    controller.setActiveTurnIsPerson(prep2.isPersonTurn)
    expect(controller.checkToolCall({ command: 'kortix goals stop --reason "x"' })).toBeNull()
  })

  test('isHiddenNote and HIDDEN_NOTE_TYPES hide REPLY_NOTE_TYPE (kortix-reply)', () => {
    expect(REPLY_NOTE_TYPE).toBe('kortix-reply')
    expect(HIDDEN_NOTE_TYPES.has(REPLY_NOTE_TYPE)).toBe(true)
    expect(isHiddenNote({ type: 'custom_message', customType: REPLY_NOTE_TYPE })).toBe(true)
    expect(isHiddenNote({ type: 'custom_message', customType: FOLLOW_THROUGH_NOTE_TYPE })).toBe(true)
    expect(isHiddenNote({ type: 'custom_message', customType: GOAL_NOTE_TYPE })).toBe(true)
    expect(isHiddenNote({ type: 'custom_message', customType: 'other' })).toBe(false)
  })
})
