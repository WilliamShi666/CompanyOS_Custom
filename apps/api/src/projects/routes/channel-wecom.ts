/**
 * WeCom (Enterprise WeChat / 企业微信) channel routes: connect a self-built app
 * by CorpId + CorpSecret + AgentId (plus optional Callback Token & EncodingAESKey),
 * read installation state, replace allowed_user_ids, and disconnect.
 *
 * The access sub-routes (`GET /users`, `GET /users/:user_id/photo`,
 * `POST /allowed-users`, `DELETE /allowed-users/:user_id`,
 * `DELETE /access-requests/:user_id`) come from `registerChannelAccessRoutes`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { CHANNEL_MAX_ALLOWED_USERS } from '../../channels/core/channel-access';
import { wecomAccessPort } from '../../channels/wecom/access';
import { WeComApiError, wecomGetAccessToken } from '../../channels/wecom/api';
import { WeComCryptoError, decodeWeComAesKey } from '../../channels/wecom/crypto';
import {
  WECOM_USER_ID,
  WeComAppInUseError,
  loadWeComInstall,
  loadWeComInstallByScopeId,
  releaseWeComInstall,
  saveWeComInstall,
  setWeComAllowedUserIds,
} from '../../channels/wecom/installs';
import { reconcileChannelConnectors } from '../../connectors/sync';
import { PROJECT_ACTIONS } from '../../iam';
import { logger } from '../../lib/logger';
import { auth, errors, json } from '../../openapi';
import type { AppEnv } from '../../types';
import { AnyObject, projectsApp } from '../lib/app';
import { channelContext, channelNotConnected, registerChannelAccessRoutes } from './channel-access';

const WECOM_CORP_ID_PATTERN = /^[A-Za-z0-9_.-]{4,128}$/;
const UserIds = z.array(z.string().regex(WECOM_USER_ID)).max(CHANNEL_MAX_ALLOWED_USERS);

function reconcileInBackground(projectId: string): void {
  void reconcileChannelConnectors(projectId).catch((error) =>
    logger.warn('[wecom] channel connector reconcile failed', {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function registerChannelWeComRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/channels/wecom/installation',
      tags: ['channels'],
      summary: 'Get the WeCom application installation',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: json(z.any(), 'OK'), ...errors(403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const ctx = await channelContext(c);
      if (ctx.response) return ctx.response;
      const installed = await wecomAccessPort.installation(ctx.projectId);
      return c.json(installed ?? { installed: false });
    },
  );

  registerChannelAccessRoutes(wecomAccessPort);

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/channels/wecom/connect',
      tags: ['channels'],
      summary: 'Connect a WeCom self-built application',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: AnyObject } } },
      },
      responses: { 200: json(z.any(), 'OK'), ...errors(400, 403, 404, 409, 502) },
    }),
    async (c: Context<AppEnv>) => {
      const ctx = await channelContext(c, PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE);
      if (ctx.response) return ctx.response;

      const body = (await c.req.json().catch(() => null)) as {
        corp_id?: unknown;
        corp_secret?: unknown;
        agent_id?: unknown;
        callback_token?: unknown;
        encoding_aes_key?: unknown;
        allowed_user_ids?: unknown;
      } | null;

      const corpId = typeof body?.corp_id === 'string' ? body.corp_id.trim() : '';
      const corpSecret = typeof body?.corp_secret === 'string' ? body.corp_secret.trim() : '';
      const agentId = parsePositiveInt(body?.agent_id);

      if (!WECOM_CORP_ID_PATTERN.test(corpId)) {
        return c.json(
          { error: 'corp_id must be a valid WeCom Corp ID (e.g. ww...)', code: 'wecom_corp_id_invalid' },
          400,
        );
      }
      if (!corpSecret || corpSecret.length > 256) {
        return c.json(
          { error: 'corp_secret is required', code: 'wecom_corp_secret_invalid' },
          400,
        );
      }
      if (agentId === null) {
        return c.json(
          { error: 'agent_id must be a positive integer', code: 'wecom_agent_id_invalid' },
          400,
        );
      }

      let callbackToken: string | undefined;
      if (body?.callback_token !== undefined && body.callback_token !== null) {
        if (typeof body.callback_token !== 'string' || body.callback_token.trim().length > 256) {
          return c.json(
            { error: 'callback_token must be a valid string', code: 'wecom_callback_token_invalid' },
            400,
          );
        }
        callbackToken = body.callback_token.trim();
      }

      let encodingAesKey: string | undefined;
      if (body?.encoding_aes_key !== undefined && body.encoding_aes_key !== null) {
        if (typeof body.encoding_aes_key !== 'string') {
          return c.json(
            { error: 'encoding_aes_key must be a 43-character Base64 string', code: 'wecom_encoding_aes_key_invalid' },
            400,
          );
        }
        const trimmedKey = body.encoding_aes_key.trim();
        if (trimmedKey) {
          try {
            decodeWeComAesKey(trimmedKey);
          } catch (error) {
            return c.json(
              {
                error:
                  error instanceof WeComCryptoError
                    ? error.message
                    : 'encoding_aes_key must be 43 Base64 characters',
                code: 'wecom_encoding_aes_key_invalid',
              },
              400,
            );
          }
        }
        encodingAesKey = trimmedKey;
      }

      const allowed =
        body?.allowed_user_ids === undefined ? null : UserIds.safeParse(body.allowed_user_ids);
      if (allowed && !allowed.success) {
        return c.json(
          { error: 'allowed_user_ids must be valid WeCom member userids', code: 'wecom_user_ids_invalid' },
          400,
        );
      }

      // Enforce 1 active project per `(corp_id, agent_id)`.
      const existingOwner = await loadWeComInstallByScopeId(corpId, agentId);
      if (existingOwner && existingOwner.projectId !== ctx.projectId) {
        return c.json(
          {
            error: 'This WeCom app is already connected to another workspace',
            code: 'wecom_app_in_use',
          },
          409,
        );
      }

      try {
        await wecomGetAccessToken({ corpId, corpSecret, agentId }, { forceRefresh: true });
      } catch (error) {
        const rejected =
          error instanceof WeComApiError &&
          (error.isAuthError || error.status === 400 || error.status === 401 || error.status === 403);
        return c.json(
          {
            error: rejected
              ? 'WeCom rejected the Corp ID or Secret'
              : 'Could not reach WeCom',
            code: rejected ? 'wecom_credentials_rejected' : 'wecom_unreachable',
          },
          rejected ? 400 : 502,
        );
      }

      try {
        await saveWeComInstall({
          projectId: ctx.projectId,
          corpId,
          corpSecret,
          agentId,
          ...(callbackToken !== undefined ? { callbackToken } : {}),
          ...(encodingAesKey !== undefined ? { encodingAesKey } : {}),
        });
      } catch (error) {
        if (error instanceof WeComAppInUseError) {
          return c.json(
            {
              error: 'This WeCom app is already connected to another workspace',
              code: 'wecom_app_in_use',
            },
            409,
          );
        }
        throw error;
      }

      if (allowed?.success) {
        await setWeComAllowedUserIds(ctx.projectId, allowed.data);
      }

      reconcileInBackground(ctx.projectId);

      const installed = await wecomAccessPort.installation(ctx.projectId);
      return c.json(installed ?? { installed: false });
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/channels/wecom/allowed-users',
      tags: ['channels'],
      summary: 'Set the WeCom users allowed to talk to the bot',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: AnyObject } } },
      },
      responses: { 200: json(z.object({ allowed_user_ids: z.array(z.string()) }), 'OK'), ...errors(400, 403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const ctx = await channelContext(c, PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE);
      if (ctx.response) return ctx.response;
      const body = (await c.req.json().catch(() => null)) as { allowed_user_ids?: unknown } | null;
      const parsed = UserIds.safeParse(body?.allowed_user_ids);
      if (!parsed.success) {
        return c.json(
          { error: 'allowed_user_ids must be valid WeCom member userids', code: 'wecom_user_ids_invalid' },
          400,
        );
      }
      if (!(await loadWeComInstall(ctx.projectId))) {
        return channelNotConnected(c, wecomAccessPort);
      }
      await setWeComAllowedUserIds(ctx.projectId, parsed.data);
      return c.json({ allowed_user_ids: parsed.data });
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/channels/wecom',
      tags: ['channels'],
      summary: 'Disconnect the WeCom application',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: json(z.object({ disconnected: z.boolean() }), 'OK'), ...errors(403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const ctx = await channelContext(c, PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE);
      if (ctx.response) return ctx.response;
      await releaseWeComInstall(ctx.projectId);
      reconcileInBackground(ctx.projectId);
      return c.json({ disconnected: true });
    },
  );
}
