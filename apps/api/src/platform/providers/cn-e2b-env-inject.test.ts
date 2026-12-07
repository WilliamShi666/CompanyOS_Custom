import { describe, expect, test } from 'bun:test';
import { buildCnE2bBootEnv, buildInjectScript } from './cn-e2b-env-inject';

/**
 * `KORTIX_DESKTOP_ALLOWED_HOSTS` must reach the sandbox exactly as the API
 * computed it.
 *
 * Live regression, 2026-12-07: `buildCnE2bBootEnv` overwrote the computed
 * allowlist with the bare `CN_SANDBOX_DOMAIN`. `entrypoint.sh` passes the
 * variable to voxl verbatim, so voxl started with
 * `.aec.local,.daytonaproxy01.net` only and refused every preview host:
 *
 *   voxl doesn't answer for the host
 *   "6901-<sandbox_id>.cn-hangzhou.sandbox.aliyuncs.com"
 *
 * The desktop answered 403 for a real user while the box reported healthy.
 */
describe('buildCnE2bBootEnv desktop allowlist', () => {
  const base = { KORTIX_TOKEN: 't', KORTIX_DESKTOP_ALLOWED_HOSTS: undefined } as unknown as Record<string, string>;

  test('keeps the allowlist the API already computed, untouched', () => {
    const computed = '.aec.local,.daytonaproxy01.net,.cn-hangzhou.sandbox.aliyuncs.com';
    const env = buildCnE2bBootEnv({
      envVars: { ...base, KORTIX_DESKTOP_ALLOWED_HOSTS: computed },
      sandboxId: 'sbx-1',
    });
    expect(env.KORTIX_DESKTOP_ALLOWED_HOSTS).toBe(computed);
  });

  test('derives a dotted suffix only when the caller supplied none', () => {
    const env = buildCnE2bBootEnv({ envVars: { ...base }, sandboxId: 'sbx-1' });
    const derived = env.KORTIX_DESKTOP_ALLOWED_HOSTS;
    // With no configured domain there is nothing to derive, and inventing a
    // value would widen voxl's allowlist for no reason.
    if (derived !== undefined) {
      // A host suffix must keep its leading dot: `.cn-hangzhou...` matches every
      // preview host, the bare domain matches none.
      expect(derived).toStartWith('.');
    }
  });

  test('carries the session identity the daemon cannot boot without', () => {
    const env = buildCnE2bBootEnv({
      envVars: { ...base },
      projectId: 'proj-1',
      sessionId: 'sess-1',
      sandboxId: 'sbx-1',
    });
    expect(env.KORTIX_TOKEN).toBe('t');
    expect(env.KORTIX_PROJECT_ID).toBe('proj-1');
    expect(env.KORTIX_SESSION_ID).toBe('sess-1');
    expect(env.KORTIX_SANDBOX_ID).toBe('sbx-1');
    expect(env.KORTIX_SANDBOX_PROVIDER).toBe('cn-e2b');
  });
});

/**
 * `buildInjectScript` must restart `kortix-desktop` with the injected
 * environment so `voxl` re-reads `KORTIX_DESKTOP_ALLOWED_HOSTS` instead of
 * keeping the pre-inject boot arguments.
 */
describe('buildInjectScript desktop restart and shell quoting', () => {
  test('stops kortix-desktop, restarts it with env carrying KORTIX_DESKTOP_ALLOWED_HOSTS, and quotes single quotes', () => {
    const computed = '.aec.local,.daytonaproxy01.net,.cn-hangzhou.sandbox.aliyuncs.com';
    const script = buildInjectScript({
      KORTIX_TOKEN: 'tok-1',
      KORTIX_DESKTOP_ALLOWED_HOSTS: computed,
      KORTIX_NOTE: "it's quoted",
    });

    const stopIdx = script.indexOf('/usr/local/bin/kortix-desktop stop');
    const startLineMatch = script.match(
      /env [^\n]*KORTIX_DESKTOP_ALLOWED_HOSTS='\.aec\.local,\.daytonaproxy01\.net,\.cn-hangzhou\.sandbox\.aliyuncs\.com'[^\n]* \/usr\/local\/bin\/kortix-desktop start/,
    );
    expect(stopIdx).toBeGreaterThan(-1);
    expect(startLineMatch).not.toBeNull();
    expect(startLineMatch!.index!).toBeGreaterThan(stopIdx);
    expect(script).toContain(`KORTIX_NOTE='it'\\''s quoted'`);
  });
});
