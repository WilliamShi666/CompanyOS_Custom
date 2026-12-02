/**
 * The box-unreachable classifier for the daemon transport (`isBoxUnreachableError`).
 *
 * Every shape here is a REAL failure body logged on prod (2026-10-12..17,
 * KRTX-2213/KRTX-2590): the Platinum edge answers `502 upstream unreachable:
 * Failed to connect`, `502 upstream closed before response headers`,
 * `503 Preview access denied` and `404 This sandbox URL is not active ...
 * auto-resume-disabled` for a box that is suspended, stopped or not yet
 * serving, and a push to such a box either gets one of those bodies or hangs
 * until the transport's own 15 s `AbortSignal.timeout` fires (Bun's
 * `TimeoutError: The operation timed out.`).
 *
 * The classifier exists so the env-sync machinery can tell "the BOX is not
 * reachable right now" apart from "the env push was refused" — only the
 * former must back the background refresh off; a 409 (the daemon's single
 * in-flight gate) or a 401/403 (auth) is a transient or configuration state
 * the next prompt must retry at once.
 */
import { describe, expect, test } from 'bun:test';

import {
  ENV_PUSH_TIMEOUT_MS,
  EnvSyncHttpError,
  isBoxUnreachableError,
  postEnvToDaemon,
} from './sandbox-env-transport';

function httpError(status: number, body: string): EnvSyncHttpError {
  return new EnvSyncHttpError(status, body);
}

function timeoutError(): Error {
  const err = new Error('The operation timed out.');
  err.name = 'TimeoutError';
  return err;
}

describe('isBoxUnreachableError — the shapes prod actually produced', () => {
  test.each([
    [502, 'upstream unreachable: Failed to connect'],
    [502, 'upstream closed before response headers received'],
    [503, 'Preview access denied'],
    [404, 'This sandbox URL is not active. auto-resume-disabled'],
  ])('%s %s is unreachable', (status, body) => {
    expect(isBoxUnreachableError(httpError(status, body))).toBe(true);
  });

  test('the transport timeout is unreachable', () => {
    expect(isBoxUnreachableError(timeoutError())).toBe(true);
  });

  test('a connect failure is unreachable', () => {
    expect(isBoxUnreachableError(new Error('Unable to connect to https://edge.test'))).toBe(true);
  });
});

describe('isBoxUnreachableError — states the next prompt must retry at once', () => {
  test.each([
    [409, 'env sync already running'],
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [500, 'daemon exploded'],
  ])('%s %s is not unreachable', (status, body) => {
    expect(isBoxUnreachableError(httpError(status, body))).toBe(false);
  });

  test('a 404 that is not the inactive-sandbox body is not unreachable', () => {
    expect(isBoxUnreachableError(httpError(404, 'no such route'))).toBe(false);
  });

  test('an ordinary error is not unreachable', () => {
    expect(isBoxUnreachableError(new Error('boom'))).toBe(false);
    expect(isBoxUnreachableError(null)).toBe(false);
  });
});

describe('postEnvToDaemon — slow runtime restart timeout and 409 busy polling', () => {
  const SNAPSHOT = {
    env: { FOO: 'bar' },
    names: ['FOO'],
    revision: 'rev-1',
    scope: 'inherit' as const,
    capabilitiesJson: '{"version":1,"capabilities":[]}',
  };

  test('allows synchronous harness restarts (ENV_PUSH_TIMEOUT_MS >= 90s)', () => {
    expect(ENV_PUSH_TIMEOUT_MS).toBeGreaterThanOrEqual(90_000);
  });

  test('waits with backoff when the daemon returns 409 env sync already running and succeeds once settled', async () => {
    let calls = 0;
    let fakeNow = 1_000;
    const sleeps: number[] = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      if (calls <= 2) {
        return Response.json({ error: 'env sync already running' }, { status: 409 });
      }
      return Response.json({
        ok: true,
        revision: 'rev-1',
        exported: 1,
        managed: 1,
        withheld: 0,
        agent_env_written: true,
        runtime: 'ok',
      });
    }) as unknown as typeof fetch;

    const result = await postEnvToDaemon(
      {
        previewUrl: 'https://sandbox.test',
        providerHeaders: {},
        serviceKey: 'svc-key',
        snapshot: SNAPSHOT,
        refreshModels: true,
      },
      {
        fetchImpl,
        now: () => fakeNow,
        sleep: async (ms) => {
          sleeps.push(ms);
          fakeNow += ms;
        },
        busyDelaysMs: [100, 250, 500],
        busyWaitMs: 2_000,
      },
    );

    expect(calls).toBe(3);
    expect(sleeps).toEqual([100, 250]);
    expect(result.runtimeState).toBe('ok');
    expect(result.revision).toBe('rev-1');
  });

  test('throws EnvSyncHttpError(409) once the busy wait budget expires', async () => {
    let calls = 0;
    let fakeNow = 0;
    const sleeps: number[] = [];
    const fetchImpl = (async () => {
      calls += 1;
      return Response.json({ error: 'env sync already running' }, { status: 409 });
    }) as unknown as typeof fetch;

    let thrown: unknown;
    try {
      await postEnvToDaemon(
        {
          previewUrl: 'https://sandbox.test',
          providerHeaders: {},
          serviceKey: 'svc-key',
          snapshot: SNAPSHOT,
        },
        {
          fetchImpl,
          now: () => fakeNow,
          sleep: async (ms) => {
            sleeps.push(ms);
            fakeNow += ms;
          },
          busyDelaysMs: [100, 250],
          busyWaitMs: 300,
        },
      );
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(EnvSyncHttpError);
    expect((thrown as EnvSyncHttpError).status).toBe(409);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([100]);
  });
});
