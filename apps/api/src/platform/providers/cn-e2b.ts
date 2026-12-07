import { appRuntimes, sessionSandboxes } from '@kortix/db';
import { and, desc, eq, ne } from 'drizzle-orm';
import { SANDBOX_VERSION, config } from '../../config';
import { logger } from '../../lib/logger';
import { currentInstanceId } from '../../projects/surface';
import { db } from '../../shared/db';
import { isOpencodePort } from '../../shared/opencode-ports';
import { sandboxFrontendBaseUrl } from '../sandbox-frontend-url';
import { sandboxOwnershipMarker } from '../sandbox-ownership';
import { RESIDENTIAL_PROXY_NOT_OFFERED_MESSAGE } from '../services/sandbox-provisioning-error';
import { serviceKeyForExternalId } from '../service-key';
import {
  buildCnE2bBootEnv,
  cnE2bEnvInjectEnabled,
  injectCnE2bSandboxEnv,
} from './cn-e2b-env-inject';
import {
  mergeDesktopAllowedHosts,
  resolveCnE2bConfig,
  type ResolvedCnE2bConfig,
} from './cn-e2b-presets';
import {
  SandboxTemplateNotFoundError,
  SnapshotStillBuildingError,
  assertWorkloadCredential,
  providerAutoStopBackstopMinutes,
  sandboxWorkloadType,
  type CreateSandboxOpts,
  type ProviderName,
  type ProvisionResult,
  type ProvisioningStatus,
  type ProvisioningTraits,
  type ProxyResponseClassification,
  type ResolvedEndpoint,
  type ResolvedSandboxIngress,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxIngressRequest,
  type SandboxIngressRoute,
  type SandboxProvider,
  type SandboxProviderCapabilities,
  type SandboxStartOptions,
  type SandboxStatus,
} from './contract';
import { isPtyWebSocketPath } from './pty-ingress';

const AGENT_PORT = 8000;
const ENVD_PORT = 49983;
const APP_CONTROL_PORT = 7331;
const APP_INGRESS_PORT = 8080;
const MAX_PROVIDER_TIMEOUT_SEC = 86_400;
const TOKEN_CACHE_MAX = 10_000;
const CONTROL_PLANE_TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);

interface CachedCnE2bSandboxAuth {
  domain: string;
  trafficAccessToken: string | null;
  envdAccessToken: string | null;
}

interface E2bSandboxRecord {
  sandboxID?: string;
  templateID?: string;
  domain?: string;
  state?: string;
  startedAt?: string;
  createdAt?: string;
  envdAccessToken?: string;
  trafficAccessToken?: string | null;
  mcpToken?: string | null;
  metadata?: Record<string, unknown>;
}

export interface CnE2bProviderDeps {
  resolveConfig?: () => ResolvedCnE2bConfig;
  fetch?: typeof globalThis.fetch;
  ownershipMarker?: () => Promise<string>;
  serviceKeyForExternalId?: (externalId: string) => Promise<string | null | undefined>;
  loadSandboxMetadata?: (externalId: string) => Promise<Record<string, unknown> | null>;
  pollIntervalMs?: number;
  startTimeoutMs?: number;
  stopTimeoutMs?: number;
  retryDelayMs?: (attempt: number) => number;
}

class CnE2bHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly bodyText: string = '',
  ) {
    super(message);
    this.name = 'CnE2bHttpError';
  }
}

/**
 * Redact sensitive E2B tokens/keys from error strings before logging or rethrowing.
 */
export function redactCnE2bSecrets(
  input: string,
  extraSecrets: ReadonlyArray<string | null | undefined> = [],
): string {
  let out = input
    .replace(
      /("(?:envdAccessToken|trafficAccessToken|mcpToken|apiKey|X-API-Key|X-Access-Token|e2b-traffic-access-token)"\s*:\s*")[^"]*(")/gi,
      '$1[REDACTED]$2',
    )
    .replace(
      /((?:envdAccessToken|trafficAccessToken|mcpToken|e2b-traffic-access-token|x-access-token|x-api-key)\s*[:=]\s*)([^\s,;]+)/gi,
      '$1[REDACTED]',
    );
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

/**
 * Stateless classification helper for cn-e2b proxy responses when a provider
 * instance is unavailable (e.g. unconfigured test environments).
 */
export async function classifyCnE2bProxyResponseStateless(
  res: Response,
): Promise<ProxyResponseClassification | null> {
  if (res.status === 403) {
    const text = await res.clone().text().catch(() => '');
    if (
      text.includes('e2b-traffic-access-token') ||
      text.includes('session ingress denied') ||
      text.includes('AccessDenied')
    ) {
      return { kind: 'auth-failed', safeToRetryWrite: true, reason: 'cn_e2b_traffic_token_rejected' };
    }
  }
  if (res.status === 404) {
    const text = await res.clone().text().catch(() => '');
    if (text.includes('SandboxNotFound')) {
      return { kind: 'dead', safeToRetryWrite: false, reason: 'cn_e2b_sandbox_removed' };
    }
  }
  return null;
}

function normalizeE2bState(rawState: unknown): SandboxStatus {
  const state = String(rawState ?? '').trim().toLowerCase();
  if (state === 'running') return 'running';
  if (state === 'paused' || state === 'stopped') return 'stopped';
  if (state === 'starting' || state === 'pausing' || state === 'resuming' || state === 'pending') {
    return 'unknown';
  }
  if (state === 'failed' || state === 'error' || state === 'killed' || state === 'deleted') {
    return 'terminal';
  }
  return 'unknown';
}

function encodeConnectJsonFrame(payload: unknown): Uint8Array<ArrayBuffer> {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
  const buf = new ArrayBuffer(5 + jsonBytes.length);
  const frame = new Uint8Array(buf);
  frame[0] = 0; // uncompressed Connect frame
  new DataView(buf).setUint32(1, jsonBytes.length, false);
  frame.set(jsonBytes, 5);
  return frame;
}

interface ParsedConnectProcessEvents {
  pid: number | null;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  exited: boolean;
  error: string | null;
}

function applyConnectMessage(msg: Record<string, unknown>, acc: ParsedConnectProcessEvents): void {
  // Connect streaming end-of-stream trailer frame (`flags === 2`) carries `{ error?: { code, message } }`
  if (msg.error && typeof msg.error === 'object' && !('event' in msg)) {
    const errObj = msg.error as { code?: unknown; message?: unknown };
    acc.error = String(errObj.message ?? errObj.code ?? 'envd stream error');
    return;
  }
  const event = (msg.event as Record<string, unknown> | undefined) ?? msg;
  const start = event.start as { pid?: unknown } | undefined;
  if (start && typeof start.pid === 'number') {
    acc.pid = start.pid;
  }
  const data = event.data as { stdout?: unknown; stderr?: unknown } | undefined;
  if (data) {
    if (typeof data.stdout === 'string' && data.stdout.length > 0) {
      acc.stdout += Buffer.from(data.stdout, 'base64').toString('utf8');
    }
    if (typeof data.stderr === 'string' && data.stderr.length > 0) {
      acc.stderr += Buffer.from(data.stderr, 'base64').toString('utf8');
    }
  }
  const end = event.end as { exitCode?: unknown; exited?: unknown; error?: unknown } | undefined;
  if (end) {
    acc.exited = Boolean(end.exited ?? true);
    acc.exitCode = typeof end.exitCode === 'number' ? end.exitCode : 0;
    if (typeof end.error === 'string' && end.error.length > 0) {
      acc.error = end.error;
    }
  }
}

export function parseConnectProcessFrames(bytes: Uint8Array): ParsedConnectProcessEvents {
  const acc: ParsedConnectProcessEvents = {
    pid: null,
    stdout: '',
    stderr: '',
    exitCode: null,
    exited: false,
    error: null,
  };
  let offset = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (offset + 5 <= bytes.byteLength) {
    const len = view.getUint32(offset + 1, false);
    offset += 5;
    if (offset + len > bytes.byteLength) break;
    const chunk = bytes.subarray(offset, offset + len);
    offset += len;
    const text = new TextDecoder().decode(chunk).trim();
    if (!text) continue;
    const parsed = JSON.parse(text) as Record<string, unknown>;
    applyConnectMessage(parsed, acc);
  }
  return acc;
}

async function defaultLoadSandboxMetadata(externalId: string): Promise<Record<string, unknown> | null> {
  if (typeof db?.select !== 'function') return null;
  const [sessionRow] = await db
    .select({ metadata: sessionSandboxes.metadata })
    .from(sessionSandboxes)
    .where(and(eq(sessionSandboxes.externalId, externalId), ne(sessionSandboxes.status, 'archived')))
    .orderBy(desc(sessionSandboxes.updatedAt))
    .limit(1);
  if (sessionRow?.metadata && typeof sessionRow.metadata === 'object') {
    return sessionRow.metadata as Record<string, unknown>;
  }
  const [appRow] = await db
    .select({ metadata: appRuntimes.metadata })
    .from(appRuntimes)
    .where(and(eq(appRuntimes.externalId, externalId), ne(appRuntimes.status, 'deleted')))
    .orderBy(desc(appRuntimes.updatedAt))
    .limit(1);
  if (appRow?.metadata && typeof appRow.metadata === 'object') {
    return appRow.metadata as Record<string, unknown>;
  }
  return null;
}

function providerBoxBelongsToThisInstance(stamped: unknown): boolean {
  const mine = currentInstanceId();
  if (!mine) return stamped === undefined || stamped === null;
  return typeof stamped === 'string' && stamped === mine;
}

function isRequestTimeoutOrAbortError(err: unknown): boolean {
  const check = (value: unknown): boolean => {
    if (!(value instanceof Error)) return false;
    if (value.name === 'TimeoutError' || value.name === 'AbortError') return true;
    return /timed out|timeouterror|aborterror|was aborted/i.test(value.message);
  };
  return check(err) || (err instanceof Error && check(err.cause));
}

export class CnE2bProvider implements SandboxProvider {
  readonly name: ProviderName = 'cn-e2b';
  readonly provisioning: ProvisioningTraits = {
    async: false,
    stages: [{ id: 'creating', progress: 50, message: 'Creating sandbox...' }],
  };
  readonly ingressCacheTtlMs = 4 * 60_000;

  private readonly tokenCache = new Map<string, CachedCnE2bSandboxAuth>();
  private readonly resolveConfigFn: () => ResolvedCnE2bConfig;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly ownershipMarkerFn: () => Promise<string>;
  private readonly serviceKeyFn: (externalId: string) => Promise<string | null | undefined>;
  private readonly loadMetadataFn: (externalId: string) => Promise<Record<string, unknown> | null>;
  private readonly pollIntervalMs: number;
  private readonly startTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly retryDelayMs: (attempt: number) => number;

  constructor(deps: CnE2bProviderDeps = {}) {
    this.resolveConfigFn = deps.resolveConfig ?? (() => resolveCnE2bConfig());
    this.fetchFn = deps.fetch ?? globalThis.fetch.bind(globalThis);
    this.ownershipMarkerFn = deps.ownershipMarker ?? (() => sandboxOwnershipMarker());
    this.serviceKeyFn = deps.serviceKeyForExternalId ?? serviceKeyForExternalId;
    this.loadMetadataFn = deps.loadSandboxMetadata ?? defaultLoadSandboxMetadata;
    this.pollIntervalMs = deps.pollIntervalMs ?? 250;
    this.startTimeoutMs = deps.startTimeoutMs ?? 30_000;
    this.stopTimeoutMs = deps.stopTimeoutMs ?? 120_000;
    this.retryDelayMs = deps.retryDelayMs ?? ((attempt) => 150 * attempt);
  }

  private get cfg(): ResolvedCnE2bConfig {
    return this.resolveConfigFn();
  }

  get capabilities(): SandboxProviderCapabilities {
    const cfg = this.cfg;
    return {
      workspaceVolumes: false,
      nativeDriveMounts: false,
      liveVolumeAttach: false,
      binaryPatchSwap: false,
      appVolumes: false,
      wsKeepaliveMs: 25_000,
      wsMaxLifetimeMs: cfg.wsMaxLifetimeMs,
      wsProactiveRotateMs: cfg.wsProactiveRotateMs,
      stripAttachmentDisposition: cfg.stripAttachmentDisposition,
      autoResumeOnHttp: cfg.autoResume,
    };
  }

  async getProvisioningStatus(): Promise<ProvisioningStatus | null> {
    return null;
  }

  private cacheSandboxAuth(externalId: string, auth: CachedCnE2bSandboxAuth): void {
    if (this.tokenCache.size >= TOKEN_CACHE_MAX) {
      this.tokenCache.clear();
    }
    this.tokenCache.set(externalId, auth);
  }

  private evictSandboxAuth(externalId: string): void {
    this.tokenCache.delete(externalId);
  }

  private assertApiConfigured(cfg: ResolvedCnE2bConfig): void {
    if (!cfg.apiKey) {
      throw new Error('[cn-e2b] CN_SANDBOX_API_KEY is required');
    }
    if (!cfg.apiUrl || !cfg.domain) {
      throw new Error(`[cn-e2b] CN_SANDBOX_API_URL and CN_SANDBOX_DOMAIN are required for preset "${cfg.preset}"`);
    }
  }

  private redact(text: string, cfg: ResolvedCnE2bConfig, auth?: Partial<CachedCnE2bSandboxAuth>): string {
    return redactCnE2bSecrets(text, [
      cfg.apiKey,
      config.CN_SANDBOX_API_KEY,
      config.CN_SANDBOX_ALIYUN_ACCESS_KEY_SECRET,
      config.CN_SANDBOX_ACR_PASSWORD,
      auth?.trafficAccessToken,
      auth?.envdAccessToken,
    ]);
  }

  private async requestJson<T>(
    cfg: ResolvedCnE2bConfig,
    path: string,
    init: { method?: string; body?: unknown; timeoutMs?: number; retryTransient?: boolean } = {},
  ): Promise<{ status: number; data: T | null; text: string }> {
    this.assertApiConfigured(cfg);
    const url = `${cfg.apiUrl}${path}`;
    const maxAttempts = init.retryTransient ? 3 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const headers: Record<string, string> = {
        'X-API-Key': cfg.apiKey,
      };
      let body: string | undefined;
      if (init.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(init.body);
      }

      try {
        const res = await this.fetchFn(url, {
          method: init.method ?? 'GET',
          headers,
          body,
          signal: AbortSignal.timeout(init.timeoutMs ?? 20_000),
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
        if (
          init.retryTransient &&
          CONTROL_PLANE_TRANSIENT_STATUSES.has(res.status) &&
          attempt < maxAttempts
        ) {
          await new Promise((r) => setTimeout(r, this.retryDelayMs(attempt)));
          continue;
        }
        return { status: res.status, data, text };
      } catch (err) {
        if (init.retryTransient && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, this.retryDelayMs(attempt)));
          continue;
        }
        const raw = err instanceof Error ? err.message : String(err);
        throw new Error(`[cn-e2b] ${init.method ?? 'GET'} ${path} failed: ${this.redact(raw, cfg)}`, {
          cause: err,
        });
      }
    }

    throw new Error(`[cn-e2b] ${init.method ?? 'GET'} ${path} exhausted retries`);
  }

  private async fetchSandboxRecord(
    cfg: ResolvedCnE2bConfig,
    externalId: string,
    timeoutMs = 10_000,
  ): Promise<{ status: number; sandbox: E2bSandboxRecord | null; text: string }> {
    const res = await this.requestJson<E2bSandboxRecord>(
      cfg,
      `/sandboxes/${encodeURIComponent(externalId)}`,
      { method: 'GET', timeoutMs, retryTransient: true },
    );
    return { status: res.status, sandbox: res.data, text: res.text };
  }

  /**
   * The project a sandbox row belongs to, for the env-inject experiment. Read
   * from our own row: the create opts carry the sandbox id, never the project.
   * A lookup failure leaves the variable out rather than failing the create.
   */
  private async sessionProjectId(sandboxId: string | undefined): Promise<string | null> {
    if (!sandboxId) return null;
    try {
      const [row] = await db
        .select({ projectId: sessionSandboxes.projectId })
        .from(sessionSandboxes)
        .where(eq(sessionSandboxes.sandboxId, sandboxId))
        .limit(1);
      return row?.projectId ?? null;
    } catch {
      return null;
    }
  }

  private async resolveSandboxAuth(
    externalId: string,
    opts: { requireTrafficToken: boolean; requireEnvdToken: boolean },
  ): Promise<CachedCnE2bSandboxAuth> {
    const cfg = this.cfg;
    const cached = this.tokenCache.get(externalId);
    if (
      cached &&
      (!opts.requireTrafficToken || cached.trafficAccessToken) &&
      (!opts.requireEnvdToken || cached.envdAccessToken)
    ) {
      return cached;
    }

    let domain = cached?.domain || cfg.domain;
    let trafficAccessToken = cached?.trafficAccessToken ?? null;
    let envdAccessToken = cached?.envdAccessToken ?? null;

    if (
      (opts.requireTrafficToken && !trafficAccessToken) ||
      (opts.requireEnvdToken && !envdAccessToken)
    ) {
      const metadata = await this.loadMetadataFn(externalId).catch(() => null);
      if (metadata) {
        if (typeof metadata.cnE2bDomain === 'string' && metadata.cnE2bDomain.trim()) {
          domain = metadata.cnE2bDomain.trim();
        }
        if (!trafficAccessToken && typeof metadata.cnE2bTrafficAccessToken === 'string' && metadata.cnE2bTrafficAccessToken) {
          trafficAccessToken = metadata.cnE2bTrafficAccessToken;
        }
        if (!envdAccessToken && typeof metadata.cnE2bEnvdAccessToken === 'string' && metadata.cnE2bEnvdAccessToken) {
          envdAccessToken = metadata.cnE2bEnvdAccessToken;
        }
      }
    }

    if (
      (opts.requireTrafficToken && !trafficAccessToken) ||
      (opts.requireEnvdToken && !envdAccessToken)
    ) {
      const fetched = await this.fetchSandboxRecord(cfg, externalId, 10_000).catch(() => null);
      if (fetched && fetched.status >= 200 && fetched.status < 300 && fetched.sandbox) {
        if (typeof fetched.sandbox.domain === 'string' && fetched.sandbox.domain.trim()) {
          domain = fetched.sandbox.domain.trim();
        }
        if (typeof fetched.sandbox.trafficAccessToken === 'string' && fetched.sandbox.trafficAccessToken) {
          trafficAccessToken = fetched.sandbox.trafficAccessToken;
        }
        if (typeof fetched.sandbox.envdAccessToken === 'string' && fetched.sandbox.envdAccessToken) {
          envdAccessToken = fetched.sandbox.envdAccessToken;
        }
      }
    }

    const resolved: CachedCnE2bSandboxAuth = {
      domain,
      trafficAccessToken,
      envdAccessToken,
    };
    this.cacheSandboxAuth(externalId, resolved);
    return resolved;
  }

  async create(opts: CreateSandboxOpts): Promise<ProvisionResult> {
    if (opts.residentialProxy) {
      throw new Error(RESIDENTIAL_PROXY_NOT_OFFERED_MESSAGE);
    }

    const cfg = this.cfg;
    this.assertApiConfigured(cfg);
    const workloadType = sandboxWorkloadType(opts);
    const ingressPort = workloadType === 'app' ? APP_INGRESS_PORT : AGENT_PORT;

    const sandboxApiBase = (config.KORTIX_URL || 'https://api.kortix.com')
      .replace(/\/+$/, '')
      .replace(/\/v1\/router$/, '')
      .replace(/\/v1$/, '');

    const envVars: Record<string, string> = {
      KORTIX_API_URL: `${sandboxApiBase}/v1`,
      KORTIX_FRONTEND_URL: sandboxFrontendBaseUrl(),
      ...(workloadType === 'app' ? { KORTIX_WORKLOAD_TYPE: workloadType } : {}),
      ...opts.envVars,
    };
    envVars.KORTIX_DESKTOP_ALLOWED_HOSTS = mergeDesktopAllowedHosts(
      envVars.KORTIX_DESKTOP_ALLOWED_HOSTS,
      cfg.domain,
    );
    envVars.KORTIX_SANDBOX_PROVIDER = this.name;

    assertWorkloadCredential(this.name, opts, envVars);

    const isMyKortix =
      envVars.KORTIX_PROJECT_AUTO_CLONE === '0' ||
      opts.name.toLowerCase().includes('mykortix');
    const templateID =
      (opts.snapshot ?? '').trim() ||
      (isMyKortix ? cfg.myKortixTemplate || cfg.defaultTemplate : cfg.defaultTemplate);
    if (!templateID) {
      throw new SandboxTemplateNotFoundError(
        '[cn-e2b] create() called without opts.snapshot or CN_SANDBOX_TEMPLATE',
      );
    }

    const timeoutSeconds =
      workloadType === 'monitor' || opts.autoStopInterval === 0
        ? MAX_PROVIDER_TIMEOUT_SEC
        : Math.max(
            60,
            Math.min(
              MAX_PROVIDER_TIMEOUT_SEC,
              (opts.autoStopInterval ?? providerAutoStopBackstopMinutes()) * 60,
            ),
          );

    const metadata: Record<string, string> = {
      'kortix.managed': await this.ownershipMarkerFn(),
      'kortix.env': config.INTERNAL_KORTIX_ENV,
      'kortix.workload': workloadType,
      ...(opts.sandboxId ? { 'kortix.sandbox_id': opts.sandboxId } : {}),
      ...(opts.accountId ? { 'kortix.account_id': opts.accountId } : {}),
      ...(currentInstanceId() ? { 'kortix.instance': currentInstanceId()! } : {}),
    };

    const payload: Record<string, unknown> = {
      templateID,
      timeout: timeoutSeconds,
      metadata,
      envVars,
      // Measured on cn-hangzhou (2026-12-07): POST /sandboxes returns 201 but
      // ignores cpuCount, memoryMB, and diskSizeMB and boots the template-baked
      // spec (requested 2C/4096MB/30720MB -> actual 4C/8192MB/15360MB). Kept in
      // the wire body at zero cost so Aliyun support activates automatically if
      // added later. Follow-up: build one template per resource tier when
      // per-app sizing is required.
      ...(opts.resourceSpec
        ? {
            cpuCount: opts.resourceSpec.cpuCores,
            memoryMB: Math.round(opts.resourceSpec.memoryGb * 1024),
            diskSizeMB: Math.round(opts.resourceSpec.diskGb * 1024),
          }
        : {}),
      ...(cfg.privateTraffic ? { network: { allowPublicTraffic: false } } : {}),
      // The gateway reads top-level `autoPause` and `autoResume: { enabled }`
      // (the e2b SDK wire shape). A nested `lifecycle` object returns 201 but
      // is ignored: a paused box then answers 500 and never resumes.
      autoPause: true,
      autoResume: { enabled: cfg.autoResume },
    };

    const res = await this.requestJson<E2bSandboxRecord>(cfg, '/sandboxes', {
      method: 'POST',
      body: payload,
      timeoutMs: 30_000,
      retryTransient: true,
    });

    if (res.status === 404) {
      throw new SandboxTemplateNotFoundError(
        `[cn-e2b] template "${templateID}" not found (404): ${this.redact(res.text, cfg).slice(0, 300)}`,
      );
    }
    if (res.status === 409) {
      const lower = res.text.toLowerCase();
      if (lower.includes('build') || lower.includes('pending') || lower.includes('creating')) {
        throw new SnapshotStillBuildingError(
          `[cn-e2b] template "${templateID}" is still building: ${this.redact(res.text, cfg).slice(0, 300)}`,
        );
      }
      throw new CnE2bHttpError(
        res.status,
        `[cn-e2b] create conflict (409): ${this.redact(res.text, cfg).slice(0, 300)}`,
        this.redact(res.text, cfg),
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new CnE2bHttpError(
        res.status,
        `[cn-e2b] create failed (${res.status}): ${this.redact(res.text, cfg).slice(0, 300)}`,
        this.redact(res.text, cfg),
      );
    }

    const body = res.data;
    const externalId = body?.sandboxID?.trim();
    if (!externalId) {
      throw new Error('[cn-e2b] create response missing sandboxID');
    }

    const domain = (body?.domain ?? '').trim() || cfg.domain;
    const envdAccessToken = typeof body?.envdAccessToken === 'string' && body.envdAccessToken ? body.envdAccessToken : null;
    const trafficAccessToken =
      typeof body?.trafficAccessToken === 'string' && body.trafficAccessToken ? body.trafficAccessToken : null;

    this.cacheSandboxAuth(externalId, {
      domain,
      trafficAccessToken,
      envdAccessToken,
    });

    // EXPERIMENTAL, default off (CN_SANDBOX_ENV_INJECT=1). The provider drops
    // `envVars`, so the daemon would boot with no session identity and pi would
    // never start. See `cn-e2b-env-inject.ts`; Platinum never runs this.
    // Gated up front so a flag-off create pays nothing: no extra query, no exec.
    const envInject = cnE2bEnvInjectEnabled()
      ? await injectCnE2bSandboxEnv({
          externalId,
          envVars: buildCnE2bBootEnv({
            envVars,
            projectId: await this.sessionProjectId(opts.sandboxId),
            sessionId: opts.sandboxId ?? null,
            sandboxId: opts.sandboxId ?? externalId,
          }),
          exec: (id, command, execOpts) => this.exec(id, command, execOpts),
        })
      : { injected: false as const, reason: 'disabled' };
    if (cnE2bEnvInjectEnabled()) {
      if (envInject.injected) {
        console.log('[cn-e2b] env inject: daemon restarted with the session environment');
      } else {
        console.warn(`[cn-e2b] env inject failed: ${envInject.reason ?? 'unknown'}`);
      }
    }

    return {
      externalId,
      baseUrl: `${sandboxApiBase}/v1/p/${externalId}/${ingressPort}`,
      metadata: {
        provisionedBy: opts.userId,
        cnE2bSandboxId: externalId,
        cnE2bPreset: cfg.preset,
        cnE2bDomain: domain,
        cnE2bTrafficAccessToken: trafficAccessToken,
        cnE2bEnvInject: envInject.injected ? 'ok' : (cnE2bEnvInjectEnabled() ? 'failed' : 'off'),
        cnE2bEnvdAccessToken: envdAccessToken,
        cnE2bTemplateId: body?.templateID ?? templateID,
        version: SANDBOX_VERSION,
        workloadType,
      },
    };
  }

  async createFromExternalId(
    externalTemplateId: string,
    opts: CreateSandboxOpts,
  ): Promise<ProvisionResult> {
    if (!externalTemplateId || externalTemplateId.trim() === '') {
      throw new Error('[cn-e2b] createFromExternalId called without a template id');
    }
    return this.create({ ...opts, snapshot: externalTemplateId.trim() });
  }

  async getStatus(externalId: string): Promise<SandboxStatus> {
    const cfg = this.cfg;
    try {
      const { status, sandbox } = await this.fetchSandboxRecord(cfg, externalId, 10_000);
      if (status === 404) return 'removed';
      if (status < 200 || status >= 300 || !sandbox) return 'unknown';
      return normalizeE2bState(sandbox.state);
    } catch {
      return 'unknown';
    }
  }

  async start(externalId: string, opts: SandboxStartOptions = {}): Promise<void> {
    const cfg = this.cfg;
    this.assertApiConfigured(cfg);
    const backstopSec = Math.max(
      60,
      Math.min(MAX_PROVIDER_TIMEOUT_SEC, providerAutoStopBackstopMinutes() * 60),
    );
    const encodedId = encodeURIComponent(externalId);

    let res: { status: number; data: E2bSandboxRecord | null; text: string } | null = null;
    try {
      res = await this.requestJson<E2bSandboxRecord>(cfg, `/sandboxes/${encodedId}/resume`, {
        method: 'POST',
        body: { timeout: backstopSec },
        timeoutMs: 5_000,
      });
    } catch (err) {
      if (!isRequestTimeoutOrAbortError(err)) throw err;
    }
    if (res && (res.status === 404 || res.status === 405)) {
      const currentState = await this.getStatus(externalId);
      if (currentState === 'removed') {
        throw new CnE2bHttpError(404, `[cn-e2b] sandbox ${externalId} not found`);
      }
      try {
        res = await this.requestJson<E2bSandboxRecord>(cfg, `/v2/sandboxes/${encodedId}/connect`, {
          method: 'POST',
          body: { timeout: backstopSec },
          timeoutMs: 5_000,
        });
      } catch (err) {
        if (!isRequestTimeoutOrAbortError(err)) throw err;
        res = null;
      }
    }

    if (res) {
      if (res.status === 404) {
        throw new CnE2bHttpError(404, `[cn-e2b] sandbox ${externalId} not found`);
      }
      if (res.status === 409) {
        const current = await this.getStatus(externalId);
        if (current === 'running') return;
      } else if (res.status < 200 || res.status >= 300) {
        throw new CnE2bHttpError(
          res.status,
          `[cn-e2b] start failed (${res.status}): ${this.redact(res.text, cfg).slice(0, 300)}`,
          this.redact(res.text, cfg),
        );
      }

      if (res.data) {
        const prev = this.tokenCache.get(externalId);
        const nextTraffic =
          typeof res.data.trafficAccessToken === 'string' && res.data.trafficAccessToken
            ? res.data.trafficAccessToken
            : (prev?.trafficAccessToken ?? null);
        const nextEnvd =
          typeof res.data.envdAccessToken === 'string' && res.data.envdAccessToken
            ? res.data.envdAccessToken
            : (prev?.envdAccessToken ?? null);
        const nextDomain = (res.data.domain ?? '').trim() || prev?.domain || cfg.domain;
        this.cacheSandboxAuth(externalId, {
          domain: nextDomain,
          trafficAccessToken: nextTraffic,
          envdAccessToken: nextEnvd,
        });
        if (normalizeE2bState(res.data.state) === 'running') return;
      }
    }

    const startedAt = Date.now();
    const deadline = startedAt + this.startTimeoutMs;
    let lastReportedAt = Number.NEGATIVE_INFINITY;
    while (Date.now() < deadline) {
      const status = await this.getStatus(externalId);
      if (status === 'running') return;
      if (status === 'removed' || status === 'terminal') {
        throw new Error(`[cn-e2b] sandbox ${externalId} entered ${status} during start`);
      }
      if (
        opts.onProgress &&
        Date.now() - startedAt >= 10_000 &&
        Date.now() - lastReportedAt >= 30_000
      ) {
        lastReportedAt = Date.now();
        await opts.onProgress('wait').catch(() => undefined);
      }
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
    }
    throw new Error(
      `[cn-e2b] sandbox ${externalId} did not reach running within ${this.startTimeoutMs}ms`,
    );
  }

  async stop(externalId: string): Promise<void> {
    const cfg = this.cfg;
    this.assertApiConfigured(cfg);
    const encodedId = encodeURIComponent(externalId);
    let res: { status: number; data: unknown; text: string } | null = null;
    try {
      res = await this.requestJson<unknown>(cfg, `/sandboxes/${encodedId}/pause`, {
        method: 'POST',
        body: {},
        timeoutMs: Math.min(this.stopTimeoutMs, 60_000),
      });
    } catch (err) {
      if (!isRequestTimeoutOrAbortError(err)) throw err;
    }
    if (res) {
      if (res.status === 404) return;
      if (res.status === 409) {
        const status = await this.getStatus(externalId);
        if (status === 'stopped' || status === 'removed') return;
      } else if (res.status < 200 || res.status >= 300) {
        throw new CnE2bHttpError(
          res.status,
          `[cn-e2b] stop failed (${res.status}): ${this.redact(res.text, cfg).slice(0, 300)}`,
          this.redact(res.text, cfg),
        );
      }
    }

    const deadline = Date.now() + this.stopTimeoutMs;
    let lastStatus: SandboxStatus = 'unknown';
    while (Date.now() < deadline) {
      lastStatus = await this.getStatus(externalId);
      if (lastStatus === 'stopped' || lastStatus === 'removed') return;
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
    }
    throw new Error(
      `[cn-e2b] stop for ${externalId} did not reach paused within ${this.stopTimeoutMs}ms (last state: ${lastStatus})`,
    );
  }

  async remove(externalId: string): Promise<void> {
    const cfg = this.cfg;
    this.assertApiConfigured(cfg);
    const res = await this.requestJson<unknown>(
      cfg,
      `/sandboxes/${encodeURIComponent(externalId)}`,
      { method: 'DELETE', timeoutMs: 20_000 },
    );
    this.evictSandboxAuth(externalId);
    if (res.status === 404 || (res.status >= 200 && res.status < 300)) return;
    throw new CnE2bHttpError(
      res.status,
      `[cn-e2b] remove failed (${res.status}): ${this.redact(res.text, cfg).slice(0, 300)}`,
      this.redact(res.text, cfg),
    );
  }

  async renewLifecycle(externalId: string): Promise<void> {
    // Never wake a paused sandbox: verify running first, and also treat 404/409 as silent no-op.
    const status = await this.getStatus(externalId);
    if (status !== 'running') return;

    const cfg = this.cfg;
    const backstopSec = Math.max(
      60,
      Math.min(MAX_PROVIDER_TIMEOUT_SEC, providerAutoStopBackstopMinutes() * 60),
    );
    const res = await this.requestJson<unknown>(
      cfg,
      `/sandboxes/${encodeURIComponent(externalId)}/timeout`,
      {
        method: 'POST',
        body: { timeout: backstopSec },
        timeoutMs: 10_000,
      },
    );
    if (res.status === 404 || res.status === 409 || (res.status >= 200 && res.status < 300)) {
      return;
    }
    throw new CnE2bHttpError(
      res.status,
      `[cn-e2b] renewLifecycle failed (${res.status}): ${this.redact(res.text, cfg).slice(0, 300)}`,
      this.redact(res.text, cfg),
    );
  }

  async ensureRunning(externalId: string): Promise<void> {
    const status = await this.getStatus(externalId);
    if (status === 'running') return;
    if (status === 'stopped') {
      await this.start(externalId);
    }
  }

  private async runEnvdProcess(
    externalId: string,
    command: string[],
    opts: { timeoutMs: number; background: boolean },
  ): Promise<SandboxExecResult> {
    if (command.length === 0) {
      throw new Error('[cn-e2b] exec() called with empty command');
    }
    const cfg = this.cfg;
    const auth = await this.resolveSandboxAuth(externalId, {
      requireTrafficToken: cfg.privateTraffic,
      requireEnvdToken: true,
    });
    if (!auth.envdAccessToken) {
      throw new Error(`[cn-e2b] Missing envdAccessToken for sandbox ${externalId}`);
    }

    const argv = command[0] === 'sudo' ? command : ['sudo', '-n', '--', ...command];
    const [cmd, ...args] = argv;
    const envdUrl = `https://${ENVD_PORT}-${externalId}.${auth.domain}/process.Process/Start`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/connect+json',
      'Connect-Protocol-Version': '1',
      'Keepalive-Ping-Interval': '50',
      'X-Access-Token': auth.envdAccessToken,
      ...(cfg.privateTraffic && auth.trafficAccessToken
        ? { 'e2b-traffic-access-token': auth.trafficAccessToken }
        : {}),
    };

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException(`envd exec timed out after ${opts.timeoutMs}ms`, 'TimeoutError')),
      opts.timeoutMs + 5_000,
    );

    try {
      const res = await this.fetchFn(envdUrl, {
        method: 'POST',
        headers,
        body: encodeConnectJsonFrame({
          process: { cmd, args },
          stdin: false,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(
          `[cn-e2b] envd exec failed (${res.status}): ${this.redact(text, cfg, auth).slice(0, 300)}`,
        );
      }

      if (opts.background) {
        // Wait only until the process StartEvent frame arrives (or stream closes cleanly),
        // then cancel the stream so background daemons never block until deadline_exceeded.
        const reader = res.body?.getReader();
        if (reader) {
          let buf = new Uint8Array(0);
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              const merged = new Uint8Array(buf.length + value.length);
              merged.set(buf);
              merged.set(value, buf.length);
              buf = merged;
              try {
                const parsed = parseConnectProcessFrames(buf);
                if (parsed.error) {
                  throw new Error(`[cn-e2b] envd background start failed: ${parsed.error}`);
                }
                if (parsed.pid !== null || parsed.exited) {
                  await reader.cancel().catch(() => {});
                  return {
                    exitCode: parsed.exited ? (parsed.exitCode ?? 0) : 0,
                    stdout: parsed.stdout,
                    stderr: parsed.stderr,
                  };
                }
              } catch (err) {
                if (err instanceof Error && err.message.startsWith('[cn-e2b]')) throw err;
                // Partial frame; keep reading.
              }
            }
          }
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      if (contentType.includes('application/json') && !contentType.includes('connect+json')) {
        const json = (await res.json()) as { exitCode?: number; stdout?: string; stderr?: string };
        return {
          exitCode: typeof json.exitCode === 'number' ? json.exitCode : 0,
          stdout: json.stdout ?? '',
          stderr: json.stderr ?? '',
        };
      }

      const bytes = new Uint8Array(await res.arrayBuffer());
      const parsed = parseConnectProcessFrames(bytes);
      if (parsed.error && !parsed.exited) {
        throw new Error(`[cn-e2b] envd exec stream error: ${this.redact(parsed.error, cfg, auth)}`);
      }
      return {
        exitCode: parsed.exitCode ?? (parsed.exited ? 0 : -1),
        stdout: parsed.stdout,
        stderr: parsed.stderr || parsed.error || '',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async exec(
    externalId: string,
    command: string[],
    opts: SandboxExecOptions,
  ): Promise<SandboxExecResult> {
    return this.runEnvdProcess(externalId, command, {
      timeoutMs: opts.timeoutMs,
      background: false,
    });
  }

  /**
   * Launch a detached daemon inside the sandbox without waiting for exit.
   * ACS Gen-2 envd blocks foreground calls on `nohup ... &` until timeout.
   */
  async execBackground(
    externalId: string,
    command: string[],
    opts: { timeoutMs?: number } = {},
  ): Promise<void> {
    await this.runEnvdProcess(externalId, command, {
      timeoutMs: opts.timeoutMs ?? 15_000,
      background: true,
    });
  }

  async ensureAppRuntimeStarted(externalId: string): Promise<void> {
    const check = await this.exec(
      externalId,
      [
        '/bin/sh',
        '-c',
        `curl -fsS http://127.0.0.1:${APP_CONTROL_PORT}/health >/dev/null 2>&1 || curl -fsS http://127.0.0.1:${APP_CONTROL_PORT}/ >/dev/null 2>&1`,
      ],
      { timeoutMs: 10_000 },
    );
    if (check.exitCode === 0) return;
    await this.execBackground(externalId, ['/kortix/bin/kortix-appd', '--daemon'], {
      timeoutMs: 15_000,
    });
  }

  routeIngress(request: SandboxIngressRequest): SandboxIngressRoute {
    const cfg = this.cfg;
    const ptyWebsocket =
      request.transport === 'websocket' && isPtyWebSocketPath(request.path);
    const effectivePort =
      isOpencodePort(request.port) || ptyWebsocket ? AGENT_PORT : request.port;
    const websocket =
      request.transport === 'websocket'
        ? {
            keepaliveMs: this.capabilities.wsKeepaliveMs,
            ...(cfg.wsProactiveRotateMs > 0
              ? { proactiveRotateMs: cfg.wsProactiveRotateMs }
              : {}),
            ...(effectivePort === AGENT_PORT
              ? { userContextQueryParam: '__kortix_user_context' }
              : {}),
            ...(ptyWebsocket ? { queryDefaults: { cursor: '0' } } : {}),
          }
        : undefined;
    return { effectivePort, websocket };
  }

  async resolveIngress(
    externalId: string,
    request: SandboxIngressRequest,
  ): Promise<ResolvedSandboxIngress> {
    const cfg = this.cfg;
    const route = this.routeIngress(request);
    const auth = await this.resolveSandboxAuth(externalId, {
      requireTrafficToken: cfg.privateTraffic,
      requireEnvdToken: false,
    });
    const url = `https://${route.effectivePort}-${externalId}.${auth.domain}`;
    const headers: Record<string, string> = {};
    if (cfg.privateTraffic) {
      if (!auth.trafficAccessToken) {
        throw new Error(
          `[cn-e2b] Missing trafficAccessToken for private sandbox ${externalId}`,
        );
      }
      headers['e2b-traffic-access-token'] = auth.trafficAccessToken;
    }
    return {
      url,
      headers,
      effectivePort: route.effectivePort,
      websocket: route.websocket,
    };
  }

  async resolveEndpoint(externalId: string): Promise<ResolvedEndpoint> {
    const ingress = await this.resolveIngress(externalId, { port: AGENT_PORT, transport: 'http' });
    const headers: Record<string, string> = {
      ...ingress.headers,
      'Content-Type': 'application/json',
    };
    try {
      const serviceKey = await this.serviceKeyFn(externalId);
      if (serviceKey) {
        headers.Authorization = `Bearer ${serviceKey}`;
      }
    } catch (err) {
      logger.warn(`[cn-e2b] Failed to look up service key for ${externalId}`, { err });
    }
    return { url: ingress.url, headers };
  }

  isNotRunningError(_err: unknown): boolean {
    return false;
  }

  async isNotRunningResponse(
    res: Response,
    externalId: string,
  ): Promise<'running' | 'paused' | 'dead' | 'unknown'> {
    if (res.status === 404) {
      const text = await res.clone().text().catch(() => '');
      if (text.includes('SandboxNotFound')) return 'dead';
    }
    if (res.status !== 500 && res.status !== 502 && res.status !== 503 && res.status !== 404) {
      return 'running';
    }
    const state = await this.getStatus(externalId);
    if (state === 'running') return 'running';
    if (state === 'stopped') return 'paused';
    if (state === 'removed' || state === 'terminal') return 'dead';
    return 'unknown';
  }

  async classifyProxyResponse(
    res: Response,
    ctx: { externalId: string; port: number },
  ): Promise<ProxyResponseClassification | null> {
    const stateless = await classifyCnE2bProxyResponseStateless(res);
    if (stateless) {
      if (stateless.kind === 'auth-failed' && ctx.externalId) {
        this.evictSandboxAuth(ctx.externalId);
      }
      return stateless;
    }
    if (res.status === 404 || res.status === 500 || res.status === 502 || res.status === 503) {
      const isGatewayError =
        res.headers.has('x-fc-error-type') || res.status === 502 || res.status === 503;
      if (!isGatewayError || !ctx.externalId) return null;
      const verdict = await this.isNotRunningResponse(res, ctx.externalId);
      if (verdict === 'paused') {
        return { kind: 'not-running', safeToRetryWrite: true, reason: 'cn_e2b_sandbox_paused' };
      }
      if (verdict === 'dead') {
        return { kind: 'dead', safeToRetryWrite: false, reason: 'cn_e2b_sandbox_removed' };
      }
    }
    return null;
  }

  async listManagedRunningSandboxes(): Promise<
    Array<{ externalId: string; createdAt: Date | null }>
  > {
    const cfg = this.cfg;
    this.assertApiConfigured(cfg);
    const owner = await this.ownershipMarkerFn();
    const res = await this.requestJson<E2bSandboxRecord[]>(cfg, '/sandboxes', {
      method: 'GET',
      timeoutMs: 30_000,
      retryTransient: true,
    });
    if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) {
      throw new CnE2bHttpError(
        res.status,
        `[cn-e2b] list sandboxes failed (${res.status}): ${this.redact(res.text, cfg).slice(0, 300)}`,
        this.redact(res.text, cfg),
      );
    }

    const out: Array<{ externalId: string; createdAt: Date | null }> = [];
    for (const item of res.data) {
      if (!item.sandboxID) continue;
      if (normalizeE2bState(item.state ?? 'running') !== 'running') continue;
      const meta = item.metadata ?? {};
      if (meta['kortix.managed'] !== owner) continue;
      if (String(meta['kortix.env'] ?? '') !== config.INTERNAL_KORTIX_ENV) continue;
      if (!providerBoxBelongsToThisInstance(meta['kortix.instance'])) continue;
      const rawCreated = item.startedAt ?? item.createdAt ?? null;
      const createdAt = rawCreated ? new Date(rawCreated) : null;
      out.push({
        externalId: item.sandboxID,
        createdAt: createdAt && !Number.isNaN(createdAt.getTime()) ? createdAt : null,
      });
    }
    return out;
  }
}
