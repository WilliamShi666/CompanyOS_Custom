/**
 * Feishu / Lark channel routes: connect a custom app by App ID + App Secret,
 * read installation state, replace allowed_user_ids, and disconnect.
 *
 * The access sub-routes (`GET /users`, `GET /users/:user_id/photo`,
 * `POST /allowed-users`, `DELETE /allowed-users/:user_id`,
 * `DELETE /access-requests/:user_id`) come from `registerChannelAccessRoutes`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { CHANNEL_MAX_ALLOWED_USERS } from '../../channels/core/channel-access';
import { feishuAccessPort } from '../../channels/feishu/access';
import { FeishuApiError, feishuGetBotInfo } from '../../channels/feishu/api';
import {
  FEISHU_USER_ID,
  FeishuAppInUseError,
  loadFeishuInstall,
  loadFeishuInstallByAppId,
  releaseFeishuInstall,
  saveFeishuInstall,
  setFeishuAllowedUserIds,
  triggerFeishuGatewayReconcile,
} from '../../channels/feishu/installs';
import { type FeishuRegion, isFeishuRegion } from '../../channels/feishu/types';
import { reconcileChannelConnectors } from '../../connectors/sync';
import { PROJECT_ACTIONS } from '../../iam';
import { logger } from '../../lib/logger';
import { auth, errors, json } from '../../openapi';
import type { AppEnv } from '../../types';
import { AnyObject, projectsApp } from '../lib/app';
import { channelContext, channelNotConnected, registerChannelAccessRoutes } from './channel-access';

const FEISHU_APP_ID_PATTERN = /^[A-Za-z0-9_-]{4,128}$/;
const UserIds = z.array(z.string().regex(FEISHU_USER_ID)).max(CHANNEL_MAX_ALLOWED_USERS);

function reconcileInBackground(projectId: string): void {
  void reconcileChannelConnectors(projectId).catch((error) =>
    logger.warn('[feishu] channel connector reconcile failed', {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

export function registerChannelFeishuRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/channels/feishu/installation',
      tags: ['channels'],
      summary: 'Get the Feishu / Lark app installation',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: json(z.any(), 'OK'), ...errors(403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const ctx = await channelContext(c);
      if (ctx.response) return ctx.response;
      const installed = await feishuAccessPort.installation(ctx.projectId);
      return c.json(installed ?? { installed: false });
    },
  );

  registerChannelAccessRoutes(feishuAccessPort);

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/channels/feishu/connect',
      tags: ['channels'],
      summary: 'Connect a Feishu / Lark custom app',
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
        app_id?: unknown;
        app_secret?: unknown;
        region?: unknown;
        allowed_user_ids?: unknown;
      } | null;

      const appId = typeof body?.app_id === 'string' ? body.app_id.trim() : '';
      const appSecret = typeof body?.app_secret === 'string' ? body.app_secret.trim() : '';
      if (!FEISHU_APP_ID_PATTERN.test(appId)) {
        return c.json(
          { error: 'app_id must be a valid Feishu / Lark App ID (e.g. cli_...)', code: 'feishu_app_id_invalid' },
          400,
        );
      }
      if (!appSecret || appSecret.length > 256) {
        return c.json(
          { error: 'app_secret is required', code: 'feishu_app_secret_invalid' },
          400,
        );
      }

      let region: FeishuRegion = 'cn';
      if (body?.region !== undefined) {
        if (!isFeishuRegion(body.region)) {
          return c.json(
            { error: "region must be 'cn' or 'intl'", code: 'feishu_region_invalid' },
            400,
          );
        }
        region = body.region;
      }

      const allowed =
        body?.allowed_user_ids === undefined ? null : UserIds.safeParse(body.allowed_user_ids);
      if (allowed && !allowed.success) {
        return c.json(
          { error: 'allowed_user_ids must be valid Feishu open_id values (ou_...)', code: 'feishu_user_ids_invalid' },
          400,
        );
      }

      // Enforce 1 active project per Feishu App ID.
      const existingOwner = await loadFeishuInstallByAppId(appId);
      if (existingOwner && existingOwner.projectId !== ctx.projectId) {
        return c.json(
          {
            error: 'This Feishu app is already connected to another workspace',
            code: 'feishu_app_in_use',
          },
          409,
        );
      }

      let bot: { appName: string; openId: string };
      try {
        bot = await feishuGetBotInfo({ appId, appSecret, region });
      } catch (error) {
        const rejected =
          error instanceof FeishuApiError &&
          (error.isAuthError || error.status === 400 || error.status === 401 || error.status === 403);
        return c.json(
          {
            error: rejected
              ? 'Feishu rejected the App ID or App Secret'
              : 'Could not reach Feishu',
            code: rejected ? 'feishu_credentials_rejected' : 'feishu_unreachable',
          },
          rejected ? 400 : 502,
        );
      }

      try {
        await saveFeishuInstall({
          projectId: ctx.projectId,
          appId,
          appSecret,
          region,
          botOpenId: bot.openId,
          botName: bot.appName,
        });
      } catch (error) {
        if (error instanceof FeishuAppInUseError) {
          return c.json(
            {
              error: 'This Feishu app is already connected to another workspace',
              code: 'feishu_app_in_use',
            },
            409,
          );
        }
        throw error;
      }

      if (allowed?.success) {
        await setFeishuAllowedUserIds(ctx.projectId, allowed.data);
      }

      reconcileInBackground(ctx.projectId);
      triggerFeishuGatewayReconcile();

      const installed = await feishuAccessPort.installation(ctx.projectId);
      return c.json(installed ?? { installed: false });
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/channels/feishu/allowed-users',
      tags: ['channels'],
      summary: 'Set the Feishu users allowed to talk to the bot',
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
          { error: 'allowed_user_ids must be valid Feishu open_id values (ou_...)', code: 'feishu_user_ids_invalid' },
          400,
        );
      }
      if (!(await loadFeishuInstall(ctx.projectId))) {
        return channelNotConnected(c, feishuAccessPort);
      }
      await setFeishuAllowedUserIds(ctx.projectId, parsed.data);
      return c.json({ allowed_user_ids: parsed.data });
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/channels/feishu',
      tags: ['channels'],
      summary: 'Disconnect the Feishu / Lark app',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: json(z.object({ disconnected: z.boolean() }), 'OK'), ...errors(403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const ctx = await channelContext(c, PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE);
      if (ctx.response) return ctx.response;
      await releaseFeishuInstall(ctx.projectId);
      reconcileInBackground(ctx.projectId);
      return c.json({ disconnected: true });
    },
  );
}
