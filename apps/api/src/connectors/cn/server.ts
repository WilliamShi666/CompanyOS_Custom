/**
 * Stateless Streamable HTTP JSON-RPC 2.0 server for `https://cn.mcp.kortix.com/{service}`.
 *
 * Dispatched in-process by `egress.ts`; never opens a socket or hits DNS.
 */

import { DINGTALK_TOOLS } from './dingtalk';
import { type CnService, cnServiceForUrl } from './host';
import { FEISHU_TOOLS } from './feishu';
import {
  type CnFetch,
  type CnTool,
  type CnToolContext,
  CnUpstreamAuthError,
  sanitizeErrorText,
  ToolInputError,
} from './tool';
import { WECOM_TOOLS } from './wecom';
import { YUQUE_TOOLS } from './yuque';

const SERVER_INFO = { name: 'kortix-cn', version: '1.0.0' };
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
const MAX_TEXT_COPY_CHARS = 64 * 1024;

export interface DispatchCnMcpOptions {
  fetchImpl?: CnFetch;
  wecomProxyUrl?: string | null;
  /** Optional registry override for tests or incrementally landed CN service suites. */
  toolsByService?: Partial<Record<CnService, readonly CnTool[]>>;
}

function getDefaultTools(service: CnService): readonly CnTool[] | undefined {
  switch (service) {
    case 'feishu':
      return FEISHU_TOOLS;
    case 'wecom':
      return WECOM_TOOLS;
    case 'dingtalk':
      return DINGTALK_TOOLS;
    case 'yuque':
      return YUQUE_TOOLS;
  }
}

function unauthorized(description: string): Response {
  const safe = description.replace(/"/g, "'");
  return new Response(
    JSON.stringify({
      error: 'unauthorized',
      error_description: safe,
    }),
    {
      status: 401,
      headers: {
        'Content-Type': 'application/json',
        'WWW-Authenticate': `Bearer error="invalid_token", error_description="${safe}"`,
      },
    },
  );
}

function rpcError(id: unknown, code: number, message: string, status = 200): Response {
  return Response.json(
    {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code, message },
    },
    { status },
  );
}

function extractToken(headers: Headers): string | null {
  const auth = headers.get('authorization');
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]?.trim()) return match[1].trim();
  }
  const xAuth = headers.get('x-auth-token');
  if (xAuth?.trim()) return xAuth.trim();
  return null;
}

function toolListing(tool: CnTool) {
  return {
    name: tool.name,
    ...(tool.title ? { title: tool.title } : {}),
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
    annotations: tool.annotations,
  };
}

function toolResult(value: unknown) {
  const structuredContent =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : { value };
  const serialized = JSON.stringify(structuredContent);
  const text =
    serialized.length > MAX_TEXT_COPY_CHARS
      ? `${serialized.slice(0, MAX_TEXT_COPY_CHARS)}\n…[truncated ${serialized.length - MAX_TEXT_COPY_CHARS} chars; full data in structuredContent]`
      : serialized;
  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

function toolError(message: string) {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

interface RpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

async function handleRpc(
  rpc: RpcRequest,
  service: CnService,
  tools: readonly CnTool[],
  ctx: CnToolContext,
): Promise<Response> {
  if (rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
    return rpcError(rpc.id, -32600, 'Invalid Request', 400);
  }

  // JSON-RPC notification (no id field) -> 202 Accepted with empty body.
  const isNotification = rpc.id === undefined || rpc.id === null;
  if (isNotification && rpc.method.startsWith('notifications/')) {
    return new Response(null, { status: 202 });
  }

  const id = rpc.id ?? null;

  switch (rpc.method) {
    case 'initialize': {
      const params = (rpc.params && typeof rpc.params === 'object' ? rpc.params : {}) as {
        protocolVersion?: unknown;
      };
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
      const protocolVersion =
        requested && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { ...SERVER_INFO, name: `kortix-cn-${service}` },
        },
      });
    }

    case 'ping':
      return Response.json({ jsonrpc: '2.0', id, result: {} });

    case 'tools/list':
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: {
          tools: tools.map(toolListing),
        },
      });

    case 'tools/call': {
      const params = (rpc.params && typeof rpc.params === 'object' ? rpc.params : {}) as {
        name?: unknown;
        arguments?: unknown;
      };
      if (typeof params.name !== 'string' || !params.name.trim()) {
        return rpcError(id, -32602, "Missing required parameter 'name'");
      }
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) {
        return rpcError(id, -32602, `Unknown tool '${params.name}' for service '${service}'`);
      }
      const rawArgs = params.arguments ?? {};
      if (typeof rawArgs !== 'object' || Array.isArray(rawArgs) || rawArgs === null) {
        return Response.json({
          jsonrpc: '2.0',
          id,
          result: toolError("'arguments' must be an object"),
        });
      }
      try {
        const result = await tool.run(rawArgs as Record<string, unknown>, ctx);
        return Response.json({
          jsonrpc: '2.0',
          id,
          result: toolResult(result),
        });
      } catch (err) {
        if (err instanceof CnUpstreamAuthError) {
          return unauthorized(sanitizeErrorText(err.message, [ctx.token]));
        }
        const rawMessage = err instanceof Error ? err.message : String(err);
        const safeMessage =
          err instanceof ToolInputError
            ? sanitizeErrorText(rawMessage, [ctx.token])
            : sanitizeErrorText(rawMessage, [ctx.token]);
        return Response.json({
          jsonrpc: '2.0',
          id,
          result: toolError(safeMessage),
        });
      }
    }

    default:
      return rpcError(id, -32601, `Method not found: ${rpc.method}`);
  }
}

export async function dispatchCnMcp(
  request: Request,
  opts: DispatchCnMcpOptions = {},
): Promise<Response> {
  const service = cnServiceForUrl(request.url);
  if (!service) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  if (request.method.toUpperCase() !== 'POST') {
    return Response.json(
      { error: 'method_not_allowed' },
      { status: 405, headers: { Allow: 'POST' } },
    );
  }

  const tools = opts.toolsByService?.[service] ?? getDefaultTools(service);
  if (!tools) {
    return Response.json({ error: 'service_not_implemented', service }, { status: 404 });
  }

  const token = extractToken(request.headers);
  if (!token) {
    return unauthorized(`Authentication required for cn/${service}`);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return rpcError(null, -32700, 'Parse error: invalid JSON', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return rpcError(null, -32600, 'Invalid Request', 400);
  }

  const ctx: CnToolContext = {
    token,
    signal: request.signal,
    fetchImpl: opts.fetchImpl,
    headers: request.headers,
    wecomProxyUrl: opts.wecomProxyUrl,
  };

  return handleRpc(body as RpcRequest, service, tools, ctx);
}
