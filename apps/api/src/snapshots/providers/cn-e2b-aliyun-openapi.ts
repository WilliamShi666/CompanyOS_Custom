import { createHash, createHmac, randomUUID } from 'node:crypto';
import { config } from '../../config';
import { resolveCnE2bConfig } from '../../platform/providers/cn-e2b-presets';

const ACS_VERSION = '2026-08-20';
const ACS3_ALGORITHM = 'ACS3-HMAC-SHA256';

export interface CreateAliyunTemplateInput {
  name: string;
  image: string;
  cpu: number;
  memoryMb: number;
  diskSizeMb: number;
  startCmd: string;
  readyCmd: string;
  registryCredentials?: { username: string; password: string };
}

export interface AliyunTemplateRecord {
  templateId: string;
  name: string;
  names: string[];
  aliases: string[];
  status: string;
  createdAt?: string;
  lastUsedAt?: string;
  reason?: string;
}

export interface AliyunSandboxOpenApiClientOptions {
  accessKeyId?: string;
  accessKeySecret?: string;
  region?: string;
  teamId?: string;
  endpoint?: string;
  dataPlaneApiUrl?: string;
  dataPlaneApiKey?: string;
  fetch?: typeof globalThis.fetch;
}

export interface Acs3SignInput {
  method: string;
  pathname: string;
  query?: Record<string, string | undefined>;
  headers: Record<string, string>;
  body: string;
  accessKeyId: string;
  accessKeySecret: string;
  dateIso?: string;
  nonce?: string;
}

export interface Acs3SignedResult {
  headers: Record<string, string>;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  authorization: string;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hmacSha256Hex(secret: string, value: string): string {
  return createHmac('sha256', secret).update(value, 'utf8').digest('hex');
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Sign an Alibaba Cloud OpenAPI v3 ROA/RPC request with `ACS3-HMAC-SHA256`.
 * Pure and deterministic when `dateIso` and `nonce` are supplied.
 */
export function signAcs3Request(input: Acs3SignInput): Acs3SignedResult {
  const method = input.method.toUpperCase();
  const pathname = input.pathname || '/';
  const dateIso = input.dateIso ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const nonce = input.nonce ?? randomUUID();
  const contentSha256 = sha256Hex(input.body);

  const normalizedHeaders: Record<string, string> = {};
  for (const [key, val] of Object.entries(input.headers)) {
    normalizedHeaders[key.toLowerCase()] = val.trim();
  }
  normalizedHeaders['x-acs-date'] = dateIso;
  normalizedHeaders['x-acs-signature-nonce'] = nonce;
  normalizedHeaders['x-acs-content-sha256'] = contentSha256;

  const signedHeaderNames = Object.keys(normalizedHeaders)
    .filter((k) => k === 'host' || k === 'content-type' || k.startsWith('x-acs-'))
    .sort();

  const canonicalHeaders = signedHeaderNames
    .map((k) => `${k}:${normalizedHeaders[k]}\n`)
    .join('');
  const signedHeaders = signedHeaderNames.join(';');

  const queryEntries = Object.entries(input.query ?? {})
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalQuery = queryEntries
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const canonicalRequest = [
    method,
    pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    contentSha256,
  ].join('\n');

  const stringToSign = `${ACS3_ALGORITHM}\n${sha256Hex(canonicalRequest)}`;
  const signature = hmacSha256Hex(input.accessKeySecret, stringToSign);
  const authorization = `${ACS3_ALGORITHM} Credential=${input.accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`;

  return {
    headers: {
      ...normalizedHeaders,
      authorization,
    },
    canonicalRequest,
    stringToSign,
    signature,
    authorization,
  };
}

export class AliyunOpenApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AliyunOpenApiError';
  }
}

export class AliyunSandboxOpenApiClient {
  private readonly accessKeyId: string;
  private readonly accessKeySecret: string;
  private readonly region: string;
  private readonly teamId: string;
  private readonly endpoint: string;
  private readonly dataPlaneApiUrl: string;
  private readonly dataPlaneApiKey: string;
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(opts: AliyunSandboxOpenApiClientOptions = {}) {
    const resolved = resolveCnE2bConfig();
    this.accessKeyId = (opts.accessKeyId ?? config.CN_SANDBOX_ALIYUN_ACCESS_KEY_ID ?? '').trim();
    this.accessKeySecret = (opts.accessKeySecret ?? config.CN_SANDBOX_ALIYUN_ACCESS_KEY_SECRET ?? '').trim();
    this.region = (opts.region ?? resolved.region ?? 'cn-hangzhou').trim() || 'cn-hangzhou';
    this.teamId = (opts.teamId ?? config.CN_SANDBOX_ALIYUN_TEAM_ID ?? '').trim();
    const rawEndpoint = (opts.endpoint ?? `sandbox.${this.region}.aliyuncs.com`).trim();
    this.endpoint = rawEndpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    this.dataPlaneApiUrl = (opts.dataPlaneApiUrl ?? resolved.apiUrl ?? '').trim().replace(/\/+$/, '');
    this.dataPlaneApiKey = (opts.dataPlaneApiKey ?? resolved.apiKey ?? '').trim();
    this.fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** True when Aliyun OpenAPI AccessKey + Team ID are configured for CreateTemplate. */
  isConfigured(): boolean {
    return Boolean(this.accessKeyId && this.accessKeySecret && this.teamId);
  }

  /** True when data-plane E2B API key + URL are configured for template reads/deletes. */
  isDataPlaneConfigured(): boolean {
    return Boolean(this.dataPlaneApiKey && this.dataPlaneApiUrl);
  }

  private redact(text: string, extraSecrets: string[] = []): string {
    let out = text;
    for (const secret of [this.accessKeySecret, this.dataPlaneApiKey, ...extraSecrets]) {
      if (secret && secret.length >= 4) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  }

  private async openApiRequest<T>(
    action: string,
    method: 'GET' | 'POST' | 'DELETE',
    pathname: string,
    opts: { query?: Record<string, string | undefined>; body?: unknown; redactSecrets?: string[]; timeoutMs?: number } = {},
  ): Promise<{ status: number; data: T | null; text: string }> {
    if (!this.isConfigured()) {
      throw new Error(
        '[cn-e2b-openapi] CN_SANDBOX_ALIYUN_ACCESS_KEY_ID, CN_SANDBOX_ALIYUN_ACCESS_KEY_SECRET, and CN_SANDBOX_ALIYUN_TEAM_ID are required',
      );
    }

    const rawBody = opts.body !== undefined ? JSON.stringify(opts.body) : '';
    const baseHeaders: Record<string, string> = {
      host: this.endpoint,
      'x-acs-action': action,
      'x-acs-version': ACS_VERSION,
      ...(rawBody ? { 'content-type': 'application/json; charset=utf-8' } : {}),
    };

    const signed = signAcs3Request({
      method,
      pathname,
      query: opts.query,
      headers: baseHeaders,
      body: rawBody,
      accessKeyId: this.accessKeyId,
      accessKeySecret: this.accessKeySecret,
    });

    const queryParts = Object.entries(opts.query ?? {})
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`);
    const qs = queryParts.length ? `?${queryParts.join('&')}` : '';
    const url = `https://${this.endpoint}${pathname}${qs}`;

    const res = await this.fetchFn(url, {
      method,
      headers: signed.headers,
      ...(rawBody ? { body: rawBody } : {}),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });

    const text = await res.text().catch(() => '');
    let data: T | null = null;
    if (text) {
      try {
        data = JSON.parse(text) as T;
      } catch {
        data = null;
      }
    }

    if (!res.ok && res.status !== 404) {
      const errObj = (data ?? {}) as { Code?: unknown; code?: unknown; Message?: unknown; message?: unknown };
      const code = String(errObj.Code ?? errObj.code ?? `HTTP_${res.status}`);
      const msg = this.redact(
        String(errObj.Message ?? errObj.message ?? (text || `Aliyun OpenAPI ${action} failed with ${res.status}`)),
        opts.redactSecrets,
      );
      throw new AliyunOpenApiError(res.status, code, `[cn-e2b-openapi] ${action} (${code}): ${msg}`);
    }

    return { status: res.status, data, text };
  }

  private async dataPlaneRequest<T>(
    method: 'GET' | 'DELETE',
    path: string,
    timeoutMs = 15_000,
  ): Promise<{ status: number; data: T | null; text: string }> {
    if (!this.isDataPlaneConfigured()) {
      throw new Error('[cn-e2b-openapi] CN_SANDBOX_API_KEY and CN_SANDBOX_API_URL are required');
    }
    const res = await this.fetchFn(`${this.dataPlaneApiUrl}${path}`, {
      method,
      headers: { 'X-API-Key': this.dataPlaneApiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text().catch(() => '');
    let data: T | null = null;
    if (text) {
      try {
        data = JSON.parse(text) as T;
      } catch {
        data = null;
      }
    }
    return { status: res.status, data, text };
  }

  async createTemplate(input: CreateAliyunTemplateInput): Promise<{ templateId: string; status: string }> {
    const sandboxConfig: Record<string, unknown> = {
      generation: 2,
      image: input.image,
      startCommand: input.startCmd,
      readyCommand: input.readyCmd,
    };
    const redactSecrets: string[] = [];
    if (input.registryCredentials) {
      redactSecrets.push(input.registryCredentials.password);
      sandboxConfig.registryConfig = {
        authConfig: {
          userName: input.registryCredentials.username,
          password: input.registryCredentials.password,
        },
      };
    }

    const res = await this.openApiRequest<{
      templateID?: string;
      templateId?: string;
      status?: { state?: string } | string;
    }>('CreateTemplate', 'POST', '/templates', {
      body: {
        name: input.name,
        teamID: this.teamId,
        runtimeConfig: {
          cpu: input.cpu,
          memorySize: input.memoryMb,
          diskSize: input.diskSizeMb,
          sandboxConfig,
        },
      },
      redactSecrets,
      timeoutMs: 30_000,
    });

    const templateId = (res.data?.templateID ?? res.data?.templateId ?? '').trim();
    if (!templateId) {
      throw new Error('[cn-e2b-openapi] CreateTemplate response missing templateID');
    }
    const statusField = res.data?.status;
    const status =
      typeof statusField === 'string'
        ? statusField
        : String(statusField?.state ?? 'building');
    return { templateId, status };
  }

  async getTemplate(templateIdOrName: string): Promise<AliyunTemplateRecord | null> {
    if (this.isConfigured()) {
      const res = await this.openApiRequest<{
        templateID?: string;
        templateId?: string;
        name?: string;
        alias?: string;
        names?: unknown[];
        aliases?: unknown[];
        status?: { state?: string; reason?: { message?: string } } | string;
        buildStatus?: string;
        createdAt?: string;
        lastUsedAt?: string;
      }>('GetTemplate', 'GET', `/templates/${encodeURIComponent(templateIdOrName)}`, {
        query: { teamID: this.teamId },
        timeoutMs: 15_000,
      });

      if (res.status === 200 && res.data) {
        const statusObj = res.data.status;
        const status =
          typeof statusObj === 'string'
            ? statusObj
            : String(statusObj?.state ?? res.data.buildStatus ?? 'building');
        const reason =
          typeof statusObj === 'object' && statusObj?.reason?.message
            ? statusObj.reason.message
            : undefined;
        const names = Array.isArray(res.data.names) ? res.data.names.map(String) : [];
        const aliases = Array.isArray(res.data.aliases) ? res.data.aliases.map(String) : [];
        const name = String(
          res.data.name ?? res.data.alias ?? aliases[0] ?? names[0] ?? templateIdOrName,
        ).trim();
        return {
          templateId: (res.data.templateID ?? res.data.templateId ?? templateIdOrName).trim(),
          name: name || templateIdOrName,
          names,
          aliases,
          status,
          createdAt: res.data.createdAt,
          lastUsedAt: res.data.lastUsedAt,
          reason,
        };
      }

      if (res.status === 404) {
        // Callers often pass template name/alias instead of templateID.
        const listed = await this.listTemplates();
        return listed.find((t) => matchesTemplateIdentifier(t, templateIdOrName)) ?? null;
      }
    }

    if (this.isDataPlaneConfigured()) {
      const listed = await this.listTemplates();
      return listed.find((t) => matchesTemplateIdentifier(t, templateIdOrName)) ?? null;
    }

    return null;
  }

  async listTemplates(): Promise<AliyunTemplateRecord[]> {
    if (this.isConfigured()) {
      const res = await this.openApiRequest<{
        templates?: Array<Record<string, unknown>>;
        items?: Array<Record<string, unknown>>;
      } | Array<Record<string, unknown>>>('ListTemplates', 'GET', '/templates', {
        query: { teamID: this.teamId },
        timeoutMs: 15_000,
      });
      const rawItems = Array.isArray(res.data)
        ? res.data
        : (res.data?.templates ?? res.data?.items ?? []);
      return rawItems.map(normalizeTemplateItem).filter((t): t is AliyunTemplateRecord => t !== null);
    }

    if (this.isDataPlaneConfigured()) {
      const res = await this.dataPlaneRequest<
        Array<Record<string, unknown>> | { templates?: Array<Record<string, unknown>>; items?: Array<Record<string, unknown>> }
      >('GET', '/templates', 15_000);
      if (res.status === 401 || res.status === 403) {
        throw new AliyunOpenApiError(res.status, 'UNAUTHORIZED', `[cn-e2b] template list auth failed (${res.status})`);
      }
      if (res.status < 200 || res.status >= 300 || !res.data) {
        throw new Error(`[cn-e2b] GET /templates failed (${res.status})`);
      }
      const rawItems = Array.isArray(res.data)
        ? res.data
        : (res.data.templates ?? res.data.items ?? []);
      return rawItems.map(normalizeTemplateItem).filter((t): t is AliyunTemplateRecord => t !== null);
    }

    return [];
  }

  async deleteTemplate(templateIdOrName: string): Promise<void> {
    if (this.isConfigured()) {
      let targetId = templateIdOrName;
      const res = await this.openApiRequest<unknown>(
        'DeleteTemplate',
        'DELETE',
        `/templates/${encodeURIComponent(targetId)}`,
        { query: { teamID: this.teamId }, timeoutMs: 15_000 },
      );
      if (res.status === 404) {
        const byName = (await this.listTemplates()).find((t) =>
          matchesTemplateIdentifier(t, templateIdOrName),
        );
        if (!byName) return;
        targetId = byName.templateId;
        await this.openApiRequest<unknown>(
          'DeleteTemplate',
          'DELETE',
          `/templates/${encodeURIComponent(targetId)}`,
          { query: { teamID: this.teamId }, timeoutMs: 15_000 },
        );
      }
      return;
    }

    if (this.isDataPlaneConfigured()) {
      const res = await this.dataPlaneRequest<unknown>(
        'DELETE',
        `/templates/${encodeURIComponent(templateIdOrName)}`,
        15_000,
      );
      if (res.status === 404) return;
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`[cn-e2b] DELETE /templates/${templateIdOrName} failed (${res.status})`);
      }
    }
  }
}

function matchesTemplateIdentifier(t: AliyunTemplateRecord, templateIdOrName: string): boolean {
  return (
    t.templateId === templateIdOrName ||
    t.name === templateIdOrName ||
    t.names.includes(templateIdOrName) ||
    t.aliases.includes(templateIdOrName)
  );
}

function normalizeTemplateItem(item: Record<string, unknown>): AliyunTemplateRecord | null {
  const templateId = String(item.templateID ?? item.templateId ?? item.id ?? '').trim();
  const names = Array.isArray(item.names) ? item.names.map(String) : [];
  const aliases = Array.isArray(item.aliases) ? item.aliases.map(String) : [];
  const name = String(item.name ?? item.alias ?? aliases[0] ?? names[0] ?? templateId).trim();
  if (!templateId && !name) return null;
  const statusObj = item.status as { state?: unknown; reason?: { message?: unknown } } | string | undefined;
  const status =
    typeof statusObj === 'string'
      ? statusObj
      : String(statusObj?.state ?? item.buildStatus ?? 'ready');
  const reason =
    typeof statusObj === 'object' && statusObj?.reason?.message
      ? String(statusObj.reason.message)
      : undefined;
  return {
    templateId: templateId || name,
    name: name || templateId,
    names,
    aliases,
    status,
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : undefined,
    lastUsedAt: typeof item.lastUsedAt === 'string' ? item.lastUsedAt : undefined,
    reason,
  };
}
