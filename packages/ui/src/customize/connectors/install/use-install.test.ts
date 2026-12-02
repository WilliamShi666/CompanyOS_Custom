import { qk } from '@kortix/sdk/react';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, test } from 'bun:test';

import { discoverInstallTarget } from './install';
import { runInstallWithSubmission, type InstallAndConfigureDeps } from './use-install';

describe('runInstallWithSubmission', () => {
  const bailianTarget = discoverInstallTarget('百炼 · 高德地图 (Bailian Amap)', {
    id: 'kortix:bailian_amap:mcp',
    kind: 'mcp',
    name: 'Bailian Amap',
    template: {
      provider: 'mcp',
      url: 'https://dashscope.aliyuncs.com/api/v1/mcps/amap-maps/mcp',
      transport: 'http',
      auth: { type: 'bearer', in: 'header', name: 'Authorization', prefix: 'Bearer' },
    },
  });

  test('saves PLAZA_ALIYUN_BAILIAN_API_KEY, binds connector, and invalidates workspace-secrets even when initial pre-credential sync fails', async () => {
    const calls: Array<{ fn: string; args: unknown[] }> = [];
    const deps: InstallAndConfigureDeps = {
      random: () => 'abc123',
      createConnector: async (_projectId, draft) => {
        calls.push({ fn: 'createConnector', args: [draft] });
        return {
          sync: {
            synced: 0,
            errors: [{ slug: draft.slug, error: 'connect timed out' }],
          },
        };
      },
      setConnectorCredential: async (projectId, slug, input) => {
        calls.push({ fn: 'setConnectorCredential', args: [projectId, slug, input] });
        return { ok: true };
      },
      upsertWorkspaceSecret: async (projectId, input) => {
        calls.push({ fn: 'upsertWorkspaceSecret', args: [projectId, input] });
        return {};
      },
      setConnectorSecretBinding: async (projectId, slug, identifier) => {
        calls.push({ fn: 'setConnectorSecretBinding', args: [projectId, slug, identifier] });
        return { ok: true };
      },
      reconcileMemberConnection: async () => {
        throw new Error('unexpected reconcileMemberConnection');
      },
      updateConnectionCredential: async () => {
        throw new Error('unexpected updateConnectionCredential');
      },
      syncConnectors: async (projectId) => {
        calls.push({ fn: 'syncConnectors', args: [projectId] });
        return { synced: 1, errors: [] };
      },
    };

    const queryClient = new QueryClient();
    queryClient.setQueryData(['workspace-secrets', 'p1'], { can_manage: true, items: [] });
    queryClient.setQueryData(qk.project.secrets('p1'), { can_manage: true, items: [] });

    const { result, credentialResult } = await runInstallWithSubmission(deps, queryClient, {
      projectId: 'p1',
      target: bailianTarget,
      connectors: [],
      plazaGroup: 'aliyun-bailian',
      submission: {
        name: '百炼 · 高德地图 (Bailian Amap)',
        plaza: { mode: 'shared', sharedKeyValue: 'sk-synthetic-plaza' },
      },
    });

    expect(result.status).toBe('sync_failed');
    expect(credentialResult).toEqual({
      configured: true,
      savedWorkspaceSecret: true,
      postSyncError: null,
    });

    expect(calls.map((c) => c.fn)).toEqual([
      'createConnector',
      'upsertWorkspaceSecret',
      'setConnectorSecretBinding',
      'syncConnectors',
    ]);
    expect(calls[1]?.args).toEqual([
      'p1',
      {
        name: 'PLAZA_ALIYUN_BAILIAN_API_KEY',
        identifier: 'PLAZA_ALIYUN_BAILIAN_API_KEY',
        consumer: 'connector',
        strategy: 'broker',
        value: 'sk-synthetic-plaza',
      },
    ]);
    expect(calls[2]?.args).toEqual(['p1', result.slug, 'PLAZA_ALIYUN_BAILIAN_API_KEY']);

    expect(queryClient.getQueryState(['workspace-secrets', 'p1'])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.project.secrets('p1'))?.isInvalidated).toBe(true);
  });

  test('reports post-credential sync error without skipping secret binding when upstream stays unreachable', async () => {
    const bindings: unknown[] = [];
    const deps: InstallAndConfigureDeps = {
      random: () => 'xyz789',
      createConnector: async (_projectId, draft) => ({
        sync: { synced: 0, errors: [{ slug: draft.slug, error: 'initial timeout' }] },
      }),
      setConnectorCredential: async () => ({ ok: true }),
      upsertWorkspaceSecret: async () => ({}),
      setConnectorSecretBinding: async (_pid, slug, identifier) => {
        bindings.push({ slug, identifier });
        return { ok: true };
      },
      reconcileMemberConnection: async () => {
        throw new Error('unexpected');
      },
      updateConnectionCredential: async () => ({ ok: true }),
      syncConnectors: async () => ({
        synced: 0,
        errors: [{ slug: 'bailian-amap-xyz789', error: 'upstream timed out' }],
      }),
    };

    const queryClient = new QueryClient();
    const { credentialResult } = await runInstallWithSubmission(deps, queryClient, {
      projectId: 'p1',
      target: bailianTarget,
      connectors: [],
      plazaGroup: 'aliyun-bailian',
      submission: {
        name: '百炼 · 高德地图 (Bailian Amap)',
        plaza: { mode: 'shared', sharedKeyValue: 'sk-synthetic-plaza' },
      },
    });

    expect(bindings).toEqual([
      { slug: 'bailian-amap-xyz789', identifier: 'PLAZA_ALIYUN_BAILIAN_API_KEY' },
    ]);
    expect(credentialResult).toEqual({
      configured: true,
      savedWorkspaceSecret: true,
      postSyncError: 'upstream timed out',
    });
  });

  test('still invalidates workspace-secrets cache if upsertWorkspaceSecret succeeds before binding throws', async () => {
    const deps: InstallAndConfigureDeps = {
      random: () => 'binderr1',
      createConnector: async () => ({ sync: { synced: 1, errors: [] } }),
      setConnectorCredential: async () => ({ ok: true }),
      upsertWorkspaceSecret: async () => ({}),
      setConnectorSecretBinding: async () => {
        throw new Error('binding failed');
      },
      reconcileMemberConnection: async () => {
        throw new Error('unexpected');
      },
      updateConnectionCredential: async () => ({ ok: true }),
      syncConnectors: async () => ({ synced: 0, errors: [] }),
    };

    const queryClient = new QueryClient();
    queryClient.setQueryData(['workspace-secrets', 'p1'], { items: [] });
    queryClient.setQueryData(qk.project.secrets('p1'), { items: [] });

    await expect(
      runInstallWithSubmission(deps, queryClient, {
        projectId: 'p1',
        target: bailianTarget,
        connectors: [],
        plazaGroup: 'aliyun-bailian',
        submission: {
          name: '百炼 · 高德地图 (Bailian Amap)',
          plaza: { mode: 'shared', sharedKeyValue: 'sk-synthetic-plaza' },
        },
      }),
    ).rejects.toThrow('binding failed');

    expect(queryClient.getQueryState(['workspace-secrets', 'p1'])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.project.secrets('p1'))?.isInvalidated).toBe(true);
  });

  test('overrides connector URL & transport from instanceUrl submission without falling back to placeholder URL', async () => {
    const drafts: unknown[] = [];
    const deps: InstallAndConfigureDeps = {
      random: () => 'inst01',
      createConnector: async (_projectId, draft) => {
        drafts.push(draft);
        return { sync: { synced: 1, errors: [] } };
      },
      setConnectorCredential: async () => ({ ok: true }),
      upsertWorkspaceSecret: async () => ({}),
      setConnectorSecretBinding: async () => ({ ok: true }),
      reconcileMemberConnection: async () => {
        throw new Error('unexpected');
      },
      updateConnectionCredential: async () => ({ ok: true }),
      syncConnectors: async () => ({ synced: 1, errors: [] }),
    };

    const modelscopeTarget = discoverInstallTarget('ModelScope Plaza', {
      id: 'kortix:modelscope:mcp',
      kind: 'mcp',
      name: 'ModelScope Plaza',
      template: {
        provider: 'mcp',
        url: 'https://mcp.api-inference.modelscope.net/sse',
        transport: 'sse',
        auth: { type: 'bearer', in: 'header', name: 'Authorization', prefix: 'Bearer' },
      },
    });

    const queryClient = new QueryClient();
    await runInstallWithSubmission(deps, queryClient, {
      projectId: 'p1',
      target: modelscopeTarget,
      connectors: [{ slug: 'modelscope-plaza-old001', provider: 'mcp', name: 'ModelScope Plaza' }],
      plazaGroup: 'modelscope',
      submission: {
        name: 'ModelScope Plaza',
        instanceUrl: 'https://mcp.api-inference.modelscope.net/user-99/sse',
        transport: 'sse',
      },
    });

    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      provider: 'mcp',
      url: 'https://mcp.api-inference.modelscope.net/user-99/sse',
      transport: 'sse',
    });
  });
});
