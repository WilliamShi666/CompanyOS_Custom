import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

export const APP_RUNTIME_BUILD_COMMAND = 'bash apps/kortix-app-runtime/build.sh';
export const APP_RUNTIME_REQUIRED_GO_VERSION = '1.26';

export type AppRuntimeArtifactName = 'kortix-appd-linux-amd64' | 'caddy-linux-amd64';
export type AppRuntimeArtifactEnvVar = 'KORTIX_APPD_BIN_PATH' | 'KORTIX_APP_CADDY_BIN_PATH';

export interface AppRuntimeArtifactIssue {
  name: AppRuntimeArtifactName;
  envVar: AppRuntimeArtifactEnvVar;
  path: string;
  reason?: string;
}

export interface AppRuntimePreflightOptions {
  appdPath?: string;
  caddyPath?: string;
  env?: Record<string, string | undefined>;
  kortixUrl?: string;
  supabaseUrl?: string;
  supabasePublicUrl?: string;
}

export interface AppRuntimePreflightResult {
  ok: boolean;
  missingArtifacts: AppRuntimeArtifactIssue[];
  invalidArtifacts: AppRuntimeArtifactIssue[];
  envHints: string[];
  message: string | null;
}

export class AppRuntimeArtifactMissingError extends Error {
  readonly code = 'runtime_artifact_missing' as const;

  constructor(message: string) {
    super(message);
    this.name = 'AppRuntimeArtifactMissingError';
  }
}

export function appdBinaryPath(): string {
  return process.env.KORTIX_APPD_BIN_PATH
    || resolve(REPO_ROOT, 'apps/kortix-app-runtime/dist/kortix-appd-linux-amd64');
}

export function appCaddyBinaryPath(): string {
  return process.env.KORTIX_APP_CADDY_BIN_PATH
    || resolve(REPO_ROOT, 'apps/kortix-app-runtime/dist/caddy-linux-amd64');
}

function isPrivateOrLoopbackOrigin(raw: string | undefined): boolean {
  if (!raw?.trim()) return false;
  try {
    const hostname = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return (
      hostname === 'localhost'
      || hostname === '127.0.0.1'
      || hostname === '::1'
      || hostname === '0.0.0.0'
      || hostname === 'host.docker.internal'
      || !hostname.includes('.')
    );
  } catch {
    return false;
  }
}

function isTunnelOrigin(raw: string | undefined): boolean {
  if (!raw?.trim()) return false;
  try {
    const hostname = new URL(raw).hostname.toLowerCase();
    return hostname.endsWith('.trycloudflare.com');
  } catch {
    return false;
  }
}

export function collectAppSelfHostEnvHints(
  options: Pick<AppRuntimePreflightOptions, 'env' | 'kortixUrl' | 'supabaseUrl' | 'supabasePublicUrl'> = {},
): string[] {
  const env = options.env ?? process.env;
  const kortixUrl = options.kortixUrl ?? env.KORTIX_URL;
  const supabaseUrl = options.supabaseUrl ?? env.SUPABASE_URL;
  const supabasePublicUrl = options.supabasePublicUrl ?? env.SUPABASE_PUBLIC_URL;
  const hints: string[] = [];

  const isLocalContext =
    env.ENV_MODE === 'local'
    || env.KORTIX_LOCAL_DEV === '1'
    || isTunnelOrigin(kortixUrl)
    || isPrivateOrLoopbackOrigin(supabaseUrl);

  if (
    isLocalContext
    && env.KORTIX_APPS_LOCAL !== 'true'
    && !env.KORTIX_APPS_BASE_DOMAIN?.trim()
    && !(kortixUrl ?? '').includes('localhost')
  ) {
    hints.push(
      'Set KORTIX_APPS_LOCAL=true for local self-hosted Apps (or KORTIX_APPS_BASE_DOMAIN to a wildcard domain you control).',
    );
  }

  if (
    isPrivateOrLoopbackOrigin(supabaseUrl)
    && (!supabasePublicUrl?.trim() || isPrivateOrLoopbackOrigin(supabasePublicUrl))
  ) {
    hints.push(
      'Set SUPABASE_PUBLIC_URL to a publicly reachable Supabase origin so remote sandboxes can upload App archives.',
    );
  }

  return hints;
}

export function formatAppRuntimeArtifactMissingMessage(
  details: {
    missingArtifacts: AppRuntimeArtifactIssue[];
    invalidArtifacts: AppRuntimeArtifactIssue[];
    envHints?: string[];
  },
  options: Pick<AppRuntimePreflightOptions, 'env' | 'kortixUrl' | 'supabaseUrl' | 'supabasePublicUrl'> = {},
): string {
  const parts: string[] = [];
  if (details.missingArtifacts.length > 0) {
    const missing = details.missingArtifacts
      .map((item) => `${item.name} (${item.path})`)
      .join(', ');
    parts.push(`Required artifact missing (App runtime): ${missing}.`);
  }
  if (details.invalidArtifacts.length > 0) {
    const invalid = details.invalidArtifacts
      .map((item) => `${item.envVar} (${item.path}): ${item.reason ?? 'invalid'}`)
      .join('; ');
    parts.push(`Invalid App runtime artifact: ${invalid}.`);
  }
  if (parts.length === 0) {
    parts.push(
      'Required artifact missing (App runtime): kortix-appd-linux-amd64 and/or caddy-linux-amd64.',
    );
  }

  parts.push(
    `Build both Go ${APP_RUNTIME_REQUIRED_GO_VERSION}+ binaries with \`${APP_RUNTIME_BUILD_COMMAND}\` ` +
    '(writes apps/kortix-app-runtime/dist/kortix-appd-linux-amd64 and apps/kortix-app-runtime/dist/caddy-linux-amd64), ' +
    'or set KORTIX_APPD_BIN_PATH and KORTIX_APP_CADDY_BIN_PATH.',
  );

  const envHints = details.envHints ?? collectAppSelfHostEnvHints(options);
  if (envHints.length > 0) {
    parts.push(...envHints);
  } else {
    const env = options.env ?? process.env;
    const missingLocalVars: string[] = [];
    if (!(options.supabasePublicUrl ?? env.SUPABASE_PUBLIC_URL)?.trim()) {
      missingLocalVars.push('SUPABASE_PUBLIC_URL');
    }
    if (env.KORTIX_APPS_LOCAL !== 'true' && !env.KORTIX_APPS_BASE_DOMAIN?.trim()) {
      missingLocalVars.push('KORTIX_APPS_LOCAL=true');
    }
    if (missingLocalVars.length > 0) {
      parts.push(`For local self-hosted Apps, also configure ${missingLocalVars.join(' and ')}.`);
    }
  }

  return parts.join(' ');
}

export function inspectAppRuntimePreflight(
  options: AppRuntimePreflightOptions = {},
): AppRuntimePreflightResult {
  const candidates: Array<{
    name: AppRuntimeArtifactName;
    envVar: AppRuntimeArtifactEnvVar;
    path: string;
  }> = [
    {
      name: 'kortix-appd-linux-amd64',
      envVar: 'KORTIX_APPD_BIN_PATH',
      path: options.appdPath ?? appdBinaryPath(),
    },
    {
      name: 'caddy-linux-amd64',
      envVar: 'KORTIX_APP_CADDY_BIN_PATH',
      path: options.caddyPath ?? appCaddyBinaryPath(),
    },
  ];

  const missingArtifacts: AppRuntimeArtifactIssue[] = [];
  const invalidArtifacts: AppRuntimeArtifactIssue[] = [];

  for (const item of candidates) {
    if (!isAbsolute(item.path)) {
      invalidArtifacts.push({
        ...item,
        reason: `must be an absolute path (got "${item.path}")`,
      });
      continue;
    }
    try {
      const s = statSync(item.path);
      if (!s.isFile()) {
        invalidArtifacts.push({ ...item, reason: 'is not a regular file' });
      } else if (s.size === 0) {
        invalidArtifacts.push({ ...item, reason: 'file is empty (0 bytes)' });
      }
    } catch {
      missingArtifacts.push(item);
    }
  }

  const envHints = collectAppSelfHostEnvHints(options);
  const ok = missingArtifacts.length === 0 && invalidArtifacts.length === 0;
  const message = ok
    ? null
    : formatAppRuntimeArtifactMissingMessage({ missingArtifacts, invalidArtifacts, envHints }, options);

  return { ok, missingArtifacts, invalidArtifacts, envHints, message };
}

export function assertAppRuntimeArtifactsReady(
  options: AppRuntimePreflightOptions = {},
): { appdPath: string; caddyPath: string } {
  const appdPath = options.appdPath ?? appdBinaryPath();
  const caddyPath = options.caddyPath ?? appCaddyBinaryPath();
  const result = inspectAppRuntimePreflight({ ...options, appdPath, caddyPath });
  if (!result.ok) {
    throw new AppRuntimeArtifactMissingError(result.message!);
  }
  return { appdPath, caddyPath };
}

type AppRuntimeArtifactDigestOptions = {
  repoRoot?: string;
  appdPath?: string;
  caddyPath?: string;
};

/** Identify the exact supervisor artifacts layered into new App images. */
export function appRuntimeArtifactDigest(
  options: AppRuntimeArtifactDigestOptions = {},
): string {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const binaryPaths = [
    options.appdPath ?? appdBinaryPath(),
    options.caddyPath ?? appCaddyBinaryPath(),
  ];
  const paths = binaryPaths.every(existsSync)
    ? binaryPaths
    : [
        resolve(repoRoot, 'apps/kortix-app-runtime/main.go'),
        resolve(repoRoot, 'apps/kortix-app-runtime/go.mod'),
        resolve(repoRoot, 'apps/kortix-app-runtime/caddy/main.go'),
        resolve(repoRoot, 'apps/kortix-app-runtime/caddy/go.mod'),
        resolve(repoRoot, 'apps/kortix-app-runtime/caddy/go.sum'),
      ];
  const hash = createHash('sha256');
  for (const path of paths) {
    hash.update(path.slice(repoRoot.length));
    hash.update('\0');
    hash.update(readFileSync(path));
    hash.update('\0');
  }
  return hash.digest('hex');
}
