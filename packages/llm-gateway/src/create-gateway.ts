import type { GatewayHooks, ListModelsOptions } from './domain';
import {
  type AnthropicMessagesRequest,
  anthropicMessagesToChat,
  chatJsonToAnthropicMessage,
  chatSseToAnthropicSse,
} from './ingress/anthropic-messages';
import {
  chatJsonToResponsesObject,
  chatSseToResponsesSse,
  type ResponsesRequest,
  responsesToChat,
} from './ingress/openai-responses';
import {
  type AudioRequest,
  type ChatCompletionRequest,
  type GatewayDeps,
  type HandlerRuntime,
  type ImageRequest,
  type VoicesRequest,
  handleAudioRequest,
  handleChatCompletions,
  handleImageRequest,
  handleVoicesRequest,
} from './pipeline';
import { parseUpstreamErrorBody } from './http/parse-upstream-error';
import { admitChat } from './pipeline/admission';
import { dispatchChat } from './pipeline/chat-dispatch';
import { respond } from './pipeline/chat-response';
import { identity, refundHold } from './pipeline/chat-shared';
import {
  type DirectFallbackHandoff,
  type DirectProtocol,
  executeDirectDispatch,
  shouldDirectDispatch,
} from './pipeline/direct-dispatch';
import { gatewayErrorResponse } from './pipeline/error-response';
import { DEFAULT_IMAGE_WINDOW, applyImageWindow } from './pipeline/image-window';
import { conversationError, requestFieldError } from './pipeline/request-fields';
import { createRouteMemory, updateRouteMemoryAfterDispatch } from './pipeline/route-memory';
import { routeChat } from './pipeline/routing';
import { createSettlement } from './pipeline/settlement';
import { createClaudeCodePassthrough, type ClaudeCodeRequest } from './claude-code/passthrough';
import { estimateCachedPromptTokens, estimatePromptTokens } from './usage';
import { createUsageReporter } from './usage/subscription-usage';

// Anthropic Messages API error `type` values by HTTP status — used only to
// shape the JSON envelope for clients speaking the Anthropic wire format; the
// underlying gateway error codes/messages (from `gatewayErrorBody`) are
// unchanged and still drive the OpenAI-compat surface.
const ANTHROPIC_ERROR_TYPE_BY_STATUS: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'invalid_request_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'invalid_request_error',
  429: 'rate_limit_error',
  500: 'api_error',
  502: 'api_error',
  503: 'overloaded_error',
  529: 'overloaded_error',
};

function anthropicErrorType(status: number): string {
  return ANTHROPIC_ERROR_TYPE_BY_STATUS[status] ?? 'api_error';
}

function anthropicErrorResponse(status: number, message: string, retryAfter?: string | null): Response {
  return new Response(
    JSON.stringify({ type: 'error', error: { type: anthropicErrorType(status), message } }),
    {
      status,
      headers: {
        'content-type': 'application/json',
        ...(retryAfter && (status === 429 || status === 503) ? { 'retry-after': retryAfter } : {}),
      },
    },
  );
}

// Responses API error `type` values by HTTP status, mirroring OpenAI's own
// `/v1/responses` error envelope (`{error:{message,type,code}}`, no top-level
// `type` field — that's an Anthropic-ism).
const RESPONSES_ERROR_TYPE_BY_STATUS: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'invalid_request_error',
  402: 'invalid_request_error',
  403: 'invalid_request_error',
  404: 'invalid_request_error',
  413: 'invalid_request_error',
  429: 'rate_limit_error',
  500: 'server_error',
  502: 'server_error',
  503: 'server_error',
};

function responsesErrorResponse(status: number, message: string, retryAfter?: string | null): Response {
  return new Response(
    JSON.stringify({
      error: { type: RESPONSES_ERROR_TYPE_BY_STATUS[status] ?? 'server_error', message, code: null, param: null },
    }),
    {
      status,
      headers: {
        'content-type': 'application/json',
        ...(retryAfter && (status === 429 || status === 503) ? { 'retry-after': retryAfter } : {}),
      },
    },
  );
}

export function createGateway(rawHooks: GatewayHooks, deps: GatewayDeps = {}) {
  const logger = deps.logger ?? console;
  // Every subscription response reports usage; the host hears a change, not every call.
  const reportUsage = rawHooks.notePoolUsage ? createUsageReporter(rawHooks.notePoolUsage, { logger }) : null;
  const hooks: GatewayHooks = reportUsage
    ? { ...rawHooks, notePoolUsage: async (principal, secretId, usage) => reportUsage(principal, secretId, usage) }
    : rawHooks;
  const runtime: HandlerRuntime = {
    hooks,
    logger,
    fetchImpl: deps.fetchImpl,
    imageWindow: deps.imageWindow,
    routeMemory: createRouteMemory(),
  };

  const jsonResponse = (data: unknown, status = 200): Response =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

  /** An ingress that builds its own answer keeps the chat answer's model names (KRTX-3369). */
  const withModelNames = (chat: Response, answer: Response): Response => {
    for (const name of ['x-kortix-requested-model', 'x-kortix-model']) {
      const value = chat.headers.get(name);
      if (value) answer.headers.set(name, value);
    }
    return answer;
  };

  // `null`, a number, a string or an array parses but is no request body.
  const isJsonObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

  const bearer = (header: string | undefined): string | null => {
    const match = header?.match(/^Bearer\s+(\S.*)$/i);
    return match ? match[1].trim() : null;
  };

  const listModels = async (
    authorization: string | undefined,
    opts?: ListModelsOptions,
    openAiList = false,
  ): Promise<Response> => {
    const requestId = `req_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    const token = bearer(authorization);
    if (!token)
      return gatewayErrorResponse(401, {
        message: 'Missing bearer token',
        code: 'missing_token',
        provider: '',
        requestedModel: '',
        resolvedModel: '',
        requestId,
        suggestion: 'Sign in again or provide a valid API token, then retry.',
      });
    try {
      const principal = await hooks.authenticate(token);
      if (!principal)
        return gatewayErrorResponse(401, {
          message: 'Invalid token',
          code: 'invalid_token',
          provider: '',
          requestedModel: '',
          resolvedModel: '',
          requestId,
          suggestion: 'Sign in again or provide a valid API token, then retry.',
        });
      const models = hooks.listModels ? await hooks.listModels(principal, opts) : {};
      logger.info(
        `[gateway] models ${Object.keys(models).length}${opts?.managedOnly ? ' (managed only)' : opts?.scope === 'picker' ? ' (picker)' : ''} ` +
          `for acct=${principal.accountId.slice(0, 8)}`,
      );
      if (!openAiList) return jsonResponse({ models });
      // A picker entry turned off or not connected answers 400: never list it.
      const data = Object.entries(models)
        .filter(([, model]) => model.enabled !== false && model.available !== false)
        .map(([id, model]) => ({ ...model, id, object: 'model', created: 0, owned_by: model.provider ?? 'kortix' }));
      return jsonResponse({ object: 'list', data });
    } catch (err) {
      const clientErr = err as { status?: unknown; code?: unknown; message?: unknown };
      if (clientErr?.status === 400 && typeof clientErr.code === 'string') {
        return gatewayErrorResponse(400, {
          message: typeof clientErr.message === 'string' && clientErr.message ? clientErr.message : 'Invalid request',
          code: clientErr.code,
          provider: '',
          requestedModel: '',
          resolvedModel: '',
          requestId,
          suggestion: 'Provide a valid harness id and retry.',
        });
      }
      logger.error('[gateway] model catalog request failed', err);
      return gatewayErrorResponse(502, {
        message: 'Model catalog unavailable',
        code: 'models_error',
        provider: '',
        requestedModel: '',
        resolvedModel: '',
        requestId,
        suggestion: 'Retry the request. If the error continues, reconnect the provider.',
      });
    }
  };

  // Anthropic Messages and OpenAI Responses ingresses: run admission and route
  // resolution once on the native body, then either dispatch directly on the
  // same wire protocol (`shouldDirectDispatch`) preserving every provider field
  // verbatim, or translate to internal chat.completions at the edges.
  const handleNativeIngress = async (
    dialect: DirectProtocol,
    req: ChatCompletionRequest,
  ): Promise<Response> => {
    const errorResponse = (status: number, message: string, retryAfter?: string | null) =>
      dialect === 'anthropic-messages'
        ? anthropicErrorResponse(status, message, retryAfter)
        : responsesErrorResponse(status, message, retryAfter);

    const rawSize = req.rawBody.length;
    let nativeBody: Record<string, unknown> | null = null;
    try {
      nativeBody = req.parsedBody ?? (JSON.parse(req.rawBody) as Record<string, unknown>);
      req.rawBody = '';
      req.parsedBody = undefined;
    } catch {
      req.rawBody = '';
      req.parsedBody = undefined;
      return errorResponse(400, 'Invalid JSON body');
    }
    if (!isJsonObject(nativeBody)) return errorResponse(400, 'Invalid JSON body');
    const fieldError = requestFieldError(nativeBody);
    if (fieldError) return errorResponse(400, fieldError);

    const admitted = await admitChat(
      runtime,
      { ...req, rawBody: '', parsedBody: nativeBody },
      { ingressDialect: dialect, rawSize },
    );
    if (admitted instanceof Response) {
      const message = parseUpstreamErrorBody(await admitted.text().catch(() => '')).message;
      return errorResponse(admitted.status, message, admitted.headers.get('retry-after'));
    }
    nativeBody = admitted.body;
    admitted.body = {};

    const routed = await routeChat(runtime, admitted);
    if (routed instanceof Response) {
      const message = parseUpstreamErrorBody(await routed.text().catch(() => '')).message;
      return errorResponse(routed.status, message, routed.headers.get('retry-after'));
    }

    const runTranslatedIngress = async (
      bodyForTranslation: Record<string, unknown>,
      handoff?: DirectFallbackHandoff,
    ): Promise<Response> => {
      const streaming = bodyForTranslation.stream === true;
      const targetDescriptor = handoff?.candidates[0] ?? routed.descriptor;
      const chatBody =
        dialect === 'anthropic-messages'
          ? anthropicMessagesToChat(bodyForTranslation as unknown as AnthropicMessagesRequest)
          : responsesToChat(bodyForTranslation as unknown as ResponsesRequest, {
              supportsReasoning: targetDescriptor.reasoning !== false,
            });

      const imageWindow = runtime.imageWindow ?? DEFAULT_IMAGE_WINDOW;
      const window = applyImageWindow(chatBody, imageWindow);
      const sentRequestBytes = Math.max(
        0,
        admitted.sentRequestBytes - (window.bytes - window.keptBytes),
      );
      const chatFieldError = conversationError(chatBody);
      if (chatFieldError) {
        refundHold(hooks, routed.principal, logger);
        admitted.emit({
          ...identity(routed.principal),
          requestedModel: admitted.requestedModel,
          status: 400,
          ok: false,
          errorCode: 'invalid_request',
          errorMessage: chatFieldError,
        });
        return errorResponse(400, chatFieldError);
      }

      const effectiveRouted = handoff
        ? {
            ...routed,
            get principal() {
              return routed.principal;
            },
            routedModel: handoff.model,
            descriptor: handoff.candidates[0]!,
            resolvedCandidates: handoff.candidates,
            chain: handoff.remainingFallbackModels,
          }
        : routed;

      const model = typeof chatBody.model === 'string' ? chatBody.model : undefined;
      const dispatched = await dispatchChat(
        runtime,
        req,
        admitted,
        effectiveRouted,
        chatBody,
        handoff
          ? {
              attempts: handoff.attempts,
              candidatesTried: handoff.candidatesTried,
              attemptFailures: handoff.attemptFailures,
              primaryByok: routed.resolvedCandidates[0]?.billingMode === 'none',
            }
          : undefined,
      );
      const upstream = await respond({
        runtime,
        req,
        id: admitted.id,
        emit: admitted.emit,
        principal: routed.principal,
        requestedModel: admitted.requestedModel,
        routedModel: dispatched.outcome.model,
        routeModel: routed.routeModel,
        resolvedCandidates: effectiveRouted.resolvedCandidates,
        sentRequestBytes,
        ...dispatched,
      });

      if (!upstream.ok) {
        const message = parseUpstreamErrorBody(await upstream.text().catch(() => '')).message;
        return errorResponse(upstream.status, message, upstream.headers.get('retry-after'));
      }

      const contentType = upstream.headers.get('content-type') ?? '';
      if (streaming && contentType.includes('text/event-stream') && upstream.body) {
        const translatedStream =
          dialect === 'anthropic-messages'
            ? chatSseToAnthropicSse(upstream.body, { model })
            : chatSseToResponsesSse(upstream.body, { model });
        return withModelNames(
          upstream,
          new Response(translatedStream, {
            status: 200,
            headers: {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache',
              connection: 'keep-alive',
            },
          }),
        );
      }

      const data = await upstream.json().catch(() => null);
      if (!data) return errorResponse(502, 'Invalid upstream response');
      const translatedJson =
        dialect === 'anthropic-messages'
          ? chatJsonToAnthropicMessage(data as Record<string, unknown>)
          : chatJsonToResponsesObject(data as Record<string, unknown>);
      return withModelNames(upstream, jsonResponse(translatedJson));
    };

    if (shouldDirectDispatch(dialect, routed.descriptor.kind)) {
      const bodyToSend = nativeBody;
      nativeBody = null;
      const canProtocolFallback =
        Boolean(routed.chain?.length) ||
        routed.resolvedCandidates.some((candidate) => !shouldDirectDispatch(dialect, candidate.kind));
      let fallbackBody: Record<string, unknown> | null = canProtocolFallback ? bodyToSend : null;
      const streaming = bodyToSend.stream === true;
      const billable =
        routed.descriptor.billingMode !== 'none' ||
        (routed.fallbackChosenByProject && Boolean(routed.chain?.length));
      const promptTokenEstimate = billable ? estimatePromptTokens(bodyToSend) : 0;
      const cachedTokenEstimate = estimateCachedPromptTokens(bodyToSend, promptTokenEstimate);
      admitted.emit.mark('dispatch');
      return executeDirectDispatch({
        protocol: dialect,
        body: bodyToSend,
        descriptor: routed.descriptor,
        candidates: routed.resolvedCandidates,
        fallbackModels: routed.chain,
        fallbackOn: routed.route?.fallbackOn,
        fallbackChosenByProject: routed.fallbackChosenByProject,
        unavailable: routed.unavailable,
        requestedModel: admitted.requestedModel,
        routedModel: routed.routedModel,
        requestId: admitted.id,
        traceparent: req.origin?.traceparent,
        inboundHeaders: req.headers,
        sentRequestBytes: admitted.sentRequestBytes,
        signal: req.signal,
        fetchImpl: runtime.fetchImpl,
        logger,
        resolveCandidates: (model) => hooks.resolveUpstream(routed.principal, model),
        admitCharge: routed.chargeAdmitted,
        onUpstreamResponse: () => admitted.emit.mark('upstream_response'),
        onSuccess: ({ model, attemptFailures }) => {
          updateRouteMemoryAfterDispatch({
            routeMemory: runtime.routeMemory,
            memoryKey: routed.memoryKey,
            routeModel: routed.routeModel,
            servedModel: model,
            unavailable: Boolean(routed.unavailable),
            attemptFailures,
            byok: routed.resolvedCandidates[0]?.billingMode === 'none',
          });
        },
        onProtocolFallback: fallbackBody
          ? (handoff) => {
              const retainedBody = fallbackBody!;
              fallbackBody = null;
              return runTranslatedIngress(retainedBody, handoff);
            }
          : undefined,
        notePoolRateLimit: hooks.notePoolRateLimit
          ? (secretId, seconds) => hooks.notePoolRateLimit!(routed.principal, secretId, seconds)
          : undefined,
        notePoolUsage: hooks.notePoolUsage
          ? (secretId, usage) => hooks.notePoolUsage!(routed.principal, secretId, usage)
          : undefined,
        refreshCredential: hooks.refreshCredential
          ? (descriptor) => hooks.refreshCredential!(routed.principal, descriptor)
          : undefined,
        settle: async (usage, streamError, observed, meta) => {
          const settle = createSettlement(
            {
              hooks,
              logger,
              id: admitted.id,
              emit: admitted.emit,
              principal: routed.principal,
              requestedModel: admitted.requestedModel,
              routedModel: meta.servedModel,
              routeModel: routed.routeModel,
              streaming,
              promptTokenEstimate,
              cachedTokenEstimate,
              upstream: {
                status: meta.upstreamStatus,
                ok: meta.upstreamStatus >= 200 && meta.upstreamStatus < 300,
              } as Response,
              attemptFailures: meta.attemptFailures,
            },
            () => ({
              served: meta.served,
              attempts: meta.attempts,
              candidatesTried: meta.candidatesTried,
              publicFailure: meta.publicFailure,
            }),
          );
          await settle(usage, streamError, observed);
        },
      });
    }

    const bodyForTranslation = nativeBody;
    nativeBody = null;
    return runTranslatedIngress(bodyForTranslation);
  };

  const messages = (req: ChatCompletionRequest): Promise<Response> =>
    handleNativeIngress('anthropic-messages', req);

  const responses = (req: ChatCompletionRequest): Promise<Response> =>
    handleNativeIngress('openai-responses', req);

  // Claude Code's own Anthropic requests on a stored Claude account. Never
  // translated and never through the chat pipeline: see claude-code/passthrough.ts.
  const claudeCredentials = hooks.claudeCredentials;
  const claudeCodePassthrough = claudeCredentials
    ? createClaudeCodePassthrough({
      authenticate: hooks.authenticate,
      claudeCredentials,
      recordUsage: hooks.recordUsage,
      recordTrace: hooks.recordTrace,
      claudeRefused: hooks.claudeRefused,
      claudeForbidden: hooks.claudeForbidden,
      notePoolRateLimit: hooks.notePoolRateLimit,
      notePoolUsage: hooks.notePoolUsage,
    }, { upstream: deps.claudeCodeUpstream, logger })
    : null;
  const claudeCode = (req: ClaudeCodeRequest): Promise<Response> =>
    claudeCodePassthrough ? claudeCodePassthrough(req) : Promise.resolve(anthropicErrorResponse(404, 'Claude Code passthrough is not configured'));

  return {
    claudeCode,
    chatCompletions: (req: ChatCompletionRequest): Promise<Response> =>
      handleChatCompletions(runtime, req),
    messages,
    responses,
    listModels,
    images: (req: ImageRequest): Promise<Response> => handleImageRequest(runtime, req),
    audio: (req: AudioRequest): Promise<Response> => handleAudioRequest(runtime, req),
    voices: (req: VoicesRequest): Promise<Response> => handleVoicesRequest(runtime, req),
  };
}
