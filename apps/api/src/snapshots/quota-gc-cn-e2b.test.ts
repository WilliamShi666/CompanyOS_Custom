import { describe, expect, test } from 'bun:test';
import { config } from '../config';
import { cnE2bSnapshotQuotaIo, reconcileSnapshotQuota } from './quota-gc';
import type { AliyunSandboxOpenApiClient } from './providers/cn-e2b-aliyun-openapi';

describe('cn-e2b template quota GC', () => {
  test('reaps broken and superseded default templates while protecting referenced ones', async () => {
    const prevKey = config.CN_SANDBOX_API_KEY;
    const prevQuota = config.CN_SANDBOX_TEMPLATE_QUOTA;
    (config as { CN_SANDBOX_API_KEY: string }).CN_SANDBOX_API_KEY = 'e2b_key';
    (config as { CN_SANDBOX_TEMPLATE_QUOTA: number }).CN_SANDBOX_TEMPLATE_QUOTA = 10;

    const deleted: string[] = [];
    const now = Date.parse('2026-12-10T00:00:00Z');
    const mkIso = (daysAgo: number) => new Date(now - daysAgo * 86_400_000).toISOString();

    try {
      const fakeClient = {
        isConfigured: () => true,
        isDataPlaneConfigured: () => true,
        listTemplates: async () => [
          { templateId: 'tpl-broken', name: 'kortix-tpl-broken', status: 'failed', createdAt: mkIso(1) },
          { templateId: 'tpl-ref', name: 'kortix-tpl-live', status: 'ready', createdAt: mkIso(20) },
          { templateId: 'tpl-idle', name: 'kortix-tpl-old', status: 'ready', createdAt: mkIso(14), lastUsedAt: mkIso(10) },
          ...Array.from({ length: 6 }, (_, i) => ({
            templateId: `tpl-ext-${i}`,
            name: `external-${i}`,
            status: 'ready',
            createdAt: mkIso(1),
          })),
        ],
        deleteTemplate: async (id: string) => {
          deleted.push(id);
        },
      } as unknown as AliyunSandboxOpenApiClient;

      const io = cnE2bSnapshotQuotaIo(fakeClient);
      io.loadReferencedSnapshotNames = async () => new Set(['kortix-tpl-live']);

      const res = await reconcileSnapshotQuota(
        { now, budgetState: { lastReportedAtMs: null } },
        io,
      );
      expect(res.observationStatus).toBe('complete');
      expect(res.orgTotal).toBe(9);
      expect(res.deleted).toBe(2);
      expect(deleted).toEqual(['tpl-broken', 'tpl-idle']);
    } finally {
      (config as { CN_SANDBOX_API_KEY: string }).CN_SANDBOX_API_KEY = prevKey;
      (config as { CN_SANDBOX_TEMPLATE_QUOTA: number }).CN_SANDBOX_TEMPLATE_QUOTA = prevQuota;
    }
  });

  test('reaps superseded kortix-mykortix-* templates while protecting configured CN_SANDBOX_TEMPLATE / CN_SANDBOX_MYKORTIX_TEMPLATE via pinnedNames', async () => {
    const prevKey = config.CN_SANDBOX_API_KEY;
    const prevQuota = config.CN_SANDBOX_TEMPLATE_QUOTA;
    const prevTpl = config.CN_SANDBOX_TEMPLATE;
    const prevMyKortixTpl = config.CN_SANDBOX_MYKORTIX_TEMPLATE;
    (config as { CN_SANDBOX_API_KEY: string }).CN_SANDBOX_API_KEY = 'e2b_key';
    (config as { CN_SANDBOX_TEMPLATE_QUOTA: number }).CN_SANDBOX_TEMPLATE_QUOTA = 20;
    (config as { CN_SANDBOX_TEMPLATE: string }).CN_SANDBOX_TEMPLATE = 'kortix-tpl-pinned-default';
    (config as { CN_SANDBOX_MYKORTIX_TEMPLATE: string }).CN_SANDBOX_MYKORTIX_TEMPLATE = 'kortix-mykortix-dev-ffffffffffffffff';

    const deleted: string[] = [];
    const now = Date.parse('2026-12-10T00:00:00Z');
    const mkIso = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();

    try {
      const myKortix = Array.from({ length: 14 }, (_, i) => ({
        templateId: `tpl-mk-${i}`,
        name: `kortix-mykortix-dev-${i.toString(16).padStart(16, '0')}`,
        status: 'ready',
        createdAt: mkIso(i + 1),
        lastUsedAt: mkIso(i + 1),
      }));
      const fakeClient = {
        isConfigured: () => true,
        isDataPlaneConfigured: () => true,
        listTemplates: async () => [
          // Configured pinned default: idle > 7d and NOT in loadReferencedSnapshotNames, must survive.
          {
            templateId: 'tpl-pin-default',
            name: 'kortix-tpl-pinned-default',
            status: 'ready',
            createdAt: mkIso(24 * 30),
            lastUsedAt: mkIso(24 * 20),
          },
          // Configured pinned My Kortix: older than freshest 12 and NOT in loadReferencedSnapshotNames, must survive.
          {
            templateId: 'tpl-pin-mk',
            name: 'kortix-mykortix-dev-ffffffffffffffff',
            status: 'ready',
            createdAt: mkIso(500),
            lastUsedAt: mkIso(500),
          },
          ...myKortix,
        ],
        deleteTemplate: async (id: string) => {
          deleted.push(id);
        },
      } as unknown as AliyunSandboxOpenApiClient;

      const io = cnE2bSnapshotQuotaIo(fakeClient);
      io.loadReferencedSnapshotNames = async () => new Set();

      const res = await reconcileSnapshotQuota(
        { now, budgetState: { lastReportedAtMs: null } },
        io,
      );
      expect(res.observationStatus).toBe('complete');
      expect(res.orgTotal).toBe(16);
      expect(res.managedCount).toBe(16);
      expect(deleted).toEqual(['tpl-mk-12', 'tpl-mk-13']);
      expect(deleted).not.toContain('tpl-pin-default');
      expect(deleted).not.toContain('tpl-pin-mk');
    } finally {
      (config as { CN_SANDBOX_API_KEY: string }).CN_SANDBOX_API_KEY = prevKey;
      (config as { CN_SANDBOX_TEMPLATE_QUOTA: number }).CN_SANDBOX_TEMPLATE_QUOTA = prevQuota;
      (config as { CN_SANDBOX_TEMPLATE: string }).CN_SANDBOX_TEMPLATE = prevTpl;
      (config as { CN_SANDBOX_MYKORTIX_TEMPLATE: string }).CN_SANDBOX_MYKORTIX_TEMPLATE = prevMyKortixTpl;
    }
  });
});
