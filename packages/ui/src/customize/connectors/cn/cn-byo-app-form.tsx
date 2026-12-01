'use client';

import type { CnSetupMetadata, TokenExchangeConfig } from '@kortix/sdk';
import { useId } from 'react';

import { cn } from '../../../lib/utils';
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
    </div>
  );
}
