import { describe, expect, mock, test } from 'bun:test';

const realConfigReleasesStore = await import('../../config-releases/store');
mock.module('../../config-releases/store', () => ({
  ...realConfigReleasesStore,
  getConfigArchiveStore: () => ({ signedUrl: async () => 'https://archive.kortix.test/release.tar?sig=1' }),
}));
const realSnapshotStore = await import('../../git-proxy/project-snapshot-store');
mock.module('../../git-proxy/project-snapshot-store', () => ({
  ...realSnapshotStore,
  presignProjectSnapshotDownload: async () => ({ url: 'https://snapshots.kortix.test/s.tar?sig=1' }),
}));
const realLlmBaseUrl = await import('../../llm-gateway/sandbox-base-url');
mock.module('../../llm-gateway/sandbox-base-url', () => ({
  ...realLlmBaseUrl,
  resolveLlmGatewayBaseUrl: () => 'https://gateway.kortix.test/v1',
}));

const { resolveSessionNetwork } = await import('./session-network');
const { NETWORK_POLICY_PLATINUM_ONLY_MESSAGE } = await import('./sandbox-provisioning-error');
const { CnE2bProvider } = await import('../providers/cn-e2b');
import type { SandboxProvider } from '../providers/contract';

describe('cn-e2b outbound network policy handling', () => {
  test('open internet (omitted or null network) resolves to undefined for cn-e2b', async () => {
    expect(await resolveSessionNetwork(null, 'cn-e2b')).toBeUndefined();
    expect(await resolveSessionNetwork(undefined, 'cn-e2b')).toBeUndefined();
    expect(await resolveSessionNetwork({ residential_proxy: false }, 'cn-e2b')).toBeUndefined();
  });

  test('restricted environment network (allow or deny) refuses cn-e2b fail-closed with [network-policy]', async () => {
    await expect(resolveSessionNetwork({ allow: ['pypi.org'] }, 'cn-e2b')).rejects.toThrow(
      NETWORK_POLICY_PLATINUM_ONLY_MESSAGE,
    );
    await expect(resolveSessionNetwork({ allow: [] }, 'cn-e2b')).rejects.toThrow('[network-policy]');
    await expect(resolveSessionNetwork({ deny: ['10.0.0.0/8'] }, 'cn-e2b')).rejects.toThrow(
      NETWORK_POLICY_PLATINUM_ONLY_MESSAGE,
    );
  });

  test('CnE2bProvider has no updateNetwork capability so runtime policy updates report unsupported', () => {
    const provider: SandboxProvider = new CnE2bProvider();
    expect(provider.updateNetwork).toBeUndefined();
    expect(provider.getBlockedConnections).toBeUndefined();
  });
});
