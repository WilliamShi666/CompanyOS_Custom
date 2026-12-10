// Black-box tests for scripts/dev-local.sh's tunnel skip paths: the real
// script runs under bash; only the leaf processes the flow cannot provide
// here (dev servers, cloudflared, docker) come from stubs on PATH. The
// supervised API start is observed through a recording `pnpm` stub, so the
// assertions cover what the script passes to its children.
//
// Regression (KRTX-1455): with KORTIX_DEV_TUNNEL=0 or a preset healthy
// KORTIX_URL, ensure_dev_tunnel returned without TUNNEL_URL_FILE and the
// supervised API loop crashed on the unbound variable before starting the
// API. A started quick tunnel keeps its watchdog: it must still rotate a
// dead tunnel and bounce the API with the new URL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const SCRIPT = join(ROOT, 'scripts', 'dev-local.sh');
const API_PORT = '8008';
const SANDBOX_GUARD = 'if [[ -d /opt/kortix || -n "${KORTIX_SESSION_ID:-}" ]]; then';

function stub(dir, name, body) {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function pathWithoutGo(rawPath) {
  return (rawPath ?? '')
    .split(':')
    .filter((entry) => entry && !existsSync(join(entry, 'go')))
    .join(':');
}

// Build one isolated run: a temp state dir, the stub PATH, and a copy of the
// real script with only the sandbox-mode guard forced off (that guard is an
// environment property of the box, not the code under test — the laptop flow
// is). The copy sits directly in scripts/ so the script's ROOT_DIR
// (dirname/..) still resolves to this checkout.
function runDevLocal(caseEnv, options = {}) {
  const bin = mkdtempSync(join(tmpdir(), 'dev-local-stubs-'));
  const state = join(bin, 'state');
  mkdirSync(state);
  const scriptCopy = join(ROOT, 'scripts', `.dev-local-harness-${process.pid}-${Date.now()}.sh`);

  const src = readFileSync(SCRIPT, 'utf8');
  assert.ok(src.includes(SANDBOX_GUARD), 'dev-local.sh sandbox guard moved; update this harness');
  const harness = src
    .replace(SANDBOX_GUARD, 'if false; then # test harness: force the laptop flow')
    .replace(/^load_local_env$/m, ': # test harness: env loading stubbed for determinism');
  assert.ok(harness.includes('if false; then'), 'harness rewrite failed');
  assert.ok(!/^load_local_env$/m.test(harness), 'harness rewrite failed');
  writeFileSync(scriptCopy, harness);

  const defaultAppd = join(state, 'kortix-appd-linux-amd64');
  const defaultCaddy = join(state, 'caddy-linux-amd64');
  writeFileSync(defaultAppd, 'stub-appd');
  writeFileSync(defaultCaddy, 'stub-caddy');

  stub(bin, 'docker', '#!/bin/sh\nexit 0\n');
  stub(bin, 'supabase', '#!/bin/sh\nif [ "$1" = "status" ]; then\n  [ "$2" = "-o" ] && echo "JWT_SECRET=test-jwt"\n  exit 0\nfi\nexit 0\n');
  stub(bin, 'lsof', '#!/bin/sh\nexit 1\n');
  stub(bin, 'sleep', '#!/bin/sh\nexec /bin/sleep 0.05\n');
  stub(bin, 'bun', '#!/bin/sh\nexit 0\n');
  if (options.goStub) stub(bin, 'go', options.goStub);
  stub(bin, 'pnpm', `#!/bin/sh
printf '%s|KORTIX_URL=%s\\n' "$*" "\${KORTIX_URL-<unset>}" >> "$PNPM_LOG"
case "$*" in *kortix-api*dev*) exec /bin/sleep 2 ;; esac
exit 0
`);
  stub(bin, 'curl', `#!/bin/sh
case "$*" in
  *trycloudflare.com/health*)
    n=$(cat "$STUB_STATE/tunnel-probes" 2>/dev/null || echo 0)
    n=$((n+1)); echo "$n" > "$STUB_STATE/tunnel-probes"
    [ "$n" -ge 3 ] && exit 0
    exit 1 ;;
  *) exit 0 ;;
esac
`);
  // Model one exited tunnel, then a live replacement. A live first tunnel now
  // correctly stays inside the production DNS grace period.
  stub(bin, 'pgrep', '#!/bin/sh\n[ "$(cat "$STUB_STATE/cloudflared-n" 2>/dev/null || echo 0)" -gt 1 ]\n');
  stub(bin, 'pkill', '#!/bin/sh\nexit 0\n');
  stub(bin, 'cloudflared', `#!/bin/sh
n=$(cat "$STUB_STATE/cloudflared-n" 2>/dev/null || echo 0)
n=$((n+1)); echo "$n" > "$STUB_STATE/cloudflared-n"
# Real cloudflared takes a moment before the URL reaches its log: the delay
# (when CLOUDFLARED_URL_DELAY is set) makes the script's wait poll a few times
# instead of finding the URL on the first grep.
[ -n "\${CLOUDFLARED_URL_DELAY:-}" ] && /bin/sleep "$CLOUDFLARED_URL_DELAY"
echo "[stub] tunnel up: https://stub-tunnel-\$n.trycloudflare.com"
# Real cloudflared is a daemon: it prints the URL and keeps running (the
# watchdog rotates it later). A one-shot stub that exits right after the echo
# turns the script's early-exit check (kill -0) into a scheduling race under
# load — the stub could die between the script's grep and its kill -0. Sleep
# like the daemon would; the script's own kill/pkill cleans it up.
exec /bin/sleep 120
`);

  const pnpmLog = join(state, 'pnpm.log');
  const goLog = join(state, 'go.log');
  const basePath = options.hideGo ? pathWithoutGo(process.env.PATH) : process.env.PATH;
  const env = {
    PATH: `${bin}:${basePath}`,
    HOME: process.env.HOME ?? '/tmp',
    LANG: 'C.UTF-8',
    STUB_STATE: state,
    PNPM_LOG: pnpmLog,
    GO_LOG: goLog,
    PORT: API_PORT,
    WEB_PORT: '3000',
    ALLOWED_SANDBOX_PROVIDERS: 'platinum',
    KORTIX_DEV_GATEWAY: '0',
    KORTIX_STRIPE_LISTEN: '0',
    KORTIX_APPS_LOCAL: 'true',
    KORTIX_APPD_BIN_PATH: defaultAppd,
    KORTIX_APP_CADDY_BIN_PATH: defaultCaddy,
    SUPABASE_URL: 'https://supabase.example.test',
    DATABASE_URL: 'postgresql://db.example.test:5432/db',
    ...caseEnv,
  };
  const r = spawnSync('bash', [scriptCopy], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  let pnpmCalls = [];
  let goCalls = [];
  // The stub pnpm creates the log on its first call. A subject that exits
  // before any pnpm call (a real regression in the script) must surface as an
  // assertion failure with the script's real output, not as a harness ENOENT
  // that hides the cause (2026-10-14: the lane's parallel wave starved the
  // tunnel wait past its poll cap; the ENOENT then masked the actual branch).
  if (existsSync(pnpmLog)) pnpmCalls = readFileSync(pnpmLog, 'utf8').trim().split('\n').filter(Boolean);
  if (existsSync(goLog)) goCalls = readFileSync(goLog, 'utf8').trim().split('\n').filter(Boolean);
  rmSync(scriptCopy, { force: true });
  rmSync(bin, { recursive: true, force: true });
  return {
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    pnpmCalls,
    goCalls,
  };
}

const apiStarts = (r) => r.pnpmCalls.filter((line) => line.includes('--filter kortix-api dev'));

test('bash -n: the script parses', () => {
  const r = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('KORTIX_DEV_TUNNEL=0: the API starts on the local origin instead of an unbound-variable crash', () => {
  const r = runDevLocal({ KORTIX_DEV_TUNNEL: '0' });
  const output = r.stdout + r.stderr;
  assert.match(output, /Tunnel skipped/);
  assert.doesNotMatch(output, /unbound variable/);
  assert.equal(r.status, 0, output);
  assert.deepEqual(apiStarts(r), [
    `--filter kortix-api dev|KORTIX_URL=http://localhost:${API_PORT}`,
  ]);
  // No quick tunnel was started, so no watchdog may run: a started watchdog
  // would (re)establish a tunnel the operator explicitly switched off.
  assert.doesNotMatch(output, /DEAD\/MISSING/);
  assert.equal(r.pnpmCalls.filter((line) => line.includes('--filter Kortix-Computer-Frontend')).length, 1);
});

test('preset healthy KORTIX_URL: the API starts with that URL instead of an unbound-variable crash', () => {
  const r = runDevLocal({ KORTIX_URL: 'https://preset.example.test' });
  const output = r.stdout + r.stderr;
  assert.match(output, /Using KORTIX_URL from environment/);
  assert.doesNotMatch(output, /unbound variable/);
  assert.equal(r.status, 0, output);
  assert.deepEqual(apiStarts(r), [
    '--filter kortix-api dev|KORTIX_URL=https://preset.example.test',
  ]);
  assert.doesNotMatch(output, /DEAD\/MISSING/);
});

test('SECONDS already at 40: a fresh wait still gets its own 30s budget', () => {
  // SECONDS counts from shell start, not from a wait loop's start. The env
  // seeds it at 40 and the stub delays the URL, so the tunnel wait must poll
  // several times before it can succeed: a deadline anchored to script
  // uptime instead of the loop gives up after the first poll and fails.
  const r = runDevLocal({ SECONDS: '40', CLOUDFLARED_URL_DELAY: '0.3' });
  const output = r.stdout + r.stderr;
  assert.doesNotMatch(output, /timed out waiting for the Cloudflare tunnel URL/);
  assert.match(output, /Cloud sandbox callback ready/);
  assert.equal(r.status, 0, output);
  const urls = apiStarts(r).map((line) => line.split('KORTIX_URL=')[1]);
  assert.deepEqual(urls, [
    'https://stub-tunnel-1.trycloudflare.com',
    'https://stub-tunnel-2.trycloudflare.com',
  ]);
});

test('started quick tunnel: the watchdog still rotates a dead tunnel and bounces the API', () => {
  const r = runDevLocal({});
  const output = r.stdout + r.stderr;
  assert.match(output, /Cloud sandbox callback ready/);
  assert.match(output, /tunnel rotated/);
  assert.equal(r.status, 0, output);
  // First spawn bakes tunnel 1, the rotation bounces the API onto tunnel 2.
  const urls = apiStarts(r).map((line) => line.split('KORTIX_URL=')[1]);
  assert.deepEqual(urls, [
    'https://stub-tunnel-1.trycloudflare.com',
    'https://stub-tunnel-2.trycloudflare.com',
  ]);
});

test('apps/kortix-app-runtime/build.sh fails with actionable Go 1.26+ guidance when go is absent', () => {
  const buildScript = join(ROOT, 'apps', 'kortix-app-runtime', 'build.sh');
  const r = spawnSync('bash', [buildScript], {
    cwd: ROOT,
    env: {
      PATH: pathWithoutGo(process.env.PATH),
      HOME: process.env.HOME ?? '/tmp',
      LANG: 'C.UTF-8',
    },
    encoding: 'utf8',
    timeout: 10_000,
  });
  const output = (r.stdout ?? '') + (r.stderr ?? '');
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(output, /go: command not found/);
  assert.match(output, /Go 1\.26\+/);
  assert.match(output, /kortix-appd-linux-amd64/);
  assert.match(output, /caddy-linux-amd64/);
  assert.match(output, /apps\/kortix-app-runtime\/build\.sh/);
});

test('App runtime preflight: warns with actionable build.sh guidance when binaries and go are missing', () => {
  const r = runDevLocal(
    {
      KORTIX_DEV_TUNNEL: '0',
      KORTIX_APPD_BIN_PATH: join(tmpdir(), 'missing-kortix-appd-linux-amd64'),
      KORTIX_APP_CADDY_BIN_PATH: join(tmpdir(), 'missing-caddy-linux-amd64'),
    },
    { hideGo: true },
  );
  const output = r.stdout + r.stderr;
  assert.equal(r.status, 0, output);
  assert.match(output, /apps\/kortix-app-runtime\/build\.sh/);
  assert.match(output, /kortix-appd-linux-amd64/);
  assert.match(output, /caddy-linux-amd64/);
  assert.match(output, /Go 1\.26\+/);
});

test('App runtime preflight: fails fast when KORTIX_REQUIRE_APP_RUNTIME=1 and go is missing', () => {
  const r = runDevLocal(
    {
      KORTIX_DEV_TUNNEL: '0',
      KORTIX_REQUIRE_APP_RUNTIME: '1',
      KORTIX_APPD_BIN_PATH: join(tmpdir(), 'missing-kortix-appd-linux-amd64'),
      KORTIX_APP_CADDY_BIN_PATH: join(tmpdir(), 'missing-caddy-linux-amd64'),
    },
    { hideGo: true },
  );
  const output = r.stdout + r.stderr;
  assert.notEqual(r.status, 0);
  assert.match(output, /apps\/kortix-app-runtime\/build\.sh/);
  assert.match(output, /Go 1\.26\+/);
  assert.equal(apiStarts(r).length, 0);
});

test('App runtime preflight: auto-builds kortix-appd and caddy when missing and go is present', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'dev-local-app-rt-'));
  const r = runDevLocal(
    {
      KORTIX_DEV_TUNNEL: '0',
      KORTIX_APP_RUNTIME_OUT_DIR: outDir,
      KORTIX_APPD_BIN_PATH: join(outDir, 'kortix-appd-linux-amd64'),
      KORTIX_APP_CADDY_BIN_PATH: join(outDir, 'caddy-linux-amd64'),
    },
    {
      goStub: `#!/bin/sh
echo "go $*" >> "$GO_LOG"
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then
    mkdir -p "$(dirname "$arg")"
    printf 'stub-binary' > "$arg"
    break
  fi
  prev="$arg"
done
exit 0
`,
    },
  );
  const output = r.stdout + r.stderr;
  const builtAppd = existsSync(join(outDir, 'kortix-appd-linux-amd64'));
  const builtCaddy = existsSync(join(outDir, 'caddy-linux-amd64'));
  rmSync(outDir, { recursive: true, force: true });
  assert.equal(r.status, 0, output);
  assert.equal(r.goCalls.length, 2, `expected 2 go build invocations, got: ${r.goCalls.join('\n')}`);
  assert.equal(builtAppd, true, 'expected kortix-appd-linux-amd64 to be built');
  assert.equal(builtCaddy, true, 'expected caddy-linux-amd64 to be built');
});

test('App runtime preflight: prints SUPABASE_PUBLIC_URL and KORTIX_APPS_LOCAL=true hints for local self-host tunnel', () => {
  const r = runDevLocal({
    KORTIX_URL: 'https://demo.trycloudflare.com',
    KORTIX_APPS_LOCAL: '',
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_PUBLIC_URL: '',
  });
  const output = r.stdout + r.stderr;
  assert.equal(r.status, 0, output);
  assert.match(output, /SUPABASE_PUBLIC_URL/);
  assert.match(output, /KORTIX_APPS_LOCAL=true/);
});
