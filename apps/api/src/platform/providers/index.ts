import { config, KNOWN_PROVIDERS } from '../../config';
import { isPlatinumNotRunningVerdict } from '../../shared/platinum-not-running';
import type {
  ProviderName,
  ProxyResponseClassification,
  SandboxProvider,
  SandboxProviderCapabilities,
} from './contract';
import { classifyCnE2bProxyResponseStateless, CnE2bProvider } from './cn-e2b';
import { classifyDaytonaProxyResponse, DaytonaProvider } from './daytona';
import { classifyPlatinumProxyResponse, PlatinumProvider } from './platinum';

export * from './contract';

const providers = new Map<ProviderName, SandboxProvider>();

/**
 * Narrows a stored provider string (the DB enum still holds `e2b`) to a live
 * provider name. A legacy `e2b` row returns false: E2B support is discontinued.
 */
export function isProviderName(name: string): name is ProviderName {
  return (KNOWN_PROVIDERS as readonly string[]).includes(name);
}

export function getProvider(name: ProviderName): SandboxProvider {
  const existing = providers.get(name);
  if (existing) return existing;

  let provider: SandboxProvider;

  switch (name) {
    case 'platinum':
      if (!config.PLATINUM_API_KEY) {
        throw new Error('Platinum provider requires PLATINUM_API_KEY to be set.');
      }
      provider = new PlatinumProvider();
      break;
    case 'daytona':
      // Legacy fallback provider: removal scheduled, kept for existing sessions.
      if (!config.DAYTONA_API_KEY) {
        throw new Error('Daytona (legacy fallback) provider requires DAYTONA_API_KEY to be set.');
      }
      provider = new DaytonaProvider();
      break;
    case 'cn-e2b':
      if (!config.CN_SANDBOX_API_KEY) {
        throw new Error('cn-e2b provider requires CN_SANDBOX_API_KEY to be set.');
      }
      provider = new CnE2bProvider();
      break;
    default: {
      const exhaustive: never = name;
      throw new Error(`Unknown sandbox provider: ${exhaustive}`);
    }
  }

  providers.set(name, provider);
  return provider;
}

/**
 * Best-effort provider resolution for teardown paths. Returns null instead of
 * throwing when the provider cannot be constructed — its API key is unset
 * (the provider is disabled on this deployment) or the name is not a known
 * provider (a legacy runtime deployed on a provider this box has since retired,
 * such as a stored `e2b` row: E2B support is discontinued).
 *
 * Teardown code (App delete, stop, idle-reap, deploy supersede) must never fail
 * because a long-gone sandbox lived on a provider we can no longer reach: the
 * remote box is unreachable regardless, so the caller skips the remote call and
 * still completes the local state change (soft-delete, mark stopped, pause the
 * compute session). A live request path that genuinely needs the provider keeps
 * calling getProvider() and still gets the hard error.
 */
export function tryGetProvider(name: string): SandboxProvider | null {
  try {
    return getProvider(name as ProviderName);
  } catch {
    return null;
  }
}

export function providerCapabilities(name: string): SandboxProviderCapabilities | undefined {
  return tryGetProvider(name)?.capabilities;
}

/**
 * Provider-agnostic error classification with a stateless fallback when the
 * provider client is unconfigured (e.g. unit tests with mocked config).
 */
export function isProviderNotRunningError(name: string, err: unknown): boolean {
  const provider = tryGetProvider(name);
  if (provider?.isNotRunningError) return provider.isNotRunningError(err);
  if (name === 'daytona') return isPlatinumNotRunningVerdict(err);
  if (name === 'platinum') return isPlatinumNotRunningVerdict(err);
  return false;
}

/**
 * Provider-agnostic proxy response classification with a stateless fallback for
 * unconfigured unit-test environments (e.g. mocked `config` without API keys).
 */
export async function classifyProviderProxyResponse(
  name: string,
  res: Response,
  ctx: { externalId: string; port: number },
): Promise<ProxyResponseClassification | null> {
  const provider = tryGetProvider(name);
  if (provider?.classifyProxyResponse) {
    return provider.classifyProxyResponse(res, ctx);
  }
  if (name === 'platinum') return classifyPlatinumProxyResponse(res);
  if (name === 'daytona') return classifyDaytonaProxyResponse(res);
  if (name === 'cn-e2b') return classifyCnE2bProxyResponseStateless(res);
  return null;
}
