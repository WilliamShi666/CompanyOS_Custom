import { config } from '../../config';

export type CnSandboxPreset =
  | 'aliyun-acs'
  | 'tencent-ags'
  | 'ppio'
  | 'huawei-agentsphere'
  | 'baidu-ax'
  | 'ucloud'
  | 'cubesandbox'
  | 'custom';

export interface ResolvedCnE2bConfig {
  preset: CnSandboxPreset;
  apiKey: string;
  apiUrl: string;
  domain: string;
  region: string;
  privateTraffic: boolean;
  autoResume: boolean;
  wsProactiveRotateMs: number;
  wsMaxLifetimeMs: number;
  stripAttachmentDisposition: boolean;
  defaultTemplate: string;
  myKortixTemplate: string;
  defaultCpu: number;
  defaultMemoryGb: number;
  defaultDiskGb: number;
}

interface PresetDefaults {
  defaultRegion: string;
  deriveDomain: (region: string) => string;
  deriveApiUrl: (domain: string) => string;
  wsMaxLifetimeMs: number;
  defaultWsProactiveRotateMs: number;
  stripAttachmentDisposition: boolean;
}

const PRESET_TABLE: Record<CnSandboxPreset, PresetDefaults> = {
  'aliyun-acs': {
    defaultRegion: 'cn-hangzhou',
    deriveDomain: (region) => `${region}.sandbox.aliyuncs.com`,
    deriveApiUrl: (domain) => `https://api.${domain}`,
    wsMaxLifetimeMs: 58_000,
    defaultWsProactiveRotateMs: 48_000,
    stripAttachmentDisposition: true,
  },
  'tencent-ags': {
    defaultRegion: 'ap-guangzhou',
    deriveDomain: (region) => `${region}.tencentags.com`,
    deriveApiUrl: (domain) => `https://api.${domain}`,
    wsMaxLifetimeMs: 0,
    defaultWsProactiveRotateMs: 0,
    stripAttachmentDisposition: false,
  },
  ppio: {
    defaultRegion: 'cn-east',
    deriveDomain: () => 'sandbox.ppio.cn',
    deriveApiUrl: (domain) => `https://api.${domain}`,
    wsMaxLifetimeMs: 0,
    defaultWsProactiveRotateMs: 0,
    stripAttachmentDisposition: false,
  },
  'huawei-agentsphere': {
    defaultRegion: 'cn-north-4',
    deriveDomain: (region) => `agentsphere.${region}.myhuaweicloud.com`,
    deriveApiUrl: (domain) => `https://api.${domain}`,
    wsMaxLifetimeMs: 0,
    defaultWsProactiveRotateMs: 0,
    stripAttachmentDisposition: false,
  },
  'baidu-ax': {
    defaultRegion: 'bj',
    deriveDomain: () => 'ax.baidubce.com',
    deriveApiUrl: (domain) => `https://api.${domain}`,
    wsMaxLifetimeMs: 0,
    defaultWsProactiveRotateMs: 0,
    stripAttachmentDisposition: false,
  },
  ucloud: {
    defaultRegion: 'cn-sh',
    deriveDomain: () => 'sandbox.ucloud.cn',
    deriveApiUrl: (domain) => `https://api.${domain}`,
    wsMaxLifetimeMs: 0,
    defaultWsProactiveRotateMs: 0,
    stripAttachmentDisposition: false,
  },
  cubesandbox: {
    defaultRegion: 'cn-east',
    deriveDomain: () => 'cubesandbox.cn',
    deriveApiUrl: (domain) => `https://api.${domain}`,
    wsMaxLifetimeMs: 0,
    defaultWsProactiveRotateMs: 0,
    stripAttachmentDisposition: false,
  },
  custom: {
    defaultRegion: '',
    deriveDomain: () => '',
    deriveApiUrl: (domain) => (domain ? `https://api.${domain}` : ''),
    wsMaxLifetimeMs: 0,
    defaultWsProactiveRotateMs: 0,
    stripAttachmentDisposition: false,
  },
};

export interface CnE2bPresetEnvOverrides {
  preset?: CnSandboxPreset;
  apiKey?: string;
  apiUrl?: string;
  domain?: string;
  region?: string;
  privateTraffic?: boolean;
  autoResume?: boolean;
  wsProactiveRotateMs?: number;
  defaultTemplate?: string;
  myKortixTemplate?: string;
  defaultCpu?: number;
  defaultMemoryGb?: number;
  defaultDiskGb?: number;
}

const DEFAULT_DESKTOP_ALLOWED_HOSTS = ['.aec.local', '.daytonaproxy01.net'];

/**
 * Merge `.${domain}` into KORTIX_DESKTOP_ALLOWED_HOSTS so voxl (:6901) accepts
 * Host headers from the cn-e2b gateway while keeping Platinum/Daytona defaults.
 */
export function mergeDesktopAllowedHosts(existing: string | undefined, domain: string): string {
  const entries = (existing && existing.trim() ? existing.split(',') : [...DEFAULT_DESKTOP_ALLOWED_HOSTS])
    .map((item) => item.trim())
    .filter(Boolean);
  const normalizedDomain = domain.trim().replace(/^\.+/, '');
  if (normalizedDomain) {
    const hostSuffix = `.${normalizedDomain}`;
    if (!entries.includes(hostSuffix) && !entries.includes(normalizedDomain)) {
      entries.push(hostSuffix);
    }
  }
  return entries.join(',');
}

/**
 * Resolve runtime configuration for the active domestic E2B-compatible preset.
 * Reads `config` lazily so tests or runtime env overrides take effect per call.
 */
export function resolveCnE2bConfig(overrides?: CnE2bPresetEnvOverrides): ResolvedCnE2bConfig {
  const preset: CnSandboxPreset = overrides?.preset ?? config.CN_SANDBOX_PRESET ?? 'aliyun-acs';
  const defaults = PRESET_TABLE[preset] ?? PRESET_TABLE['aliyun-acs'];

  const configuredRegion = overrides?.region ?? config.CN_SANDBOX_ALIYUN_REGION;
  const region = (configuredRegion || defaults.defaultRegion).trim();

  const rawDomain = (overrides?.domain ?? config.CN_SANDBOX_DOMAIN ?? '').trim();
  const domain = rawDomain || (region ? defaults.deriveDomain(region) : defaults.deriveDomain(defaults.defaultRegion));

  const rawApiUrl = (overrides?.apiUrl ?? config.CN_SANDBOX_API_URL ?? '').trim();
  const apiUrl = (rawApiUrl || defaults.deriveApiUrl(domain)).replace(/\/+$/, '');

  const rawRotateMs =
    overrides?.wsProactiveRotateMs ??
    (config.CN_SANDBOX_WS_ROTATE_MS !== 48_000
      ? config.CN_SANDBOX_WS_ROTATE_MS
      : defaults.defaultWsProactiveRotateMs);
  const wsProactiveRotateMs = Math.max(0, rawRotateMs);

  return {
    preset,
    apiKey: (overrides?.apiKey ?? config.CN_SANDBOX_API_KEY ?? '').trim(),
    apiUrl,
    domain,
    region,
    privateTraffic: overrides?.privateTraffic ?? config.CN_SANDBOX_PRIVATE_TRAFFIC ?? true,
    autoResume: overrides?.autoResume ?? config.CN_SANDBOX_AUTO_RESUME ?? true,
    wsProactiveRotateMs,
    wsMaxLifetimeMs: defaults.wsMaxLifetimeMs,
    stripAttachmentDisposition: defaults.stripAttachmentDisposition,
    defaultTemplate: (overrides?.defaultTemplate ?? config.CN_SANDBOX_TEMPLATE ?? '').trim(),
    myKortixTemplate: (overrides?.myKortixTemplate ?? config.CN_SANDBOX_MYKORTIX_TEMPLATE ?? '').trim(),
    defaultCpu: Math.max(1, overrides?.defaultCpu ?? config.CN_SANDBOX_DEFAULT_CPU ?? 4),
    defaultMemoryGb: Math.max(1, overrides?.defaultMemoryGb ?? config.CN_SANDBOX_DEFAULT_MEMORY_GB ?? 8),
    defaultDiskGb: Math.max(1, overrides?.defaultDiskGb ?? config.CN_SANDBOX_DEFAULT_DISK_GB ?? 20),
  };
}
