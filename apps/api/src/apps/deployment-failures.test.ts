import { describe, expect, test } from 'bun:test';
import {
  appDeploymentFailureDisposition,
  formatAppDeploymentFailureMessage,
} from './deployment-failures';

describe('appDeploymentFailureDisposition', () => {
  test('does not retry deterministic Dockerfile build failures', () => {
    expect(appDeploymentFailureDisposition(
      'Snapshot build failed: process "/bin/sh -c exit 42" did not complete successfully: exit code: 42',
    )).toEqual({ permanent: true, code: 'dockerfile_build_failed' });
  });

  test('classifies missing App runtime binaries as permanent runtime_artifact_missing', () => {
    expect(appDeploymentFailureDisposition(
      'Required artifact missing (App runtime): kortix-appd-linux-amd64 (/repo/apps/kortix-app-runtime/dist/kortix-appd-linux-amd64).',
    )).toEqual({ permanent: true, code: 'runtime_artifact_missing' });
    expect(appDeploymentFailureDisposition(
      'KORTIX_APP_CADDY_BIN_PATH (/tmp/caddy-linux-amd64) is not a regular file',
    )).toEqual({ permanent: true, code: 'runtime_artifact_missing' });
  });

  test('retries provider, quota, timeout, and unknown infrastructure failures', () => {
    expect(appDeploymentFailureDisposition('platinum POST /v1/templates -> 502 bad gateway')).toEqual({
      permanent: false,
      code: 'provider_error',
    });
    expect(appDeploymentFailureDisposition('snapshot quota reached')).toEqual({
      permanent: false,
      code: 'quota',
    });
    expect(appDeploymentFailureDisposition('build timed out')).toEqual({
      permanent: false,
      code: 'timeout',
    });
    expect(appDeploymentFailureDisposition('unclassified failure')).toEqual({
      permanent: false,
      code: 'deployment_failed',
    });
  });
});

describe('formatAppDeploymentFailureMessage', () => {
  test('replaces misleading sandbox-agent-server guidance on runtime_artifact_missing', () => {
    const legacy =
      'Required artifact missing: /repo/apps/kortix-app-runtime/dist/kortix-appd-linux-amd64. ' +
      'Set KORTIX_APPD_BIN_PATH or run `bun run build` in apps/kortix-sandbox-agent-server.';
    const formatted = formatAppDeploymentFailureMessage('runtime_artifact_missing', legacy, {
      env: { ENV_MODE: 'local' },
      kortixUrl: 'https://demo.trycloudflare.com',
      supabaseUrl: 'http://127.0.0.1:54321',
      supabasePublicUrl: '',
    });

    expect(formatted).not.toContain('apps/kortix-sandbox-agent-server');
    expect(formatted).not.toContain('bun run build');
    expect(formatted).toContain('apps/kortix-app-runtime/build.sh');
    expect(formatted).toContain('kortix-appd-linux-amd64');
    expect(formatted).toContain('caddy-linux-amd64');
    expect(formatted).toContain('SUPABASE_PUBLIC_URL');
    expect(formatted).toContain('KORTIX_APPS_LOCAL=true');
  });

  test('passes non-runtime errors through unchanged', () => {
    const raw = 'Snapshot build failed: exit code: 42';
    expect(formatAppDeploymentFailureMessage('dockerfile_build_failed', raw)).toBe(raw);
  });
});
