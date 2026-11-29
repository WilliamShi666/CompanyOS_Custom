/**
 * Cross-harness session search and message window routes:
 * - `POST /{workspaceId}/sessions/search`
 * - `GET /{workspaceId}/sessions/{sessionId}/messages/{messageId}`
 *
 * Mounted on `projectsApp`, serving both `/v1/workspaces/:workspaceId/...`
 * and `/v1/projects/:projectId/...`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import {
  SessionMessageWindowResponseSchema,
  SessionSearchQuerySchema,
  SessionSearchResponseSchema,
} from '@kortix/api-contract/session-search';
import { PROJECT_ACTIONS } from '../../iam';
import { logger } from '../../lib/logger';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { storedLogReadDenial } from '../../middleware/rate-limit';
import { auth, errors, json } from '../../openapi';
import { recordAuditEvent } from '../../shared/audit';
import { workspaceIdParam } from '../../shared/route-params';
import { assertProjectCapability, loadProjectForUser, loadVisibleSession, sessionIsTombstoned } from '../lib/access';
import { projectsApp } from '../lib/app';
import { resolveInteractiveCrossSessionContext } from '../lib/interactive-cross-session';
import { readSessionMessageWindow } from '../session-log-read';
import { SearchBusyError, SearchTimeoutError, searchProjectSessions } from '../session-search/service';
import { resolveSessionBinding } from './lib/route-bindings';

const DEFAULT_WINDOW_CONTEXT = 5;
const MAX_WINDOW_CONTEXT = 25;

const SearchErrorEnvelopeSchema = z.object({
  error: z.string(),
  code: z.enum(['search_busy', 'search_timeout']),
  message: z.string(),
});

const searchParams = z.object({ workspaceId: z.string() });
const windowParams = z.object({
  workspaceId: z.string(),
  sessionId: z.string(),
  messageId: z.string(),
});

function parseClampedWindowCount(
  raw: string | undefined,
  name: 'before' | 'after',
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw === '') return { ok: true, value: DEFAULT_WINDOW_CONTEXT };
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return { ok: false, error: `${name} must be an integer` };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    return { ok: false, error: `${name} must be a safe integer` };
  }
  return { ok: true, value: Math.min(MAX_WINDOW_CONTEXT, Math.max(0, parsed)) };
}

export function registerSessionSearchRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/search',
      tags: ['sessions'],
      summary: 'Search session logs across harnesses in a workspace',
      description:
        'Full-text search across visible sessions in the workspace (`PostgresFtsRetriever` + `Bm25RecencyScorer`). ' +
        'Protected by a proportional concurrency semaphore and 3000ms statement timeout (`503 search_busy` / `503 search_timeout`), ' +
        'plus two-stage authoritative RBAC verification (`loadVisibleSessionsForList`).',
      ...auth,
      request: {
        params: searchParams,
        body: {
          content: { 'application/json': { schema: SessionSearchQuerySchema } },
          required: true,
        },
      },
      responses: {
        200: json(SessionSearchResponseSchema, 'Matching session log hits'),
        503: json(SearchErrorEnvelopeSchema, 'Search capacity saturated or query timed out'),
        ...errors(400, 401, 403, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const query = c.req.valid('json');

      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_SESSION_READ,
      );

      try {
        const result = await searchProjectSessions({
          loaded,
          callerSessionId: c.get('sessionId') ?? null,
          boundCredentialSessionId: callerKortixSessionId(c),
          query,
        });
        return c.json(result, 200);
      } catch (error) {
        if (error instanceof SearchBusyError) {
          return c.json(
            { error: error.message, code: error.code, message: error.message },
            503,
            { 'Retry-After': '2' },
          );
        }
        if (error instanceof SearchTimeoutError) {
          return c.json(
            { error: error.message, code: error.code, message: error.message },
            503,
          );
        }
        throw error;
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/messages/{messageId}',
      tags: ['sessions'],
      summary: 'Read a bounded context window around a session log message',
      description:
        'Returns `[anchor - before, anchor, anchor + after]` within the anchor message thread (`0..25`, default `5`). ' +
        'Enforces read-only visibility including Tier 2B interactive same-user cross-session reads.',
      ...auth,
      request: {
        params: windowParams,
        query: z.object({
          before: z.string().optional(),
          after: z.string().optional(),
        }),
      },
      responses: {
        200: json(SessionMessageWindowResponseSchema, 'Message context window'),
        ...errors(400, 401, 403, 404, 429),
      },
    }),
    async (c) => {
      const { workspaceId: projectId, sessionId, messageId } = c.req.valid('param');
      const denied = storedLogReadDenial(c, sessionId);
      if (denied) return c.json(denied.body, 429, { 'Retry-After': denied.retryAfter });

      if (!messageId || messageId.length > 256) {
        return c.json({ error: 'Invalid message id' }, 400);
      }
      const query = c.req.valid('query');
      const before = parseClampedWindowCount(query.before, 'before');
      if (!before.ok) return c.json({ error: before.error }, 400);
      const after = parseClampedWindowCount(query.after, 'after');
      if (!after.ok) return c.json({ error: after.error }, 400);

      const binding = await resolveSessionBinding(c, projectId, sessionId, 'read');
      if (binding.kind === 'error') return binding.response as never;
      const { loaded } = binding;
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_SESSION_READ,
      );

      const boundSessionId = callerKortixSessionId(c);
      const interactive = boundSessionId
        ? await resolveInteractiveCrossSessionContext({
            actor: loaded.actor,
            loadedUserId: loaded.userId,
            projectId,
            accountId: loaded.row.accountId,
            boundCredentialSessionId: boundSessionId,
          })
        : null;
      if (interactive?.humanProjectAccessRevoked) {
        return c.json({ error: 'You do not have access to this workspace' }, 403);
      }

      const visible = await loadVisibleSession(
        loaded,
        sessionId,
        c.get('sessionId') ?? null,
        boundSessionId,
        {
          spawnAncestorRead: true,
          triggerReaderRead: true,
          personRead: true,
          ...(boundSessionId !== null
            ? {
                interactiveSameUserRead: interactive?.interactiveHumanUserId
                  ? { userId: interactive.interactiveHumanUserId }
                  : true,
              }
            : {}),
        },
      );
      if (!visible || sessionIsTombstoned(visible.row)) {
        return c.json({ error: 'Not found' }, 404);
      }

      const window = await readSessionMessageWindow({
        sessionId,
        messageId,
        before: before.value,
        after: after.value,
      });
      if (!window) {
        return c.json({ error: 'Not found' }, 404);
      }

      if (boundSessionId !== null && boundSessionId !== sessionId) {
        try {
          await recordAuditEvent({
            accountId: loaded.row.accountId,
            projectId,
            sessionId: boundSessionId,
            actorUserId: loaded.userId,
            onBehalfOfUserId: interactive?.interactiveHumanUserId ?? null,
            action: 'project.session_message_window_cross_session_read',
            resourceType: 'project_session',
            resourceId: sessionId,
            messageId,
            metadata: {
              via:
                visible.row.visibility === 'project'
                  ? 'project_shared_read'
                  : 'interactive_same_user_read',
              callerSessionId: boundSessionId,
              targetSessionId: sessionId,
            },
          });
        } catch (auditErr) {
          logger.warn('[session-search] failed to emit message-window audit event', {
            projectId,
            sessionId,
            error: auditErr instanceof Error ? auditErr.message : String(auditErr),
          });
        }
      }

      return c.json(window, 200);
    },
  );
}
