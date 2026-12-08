/**
 * A tool a release adds to a Kortix agent connector (Browser, Vault, Payments)
 * is in the code at once but in a project's stored actions only after the
 * connector sweep: the first call that finds it missing syncs that connector
 * and calls again (dev 2026-12-07: `kortix-browser wait_captcha` was
 * `action_not_found` in 2 of 3 runs minutes after its deploy).
 */
import { beforeEach, expect, mock, test } from 'bun:test';

const synced: Array<{ projectId: string; slugs: string[] }> = [];
mock.module('../sync', () => ({
  syncProjectConnectors: async (projectId: string, _accountId: string, opts: { onlySlugs?: ReadonlySet<string> }) => {
    synced.push({ projectId, slugs: [...(opts.onlySlugs ?? [])].sort() });
    return { synced: 1, errors: [] };
  },
}));

const { withPlatformConnector } = await import('./ensure');

const missing = { status: 'denied', reason: 'action_not_found', message: 'no such action' } as const;
const ok = { status: 'ok', data: { done: true } } as never;

beforeEach(() => {
  synced.length = 0;
});

test('a Kortix agent connector missing a new action syncs that connector once and calls again', async () => {
  const answers = [missing, ok];
  let calls = 0;
  const result = await withPlatformConnector('p1', 'a1', 'kortix-browser', async () => answers[calls++] as never, 'wait_captcha');
  expect(result).toBe(ok);
  expect(calls).toBe(2);
  expect(synced).toEqual([{ projectId: 'p1', slugs: ['kortix-browser', 'kortix_browser'] }]);
});

test('a connector whose sync left the action missing is not synced again for 5 minutes, whatever action is named; other connectors and answers never sync', async () => {
  let calls = 0;
  const always = async () => {
    calls++;
    return missing as never;
  };
  expect(await withPlatformConnector('p2', 'a1', 'kortix-browser', always, 'no_such_tool')).toBe(missing as never);
  expect(await withPlatformConnector('p2', 'a1', 'kortix-browser', always, 'no_such_tool')).toBe(missing as never);
  expect(await withPlatformConnector('p2', 'a1', 'kortix-browser', always, 'another_made_up_name')).toBe(missing as never);
  expect(synced).toHaveLength(1);
  expect(calls).toBe(4);

  // Not a Kortix agent connector, or not a missing action: answered as is.
  expect(await withPlatformConnector('p3', 'a1', 'github', always, 'list_repos')).toBe(missing as never);
  const notFound = { status: 'denied', reason: 'connector_not_found', message: 'x' } as never;
  expect(await withPlatformConnector('p3', 'a1', 'kortix-browser', async () => notFound, 'status')).toBe(notFound);
  expect(await withPlatformConnector('p3', 'a1', 'kortix-browser', async () => ok, 'status')).toBe(ok);
  expect(synced).toHaveLength(1);
});
