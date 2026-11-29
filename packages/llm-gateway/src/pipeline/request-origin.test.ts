import { describe, expect, test } from 'bun:test';
import { parseTraceparent, readRequestOrigin } from './request-origin';

const headers = (values: Record<string, string>) => (name: string) => values[name] ?? null;

describe('readRequestOrigin', () => {
  test('reads the message, turn, thread, harness, and trace ids', () => {
    expect(
      readRequestOrigin(
        headers({
          'x-kortix-message-id': 'msg_019a4f3c2b1dAbCdEfGhIjKlMn',
          'x-kortix-turn-id': 'msg_019a4f3c2a00ZyXwVuTsRqPoNm',
          'x-kortix-thread-id': 'ses_pi0123456789abcdef01234567',
          'x-kortix-harness': 'claude-code',
          traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        }),
      ),
    ).toEqual({
      messageId: 'msg_019a4f3c2b1dAbCdEfGhIjKlMn',
      turnId: 'msg_019a4f3c2a00ZyXwVuTsRqPoNm',
      threadId: 'ses_pi0123456789abcdef01234567',
      harnessId: 'claude-code',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    });
  });

  test('is undefined when no header is set', () => {
    expect(readRequestOrigin(headers({}))).toBeUndefined();
  });

  test('drops a value that is not an id or valid traceparent', () => {
    expect(
      readRequestOrigin(
        headers({
          'x-kortix-message-id': 'msg 1; drop',
          'x-kortix-turn-id': 'x'.repeat(129),
          'x-kortix-harness': 'bad harness!',
          traceparent: '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
        }),
      ),
    ).toBeUndefined();
    expect(parseTraceparent('not-a-traceparent')).toBeNull();
    expect(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBeNull();
  });
});
