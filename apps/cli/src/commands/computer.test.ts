import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import type { Auth } from '../api/auth.ts';
import { stripAnsi } from '../style.ts';
import {
  agentHome,
  agentRunner,
  connectArgv,
  connectThisComputer,
  readComputerHere,
  runComputer,
  type ComputerDeps,
  type RunResult,
  type TunnelRow,
} from './computer.ts';

// Synthetic machine: a fake home, fake files, a recorded process runner.
const HOME = '/home/synthetic';
const AGENT_HOME = join(HOME, '.agent-tunnel');
const AUTH: Auth = {
  api_base: 'https://api.example.test/v1',
  token: 'kortix_pat_synthetic',
  user_id: 'user-1',
  user_email: 'person@example.test',
  account_id: 'acct-1',
  logged_in_at: '2026-12-05T00:00:00.000Z',
} as Auth;

const MAC_APP = '/Applications/Kortix.app';
const MAC_EXEC = `${MAC_APP}/Contents/MacOS/Kortix`;
const MAC_SCRIPT = `${MAC_APP}/Contents/Resources/agent-tunnel/agent-cli.js`;

interface Fake {
  deps: ComputerDeps;
  calls: Array<{ cmd: readonly string[]; env: NodeJS.ProcessEnv; inherit: boolean }>;
}

function fake(opts: {
  files?: Record<string, unknown>;
  paths?: string[];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  auth?: Auth | null;
  rows?: TunnelRow[] | Error;
  run?: (cmd: readonly string[]) => RunResult;
  onPath?: string | null;
  inSession?: boolean;
}): Fake {
  const calls: Fake['calls'] = [];
  const files = opts.files ?? {};
  const paths = new Set(opts.paths ?? []);
  const deps: ComputerDeps = {
    env: opts.env ?? { PATH: '/usr/bin' },
    home: HOME,
    platform: opts.platform ?? 'linux',
    exists: (path) => paths.has(path),
    readFile: (path) => (path in files ? JSON.stringify(files[path]) : null),
    which: () => opts.onPath ?? null,
    run: async (cmd, o) => {
      calls.push({ cmd, env: o.env, inherit: o.inherit });
      return opts.run ? opts.run(cmd) : { code: 0, stdout: '' };
    },
    auth: () => (opts.auth === undefined ? AUTH : opts.auth),
    listComputers: async () => {
      if (opts.rows instanceof Error) throw opts.rows;
      return opts.rows ?? [];
    },
    inSession: opts.inSession ?? false,
  };
  return { deps, calls };
}

async function capture(argv: string[], deps: ComputerDeps) {
  let out = '';
  let err = '';
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string) => ((out += s), true)) as never;
  process.stderr.write = ((s: string) => ((err += s), true)) as never;
  try {
    const code = await runComputer(argv, deps);
    return { code, out: stripAnsi(out), err: stripAnsi(err) };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

const PAIRED_FILES = {
  [join(AGENT_HOME, 'config.json')]: {
    tunnelId: 'tun-1',
    token: 'secret-never-printed',
    apiUrl: 'https://api.example.test/v1/tunnel',
    enabledCapabilities: ['filesystem', 'desktop'],
  },
  [join(AGENT_HOME, 'state.json')]: {
    tunnelId: 'tun-1',
    apiUrl: 'https://api.example.test/v1/tunnel',
    status: 'online',
    since: '2026-12-05T10:00:00.000Z',
    agentVersion: '0.0.0',
    pid: 1,
  },
  [join(AGENT_HOME, 'access.json')]: { mode: 'ask', grantedUntil: null, deniedUntil: null, keepAwake: false },
};

const ROWS: TunnelRow[] = [
  {
    tunnelId: 'tun-2',
    name: 'build-box',
    isLive: false,
    capabilities: ['shell'],
    lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
    machineInfo: { platform: 'linux' },
    ownerUserId: 'user-1',
  },
  {
    tunnelId: 'tun-1',
    name: 'synthetic-mac.local',
    isLive: true,
    capabilities: ['filesystem', 'desktop'],
    lastHeartbeatAt: '2026-12-05T10:00:00.000Z',
    machineInfo: { platform: 'darwin', hostname: 'synthetic-mac.local', displayName: 'Synthetic Mac' },
    ownerUserId: 'user-1',
    access: { mode: 'ask' },
  },
  {
    tunnelId: 'tun-3',
    name: 'someone-else',
    isLive: true,
    capabilities: [],
    lastHeartbeatAt: null,
    ownerUserId: 'user-2',
  },
];

describe('argv', () => {
  test('no subcommand prints help and exits 2; --help exits 0', async () => {
    const { deps } = fake({});
    const none = await capture([], deps);
    expect(none.code).toBe(2);
    expect(none.out).toContain('Usage: kortix computer <subcommand> [options]');
    const helped = await capture(['access', '--help'], deps);
    expect(helped.code).toBe(0);
    expect(helped.out).toContain('access <ask|always|off>');
  });

  test('an unknown subcommand and a bad access mode fail with exit 2 and run nothing', async () => {
    const { deps, calls } = fake({});
    const unknown = await capture(['pair'], deps);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain('Unknown subcommand "pair". Run `kortix computer --help`.');
    const bad = await capture(['access', 'sometimes'], deps);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('Pass ask, always or off.');
    const missing = await capture(['access'], deps);
    expect(missing.code).toBe(2);
    const extra = await capture(['disconnect', 'now'], deps);
    expect(extra.code).toBe(2);
    expect(calls).toHaveLength(0);
  });

  test('AGENT_TUNNEL_HOME overrides the home folder', () => {
    expect(agentHome({ env: {}, home: HOME })).toBe(AGENT_HOME);
    expect(agentHome({ env: { AGENT_TUNNEL_HOME: '/tmp/agent' }, home: HOME })).toBe('/tmp/agent');
  });
});

describe('status', () => {
  test('--json from the agent files: paired, matches the host, and lists only the caller\'s computers', async () => {
    const { deps, calls } = fake({ files: PAIRED_FILES, rows: ROWS });
    const r = await capture(['status', '--json'], deps);
    expect(r.code).toBe(0);
    expect(calls).toHaveLength(0); // no agent here: nothing is spawned, npm is never fetched
    const body = JSON.parse(r.out);
    expect(body.computer).toEqual({
      agent: null,
      source: 'files',
      home: AGENT_HOME,
      paired: true,
      tunnelId: 'tun-1',
      apiUrl: 'https://api.example.test/v1/tunnel',
      matchesHost: true,
      state: 'online',
      capabilities: ['filesystem', 'desktop'],
      access: { mode: 'ask', grantedUntil: null, deniedUntil: null },
    });
    expect(body.host).toEqual({ apiUrl: 'https://api.example.test/v1' });
    expect(body.computers.map((row: { tunnelId: string }) => row.tunnelId)).toEqual(['tun-1', 'tun-2']);
    expect(body.computers[0]).toMatchObject({ name: 'Synthetic Mac', os: 'macOS', thisComputer: true, accessMode: 'ask' });
    expect(body.inSession).toBe(false);
    expect(r.out).not.toContain('secret-never-printed');
  });

  test('nothing paired, not logged in: exit 0 with the state in the output', async () => {
    const { deps } = fake({ auth: null });
    const json = await capture(['status', '--json'], deps);
    expect(json.code).toBe(0);
    const body = JSON.parse(json.out);
    expect(body.computer.paired).toBe(false);
    expect(body.computer.matchesHost).toBeNull();
    expect(body.host).toBeNull();
    expect(body.computers).toBeNull();
    const text = await capture(['status'], deps);
    expect(text.code).toBe(0);
    expect(text.out).toContain('Not connected. Run: kortix computer connect');
  });

  test('paired with another host says so', async () => {
    const files = {
      ...PAIRED_FILES,
      [join(AGENT_HOME, 'config.json')]: {
        tunnelId: 'tun-1',
        token: 'x',
        apiUrl: 'https://other.example.test/v1/tunnel',
        enabledCapabilities: ['filesystem'],
      },
    };
    const { deps } = fake({ files, rows: [] });
    const r = await capture(['status'], deps);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Connected to https://other.example.test/v1/tunnel, not to the active host https://api.example.test/v1.');
    expect(r.out).toContain('None yet.');
    expect(JSON.parse((await capture(['status', '--json'], deps)).out).computer.matchesHost).toBe(false);
  });

  test('the desktop app\'s agent answers first, through its own status --json', async () => {
    const own = {
      paired: true,
      tunnelId: 'tun-1',
      apiUrl: 'https://api.example.test/v1/tunnel',
      capabilities: ['filesystem', 'shell', 'desktop'],
      home: AGENT_HOME,
      state: { status: 'standby' },
      access: { mode: 'always', grantedUntil: null, deniedUntil: null, keepAwake: false },
    };
    const { deps, calls } = fake({
      platform: 'darwin',
      paths: [MAC_EXEC, MAC_SCRIPT],
      rows: [],
      run: () => ({ code: 0, stdout: JSON.stringify(own) }),
    });
    const body = JSON.parse((await capture(['status', '--json'], deps)).out);
    expect(calls[0]!.cmd).toEqual([MAC_EXEC, MAC_SCRIPT, 'status', '--json']);
    expect(calls[0]!.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(calls[0]!.inherit).toBe(false);
    expect(body.computer).toMatchObject({ agent: 'desktop', source: 'agent', state: 'standby', capabilities: ['filesystem', 'shell', 'desktop'] });
  });

  test('an agent that fails its status falls back to the files', async () => {
    const { deps } = fake({ files: PAIRED_FILES, onPath: '/usr/local/bin/agent-tunnel', run: () => ({ code: 1, stdout: '' }) });
    const body = JSON.parse((await capture(['status', '--json'], deps)).out);
    expect(body.computer).toMatchObject({ agent: 'path', source: 'files', paired: true, state: 'online' });
  });

  test('an API error keeps the local answer', async () => {
    const { deps } = fake({ files: PAIRED_FILES, rows: new Error('Computers are off on this server.') });
    const r = await capture(['status', '--json'], deps);
    expect(r.code).toBe(0);
    const body = JSON.parse(r.out);
    expect(body.computers).toBeNull();
    expect(body.computersError).toBe('Computers are off on this server.');
    expect(body.computer.paired).toBe(true);
  });
});

describe('connect, access, disconnect', () => {
  test('connect without the desktop app runs npx against the active host, inheriting the terminal', async () => {
    const { deps, calls } = fake({ run: () => ({ code: 0, stdout: '' }) });
    const r = await capture(['connect'], deps);
    expect(r.code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toEqual([
      'npx', '--yes', '@kortix/agent-tunnel@latest',
      'connect', '--api-url', 'https://api.example.test/v1/tunnel', '--daemon',
    ]);
    expect(calls[0]!.inherit).toBe(true);
    expect(r.out).toContain('A code shows here and a page opens in your browser.');
    expect(r.out).toContain('Then it runs in the background');
  });

  test('connect with the desktop app runs its bundled agent as Node, and passes its exit code', async () => {
    const { deps, calls } = fake({ platform: 'darwin', paths: [MAC_EXEC, MAC_SCRIPT], run: () => ({ code: 3, stdout: '' }) });
    const r = await capture(['connect', '--json'], deps);
    expect(r.code).toBe(3);
    expect(calls[0]!.cmd).toEqual([MAC_EXEC, MAC_SCRIPT, 'connect', '--api-url', 'https://api.example.test/v1/tunnel', '--daemon', '--json']);
    expect(calls[0]!.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(r.out).toBe(''); // --json: the agent's own events only
  });

  test('connect needs a signed-in host', async () => {
    const { deps, calls } = fake({ auth: null });
    const r = await capture(['connect'], deps);
    expect(r.code).toBe(2);
    expect(r.err).toContain('Not logged in. Run `kortix login`');
    expect(calls).toHaveLength(0);
  });

  test('access and disconnect delegate to the agent CLI', async () => {
    const { deps, calls } = fake({ onPath: '/usr/local/bin/agent-tunnel' });
    expect((await capture(['access', 'off', '--json'], deps)).code).toBe(0);
    expect((await capture(['disconnect'], deps)).code).toBe(0);
    expect(calls.map((call) => call.cmd)).toEqual([
      ['/usr/local/bin/agent-tunnel', 'access', 'off', '--json'],
      ['/usr/local/bin/agent-tunnel', 'logout'],
    ]);
  });

  test('npx missing says what to install', async () => {
    const { deps } = fake({ run: () => ({ code: 127, stdout: '' }) });
    const r = await capture(['disconnect'], deps);
    expect(r.code).toBe(2);
    expect(r.err).toContain('Could not run npx. Install Node.js, or the Kortix desktop app, and try again.');
  });

  test('inside a session, a change is refused and nothing runs', async () => {
    const { deps, calls } = fake({ inSession: true });
    const r = await capture(['connect'], deps);
    expect(r.code).toBe(2);
    expect(r.err).toContain('This runs in a Kortix session.');
    expect(calls).toHaveLength(0);
  });

  test('the Windows per-user install is found under LOCALAPPDATA', () => {
    const dir = join('C:/Users/synthetic/AppData/Local', 'Programs', 'Kortix');
    const runner = agentRunner({
      env: { LOCALAPPDATA: 'C:/Users/synthetic/AppData/Local' },
      home: HOME,
      platform: 'win32',
      exists: (path) => path === join(dir, 'Kortix.exe') || path === join(dir, 'resources', 'agent-tunnel', 'agent-cli.js'),
      which: () => null,
    });
    expect(runner.kind).toBe('desktop');
    expect(connectArgv(runner, 'https://api.example.test', false).slice(2)).toEqual([
      'connect', '--api-url', 'https://api.example.test/v1/tunnel', '--daemon',
    ]);
  });
});

describe('this computer for a host, from the agent files only', () => {
  const HOST = 'https://api.example.test/v1';
  const read = (files: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) => {
    const { deps } = fake({ files, env });
    return readComputerHere(deps, HOST);
  };

  test('no agent files: not connected', () => {
    expect(read({})).toEqual({ kind: 'not_connected' });
  });

  test('paired with the host: connected, with what it allows', () => {
    expect(read(PAIRED_FILES)).toEqual({
      kind: 'connected',
      apiUrl: 'https://api.example.test/v1/tunnel',
      state: 'online',
      access: 'ask',
      capabilities: ['filesystem', 'desktop'],
    });
  });

  test('the host URL with or without /v1 is the same host', () => {
    const { deps } = fake({ files: PAIRED_FILES });
    expect(readComputerHere(deps, 'https://api.example.test').kind).toBe('connected');
  });

  test('paired with another API origin: other host', () => {
    const { deps } = fake({ files: PAIRED_FILES });
    expect(readComputerHere(deps, 'https://dev-api.example.test/v1')).toEqual({
      kind: 'other_host',
      apiUrl: 'https://api.example.test/v1/tunnel',
    });
  });

  test('a computer Kortix no longer accepts needs a reconnect', () => {
    const files = {
      ...PAIRED_FILES,
      [join(AGENT_HOME, 'state.json')]: { status: 'rejected', apiUrl: 'https://api.example.test/v1/tunnel' },
    };
    expect(read(files).kind).toBe('needs_reconnect');
  });

  test('a state file without a credential is not a connection', () => {
    expect(read({ [join(AGENT_HOME, 'state.json')]: { status: 'online' } })).toEqual({ kind: 'not_connected' });
  });

  test('AGENT_TUNNEL_HOME is the folder it reads', () => {
    const moved = Object.fromEntries(
      Object.entries(PAIRED_FILES).map(([path, value]) => [path.replace(AGENT_HOME, '/tmp/agent'), value]),
    );
    expect(read(moved).kind).toBe('not_connected');
    expect(read(moved, { AGENT_TUNNEL_HOME: '/tmp/agent' }).kind).toBe('connected');
  });
});

describe('connectThisComputer', () => {
  test('runs the same agent command as `kortix computer connect`, for the given host', async () => {
    const { deps, calls } = fake({ auth: null, run: () => ({ code: 0, stdout: '' }) });
    let said = '';
    const result = await connectThisComputer(deps, 'https://api.example.test', { say: (text) => (said += text) });
    expect(result).toEqual({ code: 0, error: null });
    expect(calls[0]!.cmd).toEqual([
      'npx', '--yes', '@kortix/agent-tunnel@latest',
      'connect', '--api-url', 'https://api.example.test/v1/tunnel', '--daemon',
    ]);
    expect(calls[0]!.inherit).toBe(true);
    expect(stripAnsi(said)).toContain('A code shows here and a page opens in your browser.');
  });

  test('npx missing is one error line with the fix', async () => {
    const { deps } = fake({ run: () => ({ code: 127, stdout: '' }) });
    const result = await connectThisComputer(deps, AUTH.api_base, { say: () => {} });
    expect(result.code).toBe(127);
    expect(result.error).toBe('Could not run npx. Install Node.js, or the Kortix desktop app, and try again.');
  });

  test('inside a session it runs nothing', async () => {
    const { deps, calls } = fake({ inSession: true });
    const result = await connectThisComputer(deps, AUTH.api_base, { say: () => {} });
    expect(result.code).toBe(2);
    expect(result.error).toContain('This runs in a Kortix session.');
    expect(calls).toHaveLength(0);
  });
});
