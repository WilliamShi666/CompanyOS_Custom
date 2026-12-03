/**
 * Public WeCom (Enterprise WeChat / 企业微信) HTTP AES-256-CBC callback routes.
 *
 * Mounted at `/v1/channels/wecom/webhook`:
 *   - `GET  /v1/channels/wecom/webhook/:projectId` — URL verification (`echostr`)
 *   - `POST /v1/channels/wecom/webhook/:projectId` — encrypted XML messages & `template_card_event`
 *
 * Security invariants:
 *   1. Non-UUID `projectId` or unconfigured callback config fails closed (404).
 *   2. SHA1 `msg_signature` verified in constant time before any decryption (403 on failure).
 *   3. AES-256-CBC decryption validates PKCS#7 (32-byte) padding and `corpId` in constant time (403 on failure).
 *   4. XML parsed with XXE-proof flat parser (`extractXmlTag` / `parseWeComXml`).
 *   5. `POST` dispatches inbound messages / card events and returns `200 text/plain` `"success"` within 5s.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { logger } from '../../lib/logger';
import { makeOpenApiApp } from '../../openapi';
import { bindIntegrationPrincipal } from '../../shared/audit-scope';
import { isUuid } from '../../shared/validate';
import {
  WeComCryptoError,
  decryptWeComMessage,
  extractXmlTag,
  parseWeComXml,
  verifyWeComSignature,
} from './crypto';
import { loadWeComCallbackConfig } from './installs';
import { handleWeComInboundCardAction, handleWeComInboundMessage } from './session';
import type { WeComCallbackConfig, WeComInboundXmlEvent } from './types';

const WECOM_WEBHOOK_MAX_BYTES = 1024 * 1024;
const DISPATCH_DEADLINE_MS = 4_000;

export interface WeComWebhookDeps {
  loadCallbackConfig: (projectId: string) => Promise<WeComCallbackConfig | null>;
  onMessage: (
    projectId: string,
    event: WeComInboundXmlEvent,
    callbackConfig: WeComCallbackConfig,
  ) => Promise<void>;
  onCardEvent: (
    projectId: string,
    event: WeComInboundXmlEvent,
    callbackConfig: WeComCallbackConfig,
  ) => Promise<unknown>;
  bindPrincipal: (projectId: string) => void;
  dispatchTimeoutMs?: number;
}

const defaultDeps: WeComWebhookDeps = {
  loadCallbackConfig: async (projectId) => {
    if (!isUuid(projectId)) return null;
    return loadWeComCallbackConfig(projectId);
  },
  onMessage: (projectId, event, cb) => handleWeComInboundMessage(projectId, event, cb),
  onCardEvent: (projectId, event, cb) => handleWeComInboundCardAction(projectId, event, cb),
  bindPrincipal: (projectId) => bindIntegrationPrincipal('wecom', { projectId }),
};

async function runWithinDeadline(
  task: Promise<unknown>,
  deadlineMs: number,
  meta: { projectId: string; kind: string },
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const safeTask = task.catch((error) => {
    logger.warn('[wecom-webhook] async dispatch failed', {
      projectId: meta.projectId,
      kind: meta.kind,
      error: error instanceof Error ? error.message : String(error),
    });
  });

  await Promise.race([
    safeTask,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, deadlineMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/** Build the WeCom webhook Hono sub-app (injectable deps for unit tests). */
export function createWeComWebhookApp(overrides: Partial<WeComWebhookDeps> = {}) {
  const deps: WeComWebhookDeps = { ...defaultDeps, ...overrides };
  const deadlineMs = deps.dispatchTimeoutMs ?? DISPATCH_DEADLINE_MS;
  const app = makeOpenApiApp();

  app.use(
    '/*',
    bodyLimit({
      maxSize: WECOM_WEBHOOK_MAX_BYTES,
      onError: (c) => c.text('Payload too large', 413),
    }),
  );

  // ── GET /{projectId}: WeCom callback URL verification (`echostr`) ──────────
  app.openapi(
    createRoute({
      method: 'get',
      path: '/{projectId}',
      tags: ['channels'],
      summary: 'Verify WeCom callback URL (echostr handshake)',
      request: {
        params: z.object({ projectId: z.string().min(1) }),
        query: z.object({
          msg_signature: z.string().optional(),
          timestamp: z.string().optional(),
          nonce: z.string().optional(),
          echostr: z.string().optional(),
        }),
      },
      responses: {
        200: { description: 'Decrypted echostr (text/plain)' },
        400: { description: 'Missing parameters' },
        403: { description: 'Invalid signature or decryption failed' },
        404: { description: 'Callback not configured' },
      },
    }),
    async (c) => {
      const { projectId } = c.req.valid('param');
      const msgSignature = c.req.query('msg_signature') ?? '';
      const timestamp = c.req.query('timestamp') ?? '';
      const nonce = c.req.query('nonce') ?? '';
      const echostr = c.req.query('echostr') ?? '';

      if (!msgSignature || !timestamp || !nonce || !echostr) {
        return c.text('Missing verification parameters', 400);
      }

      const cbConfig = await deps.loadCallbackConfig(projectId);
      if (!cbConfig) {
        return c.text('Not found', 404);
      }

      if (!verifyWeComSignature(cbConfig.token, timestamp, nonce, echostr, msgSignature)) {
        return c.text('Invalid signature', 403);
      }

      let decrypted: string;
      try {
        decrypted = decryptWeComMessage(cbConfig.encodingAesKey, cbConfig.corpId, echostr);
      } catch (error) {
        if (error instanceof WeComCryptoError) {
          return c.text('Invalid echostr', 403);
        }
        throw error;
      }

      deps.bindPrincipal(projectId);
      return c.text(decrypted, 200);
    },
  );

  // ── POST /{projectId}: encrypted XML inbound messages & template_card_event ─
  app.openapi(
    createRoute({
      method: 'post',
      path: '/{projectId}',
      tags: ['channels'],
      summary: 'Receive encrypted WeCom callback XML event',
      request: {
        params: z.object({ projectId: z.string().min(1) }),
        query: z.object({
          msg_signature: z.string().optional(),
          timestamp: z.string().optional(),
          nonce: z.string().optional(),
        }),
      },
      responses: {
        200: { description: 'Accepted (text/plain "success")' },
        400: { description: 'Malformed XML or missing parameters' },
        403: { description: 'Invalid signature, corpId, or ciphertext' },
        404: { description: 'Callback not configured' },
        413: { description: 'Payload too large' },
      },
    }),
    async (c) => {
      const { projectId } = c.req.valid('param');
      const msgSignature = c.req.query('msg_signature') ?? '';
      const timestamp = c.req.query('timestamp') ?? '';
      const nonce = c.req.query('nonce') ?? '';

      if (!msgSignature || !timestamp || !nonce) {
        return c.text('Missing signature parameters', 400);
      }

      const cbConfig = await deps.loadCallbackConfig(projectId);
      if (!cbConfig) {
        return c.text('Not found', 404);
      }

      const rawXml = await c.req.text();
      let encrypt: string | undefined;
      try {
        encrypt = extractXmlTag(rawXml, 'Encrypt');
      } catch (error) {
        if (error instanceof WeComCryptoError) {
          return c.text('Invalid XML', 400);
        }
        throw error;
      }

      if (!encrypt) {
        return c.text('Missing Encrypt element', 400);
      }

      if (!verifyWeComSignature(cbConfig.token, timestamp, nonce, encrypt, msgSignature)) {
        return c.text('Invalid signature', 403);
      }

      let decryptedXml: string;
      try {
        decryptedXml = decryptWeComMessage(cbConfig.encodingAesKey, cbConfig.corpId, encrypt);
      } catch (error) {
        if (error instanceof WeComCryptoError) {
          return c.text('Decryption failed', 403);
        }
        throw error;
      }

      let parsed: WeComInboundXmlEvent;
      try {
        parsed = parseWeComXml(decryptedXml);
      } catch (error) {
        if (error instanceof WeComCryptoError) {
          return c.text('Invalid decrypted XML', 400);
        }
        throw error;
      }

      if (parsed.toUserName && parsed.toUserName.trim() !== cbConfig.corpId) {
        return c.text('CorpId mismatch', 403);
      }
      if (
        cbConfig.agentId !== undefined &&
        parsed.agentId &&
        parsed.agentId.trim() !== String(cbConfig.agentId)
      ) {
        return c.text('AgentId mismatch', 403);
      }

      deps.bindPrincipal(projectId);

      if (parsed.msgType === 'event' && parsed.event === 'template_card_event') {
        await runWithinDeadline(deps.onCardEvent(projectId, parsed, cbConfig), deadlineMs, {
          projectId,
          kind: 'template_card_event',
        });
      } else if (parsed.msgType === 'text') {
        await runWithinDeadline(deps.onMessage(projectId, parsed, cbConfig), deadlineMs, {
          projectId,
          kind: 'text',
        });
      }

      return c.text('success', 200);
    },
  );

  return app;
}

export const wecomWebhookApp = createWeComWebhookApp();
