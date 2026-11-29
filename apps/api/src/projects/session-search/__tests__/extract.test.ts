import { describe, expect, test } from 'bun:test';
import { SESSION_LOG_SCHEMA, type SessionLogMessage } from '@kortix/api-contract/session-log';
import {
  extractNormalizedFilePaths,
  extractSearchEntry,
  extractToolNames,
  isIndexableSearchMessage,
  normalizeSearchFilePath,
  redactSecretValues,
  SESSION_SEARCH_MAX_BODY_BYTES,
} from '../extract';

function makeMessage(overrides: Partial<SessionLogMessage> = {}): SessionLogMessage {
  return {
    schema: SESSION_LOG_SCHEMA,
    v: 1,
    message_id: 'msg-1',
    thread_id: 'thread-1',
    seq: 1,
    role: 'assistant',
    kind: 'turn',
    status: 'complete',
    in_context: true,
    model: { provider: 'anthropic', model: 'claude-sonnet-4' },
    usage: null,
    finish: 'stop',
    error: null,
    created_at: '2026-11-29T10:00:00.000Z',
    completed_at: '2026-11-29T10:00:01.000Z',
    producer: { harness: 'claude-code', harness_version: '1.0.0', adapter_version: '1.0.0' },
    blocks: [],
    ...overrides,
  };
}

describe('session-search extract', () => {
  test('isIndexableSearchMessage excludes streaming and context messages', () => {
    expect(isIndexableSearchMessage(makeMessage({ status: 'complete', kind: 'turn' }))).toBe(true);
    expect(isIndexableSearchMessage(makeMessage({ status: 'error', kind: 'turn' }))).toBe(true);
    expect(isIndexableSearchMessage(makeMessage({ status: 'aborted', kind: 'compaction' }))).toBe(true);
    expect(isIndexableSearchMessage(makeMessage({ status: 'streaming', kind: 'turn' }))).toBe(false);
    expect(isIndexableSearchMessage(makeMessage({ status: 'complete', kind: 'context' }))).toBe(false);
    expect(isIndexableSearchMessage(makeMessage({ status: 'streaming', kind: 'context' }))).toBe(false);
  });

  test('redactSecretValues redacts sk-*, Bearer tokens, x-api-key, AWS keys, JWTs, and private keys', () => {
    const input = [
      'Using key sk-proj-abc123456789xyz',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature_part_here',
      'x-api-key: my_secret_header_value',
      'aws=AKIAIOSFODNN7EXAMPLE',
      'password=super_secret_pw',
      'kortix_pat_1234567890abcdef',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
      'normal text apps/api/src/auth.ts remains visible',
    ].join('\n');

    const redacted = redactSecretValues(input);
    expect(redacted).not.toContain('sk-proj-abc123456789xyz');
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted).not.toContain('my_secret_header_value');
    expect(redacted).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(redacted).not.toContain('super_secret_pw');
    expect(redacted).not.toContain('kortix_pat_1234567890abcdef');
    expect(redacted).not.toContain('MIIEpAIBAAKCAQEA');
    expect(redacted).toContain('[REDACTED]');
    expect(redacted).toContain('normal text apps/api/src/auth.ts remains visible');
  });

  test('extractSearchEntry strips NUL bytes, redacts secrets, and truncates bodyText to <= 16 KiB', () => {
    const huge = `prefix sk-ant-secret1234567890 \u0000 ${'中'.repeat(10_000)}${'a'.repeat(100_000)}`;
    const msg = makeMessage({
      blocks: [
        { type: 'text', id: 'b1', text: 'Bearer top_secret_token_999' },
        {
          type: 'tool_call',
          id: 'b2',
          call_id: 'c1',
          name: 'bash',
          kind: 'execute',
          status: 'complete',
          input: { command: 'cat apps/api/src/routes/auth.ts' },
          result: {
            is_error: false,
            content: [{ type: 'text', text: huge }],
          },
        },
      ],
    });

    const entry = extractSearchEntry('sess-1', 'proj-1', 'acct-1', 'Auth Fix', msg);
    expect(entry.bodyText).not.toContain('\u0000');
    expect(entry.bodyText).not.toContain('top_secret_token_999');
    expect(entry.bodyText).not.toContain('sk-ant-secret1234567890');
    expect(Buffer.byteLength(entry.bodyText, 'utf8')).toBeLessThanOrEqual(SESSION_SEARCH_MAX_BODY_BYTES);
    expect(entry.bodyText.length).toBeLessThanOrEqual(SESSION_SEARCH_MAX_BODY_BYTES);
    expect(entry.titleText).toContain('Auth Fix');
    expect(entry.titleText).toContain('bash');
    expect(entry.harness).toBe('claude-code');
  });

  test('extractNormalizedFilePaths and extractToolNames extract and dedupe paths across tool types', () => {
    const msg = makeMessage({
      blocks: [
        {
          type: 'tool_call',
          id: 't1',
          call_id: 'c1',
          name: 'read_file',
          kind: 'read',
          status: 'complete',
          input: { file_path: './apps/api/src/projects/lib/access.ts' },
          result: { is_error: false, content: [{ type: 'text', text: 'ok' }] },
        },
        {
          type: 'tool_call',
          id: 't2',
          call_id: 'c2',
          name: 'edit_file',
          kind: 'edit',
          status: 'complete',
          input: { path: 'apps/api/src/projects/lib/access.ts', targetFile: 'apps/api/src/projects/routes/session-log.ts' },
          result: { is_error: false, content: [{ type: 'text', text: 'updated' }] },
        },
        {
          type: 'tool_call',
          id: 't3',
          call_id: 'c3',
          name: 'bash',
          kind: 'execute',
          status: 'complete',
          input: { command: 'git diff packages/api-contract/src/session-search.ts https://example.com/ignore --flag' },
          result: {
            is_error: false,
            content: [
              {
                type: 'text',
                text: '*** Update File: apps/api/src/projects/session-search/service.ts',
              },
            ],
          },
        },
        {
          type: 'tool_call',
          id: 't4',
          call_id: 'c4',
          name: 'bash',
          kind: 'execute',
          status: 'complete',
          input: { command: 'ls ./src/foo.ts' },
          result: { is_error: false, content: [] },
        },
      ],
    });

    const paths = extractNormalizedFilePaths(msg.blocks);
    expect(paths).toContain('apps/api/src/projects/lib/access.ts');
    expect(paths).toContain('apps/api/src/projects/routes/session-log.ts');
    expect(paths).toContain('packages/api-contract/src/session-search.ts');
    expect(paths).toContain('apps/api/src/projects/session-search/service.ts');
    expect(paths).toContain('src/foo.ts');
    expect(paths.filter((p) => p === 'apps/api/src/projects/lib/access.ts')).toHaveLength(1);
    expect(paths.some((p) => p.includes('example.com'))).toBe(false);
    expect(normalizeSearchFilePath('--verbose')).toBeNull();
    expect(normalizeSearchFilePath('https://kortix.com/foo')).toBeNull();

    const tools = extractToolNames(msg.blocks);
    expect(tools).toEqual(['read_file', 'edit_file', 'bash']);
  });
});
