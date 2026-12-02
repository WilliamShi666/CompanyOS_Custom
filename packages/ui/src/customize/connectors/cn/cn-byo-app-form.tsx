'use client';

import type { CnSetupMetadata, TokenExchangeConfig } from '@kortix/sdk';
import { parseMcpServersJson } from '@kortix/shared/connector-sections';
import { useId } from 'react';

import { cn } from '../../../lib/utils';
import { Alert, AlertDescription, AlertTitle } from '../../../primitives/alert';
import { Button } from '../../../primitives/button';
import { ButtonGroup } from '../../../primitives/button-group';
import { Field, FieldDescription, FieldLabel } from '../../../primitives/field';
import { Input } from '../../../primitives/input';

export type CnByoPreset = 'feishu' | 'dingtalk' | 'wecom';
export type CnFeishuRegion = 'cn' | 'intl';

export interface CnByoAppDraft {
  preset: CnByoPreset;
  region: CnFeishuRegion;
  appId: string;
  appSecret: string;
}

export type CnTokenExchangeConfig = TokenExchangeConfig;

const PRESET_LABELS: Record<
  CnByoPreset,
  { idLabel: string; idPlaceholder: string; secretLabel: string; hint: string }
> = {
  feishu: {
    idLabel: 'App ID',
    idPlaceholder: 'cli_a1b2c3d4e5f6',
    secretLabel: 'App Secret',
    hint: 'Self-built app credentials from Feishu/Lark Open Platform. Access tokens refresh automatically.',
  },
  dingtalk: {
    idLabel: 'App Key',
    idPlaceholder: 'dingxxxxxxxx',
    secretLabel: 'App Secret',
    hint: 'Self-built app credentials from DingTalk Open Platform. Access tokens refresh automatically.',
  },
  wecom: {
    idLabel: 'Corp ID',
    idPlaceholder: 'wwxxxxxxxx',
    secretLabel: 'Secret',
    hint: 'Enterprise app credentials from WeCom Admin. Access tokens refresh automatically.',
  },
};

export function emptyCnByoAppDraft(
  preset: CnByoPreset,
  region: CnFeishuRegion = 'cn',
): CnByoAppDraft {
  return { preset, region, appId: '', appSecret: '' };
}

export function cnByoAppDraftValid(draft: CnByoAppDraft): boolean {
  return Boolean(draft.appId.trim() && draft.appSecret.trim());
}

/** Map friendly BYO self-built app fields to declarative `token_exchange` config. */
export function buildCnTokenExchangeConfig(draft: CnByoAppDraft): CnTokenExchangeConfig | null {
  const id = draft.appId.trim();
  const secret = draft.appSecret.trim();
  if (!id || !secret) return null;

  if (draft.preset === 'feishu') {
    return {
      token_url:
        draft.region === 'intl'
          ? 'https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal'
          : 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
      method: 'POST',
      request_format: 'json',
      params: { app_id: id, app_secret: secret },
      response_mapping: {
        access_token_path: 'tenant_access_token',
        expires_in_path: 'expire',
        ok_field: 'code',
        ok_value: 0,
        error_message_path: 'msg',
      },
    };
  }

  if (draft.preset === 'dingtalk') {
    return {
      token_url: 'https://api.dingtalk.com/v1.0/oauth2/accessToken',
      method: 'POST',
      request_format: 'json',
      params: { appKey: id, appSecret: secret },
      response_mapping: {
        access_token_path: 'accessToken',
        expires_in_path: 'expireIn',
        error_message_path: 'message',
      },
    };
  }

  return {
    token_url: 'https://qyapi.weixin.qq.com/cgi-bin/gettoken',
    method: 'GET',
    request_format: 'query',
    params: { corpid: id, corpsecret: secret },
    response_mapping: {
      access_token_path: 'access_token',
      expires_in_path: 'expires_in',
      ok_field: 'errcode',
      ok_value: 0,
      error_message_path: 'errmsg',
    },
  };
}

export function buildTokenExchangeFromCnSetup(
  cnSetup: CnSetupMetadata,
  fieldValues: Record<string, string>,
  regionId?: string,
): TokenExchangeConfig | null {
  if (cnSetup.mode !== 'token_exchange' || !cnSetup.tokenExchange) return null;
  const fields = cnSetup.fields ?? [];
  const params: Record<string, string> = {};
  for (const field of fields) {
    const val = (fieldValues[field.key] ?? '').trim();
    if (field.required !== false && !val) return null;
    if (val) params[field.key] = val;
  }
  const region = cnSetup.regions?.find((r) => r.id === regionId) ?? cnSetup.regions?.[0];
  return {
    token_url: region?.tokenUrl ?? cnSetup.tokenExchange.token_url,
    method: cnSetup.tokenExchange.method,
    request_format: cnSetup.tokenExchange.request_format,
    params,
    ...(cnSetup.tokenExchange.headers ? { headers: cnSetup.tokenExchange.headers } : {}),
    response_mapping: cnSetup.tokenExchange.response_mapping,
  };
}

export function detectCnByoPreset(hints: {
  preset?: string | null;
  slug?: string | null;
  name?: string | null;
  url?: string | null;
}): CnByoPreset | null {
  const explicit = hints.preset?.trim().toLowerCase();
  if (explicit === 'feishu' || explicit === 'dingtalk' || explicit === 'wecom') {
    return explicit;
  }
  const haystack = `${hints.slug ?? ''} ${hints.name ?? ''} ${hints.url ?? ''}`.toLowerCase();
  if (haystack.includes('feishu') || haystack.includes('lark') || haystack.includes('飞书')) {
    return 'feishu';
  }
  if (haystack.includes('dingtalk') || haystack.includes('钉钉')) {
    return 'dingtalk';
  }
  if (haystack.includes('wecom') || haystack.includes('weixin') || haystack.includes('企业微信')) {
    return 'wecom';
  }
  return null;
}

/** Human-readable BYO self-built app credential form for Feishu/Lark, DingTalk, and WeCom. */
export function CnByoAppForm({
  value,
  onChange,
  disabled = false,
  idPrefix = 'cn-byo',
}: {
  value: CnByoAppDraft;
  onChange: (next: CnByoAppDraft) => void;
  disabled?: boolean;
  idPrefix?: string;
}) {
  const fallbackId = useId();
  const baseId = `${idPrefix}-${fallbackId}`;
  const labels = PRESET_LABELS[value.preset];

  return (
    <div className="space-y-4">
      {value.preset === 'feishu' ? (
        <Field>
          <FieldLabel>Region</FieldLabel>
          <ButtonGroup className="w-full">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-region="cn"
              aria-pressed={value.region === 'cn'}
              disabled={disabled}
              onClick={() => onChange({ ...value, region: 'cn' })}
              className={cn(
                'flex-1',
                value.region === 'cn' ? 'bg-secondary text-foreground' : 'text-muted-foreground',
              )}
            >
              China (open.feishu.cn)
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-region="intl"
              aria-pressed={value.region === 'intl'}
              disabled={disabled}
              onClick={() => onChange({ ...value, region: 'intl' })}
              className={cn(
                'flex-1',
                value.region === 'intl' ? 'bg-secondary text-foreground' : 'text-muted-foreground',
              )}
            >
              Global (open.larksuite.com)
            </Button>
          </ButtonGroup>
        </Field>
      ) : null}
      <Field>
        <FieldLabel htmlFor={`${baseId}-app-id`}>{labels.idLabel}</FieldLabel>
        <Input
          id={`${baseId}-app-id`}
          value={value.appId}
          onChange={(event) => onChange({ ...value, appId: event.target.value })}
          placeholder={labels.idPlaceholder}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${baseId}-app-secret`}>{labels.secretLabel}</FieldLabel>
        <Input
          id={`${baseId}-app-secret`}
          type="password"
          value={value.appSecret}
          onChange={(event) => onChange({ ...value, appSecret: event.target.value })}
          placeholder="••••••••"
          autoComplete="off"
          disabled={disabled}
        />
        <FieldDescription>{labels.hint}</FieldDescription>
      </Field>
      {value.preset === 'wecom' ? (
        <Alert variant="default" data-slot="wecom-egress-guidance">
          <AlertTitle>Trusted IP allowlist required</AlertTitle>
          <AlertDescription>
            Add your Kortix API public egress IP in WeCom Admin. For dynamic IPs, configure{' '}
            <code className="font-mono text-xs">KORTIX_WECOM_EGRESS_PROXY_URL</code> on the server.
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}

export const YUQUE_NAMESPACE_HEADER = 'X-Kortix-Yuque-Namespace';

export interface YuqueNamespaceValidation {
  valid: boolean;
  host: string | null;
  error: string | null;
}

const YUQUE_SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.yuque\.com$/;

/** Validate an optional Yuque enterprise domain (`*.yuque.com` only, no IP/port/arbitrary host). */
export function validateYuqueNamespace(raw: string): YuqueNamespaceValidation {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, host: null, error: null };
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  if (hasScheme && !trimmed.toLowerCase().startsWith('https://')) {
    return { valid: false, host: null, error: 'Use an https://*.yuque.com domain.' };
  }
  let hostname = '';
  try {
    const parsed = new URL(hasScheme ? trimmed : `https://${trimmed}`);
    if (parsed.username || parsed.password || parsed.port) {
      return {
        valid: false,
        host: null,
        error: 'Enter a *.yuque.com domain without credentials or ports.',
      };
    }
    if (parsed.pathname && parsed.pathname !== '/' && !parsed.pathname.startsWith('/api/v2')) {
      return {
        valid: false,
        host: null,
        error: 'Enter only a *.yuque.com domain (for example, team.yuque.com).',
      };
    }
    hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return { valid: false, host: null, error: 'Enter a valid *.yuque.com domain.' };
  }
  if (!YUQUE_SUBDOMAIN_RE.test(hostname)) {
    return {
      valid: false,
      host: null,
      error: 'Enterprise namespace must be a *.yuque.com subdomain (for example, team.yuque.com).',
    };
  }
  return { valid: true, host: hostname, error: null };
}

/** Build static `X-Kortix-Yuque-Namespace` header when a valid `*.yuque.com` domain is provided. */
export function buildYuqueNamespaceHeaders(raw: string): Record<string, string> | undefined {
  const result = validateYuqueNamespace(raw);
  if (!result.valid || !result.host) return undefined;
  return { [YUQUE_NAMESPACE_HEADER]: result.host };
}

export function isYuqueConnector(hints: {
  slug?: string | null;
  name?: string | null;
  url?: string | null;
}): boolean {
  const haystack = `${hints.slug ?? ''} ${hints.name ?? ''} ${hints.url ?? ''}`.toLowerCase();
  return haystack.includes('yuque') || haystack.includes('语雀');
}

/** Optional enterprise `*.yuque.com` namespace field for Yuque connectors. */
export function YuqueNamespaceField({
  value,
  onChange,
  disabled = false,
  idPrefix = 'yuque-namespace',
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  idPrefix?: string;
}) {
  const fallbackId = useId();
  const inputId = `${idPrefix}-${fallbackId}`;
  const validation = validateYuqueNamespace(value);

  return (
    <Field data-invalid={!validation.valid || undefined}>
      <FieldLabel htmlFor={inputId}>Enterprise namespace (optional)</FieldLabel>
      <Input
        id={inputId}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="team.yuque.com"
        autoComplete="off"
        spellCheck={false}
        aria-invalid={!validation.valid || undefined}
        disabled={disabled}
      />
      {validation.error ? (
        <p role="alert" data-slot="yuque-namespace-error" className="text-destructive text-xs">
          {validation.error}
        </p>
      ) : (
        <FieldDescription>
          Leave empty for www.yuque.com, or enter your enterprise *.yuque.com domain (sent as{' '}
          <code className="font-mono text-xs">{YUQUE_NAMESPACE_HEADER}</code>).
        </FieldDescription>
      )}
    </Field>
  );
}

const BLOCKED_INSTANCE_EXACT_HOSTS = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
]);

const BLOCKED_INSTANCE_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
];

function isBlockedInstanceIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p))) return false;
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return true;
  const [a, b] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedInstanceIpv6(rawHost: string): boolean {
  if (!rawHost.startsWith('[') || !rawHost.endsWith(']')) return false;
  const ip = rawHost.slice(1, -1).toLowerCase();
  if (ip === '::' || ip === '::1') return true;
  if (/^(0+:)+0*[01]$/.test(ip)) return true;
  if (/^(fc|fd|fe[89ab]|ff)[0-9a-f]{0,2}:/.test(ip)) return true;
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice('::ffff:'.length);
    if (tail.includes('.')) return isBlockedInstanceIpv4(tail);
    const hexParts = tail.split(':');
    if (hexParts.length === 2 && hexParts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
      const hi = parseInt(hexParts[0]!, 16);
      const lo = parseInt(hexParts[1]!, 16);
      return isBlockedInstanceIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
    }
    return true;
  }
  return false;
}

export type CnInstanceUrlValidation =
  | {
      ok: true;
      url: string;
      transport?: 'http' | 'sse';
      fromJson: boolean;
    }
  | {
      ok: false;
      error: string;
      fromJson: boolean;
    };

/** Validate a direct HTTPS instance MCP URL with loopback/private SSRF guards and optional `allowedHosts`. */
export function validateCnInstanceUrlClient(
  rawUrl: string,
  allowedHosts?: readonly string[],
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'Instance MCP URL is required.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Enter a valid https:// MCP URL or paste a mcpServers JSON snippet.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Instance MCP URL must use https://.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Instance MCP URL must not contain embedded credentials.' };
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (
    !hostname ||
    BLOCKED_INSTANCE_EXACT_HOSTS.has(hostname) ||
    BLOCKED_INSTANCE_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
    isBlockedInstanceIpv4(hostname) ||
    isBlockedInstanceIpv6(hostname)
  ) {
    return {
      ok: false,
      error: `Host "${hostname || 'unknown'}" is not allowed (private or local addresses are blocked).`,
    };
  }
  const normalizedAllowed = (allowedHosts ?? [])
    .map((h) => h.trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
    .filter(Boolean);
  if (
    normalizedAllowed.length > 0 &&
    !normalizedAllowed.some((host) => hostname === host || hostname.endsWith(`.${host}`))
  ) {
    return {
      ok: false,
      error: `URL host "${hostname}" must match ${normalizedAllowed.join(' or ')}.`,
    };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Parse and validate either a raw `https://...` instance MCP URL or a pasted
 * `mcpServers` JSON snippet (auto-extracting `url` and `transport`).
 */
export function parseCnInstanceUrlInput(
  raw: string,
  allowedHosts?: readonly string[],
): CnInstanceUrlValidation {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Instance MCP URL is required.', fromJson: false };
  }
  if (trimmed.startsWith('{')) {
    const parsed = parseMcpServersJson(trimmed);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error, fromJson: true };
    }
    const server = parsed.servers[0];
    if (!server) {
      return { ok: false, error: 'No MCP server URL found in JSON.', fromJson: true };
    }
    const checked = validateCnInstanceUrlClient(server.url, allowedHosts);
    if (!checked.ok) {
      return { ok: false, error: checked.error, fromJson: true };
    }
    return {
      ok: true,
      url: checked.url,
      transport: server.transport,
      fromJson: true,
    };
  }
  const checked = validateCnInstanceUrlClient(trimmed, allowedHosts);
  if (!checked.ok) {
    return { ok: false, error: checked.error, fromJson: false };
  }
  const inferredTransport: 'http' | 'sse' | undefined = /\/sse(\/|$)/i.test(new URL(checked.url).pathname)
    ? 'sse'
    : undefined;
  return {
    ok: true,
    url: checked.url,
    ...(inferredTransport ? { transport: inferredTransport } : {}),
    fromJson: false,
  };
}
