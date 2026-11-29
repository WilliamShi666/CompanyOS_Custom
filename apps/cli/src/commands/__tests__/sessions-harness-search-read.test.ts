import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HARNESS_IDS } from '@kortix/sdk';

const CLI_ROOT = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(CLI_ROOT, 'src', 'index.ts');
const PROJECT_ID = '00000000-0000-4000-a000-000000000111';
const ACCOUNT_ID = '00000000-0000-4000-a000-000000000222';
const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';

interface RecordedRequest {
  method: string;
  path: string;
  search: string;
  body: unknown;
}

let root = '';
let server: ReturnType<typeof Bun.serve> | null = null;
let requests: RecordedRequest[] = [];

function sessionRow(over: Record<string, unknown> = {}) {
  return {
    session_id: SESSION_A,
    account_id: ACCOUNT_ID,
    project_id: PROJECT_ID,
    branch_name: SESSION_A,
    base_ref: 'main',
    sandbox_provider: 'platinum',
    sandbox_id: SESSION_A,
    sandbox_url: null,
    runtime_session_id: null,
    name: 'Harness work',
    custom_name: null,
    agent_name: 'default',
    harness: 'claude-code',
    harness_options: {},
    status: 'running',
    error: null,
    metadata: {},
    created_at: '2026-11-29T10:00:00.000Z',
    updated_at: '2026-11-29T10:00:00.000Z',
    parent_session_id: null,
    initiator: { type: 'member', id: 'user-1', label: 'Ada' },
    ...over,
  };
}

function logMessage(over: Record<string, unknown> = {}) {
  return {
    schema: 'kortix.session/2',
    v: 1,
    message_id: 'msg-1',
    thread_id: 'thread-root',
    seq: 1,
    role: 'user',
    kind: 'turn',
    status: 'complete',
    in_context: true,
    model: null,
    usage: null,
    finish: 'stop',
    error: null,
    created_at: '2026-11-29T10:00:00.000Z',
    completed_at: '2026-11-29T10:00:01.000Z',
    producer: {
      harness: 'claude-code',
      harness_version: '1.0.0',
      adapter_version: '1.0.0',
    },
    blocks: [{ id: 'blk-1', type: 'text', text: 'Inspect auth middleware' }],
    ...over,
  };
}

async function runCli(args: string[]) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    KORTIX_CONFIG_FILE: join(root, 'config.json'),
    KORTIX_NO_UPDATE_CHECK: '1',
    KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  };
  for (const key of [
    'KORTIX_API_URL',
    'KORTIX_CLI_TOKEN',
    'KORTIX_FRONTEND_URL',
    'KORTIX_PROJECT_ID',
    'KORTIX_TOKEN',
    'BASH_ENV',
  ]) {
    delete env[key];
  }
  const proc = Bun.spawn({
    cmd: [process.execPath, CLI_ENTRY, ...args],
    cwd: root,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timeout = setTimeout(() => proc.kill(9), 25_000);
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]).finally(() => clearTimeout(timeout));
  return { code, stdout, stderr };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kortix-cli-multi-harness-'));
  requests = [];
  mkdirSync(join(root, '.kortix'), { recursive: true });
  writeFileSync(
    join(root, '.kortix', 'link.json'),
    JSON.stringify({
      project_id: PROJECT_ID,
      account_id: ACCOUNT_ID,
      host: 'test',
      host_url: 'http://127.0.0.1',
      linked_at: '2026-11-29T00:00:00.000Z',
    }),
  );

  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const body =
        req.method === 'GET' || req.method === 'DELETE'
          ? undefined
          : await req.json().catch(() => undefined);
      requests.push({
        method: req.method,
        path: url.pathname,
        search: url.search,
        body,
      });

      const base = `/v1/workspaces/${PROJECT_ID}`;

      if (url.pathname === `${base}/model-picker` && req.method === 'GET') {
        const harness = url.searchParams.get('harness');
        const modelsByHarness: Record<string, Record<string, unknown>> = {
          codex: {
            'openai/gpt-5.5': {
              name: 'GPT-5.5',
              provider: 'openai',
              enabled: true,
              wire_apis: ['openai-responses'],
            },
          },
          'claude-code': {
            'anthropic/claude-opus-4-8': {
              name: 'Claude Opus 4.8',
              provider: 'anthropic',
              enabled: true,
              wire_apis: ['anthropic-messages'],
            },
          },
        };
        const models = harness
          ? (modelsByHarness[harness] ?? {})
          : { ...modelsByHarness.codex, ...modelsByHarness['claude-code'] };
        return Response.json({
          models,
          modelOverrides: {},
          defaultModel: Object.keys(models)[0],
          ...(harness === 'claude-code'
            ? {
                claudeSubscription: {
                  providerId: 'claude-agent',
                  name: 'Claude Code',
                  connected: true,
                  models: [
                    {
                      id: 'claude-agent/claude-sonnet-4-6',
                      name: 'Claude Sonnet 4.6',
                      description: 'Claude plan',
                      limit: { context: 200000, output: 16384 },
                      efforts: ['low', 'high'],
                      requires: 'claude_subscription',
                      connected: true,
                      enabled: true,
                      wire_apis: ['anthropic-messages'],
                    },
                  ],
                },
              }
            : {}),
        });
      }

      if (url.pathname === `${base}` && req.method === 'GET') {
        return Response.json({
          project_id: PROJECT_ID,
          account_id: ACCOUNT_ID,
          name: 'Workspace',
          repo_url: 'https://example.test/repo.git',
          default_branch: 'main',
          manifest_path: 'kortix.yaml',
          status: 'active',
          metadata: { git: { managed: true } },
          last_opened_at: null,
          created_at: '2026-11-29T00:00:00.000Z',
          updated_at: '2026-11-29T00:00:00.000Z',
        });
      }

      if (url.pathname === `${base}/sessions` && req.method === 'POST') {
        const b = (body ?? {}) as Record<string, unknown>;
        return Response.json(
          sessionRow({
            harness: b.harness ?? 'pi',
            harness_options: b.harness_options ?? {},
          }),
          { status: 201 },
        );
      }

      if (url.pathname === `${base}/sessions` && req.method === 'GET') {
        const harness = url.searchParams.get('harness');
        const all = [
          sessionRow({ session_id: SESSION_A, name: 'Claude fix', harness: 'claude-code' }),
          sessionRow({ session_id: SESSION_B, name: 'DeepSeek task', harness: 'deepseek-harness' }),
        ];
        return Response.json(harness ? all.filter((s) => s.harness === harness) : all);
      }

      if (url.pathname === `${base}/sessions/search` && req.method === 'POST') {
        return Response.json({
          hits: [
            {
              session_id: SESSION_A,
              message_id: 'msg-5',
              thread_id: 'thread-root',
              seq: 5,
              harness: 'claude-code',
              role: 'assistant',
              session_title: 'Auth refactor',
              created_at: '2026-11-29T12:00:00.000Z',
              snippet: 'Updated auth middleware to check token expiry',
              file_paths: ['src/auth.ts', 'src/tokens.ts'],
              tool_names: ['edit'],
              score: 0.912,
            },
          ],
          next_cursor: 'cursor-page-2',
          total_candidates: 4,
          retriever: 'pg-fts',
        });
      }

      if (url.pathname === `${base}/sessions/${SESSION_A}` && req.method === 'GET') {
        return Response.json(sessionRow({ session_id: SESSION_A, harness: 'claude-code' }));
      }

      if (url.pathname === `${base}/sessions/${SESSION_A}/log` && req.method === 'GET') {
        return Response.json({
          session: { schema: 'kortix.session/2', v: 1, session_id: SESSION_A, title: 'Harness work' },
          generation: 1,
          threads: [
            {
              schema: 'kortix.session/2',
              v: 1,
              thread_id: 'thread-root',
              parent_thread_id: null,
              spawned_by: null,
              created_at: '2026-11-29T10:00:00.000Z',
            },
          ],
          thread_id: 'thread-root',
          has_more: true,
          messages: [
            logMessage({ message_id: 'msg-1', seq: 1, role: 'user', blocks: [{ id: 'b1', type: 'text', text: 'Check auth.ts' }] }),
            logMessage({
              message_id: 'msg-2',
              seq: 2,
              role: 'assistant',
              blocks: [{ id: 'b2', type: 'text', text: 'Fixed token verification in src/auth.ts' }],
            }),
          ],
        });
      }

      if (url.pathname === `${base}/sessions/${SESSION_A}/messages/msg-5` && req.method === 'GET') {
        return Response.json({
          session_id: SESSION_A,
          anchor_message_id: 'msg-5',
          has_before: true,
          has_after: false,
          messages: [
            logMessage({ message_id: 'msg-4', seq: 4, role: 'user', blocks: [{ id: 'b4', type: 'text', text: 'Update middleware' }] }),
            logMessage({
              message_id: 'msg-5',
              seq: 5,
              role: 'assistant',
              blocks: [{ id: 'b5', type: 'text', text: 'Middleware updated successfully' }],
            }),
          ],
        });
      }

      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });

  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      active: 'test',
      hosts: {
        test: {
          url: `http://127.0.0.1:${server.port}`,
          token: 'tok_test',
          user_id: 'user-1',
          user_email: 'ada@example.test',
          account_id: ACCOUNT_ID,
          logged_in_at: '2026-11-29T00:00:00.000Z',
        },
      },
    }),
  );
});

afterEach(() => {
  server?.stop(true);
  server = null;
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('kortix sessions create --harness', () => {
  test('forwards --harness and --subagent-isolation and prints harness in human output', async () => {
    const r = await runCli([
      'sessions',
      'create',
      '--harness',
      'codex',
      '--subagent-isolation',
      'separate',
    ]);
    expect(r.code).toBe(0);
    const post = requests.find((q) => q.method === 'POST' && q.path.endsWith('/sessions'));
    expect(post?.body).toMatchObject({
      harness: 'codex',
      harness_options: { subagent_isolation: 'separate' },
    });
    expect(r.stdout).toContain('harness');
    expect(r.stdout).toContain('codex');
  });

  test('emits harness and harness_options in --json output', async () => {
    const r = await runCli([
      'sessions',
      'create',
      '--harness',
      'claude-code',
      '--subagent-isolation',
      'auto',
      '--json',
    ]);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout) as {
      session_id: string;
      harness: string;
      harness_options: Record<string, unknown>;
    };
    expect(parsed.session_id).toBe(SESSION_A);
    expect(parsed.harness).toBe('claude-code');
    expect(parsed.harness_options).toEqual({ subagent_isolation: 'auto' });
  });

  test('rejects invalid --harness with non-zero exit code and lists valid harnesses', async () => {
    const r = await runCli(['sessions', 'create', '--harness', 'invalid-harness']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Invalid --harness "invalid-harness"');
    for (const id of HARNESS_IDS) {
      expect(r.stderr).toContain(id);
    }
    expect(requests).toEqual([]);
  });

  test('rejects invalid --subagent-isolation with exit 2 before API calls', async () => {
    const r = await runCli(['sessions', 'create', '--harness', 'codex', '--subagent-isolation', 'isolated']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Invalid --subagent-isolation');
    expect(requests).toEqual([]);
  });
});

describe('kortix sessions list --harness', () => {
  test('forwards ?harness= and displays HARNESS column in human table', async () => {
    const r = await runCli(['sessions', 'list', '--harness', 'claude-code']);
    expect(r.code).toBe(0);
    const get = requests.find((q) => q.method === 'GET' && q.path.endsWith('/sessions'));
    expect(get?.search).toBe('?harness=claude-code');
    expect(r.stdout).toContain('HARNESS');
    expect(r.stdout).toContain('claude-code');
    expect(r.stdout).not.toContain('deepseek-harness');
  });

  test('preserves harness in --json output', async () => {
    const r = await runCli(['sessions', 'list', '--harness', 'deepseek-harness', '--json']);
    expect(r.code).toBe(0);
    const items = JSON.parse(r.stdout) as Array<{ harness?: string }>;
    expect(items).toHaveLength(1);
    expect(items[0]?.harness).toBe('deepseek-harness');
  });

  test('rejects invalid --harness with exit 2 before API calls', async () => {
    const r = await runCli(['sessions', 'list', '--harness', 'bogus']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Invalid --harness "bogus"');
    expect(requests).toEqual([]);
  });
});

describe('kortix sessions search', () => {
  test('forwards all filters and formats human-readable search hits with cursor hint', async () => {
    const r = await runCli([
      'sessions',
      'search',
      'auth middleware',
      '--harness',
      'claude-code',
      '--harness',
      'codex,hermes',
      '--file',
      'src/auth.ts',
      '--role',
      'assistant',
      '--session',
      SESSION_A,
      '--exclude-session',
      SESSION_B,
      '--from',
      '2026-11-29T00:00:00Z',
      '--to',
      '2026-11-30T00:00:00Z',
      '--limit',
      '15',
      '--cursor',
      'cur_1',
    ]);
    expect(r.code).toBe(0);
    const post = requests.find((q) => q.path.endsWith('/sessions/search'));
    expect(post?.body).toEqual({
      query: 'auth middleware',
      harnesses: ['claude-code', 'codex', 'hermes'],
      file_paths: ['src/auth.ts'],
      roles: ['assistant'],
      session_ids: [SESSION_A],
      exclude_session_id: SESSION_B,
      from: '2026-11-29T00:00:00.000Z',
      to: '2026-11-30T00:00:00.000Z',
      limit: 15,
      cursor: 'cur_1',
    });
    expect(r.stdout).toContain(SESSION_A);
    expect(r.stdout).toContain('[claude-code]');
    expect(r.stdout).toContain('seq:5');
    expect(r.stdout).toContain('score:0.912');
    expect(r.stdout).toContain('src/auth.ts, src/tokens.ts');
    expect(r.stdout).toContain('Updated auth middleware to check token expiry');
    expect(r.stdout).toContain('--cursor cursor-page-2');
  });

  test('clamps --limit to 1..50 and defaults to 10; emits structured --json', async () => {
    const high = await runCli(['sessions', 'search', 'token', '--limit', '999', '--json']);
    expect(high.code).toBe(0);
    expect(requests.at(-1)?.body).toMatchObject({ query: 'token', limit: 50 });
    const parsed = JSON.parse(high.stdout) as { hits: unknown[]; next_cursor: string | null };
    expect(parsed.hits).toHaveLength(1);
    expect(parsed.next_cursor).toBe('cursor-page-2');

    const low = await runCli(['sessions', 'search', 'token', '--limit', '0', '--json']);
    expect(low.code).toBe(0);
    expect(requests.at(-1)?.body).toMatchObject({ query: 'token', limit: 1 });

    const def = await runCli(['sessions', 'search', 'token', '--json']);
    expect(def.code).toBe(0);
    expect(requests.at(-1)?.body).toMatchObject({ query: 'token', limit: 10 });
  }, { timeout: 20_000 });

  test('rejects invalid --harness, invalid --role, and missing query with exit 2', async () => {
    const badHarness = await runCli(['sessions', 'search', 'auth', '--harness', 'bad']);
    expect(badHarness.code).toBe(2);
    expect(badHarness.stderr).toContain('Invalid --harness "bad"');

    const badRole = await runCli(['sessions', 'search', 'auth', '--role', 'tool']);
    expect(badRole.code).toBe(2);
    expect(badRole.stderr).toContain('Invalid --role "tool"');

    const noQuery = await runCli(['sessions', 'search', '--harness', 'codex']);
    expect(noQuery.code).toBe(2);
    expect(noQuery.stderr).toContain('Pass a search query.');
    expect(requests).toEqual([]);
  }, { timeout: 20_000 });
});

describe('kortix sessions read', () => {
  test('reads stored log with --before-seq / --limit in human and --json modes', async () => {
    const human = await runCli(['sessions', 'read', SESSION_A, '--before-seq', '10', '--limit', '15']);
    expect(human.code).toBe(0);
    const logReq = requests.find((q) => q.path.endsWith(`/sessions/${SESSION_A}/log`));
    expect(logReq?.search).toBe('?before_seq=10&limit=15');
    expect(human.stdout).toContain('claude-code');
    expect(human.stdout).toContain('#1');
    expect(human.stdout).toContain('Check auth.ts');
    expect(human.stdout).toContain('#2');
    expect(human.stdout).toContain('Fixed token verification in src/auth.ts');
    expect(human.stdout).toContain('--before-seq 1');

    const json = await runCli(['sessions', 'read', SESSION_A, '--json']);
    expect(json.code).toBe(0);
    expect(requests.at(-1)?.search).toBe('?limit=20');
    const page = JSON.parse(json.stdout) as { messages: unknown[]; has_more: boolean };
    expect(page.messages).toHaveLength(2);
    expect(page.has_more).toBe(true);
  }, { timeout: 20_000 });

  test('reads message context window with --message, --before, and --after in human and --json modes', async () => {
    const human = await runCli([
      'sessions',
      'read',
      SESSION_A,
      '--message',
      'msg-5',
      '--before',
      '3',
      '--after',
      '2',
    ]);
    expect(human.code).toBe(0);
    const winReq = requests.find((q) => q.path.endsWith(`/sessions/${SESSION_A}/messages/msg-5`));
    expect(winReq?.search).toBe('?before=3&after=2');
    expect(human.stdout).toContain('anchor msg-5');
    expect(human.stdout).toContain('(anchor)');
    expect(human.stdout).toContain('Update middleware');
    expect(human.stdout).toContain('Middleware updated successfully');
    expect(human.stdout).toContain('Older messages exist');

    const jsonDefault = await runCli(['sessions', 'read', SESSION_A, '--message', 'msg-5', '--json']);
    expect(jsonDefault.code).toBe(0);
    expect(requests.at(-1)?.search).toBe('?before=5&after=5');
    const win = JSON.parse(jsonDefault.stdout) as { anchor_message_id: string; messages: unknown[] };
    expect(win.anchor_message_id).toBe('msg-5');
    expect(win.messages).toHaveLength(2);
  }, { timeout: 20_000 });
});

describe('kortix models list --harness', () => {
  test('forwards ?harness= and prints compatible models, providers, and wire APIs', async () => {
    const r = await runCli(['models', 'list', '--harness', 'codex']);
    expect(r.code).toBe(0);
    const req = requests.find((q) => q.path.endsWith('/model-picker'));
    expect(req?.search).toBe('?harness=codex');
    expect(r.stdout).toContain('WIRE APIS');
    expect(r.stdout).toContain('openai/gpt-5.5');
    expect(r.stdout).toContain('openai-responses');
    expect(r.stdout).toContain('harness: codex');
  });

  test('shows Claude subscription models and preserves structured --json output', async () => {
    const human = await runCli(['models', 'list', '--harness', 'claude-code']);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('anthropic/claude-opus-4-8');
    expect(human.stdout).toContain('claude-agent/claude-sonnet-4-6');
    expect(human.stdout).toContain('anthropic-messages');

    const json = await runCli(['models', 'list', '--harness', 'claude-code', '--json']);
    expect(json.code).toBe(0);
    const payload = JSON.parse(json.stdout) as {
      models: Record<string, { provider?: string; wire_apis?: string[] }>;
      claudeSubscription?: { models: Array<{ id: string }> };
    };
    expect(payload.models['anthropic/claude-opus-4-8']?.wire_apis).toEqual(['anthropic-messages']);
    expect(payload.claudeSubscription?.models[0]?.id).toBe('claude-agent/claude-sonnet-4-6');
  }, { timeout: 20_000 });

  test('rejects invalid --harness with exit 2 and lists valid harnesses', async () => {
    const r = await runCli(['models', 'list', '--harness', 'nope']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Invalid --harness "nope"');
    for (const id of HARNESS_IDS) {
      expect(r.stderr).toContain(id);
    }
    expect(requests).toEqual([]);
  });
});

describe('help and bare invocations for search and read', () => {
  test('sessions search --help exits 0 and bare sessions search exits 2 with Usage and zero HTTP calls', async () => {
    const sHelp = await runCli(['sessions', 'search', '--help']);
    expect(sHelp.code).toBe(0);
    expect(sHelp.stdout).toContain('Usage: kortix sessions search');

    const sBare = await runCli(['sessions', 'search']);
    expect(sBare.code).toBe(2);
    expect(sBare.stdout).toContain('Usage: kortix sessions search');

    expect(requests).toEqual([]);
  }, { timeout: 20_000 });

  test('sessions read --help exits 0 and bare sessions read exits 2 with Usage and zero HTTP calls', async () => {
    const rHelp = await runCli(['sessions', 'read', '--help']);
    expect(rHelp.code).toBe(0);
    expect(rHelp.stdout).toContain('Usage: kortix sessions read');

    const rBare = await runCli(['sessions', 'read']);
    expect(rBare.code).toBe(2);
    expect(rBare.stdout).toContain('Usage: kortix sessions read');

    expect(requests).toEqual([]);
  }, { timeout: 20_000 });
});
