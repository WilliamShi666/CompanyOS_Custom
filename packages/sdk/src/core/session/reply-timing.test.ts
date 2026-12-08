import { beforeEach, expect, test } from 'bun:test';
import type { SessionLogMessage } from '../session-log/types';
import { createReplyTimer } from './reply-timing';

/** A clock the test moves by hand. */
let nowMs = 0;
let reports: Array<{ projectId: string; sessionId: string; body: Record<string, unknown> }> = [];
const timer = () =>
  createReplyTimer({
    now: () => nowMs,
    report: async (projectId, sessionId, body) => {
      reports.push({ projectId, sessionId, body: { ...body } });
    },
  });

beforeEach(() => {
  nowMs = 1_000;
  reports = [];
});

const message = (over: Partial<SessionLogMessage>): SessionLogMessage =>
  ({
    message_id: 'm', thread_id: 't', seq: 1, role: 'assistant', kind: 'turn', status: 'streaming', in_context: true,
    model: null, usage: null, finish: null, error: null, created_at: '', completed_at: null, producer: {}, blocks: [],
    ...over,
  }) as SessionLogMessage;
const userMessage = (id: string, seq: number) => message({ message_id: id, role: 'user', seq, blocks: [{ id: 'b', type: 'text', text: 'hi' }] });
const reply = (seq: number, blocks: SessionLogMessage['blocks'], replyTo: string | null = null) =>
  message({ message_id: `a${seq}`, seq, reply_to: replyTo, blocks });

test('a running-session prompt reports send, post and visible once its reply shows text', () => {
  const t = timer();
  nowMs = 1_150; // the POST just answered
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, requestAtMs: 1_020 });

  nowMs = 2_000;
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: '' }])]);
  expect(reports).toHaveLength(0); // an empty block shows nothing yet

  nowMs = 2_400;
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'Hel' }])]);
  expect(reports).toEqual([
    { projectId: 'P', sessionId: 'S', body: { message_id: 'msg_1', client_send_ms: 20, client_post_ms: 130, client_visible_ms: 1_400 } },
  ]);

  nowMs = 3_000;
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'Hello' }])]);
  expect(reports).toHaveLength(1); // once
});

test("an earlier turn's reply is not this prompt's reply", () => {
  const t = timer();
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_2', enterAtMs: 1_000 });
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'old answer' }])]);
  expect(reports).toHaveLength(0);
  t.observe('S', [
    userMessage('msg_1', 1),
    reply(2, [{ id: 'r', type: 'text', text: 'old answer' }]),
    userMessage('msg_2', 3),
    reply(4, [{ id: 'k', type: 'reasoning', text: 'thinking' }]),
  ]);
  expect(reports.map((r) => r.body.message_id)).toEqual(['msg_2']);
});

test('a reply that names the prompt counts even when the user message was re-minted', () => {
  const t = timer();
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_arrival', enterAtMs: 1_000 });
  nowMs = 1_800;
  t.observe('S', [userMessage('msg_delivered', 1), reply(2, [{ id: 'c', type: 'tool_call' } as never], 'msg_arrival')]);
  expect(reports[0]?.body).toEqual({ message_id: 'msg_arrival', client_visible_ms: 800 });
});

test("a new session's first prompt is reported as first, from the first assistant content", () => {
  const t = timer();
  nowMs = 1_300;
  t.start({ projectId: 'P', sessionId: 'S', first: true, enterAtMs: 1_000, requestAtMs: 1_005 });
  nowMs = 6_000;
  t.observe('OTHER', [reply(1, [{ id: 'r', type: 'text', text: 'x' }])]);
  expect(reports).toHaveLength(0); // another session
  t.observe('S', [userMessage('msg_reminted', 1), reply(2, [{ id: 'r', type: 'text', text: 'ready' }])]);
  expect(reports[0]?.body).toEqual({ first: true, client_send_ms: 5, client_post_ms: 295, client_visible_ms: 5_000 });
});

test('a prompt whose reply never shows is dropped after 10 minutes, and a failed report never throws', async () => {
  const failing = createReplyTimer({ now: () => nowMs, report: async () => Promise.reject(new Error('404')) });
  failing.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000 });
  failing.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'ok' }])]);
  await Promise.resolve();
  const throwing = createReplyTimer({ now: () => nowMs, report: () => { throw new Error('sync'); } });
  throwing.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000 });
  throwing.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'ok' }])]);

  const t = timer();
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_late', enterAtMs: 1_000 });
  nowMs = 1_000 + 10 * 60_000 + 1;
  t.observe('S', [userMessage('msg_late', 1), reply(2, [{ id: 'r', type: 'text', text: 'late' }])]);
  expect(reports).toHaveLength(0);
});

test('a re-minted prompt (its echo and reply carry a new id) takes the next new reply', () => {
  const t = timer();
  const earlier = [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'old answer' }])];
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_arrival', enterAtMs: 1_000, messages: earlier });
  nowMs = 4_000;
  t.observe('S', [...earlier, userMessage('msg_delivered', 3), reply(4, [{ id: 'r', type: 'text', text: 'new' }], 'msg_delivered')]);
  expect(reports.map((r) => r.body)).toEqual([{ message_id: 'msg_arrival', client_visible_ms: 3_000 }]);
});

test('two queued re-minted prompts take the new replies in order, never the same one twice', () => {
  const t = timer();
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_x', enterAtMs: 1_000, messages: [] });
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_y', enterAtMs: 1_100, messages: [] });
  nowMs = 3_000;
  const first = [userMessage('new_x', 1), reply(2, [{ id: 'r', type: 'text', text: 'to x' }], 'new_x')];
  t.observe('S', first);
  expect(reports.map((r) => r.body.message_id)).toEqual(['msg_x']);
  nowMs = 3_500;
  t.observe('S', first);
  expect(reports).toHaveLength(1); // x's reply is not y's
  nowMs = 5_000;
  t.observe('S', [...first, userMessage('new_y', 3), reply(4, [{ id: 'r', type: 'text', text: 'to y' }], 'new_y')]);
  expect(reports.map((r) => [r.body.message_id, r.body.client_visible_ms])).toEqual([['msg_x', 2_000], ['msg_y', 3_900]]);
});

test('a start that names neither the prompt nor first is ignored and takes no reply', () => {
  const t = timer();
  t.start({ projectId: 'P', sessionId: 'S', enterAtMs: 1_000, messages: [] });
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_b', enterAtMs: 1_100, messages: [] });
  nowMs = 2_000;
  t.observe('S', [userMessage('new_b', 1), reply(2, [{ id: 'r', type: 'text', text: 'hi' }], 'new_b')]);
  expect(reports.map((r) => r.body.message_id)).toEqual(['msg_b']);
});

test('request steps on a clock that ran backwards are left out, never negative', () => {
  const t = timer();
  nowMs = 1_100;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, requestAtMs: 900, answeredAtMs: 1_050 });
  nowMs = 1_500;
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'ok' }])]);
  expect(reports[0]?.body).toEqual({ message_id: 'msg_1', client_visible_ms: 500 });
});
