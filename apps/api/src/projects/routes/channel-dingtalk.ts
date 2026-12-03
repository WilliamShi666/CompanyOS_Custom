/**
 * DingTalk Stream channel routes: connect an enterprise self-built app by
 * AppKey + AppSecret, read installation state, replace allowed_user_ids, and
 * disconnect.
 *
 * The access sub-routes (`GET /users`, `GET /users/:user_id/photo`,
 * `POST /allowed-users`, `DELETE /allowed-users/:user_id`,
 * `DELETE /access-requests/:user_id`) come from `registerChannelAccessRoutes`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { CHANNEL_MAX_ALLOWED_USERS } from '../../channels/core/channel-access';
import { dingtalkAccessPort } from '../../channels/dingtalk/access';
import { DingTalkApiError, dingtalkGetAccessToken } from '../../channels/dingtalk/api';
import {
  DINGTALK_USER_ID,
  DingTalkAppInUseError,
  loadDingTalkInstall,
  loadDingTalkInstallByAppKey,
  releaseDingTalkInstall,
  saveDingTalkInstall,
  setDingTalkAllowedUserIds,
  triggerDingTalkGatewayReconcile,
} from '../../channels/dingtalk/installs';
import { reconcileChannelConnectors } from '../../connectors/sync';
import { PROJECT_ACTIONS } from '../../iam';
import { logger } from '../../lib/logger';
import { auth, errors, json } from '../../openapi';
import type { AppEnv } from '../../types';
import { AnyObject, projectsApp } from '../lib/app';
import { channelContext, channelNotConnected, registerChannelAccessRoutes } from './channel-access';

const DINGTALK_APP_KEY_PATTERN = /^[A-Za-z0-9_.-]{4,128}$/;
const UserIds = z.array(z.string().regex(DINGTALK_USER_ID)).max(CHANNEL_MAX_ALLOWED_USERS);

function reconcileInBackground(projectId: string): void {
  void reconcileChannelConnectors(projectId).catch((error) =>
    logger.warn('[dingtalk] channel connector reconcile failed', {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

export function registerChannelDingTalkRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/channels/dingtalk/installation',
      tags: ['channels'],
      summary: 'Get the DingTalk app installation',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: json(z.any(), 'OK'), ...errors(403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const ctx = await channelContext(c);
      if (ctx.response) return ctx.response;
      const installed = await dingtalkAccessPort.installation(ctx.projectId);
      return c.json(installed ?? { installed: false });
    },
  );

  registerChannelAccessRoutes(dingtalkAccessPort);

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/channels/dingtalk/connect',
      tags: ['channels'],
      summary: 'Connect a DingTalk enterprise self-built app',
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
        app_key?: unknown;
        app_secret?: unknown;
        robot_code?: unknown;
        allowed_user_ids?: unknown;
      } | null;

      const appKey = typeof body?.app_key === 'string' ? body.app_key.trim() : '';
      const appSecret = typeof body?.app_secret === 'string' ? body.app_secret.trim() : '';
      if (!DINGTALK_APP_KEY_PATTERN.test(appKey)) {
        return c.json(
          { error: 'app_key must be a valid DingTalk AppKey / Client ID', code: 'dingtalk_app_key_invalid' },
          400,
        );
      }
      if (!appSecret || appSecret.length > 256) {
        return c.json(
          { error: 'app_secret is required', code: 'dingtalk_app_secret_invalid' },
          400,
        );
      }

      let robotCode: string | null = null;
      if (body?.robot_code !== undefined && body.robot_code !== null && body.robot_code !== '') {
        if (typeof body.robot_code !== 'string' || !DINGTALK_APP_KEY_PATTERN.test(body.robot_code.trim())) {
          return c.json(
            { error: 'robot_code must be a valid DingTalk RobotCode', code: 'dingtalk_robot_code_invalid' },
            400,
          );
        }
        robotCode = body.robot_code.trim();
      }

      const allowed =
        body?.allowed_user_ids === undefined ? null : UserIds.safeParse(body.allowed_user_ids);
      if (allowed && !allowed.success) {
        return c.json(
          { error: 'allowed_user_ids must be valid DingTalk staff IDs', code: 'dingtalk_user_ids_invalid' },
          400,
        );
      }

      // Enforce 1 active project per DingTalk AppKey.
      const existingOwner = await loadDingTalkInstallByAppKey(appKey);
      if (existingOwner && existingOwner.projectId !== ctx.projectId) {
        return c.json(
          {
            error: 'This DingTalk app is already connected to another workspace',
            code: 'dingtalk_app_in_use',
          },
          409,
        );
      }

      try {
        await dingtalkGetAccessToken({ appKey, appSecret }, { forceRefresh: true });
      } catch (error) {
        const rejected =
          error instanceof DingTalkApiError &&
          (error.isAuthError || error.status === 400 || error.status === 401 || error.status === 403);
        return c.json(
          {
            error: rejected
              ? 'DingTalk rejected the AppKey or AppSecret'
              : 'Could not reach DingTalk',
            code: rejected ? 'dingtalk_credentials_rejected' : 'dingtalk_unreachable',
          },
          rejected ? 400 : 502,
        );
      }

      try {
        await saveDingTalkInstall({
          projectId: ctx.projectId,
          appKey,
          appSecret,
          robotCode,
        });
      } catch (error) {
        if (error instanceof DingTalkAppInUseError) {
          return c.json(
            {
              error: 'This DingTalk app is already connected to another workspace',
              code: 'dingtalk_app_in_use',
            },
            409,
          );
        }
        throw error;
      }

      if (allowed?.success) {
        await setDingTalkAllowedUserIds(ctx.projectId, allowed.data);
      }

      reconcileInBackground(ctx.projectId);
      triggerDingTalkGatewayReconcile();

      const installed = await dingtalkAccessPort.installation(ctx.projectId);
      return c.json(installed ?? { installed: false });
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/channels/dingtalk/allowed-users',
      tags: ['channels'],
      summary: 'Set the DingTalk users allowed to talk to the bot',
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
          { error: 'allowed_user_ids must be valid DingTalk staff IDs', code: 'dingtalk_user_ids_invalid' },
          400,
        );
      }
      if (!(await loadDingTalkInstall(ctx.projectId))) {
        return channelNotConnected(c, dingtalkAccessPort);
      }
      await setDingTalkAllowedUserIds(ctx.projectId, parsed.data);
      return c.json({ allowed_user_ids: parsed.data });
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/channels/dingtalk',
      tags: ['channels'],
      summary: 'Disconnect the DingTalk app',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: json(z.object({ disconnected: z.boolean() }), 'OK'), ...errors(403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const ctx = await channelContext(c, PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE);
      if (ctx.response) return ctx.response;
      await releaseDingTalkInstall(ctx.projectId);
      reconcileInBackground(ctx.projectId);
      return c.json({ disconnected: true });
    },
  );
}
