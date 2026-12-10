// Bug #10 regression test:
// 1. `project.gitops.merge` implies ONLY `project.gitops.read` and
//    `project.review.read` — never `project.secret.*`, `project.settings.write`,
//    `project.gitops.push`, or Customize/Files/Triggers writes.
// 2. A custom role granted CR merge + review act + audit read passes the
//    CR merge gate while `GET/POST /v1/projects/:id/secrets` and
//    `PATCH /v1/projects/:id` strictly return 403 at the HTTP API boundary.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { normalizePermissionImplies } from '../iam/catalog';

const ACCOUNT_ID = '00000000-0000-4000-b000-000000000101';
const PROJECT_ID = '00000000-0000-4000-b000-000000000202';
const REVIEWER_ID = '00000000-0000-4000-b000-000000000003';
const CR_ID = '00000000-0000-4000-b000-000000000404';

const LEGACY_OVERBUNDLED_IMPLIES = [
  'project.gitops.read',
  'project.review.read',
  'project.file.write',
  'project.settings.write',
  'project.sandbox.write',
  'project.model.write',
  'project.agent.write',
  'project.skill.write',
  'project.connector.write',
  'project.connector.connections.manage',
  'project.command.write',
  'project.secret.write',
  'project.trigger.create',
  'project.trigger.update',
  'project.trigger.delete',
  'project.trigger.fire',
];

// Effective permission set for a custom reviewer created with ONLY
// Merge CR (`project.gitops.merge`) + Review Act (`project.review.act`)
// + Account Audit Read (`audit.read`).
const REVIEWER_PERMS = new Set<string>([
  'project.read',
  'project.gitops.merge',
  'project.gitops.read',
  'project.review.read',
  'project.review.act',
  'audit.read',
]);

let checkedActions: string[] = [];

const actualHttpProjectAccess = await import('../projects/lib/http-project-access');
mock.module('../projects/lib/http-project-access', () => ({
  ...actualHttpProjectAccess,
  loadProjectForUser: async () => ({
    userId: REVIEWER_ID,
    row: {
      projectId: PROJECT_ID,
      accountId: ACCOUNT_ID,
      name: 'Synthetic Workspace',
      repoUrl: 'https://example.test/org/repo.git',
      defaultBranch: 'main',
      manifestPath: 'kortix.yaml',
      status: 'active',
    },
    access: { role: 'member' },
  }),
  assertProjectCapability: async (
    _c: unknown,
    _userId: string,
    _accountId: string,
    _projectId: string,
    action: string,
  ) => {
    checkedActions.push(action);
    if (!REVIEWER_PERMS.has(action)) {
      throw new HTTPException(403, {
        res: new Response(
          JSON.stringify({
            error: `Missing capability: ${action}`,
            code: 'project_role_insufficient',
            action,
          }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        ),
      });
    }
  },
  projectCapabilityAllowed: async (
    _c: unknown,
    _userId: string,
    _accountId: string,
    _projectId: string,
    action: string,
  ) => REVIEWER_PERMS.has(action),
}));

const actualChangeRequestRead = await import('../projects/lib/change-request-read');
mock.module('../projects/lib/change-request-read', () => ({
  ...actualChangeRequestRead,
  readableCr: async () => null,
}));

const { projectsApp } = await import('../projects/lib/app');
const { registerProjectDetailRoutes } = await import('../projects/routes/project-detail');
const { registerSecretsRoutes } = await import('../projects/routes/secrets');
const { registerChangeRequestActionsRoutes } = await import('../projects/routes/change-request-actions');

registerProjectDetailRoutes();
registerSecretsRoutes();
registerChangeRequestActionsRoutes();

function createApp() {
  const app = new Hono();
  app.use('/*', async (c, next) => {
    c.set('userId' as never, REVIEWER_ID as never);
    await next();
  });
  app.route('/v1/projects', projectsApp);
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return err.res ?? c.json({ error: err.message }, err.status);
    }
    return c.json({ error: (err as Error).message }, 500);
  });
  return app;
}

describe('Bug #10 — decouple project.gitops.merge from Secrets, Settings, Customize, and direct Push', () => {
  beforeEach(() => {
    checkedActions = [];
  });

  test('normalizePermissionImplies strips Secrets/Settings/Customize/Files/Triggers from project.gitops.merge', () => {
    const normalized = normalizePermissionImplies('project.gitops.merge', LEGACY_OVERBUNDLED_IMPLIES);
    expect(normalized).toEqual(['project.gitops.read', 'project.review.read']);
    for (const forbidden of [
      'project.gitops.push',
      'project.secret.read',
      'project.secret.write',
      'project.settings.write',
      'project.sandbox.write',
      'project.model.write',
      'project.agent.write',
      'project.skill.write',
      'project.connector.write',
      'project.connector.connections.manage',
      'project.command.write',
      'project.file.write',
      'project.trigger.create',
    ]) {
      expect(normalized).not.toContain(forbidden);
    }
  });

  test('normalizePermissionImplies keeps direct push (project.gitops.push) implications intact', () => {
    const pushImplies = normalizePermissionImplies('project.gitops.push', LEGACY_OVERBUNDLED_IMPLIES);
    expect(pushImplies).toContain('project.file.write');
    expect(pushImplies).toContain('project.secret.write');
    expect(pushImplies).toContain('project.settings.write');
  });

  test('custom reviewer with CR merge + audit read gets 403 on GET/POST secrets and PATCH workspace settings', async () => {
    const app = createApp();

    const getSecrets = await app.request(`/v1/projects/${PROJECT_ID}/secrets`, { method: 'GET' });
    expect(getSecrets.status).toBe(403);
    expect((await getSecrets.json()) as Record<string, unknown>).toMatchObject({
      code: 'project_role_insufficient',
      action: 'project.secret.read',
    });

    const postSecret = await app.request(`/v1/projects/${PROJECT_ID}/secrets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'SYNTHETIC_API_KEY', value: 'synthetic-value' }),
    });
    expect(postSecret.status).toBe(403);
    expect((await postSecret.json()) as Record<string, unknown>).toMatchObject({
      code: 'project_role_insufficient',
      action: 'project.secret.write',
    });

    const patchSettings = await app.request(`/v1/projects/${PROJECT_ID}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Unauthorized Rename' }),
    });
    expect(patchSettings.status).toBe(403);
    expect((await patchSettings.json()) as Record<string, unknown>).toMatchObject({
      code: 'project_role_insufficient',
      action: 'project.settings.write',
    });
  });

  test('custom reviewer with CR merge passes the project.gitops.merge gate on /change-requests/:id/merge', async () => {
    const app = createApp();
    // Passes assertProjectCapability(project.gitops.merge) and reaches CR lookup (404, not 403).
    const res = await app.request(`/v1/projects/${PROJECT_ID}/change-requests/${CR_ID}/merge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(checkedActions).toContain('project.gitops.merge');
    expect(res.status).toBe(404);
  });

  test('plain member without project.gitops.merge is rejected with 403 on /change-requests/:id/merge', async () => {
    REVIEWER_PERMS.delete('project.gitops.merge');
    try {
      const app = createApp();
      const res = await app.request(`/v1/projects/${PROJECT_ID}/change-requests/${CR_ID}/merge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(403);
      expect((await res.json()) as Record<string, unknown>).toMatchObject({
        code: 'project_role_insufficient',
        action: 'project.gitops.merge',
      });
    } finally {
      REVIEWER_PERMS.add('project.gitops.merge');
    }
  });
});
