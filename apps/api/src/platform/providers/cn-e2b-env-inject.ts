/**
 * EXPERIMENTAL cn-e2b only: deliver the sandbox environment the create call
 * cannot carry.
 *
 * Aliyun Agent Sandbox Express silently DROPS every environment field on
 * `POST /sandboxes` (verified 2026-12-07 with `envVars`, `envs`, `environment`
 * and `metadata`: the guest process environment holds none of them). The
 * template startCommand is the ONLY thing the provider runs, and the daemon it
 * launches therefore never sees `KORTIX_TOKEN`, `KORTIX_API_URL` or
 * `KORTIX_LLM_BASE_URL`. pi refuses to start without them:
 *
 *   [pi] runtime start failed
 *     pi harness needs KORTIX_LLM_BASE_URL and KORTIX_TOKEN (the Kortix LLM gateway)
 *
 * so `/kortix/runtime/*` answers 404, the control plane reads `daemon_503`, and
 * the session sits at `stopped` while the box is healthy and running.
 *
 * The fix here uses the one env channel the provider does honour: envd's
 * `process.Process/Start` carries `envs` into the child (verified), and
 * `sudo -n -E env A=B …` carries it across the privilege drop (verified). After
 * create, this module restarts the template's entrypoint with the full session
 * environment. The entrypoint then launches the daemon as usual.
 *
 * PLATINUM IS NOT AFFECTED. Nothing outside `cn-e2b.ts` imports this file, and
 * the code path is gated on `CN_SANDBOX_ENV_INJECT=1` (default off). When the
 * flag is off, `injectCnE2bSandboxEnv` returns immediately and the provider
 * behaves exactly as before.
 *
 * Delete this file and its two call sites once the provider delivers `envVars`
 * (tracked as a finding in the cn-e2b acceptance report).
 */

import { resolveLlmGatewayBaseUrl } from '../../llm-gateway/sandbox-base-url';
import { config } from '../../config';
import type { SandboxExecResult } from './contract';

/** Names the daemon reads at boot. Anything else is optional decoration. */
export interface CnE2bEnvInjectInput {
  externalId: string;
  envVars: Record<string, string>;
  /** Injected into the sandbox process environment after the privilege drop. */
  exec: (externalId: string, command: string[], opts: { timeoutMs: number }) => Promise<SandboxExecResult>;
}

export interface CnE2bEnvInjectResult {
  injected: boolean;
  /** Populated when `injected` is false. Never thrown: a failed injection must
   *  not fail the create, because the box is still a real, billable box. */
  reason?: string;
}

/** Is the experimental path on for this process? */
export function cnE2bEnvInjectEnabled(): boolean {
  return config.CN_SANDBOX_ENV_INJECT === true;
}

/**
 * `KORTIX_URL` is the origin a cloud sandbox dials to reach this API. A loopback
 * origin is unreachable from a remote box, and the daemon would boot with a
 * callback it can never serve.
 */
function sandboxOrigin(): string {
  return config.KORTIX_URL.replace(/\/+$/, '');
}

/**
 * The environment the daemon needs, derived the same way the boot path derives
 * it for every other provider (`session-sandbox.ts`): the create call carries
 * `KORTIX_TOKEN` + `KORTIX_LLM_BASE_URL`, and the env build adds the rest.
 */
export function buildCnE2bBootEnv(input: {
  envVars: Record<string, string>;
  projectId?: string | null;
  sessionId?: string | null;
  sandboxId: string;
}): Record<string, string> {
  const origin = sandboxOrigin();
  const allowedHostsFromCaller = Boolean(
    (input.envVars.KORTIX_DESKTOP_ALLOWED_HOSTS ?? '').trim(),
  );
  return {
    ...input.envVars,
    // Value already computed by the API for this session; re-derive only when
    // the caller did not supply one so the gateway mode stays authoritative.
    KORTIX_LLM_BASE_URL:
      input.envVars.KORTIX_LLM_BASE_URL || resolveLlmGatewayBaseUrl(origin),
    KORTIX_API_URL: input.envVars.KORTIX_API_URL || `${origin}/v1`,
    KORTIX_FRONTEND_URL: input.envVars.KORTIX_FRONTEND_URL || origin,
    ...(input.projectId ? { KORTIX_PROJECT_ID: input.projectId } : {}),
    ...(input.sessionId ? { KORTIX_SESSION_ID: input.sessionId } : {}),
    KORTIX_SANDBOX_ID: input.sandboxId,
    KORTIX_SANDBOX_PROVIDER: 'cn-e2b',
    KORTIX_WORKLOAD_TYPE: 'session',
    // NEVER re-derive this from `CN_SANDBOX_DOMAIN` when the caller already
    // supplied one. `envVars` carries the full allowlist the API computed
    // (`mergeDesktopAllowedHosts`: `.aec.local,.daytonaproxy01.net,.<domain>`,
    // leading dots included), and `entrypoint.sh` passes it to voxl verbatim.
    // Overwriting it with the bare domain (no leading dot, no defaults) makes
    // voxl refuse every preview host with
    //   voxl doesn't answer for the host "6901-<sandbox_id>...."
    // so the desktop 403s for a real user while the box reports healthy.
    // Measured on cn-hangzhou, 2026-12-07.
    ...(allowedHostsFromCaller || !config.CN_SANDBOX_DOMAIN
      ? {}
      : { KORTIX_DESKTOP_ALLOWED_HOSTS: `.${config.CN_SANDBOX_DOMAIN}` }),
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Restart the template entrypoint with `envVars` in its process environment.
 *
 * Three facts make this the right shape:
 *   - the entrypoint reads the environment of the process that starts it, so
 *     the variables must be present BEFORE it execs (an `export` after exec is
 *     too late);
 *   - `pkill -f kortix-agent` would also match the `bash -lc` running this
 *     script, so the kill targets the exact process name and the entrypoint's
 *     own argv instead;
 *   - the desktop is NOT started by the entrypoint. The template startCommand
 *     (or systemd) started it at boot, so it holds the pre-inject environment
 *     and voxl keeps its original `--allowed-hosts`. It must be restarted too,
 *     or the box 403s every preview host while the daemon looks healthy
 *     (measured 2026-12-07).
 */
export function buildInjectScript(envVars: Record<string, string>): string {
  const assigns = Object.entries(envVars)
    .filter(([name]) => /^[A-Z_][A-Z0-9_]*$/i.test(name))
    .map(([name, value]) => `${name}=${shellQuote(value)}`)
    .join(' ');
  return [
    'set +e',
    'pkill -x kortix-agent',
    "pkill -f '^bash /usr/local/bin/kortix-entrypoint'",
    'sleep 2',
    `setsid -f env ${assigns} /usr/local/bin/kortix-entrypoint` +
      ' >/var/log/kortix-entrypoint.log 2>&1 </dev/null',
    // Restart the desktop so voxl re-reads KORTIX_DESKTOP_ALLOWED_HOSTS. The
    // entrypoint starts it on a fresh boot, but a restart re-runs only the
    // daemon takeover, so an already-running desktop keeps the stale argv.
    'if [ -e /usr/local/bin/kortix-desktop ]; then',
    '  /usr/local/bin/kortix-desktop stop >/dev/null 2>&1',
    `  ( env ${assigns} /usr/local/bin/kortix-desktop start >/dev/null 2>&1 ) &`,
    'fi',
    // Wait for the daemon to answer, bounded: a box that never comes up must
    // not hold the create call open.
    'for _i in $(seq 1 30); do',
    '  curl -fsS -m 2 http://127.0.0.1:8000/kortix/health >/dev/null 2>&1 && exit 0',
    '  sleep 1',
    'done',
    'exit 1',
  ].join('\n');
}

/**
 * Apply the environment to a freshly created box. Never throws.
 *
 * `CN_SANDBOX_ENV_INJECT=1` opts in; every other value leaves the provider on
 * its existing behaviour.
 */
export async function injectCnE2bSandboxEnv(
  input: CnE2bEnvInjectInput,
): Promise<CnE2bEnvInjectResult> {
  if (!cnE2bEnvInjectEnabled()) return { injected: false, reason: 'disabled' };
  if (!input.externalId) return { injected: false, reason: 'no_sandbox_id' };
  if (!input.envVars.KORTIX_TOKEN) return { injected: false, reason: 'no_kortix_token' };

  const script = buildInjectScript(input.envVars);
  try {
    const result = await input.exec(input.externalId, ['bash', '-lc', script], {
      // 30 s of readiness polling + the entrypoint's own boot; bounded well
      // under the provision retry budget so a stuck box fails fast.
      timeoutMs: 90_000,
    });
    if (result.exitCode === 0) return { injected: true };
    return {
      injected: false,
      reason: `daemon_unready exit=${result.exitCode} ${
        (result.stderr || result.stdout || '').trim().slice(0, 200)
      }`,
    };
  } catch (err) {
    return {
      injected: false,
      reason: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
    };
  }
}
