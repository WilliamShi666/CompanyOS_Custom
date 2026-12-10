import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const win = new Window({ width: 1440, height: 900 });
const previous = new Map<string, PropertyDescriptor | undefined>();
for (const key of [
  'window',
  'document',
  'navigator',
  'location',
  'getComputedStyle',
  'Element',
  'HTMLElement',
  'HTMLButtonElement',
  'HTMLInputElement',
  'Node',
  'NodeFilter',
  'ShadowRoot',
  'DocumentFragment',
  'MutationObserver',
  'Event',
  'CustomEvent',
  'FocusEvent',
  'KeyboardEvent',
  'MouseEvent',
  'PointerEvent',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
]) {
  previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  const val =
    key === 'window'
      ? win
      : key === 'IS_REACT_ACT_ENVIRONMENT'
        ? true
        : key === 'getComputedStyle'
          ? win.getComputedStyle.bind(win)
          : key === 'requestAnimationFrame'
            ? (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0)
            : key === 'cancelAnimationFrame'
              ? (id: number) => clearTimeout(id)
              : Reflect.get(win, key);
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: val });
}

const { createRoot } = await import('react-dom/client');
const { UiProvider } = await import('../../providers/ui-provider');
const { AgentDrivesSection } = await import('./agent-drives-section');
const {
  ALL_MOUNT_AGENTS,
  buildMountShareRequests,
  defaultMountTarget,
  isPathMountedForTargets,
} = await import('./agent-drives-mounts');

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const DRIVE_ID = '22222222-2222-4222-8222-222222222222';
const VIEWER_ID = '33333333-3333-4333-8333-333333333333';

interface StoredGrant {
  grantId: string;
  path: string;
  agentName: string;
  level: 'read' | 'write' | 'manage';
}

interface RecordedPut {
  status: number;
  body: Record<string, unknown>;
}

/**
 * In-memory fake of the real `/v1/drives` HTTP contract (`apps/api/src/drives/routes.ts`):
 * - `PUT /v1/drives/:driveId/access` enforces `ShareBody`: `principalType === 'agent'`
 *   and non-empty `principalId` naming a declared agent; otherwise returns `400 Validation failed`.
 * - `GET /v1/drives/:driveId/mounts` returns empty (post-2026-11-03 agent-first contract).
 * - `GET /v1/drives/:driveId/agents/:agentName/mounts` returns only that agent's mounts.
 */
function createDriveServer(agents: string[] = ['eng-builder', 'cs-triage']) {
  const grants: StoredGrant[] = [];
  const puts: RecordedPut[] = [];
  const deletes: string[] = [];
  let seq = 1;

  const folders = ['/01-Company-Handbook', '/02-Product-Specs', '/03-CS-Playbooks'];

  const mountPathFor = (path: string) =>
    `/drives/${path
      .split('/')
      .filter(Boolean)
      .pop()!
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')}`;

  const fetchImpl: typeof fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init.method ?? 'GET').toUpperCase();
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/v1/drives') {
      return Response.json({
        drives: [
          {
            driveId: DRIVE_ID,
            kind: 'project',
            name: 'Files',
            projectId: PROJECT_ID,
            access: 'manage',
            personalFolder: '/Users/admin',
            sharedDrives: true,
            sharedWithMe: [],
          },
        ],
      });
    }

    if (method === 'GET' && pathname === `/v1/drives/${DRIVE_ID}/access`) {
      const path = url.searchParams.get('path') ?? '/';
      return Response.json({
        path,
        access: 'manage',
        grantable: path !== '/',
        grants: grants
          .filter((g) => g.path === path)
          .map((g) => ({
            grantId: g.grantId,
            path: g.path,
            inherited: false,
            system: false,
            principalType: 'agent',
            principalId: `sa-${g.agentName}`,
            label: g.agentName,
            level: g.level,
          })),
      });
    }

    if (method === 'GET' && pathname === `/v1/drives/${DRIVE_ID}/files`) {
      const path = url.searchParams.get('path') ?? '/';
      const entries =
        path === '/'
          ? [
              ...folders.map((p) => ({ path: p, name: p.slice(1), type: 'dir', size: 0, mtime: 1 })),
              { path: '/Users', name: 'Users', type: 'dir', size: 0, mtime: 1 },
            ]
          : [];
      return Response.json({ entries, access: 'manage' });
    }

    if (method === 'GET' && pathname === `/v1/drives/${DRIVE_ID}/principals`) {
      return Response.json({
        people: [],
        teams: [],
        agents: agents.map((id) => ({ id, label: id })),
      });
    }

    if (method === 'GET' && pathname === `/v1/drives/${DRIVE_ID}/mounts`) {
      // Exact backend contract (`apps/api/src/drives/routes.ts`): always empty.
      return Response.json({ mounts: [], skipped: [], slots: 8 });
    }

    const agentMountsMatch = pathname.match(new RegExp(`^/v1/drives/${DRIVE_ID}/agents/([^/]+)/mounts$`));
    if (method === 'GET' && agentMountsMatch) {
      const agentName = decodeURIComponent(agentMountsMatch[1]!);
      return Response.json({
        mounts: grants
          .filter((g) => g.agentName === agentName)
          .map((g) => ({
            path: g.path,
            mountPath: mountPathFor(g.path),
            readOnly: g.level === 'read',
            via: 'agent',
            grantId: g.grantId,
            level: g.level,
          })),
        skipped: [],
        slots: 8,
      });
    }

    if (method === 'PUT' && pathname === `/v1/drives/${DRIVE_ID}/access`) {
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      const issues: Array<{ path: string[]; message: string }> = [];
      if (typeof body.path !== 'string' || !body.path || body.path === '/') {
        issues.push({ path: ['path'], message: 'Invalid path' });
      }
      if (body.principalType !== 'agent') {
        issues.push({ path: ['principalType'], message: 'Invalid literal value, expected "agent"' });
      }
      if (typeof body.principalId !== 'string' || body.principalId.trim().length === 0) {
        issues.push({ path: ['principalId'], message: 'Required' });
      }
      if (body.level !== 'read' && body.level !== 'write' && body.level !== 'manage') {
        issues.push({ path: ['level'], message: 'Invalid level' });
      }
      if (issues.length > 0) {
        puts.push({ status: 400, body });
        return Response.json({ error: 'Validation failed', issues }, { status: 400 });
      }
      const agentName = String(body.principalId).trim();
      if (!agents.includes(agentName)) {
        puts.push({ status: 404, body });
        return Response.json({ error: 'No agent by that name in this project' }, { status: 404 });
      }
      const existing = grants.find((g) => g.path === body.path && g.agentName === agentName);
      if (existing) {
        existing.level = body.level as StoredGrant['level'];
        puts.push({ status: 200, body });
        return Response.json({ grantId: existing.grantId });
      }
      const grantId = `grant-${seq++}`;
      grants.push({
        grantId,
        path: String(body.path),
        agentName,
        level: body.level as StoredGrant['level'],
      });
      puts.push({ status: 200, body });
      return Response.json({ grantId });
    }

    const deleteMatch = pathname.match(new RegExp(`^/v1/drives/${DRIVE_ID}/access/([^/]+)$`));
    if (method === 'DELETE' && deleteMatch) {
      const grantId = decodeURIComponent(deleteMatch[1]!);
      const idx = grants.findIndex((g) => g.grantId === grantId);
      if (idx >= 0) grants.splice(idx, 1);
      deletes.push(grantId);
      return new Response(null, { status: 204 });
    }

    return Response.json({ error: `Unhandled route: ${method} ${pathname}` }, { status: 404 });
  }) as typeof fetch;

  return { fetchImpl, grants, puts, deletes };
}

let root: Root | undefined;
let client: QueryClient | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  client?.clear();
  client = undefined;
  document.body.innerHTML = '';
});

afterAll(() => {
  for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  configureKortix({ backendUrl: '', getToken: async () => null });
  void win.happyDOM.close();
});

async function flush(times = 6) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

function findButton(label: string): HTMLButtonElement {
  const buttons = [...document.querySelectorAll('button')];
  const found = buttons.find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label);
  if (!found) {
    throw new Error(`Button "${label}" not found. Available: ${buttons.map((b) => JSON.stringify(b.textContent?.trim())).join(', ')}`);
  }
  return found;
}

async function renderSection(agentName?: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  client = queryClient;
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <UiProvider useViewerId={() => VIEWER_ID}>
        <QueryClientProvider client={queryClient}>
          <AgentDrivesSection projectId={PROJECT_ID} agentName={agentName} />
        </QueryClientProvider>
      </UiProvider>,
    );
  });
  await flush();
}

describe('AgentDrivesSection mount contract (Bug #1)', () => {
  test('workspace-level /admin/drives mounts a shared folder with valid agent principalType + principalId and returns 200', async () => {
    const server = createDriveServer(['eng-builder', 'cs-triage']);
    configureKortix({ backendUrl: 'http://backend.test/v1', getToken: async () => 'synthetic-token', fetch: server.fetchImpl });

    await renderSection(undefined);

    await act(async () => {
      findButton('Mount folder').click();
    });
    await flush();

    await act(async () => {
      findButton('01-Company-Handbook').click();
    });
    await flush();

    await act(async () => {
      findButton('Mount /01-Company-Handbook').click();
    });
    await flush();

    expect(server.puts.length).toBeGreaterThan(0);
    expect(server.puts.every((p) => p.status === 200)).toBe(true);
    expect(server.puts.every((p) => p.body.principalType === 'agent' && typeof p.body.principalId === 'string' && p.body.principalId.length > 0)).toBe(true);
    expect(server.grants.map((g) => [g.path, g.agentName, g.level]).sort()).toEqual([
      ['/01-Company-Handbook', 'cs-triage', 'read'],
      ['/01-Company-Handbook', 'eng-builder', 'read'],
    ]);
    // Mounted folder is visible in the /admin/drives list after mounting.
    expect(document.querySelector('[data-testid="drive-mounts"]')?.textContent).toContain('/drives/01-company-handbook');
  });

  test('agent-specific /admin/agents/<id> mounts a shared folder only to that agent and preserves per-agent isolation', async () => {
    const server = createDriveServer(['eng-builder', 'cs-triage']);
    configureKortix({ backendUrl: 'http://backend.test/v1', getToken: async () => 'synthetic-token', fetch: server.fetchImpl });

    await renderSection('cs-triage');

    await act(async () => {
      findButton('Mount folder').click();
    });
    await flush();

    await act(async () => {
      findButton('03-CS-Playbooks').click();
    });
    await flush();

    await act(async () => {
      findButton('Mount /03-CS-Playbooks').click();
    });
    await flush();

    expect(server.puts).toEqual([
      {
        status: 200,
        body: expect.objectContaining({
          path: '/03-CS-Playbooks',
          principalType: 'agent',
          principalId: 'cs-triage',
          level: 'read',
        }),
      },
    ]);
    // Per-agent isolation: cs-triage mounts /03-CS-Playbooks, eng-builder does NOT.
    expect(server.grants.filter((g) => g.agentName === 'cs-triage').map((g) => g.path)).toEqual(['/03-CS-Playbooks']);
    expect(server.grants.filter((g) => g.agentName === 'eng-builder')).toEqual([]);
    expect(document.querySelector('[data-testid="drive-mounts"]')?.textContent).toContain('/drives/03-cs-playbooks');

    // Re-rendering for eng-builder must NOT display cs-triage's mount.
    await act(async () => root?.unmount());
    root = undefined;
    document.body.innerHTML = '';
    await renderSection('eng-builder');
    expect(document.querySelector('[data-testid="drive-mounts"]')?.textContent).not.toContain('/drives/03-cs-playbooks');
  });

  test('workspace-level /admin/drives unmounts a single agent mount without disturbing other agents', async () => {
    const server = createDriveServer(['eng-builder', 'cs-triage']);
    server.grants.push(
      { grantId: 'grant-eng', path: '/01-Company-Handbook', agentName: 'eng-builder', level: 'read' },
      { grantId: 'grant-cs', path: '/03-CS-Playbooks', agentName: 'cs-triage', level: 'write' },
    );
    configureKortix({ backendUrl: 'http://backend.test/v1', getToken: async () => 'synthetic-token', fetch: server.fetchImpl });

    await renderSection(undefined);

    const mountsText = document.querySelector('[data-testid="drive-mounts"]')?.textContent ?? '';
    expect(mountsText).toContain('/drives/01-company-handbook');
    expect(mountsText).toContain('/drives/03-cs-playbooks');

    await act(async () => {
      findButton('Unmount /03-CS-Playbooks').click();
    });
    await flush();

    await act(async () => {
      findButton('Unmount').click();
    });
    await flush();

    expect(server.deletes).toEqual(['grant-cs']);
    expect(server.grants.map((g) => g.grantId)).toEqual(['grant-eng']);
    const afterText = document.querySelector('[data-testid="drive-mounts"]')?.textContent ?? '';
    expect(afterText).toContain('/drives/01-company-handbook');
    expect(afterText).not.toContain('/drives/03-cs-playbooks');
  });

  test('workspace-level /admin/drives with zero available agents keeps Mount disabled and never sends an invalid PUT', async () => {
    const server = createDriveServer([]);
    configureKortix({ backendUrl: 'http://backend.test/v1', getToken: async () => 'synthetic-token', fetch: server.fetchImpl });

    await renderSection(undefined);

    await act(async () => {
      findButton('Mount folder').click();
    });
    await flush();

    await act(async () => {
      findButton('01-Company-Handbook').click();
    });
    await flush();

    const mountBtn = findButton('Mount /01-Company-Handbook');
    expect(mountBtn.disabled).toBe(true);
    await act(async () => {
      mountBtn.click();
    });
    await flush();
    expect(server.puts).toEqual([]);
  });
});

describe('agent-drives-mounts pure contract', () => {
  test('never emits principalType=project or empty principalId across workspace and agent modes', () => {
    expect(defaultMountTarget([])).toBe('');
    expect(defaultMountTarget(['cs-triage'])).toBe('cs-triage');
    expect(defaultMountTarget(['eng-builder', 'cs-triage'])).toBe(ALL_MOUNT_AGENTS);

    // Workspace all-agents mount expands to concrete per-agent payloads.
    expect(
      buildMountShareRequests({
        driveId: DRIVE_ID,
        path: '/01-Company-Handbook',
        level: 'read',
        targetAgent: ALL_MOUNT_AGENTS,
        availableAgents: ['eng-builder', 'cs-triage'],
      }),
    ).toEqual([
      { driveId: DRIVE_ID, path: '/01-Company-Handbook', principalType: 'agent', principalId: 'eng-builder', level: 'read' },
      { driveId: DRIVE_ID, path: '/01-Company-Handbook', principalType: 'agent', principalId: 'cs-triage', level: 'read' },
    ]);

    // Workspace single-agent selection targets only that agent.
    expect(
      buildMountShareRequests({
        driveId: DRIVE_ID,
        path: '/03-CS-Playbooks',
        level: 'write',
        targetAgent: 'cs-triage',
        availableAgents: ['eng-builder', 'cs-triage'],
      }),
    ).toEqual([
      { driveId: DRIVE_ID, path: '/03-CS-Playbooks', principalType: 'agent', principalId: 'cs-triage', level: 'write' },
    ]);

    // Root path or missing target returns [] rather than an invalid request.
    expect(
      buildMountShareRequests({
        driveId: DRIVE_ID,
        path: '/',
        level: 'read',
        targetAgent: ALL_MOUNT_AGENTS,
        availableAgents: ['eng-builder'],
      }),
    ).toEqual([]);
    expect(
      buildMountShareRequests({
        driveId: DRIVE_ID,
        path: '/01-Company-Handbook',
        level: 'read',
        targetAgent: '',
        availableAgents: [],
      }),
    ).toEqual([]);

    // Per-agent mounted status does not bleed across agents.
    const rows = [
      {
        agentName: 'cs-triage',
        mount: { path: '/03-CS-Playbooks', mountPath: '/drives/03-cs-playbooks', readOnly: true, via: 'agent' as const, level: 'read' as const },
      },
    ];
    expect(isPathMountedForTargets(rows, '/03-CS-Playbooks', ['cs-triage'])).toBe(true);
    expect(isPathMountedForTargets(rows, '/03-CS-Playbooks', ['eng-builder'])).toBe(false);
    expect(isPathMountedForTargets(rows, '/03-CS-Playbooks', ['eng-builder', 'cs-triage'])).toBe(false);
  });
});
