import { beforeEach, describe, expect, mock, test } from 'bun:test';

let dbHarness: string | null = 'pi';
let piBundleCalls = 0;

const realDb = await import('../../shared/db');
mock.module('../../shared/db', () => ({
  ...realDb,
  db: {
    select: () => ({
      from: () => ({
        leftJoin: () => ({
          leftJoin: () => ({
            where: () => ({
              limit: async () => [],
            }),
          }),
        }),
        where: () => ({
          limit: async () => [
            {
              secretsAllowlist: null,
              createdBy: 'user-1',
              metadata: {},
              harness: dbHarness,
              harnessOptions: {},
            },
          ],
        }),
      }),
    }),
  },
}));

mock.module('../../pi-packages/bundle', () => ({
  piPackageBundleForSession: async () => {
    piBundleCalls++;
    return {
      digest: 'a'.repeat(64),
      url: 'https://bucket.example/bundle.tar.gz',
      fallbackUrl: 'https://bucket.example/fallback.tar.gz',
    };
  },
}));

const realCompile = await import('./compile-agent-config');
mock.module('./compile-agent-config', () => ({
  ...realCompile,
  agentConfigEtag: () => null,
  manifestPiCodemode: () => null,
  manifestPiContext: () => null,
  manifestPiPackages: () => ['npm:pi-web-access@0.30.0'],
  manifestWorkspaceSetup: () => null,
  resolveCompiledAgentConfigForSession: async (
    _p: unknown,
    _r: unknown,
    opts?: { onManifest?: (raw: Record<string, unknown>) => void },
  ) => {
    opts?.onManifest?.({});
    return null;
  },
  resolveSelectedAgentConfigForSession: async (
    _p: unknown,
    _a: unknown,
    _r: unknown,
    opts?: { onManifest?: (raw: Record<string, unknown>) => void },
  ) => {
    opts?.onManifest?.({});
    return null;
  },
}));

const realSecretGrant = await import('./secret-grant');
mock.module('./secret-grant', () => ({
  ...realSecretGrant,
  resolveSessionSecretGrant: async () => 'all',
}));

const realSecrets = await import('../secrets');
mock.module('../secrets', () => ({
  ...realSecrets,
  listProjectSecretsSnapshotForUser: async () => ({
    env: {},
    names: [],
    revision: 'rev-1',
    capabilitiesJson: '[]',
  }),
}));

mock.module('../../config-releases/publish', () => ({
  configReleaseEnvForSession: async () => null,
}));

const realRuntimeCtx = await import('./session-runtime-context');
mock.module('./session-runtime-context', () => ({
  ...realRuntimeCtx,
  buildSessionRuntimeContextEnv: async () => ({}),
}));

mock.module('./feature-flag-env', () => ({
  buildFeatureFlagSandboxEnv: async () => ({}),
}));

const realPersonal = await import('./personal-resources');
mock.module('./personal-resources', () => ({
  ...realPersonal,
  resolveSessionPersonalOwner: async () => 'user-1',
}));

const realEntitlements = await import('../../billing/services/entitlements');
mock.module('../../billing/services/entitlements', () => ({
  ...realEntitlements,
  accountMayUseManagedModels: async () => true,
}));

const realRepoint = await import('../../llm-gateway/resolution/session-model-repoint');
mock.module('../../llm-gateway/resolution/session-model-repoint', () => ({
  ...realRepoint,
  repointRetiredSessionModel: async (m: string) => m,
}));

const { buildSessionSandboxEnvVars } = await import('./session-sandbox-env-build');

const BASE_ARGS = {
  accountId: 'acc-1',
  projectId: 'proj-1',
  sessionId: 'sess-1',
  userId: 'user-1',
  repoUrl: 'https://example.test/repo.git',
  baseRef: 'main',
  defaultBranch: 'main',
  agentName: 'default',
};

describe('buildSessionSandboxEnvVars — Finding #10 policyRead before piPackagesRead', () => {
  beforeEach(() => {
    piBundleCalls = 0;
  });

  test('skips pi package S3 bundle read when input.harness is omitted and DB harness !== pi', async () => {
    dbHarness = 'claude-code';
    const env = await buildSessionSandboxEnvVars(BASE_ARGS);
    expect(piBundleCalls).toBe(0);
    expect(env.KORTIX_HARNESS).toBe('claude-code');
    expect(env).not.toHaveProperty('KORTIX_PI_PACKAGES_BUNDLE_URL');
  });

  test('reads pi package S3 bundle when DB harness is pi and input.harness is omitted', async () => {
    dbHarness = 'pi';
    const env = await buildSessionSandboxEnvVars(BASE_ARGS);
    expect(piBundleCalls).toBe(1);
    expect(env.KORTIX_HARNESS).toBe('pi');
    expect(env.KORTIX_PI_PACKAGES_BUNDLE_URL).toBe('https://bucket.example/bundle.tar.gz');
  });
});
