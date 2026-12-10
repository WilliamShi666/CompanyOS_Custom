import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { IntlTestProvider } from '../../../test-utils/intl';

const extraEn = JSON.parse(
  readFileSync(
    join(import.meta.dir, '../../../../../../apps/web/translations/en.json'),
    'utf8',
  ),
) as Record<string, unknown>;

import {
  CnByoAppForm,
  YUQUE_NAMESPACE_HEADER,
  YuqueNamespaceField,
  buildCnTokenExchangeConfig,
  buildTokenExchangeFromCnSetup,
  buildYuqueNamespaceHeaders,
  cnByoAppDraftValid,
  detectCnByoPreset,
  emptyCnByoAppDraft,
  isYuqueConnector,
  parseCnInstanceUrlInput,
  validateCnInstanceUrlClient,
  validateYuqueNamespace,
  type CnByoAppDraft,
} from './cn-byo-app-form';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

describe('buildCnTokenExchangeConfig', () => {
  test('builds Feishu CN and Intl token_exchange payloads without raw JSON input', () => {
    const cn = buildCnTokenExchangeConfig({
      preset: 'feishu',
      region: 'cn',
      appId: 'cli_synthetic_cn',
      appSecret: 'secret_synthetic_cn',
    });
    expect(cn).toEqual({
      token_url: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
      method: 'POST',
      request_format: 'json',
      params: { app_id: 'cli_synthetic_cn', app_secret: 'secret_synthetic_cn' },
      response_mapping: {
        access_token_path: 'tenant_access_token',
        expires_in_path: 'expire',
        ok_field: 'code',
        ok_value: 0,
        error_message_path: 'msg',
      },
    });

    const intl = buildCnTokenExchangeConfig({
      preset: 'feishu',
      region: 'intl',
      appId: 'cli_synthetic_intl',
      appSecret: 'secret_synthetic_intl',
    });
    expect(intl?.token_url).toBe(
      'https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal',
    );
  });

  test('builds DingTalk and WeCom token_exchange payloads', () => {
    const ding = buildCnTokenExchangeConfig({
      preset: 'dingtalk',
      region: 'cn',
      appId: 'ding_synthetic',
      appSecret: 'ding_secret',
    });
    expect(ding).toEqual({
      token_url: 'https://api.dingtalk.com/v1.0/oauth2/accessToken',
      method: 'POST',
      request_format: 'json',
      params: { appKey: 'ding_synthetic', appSecret: 'ding_secret' },
      response_mapping: {
        access_token_path: 'accessToken',
        expires_in_path: 'expireIn',
        error_message_path: 'message',
      },
    });

    const wecom = buildCnTokenExchangeConfig({
      preset: 'wecom',
      region: 'cn',
      appId: 'ww_synthetic',
      appSecret: 'wecom_secret',
    });
    expect(wecom).toEqual({
      token_url: 'https://qyapi.weixin.qq.com/cgi-bin/gettoken',
      method: 'GET',
      request_format: 'query',
      params: { corpid: 'ww_synthetic', corpsecret: 'wecom_secret' },
      response_mapping: {
        access_token_path: 'access_token',
        expires_in_path: 'expires_in',
        ok_field: 'errcode',
        ok_value: 0,
        error_message_path: 'errmsg',
      },
    });
  });

  test('detects presets and rejects incomplete drafts', () => {
    expect(detectCnByoPreset({ slug: 'feishu', name: '飞书 (Feishu)' })).toBe('feishu');
    expect(detectCnByoPreset({ slug: 'dingtalk', name: '钉钉' })).toBe('dingtalk');
    expect(detectCnByoPreset({ slug: 'wecom', name: '企业微信' })).toBe('wecom');
    expect(detectCnByoPreset({ slug: 'amap', name: '高德地图' })).toBeNull();

    const empty = emptyCnByoAppDraft('feishu');
    expect(cnByoAppDraftValid(empty)).toBe(false);
    expect(buildCnTokenExchangeConfig(empty)).toBeNull();

    const fromMetadata = buildTokenExchangeFromCnSetup(
      {
        mode: 'token_exchange',
        fields: [
          { key: 'app_id', label: 'App ID', required: true },
          { key: 'app_secret', label: 'App Secret', secret: true, required: true },
        ],
        regions: [
          {
            id: 'cn',
            label: 'China',
            mcpUrl: 'https://mcp.feishu.cn/mcp',
            tokenUrl: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
          },
          {
            id: 'intl',
            label: 'Global',
            mcpUrl: 'https://mcp.larksuite.com/mcp',
            tokenUrl: 'https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal',
          },
        ],
        tokenExchange: {
          token_url: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
          method: 'POST',
          request_format: 'json',
          response_mapping: {
            access_token_path: 'tenant_access_token',
            expires_in_path: 'expire',
            ok_field: 'code',
            ok_value: 0,
            error_message_path: 'msg',
          },
        },
      },
      { app_id: 'cli_1', app_secret: 'sec_1' },
      'intl',
    );
    expect(fromMetadata?.token_url).toBe(
      'https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal',
    );
    expect(fromMetadata?.params).toEqual({ app_id: 'cli_1', app_secret: 'sec_1' });
  });
});

describe('CnByoAppForm', () => {
  test('renders Feishu region toggle and updates App ID / App Secret', async () => {
    let draft: CnByoAppDraft = emptyCnByoAppDraft('feishu', 'cn');
    let renderer!: ReactTestRenderer;
    const renderForm = async (next: CnByoAppDraft) => {
      await act(() => {
        renderer = create(
          React.createElement(
            IntlTestProvider,
            { locale: 'en', messages: extraEn as never, children: null },
            React.createElement(CnByoAppForm, {
              value: next,
              onChange: (updated) => {
                draft = updated;
              },
            }),
          ),
        );
      });
    };
    await renderForm(draft);

    const intlButton = renderer.root
      .findAllByType('button')
      .find((b) => b.props['data-region'] === 'intl');
    expect(intlButton).toBeDefined();
    await act(() => {
      intlButton!.props.onClick();
    });
    expect(draft.region).toBe('intl');

    const inputs = renderer.root.findAllByType('input');
    expect(inputs).toHaveLength(2);
    await act(() => {
      inputs[0]!.props.onChange({ target: { value: 'cli_test_1' } });
    });
    expect(draft.appId).toBe('cli_test_1');
  });

  test('renders WeCom egress IP allowlist guidance with KORTIX_WECOM_EGRESS_PROXY_URL', async () => {
    let renderer!: ReactTestRenderer;
    await act(() => {
      renderer = create(
        React.createElement(
          IntlTestProvider,
          { locale: 'en', messages: extraEn as never, children: null },
          React.createElement(CnByoAppForm, {
            value: emptyCnByoAppDraft('wecom'),
            onChange: () => {},
          }),
        ),
      );
    });
    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain('KORTIX_WECOM_EGRESS_PROXY_URL');
    expect(text).toContain('allowlist');
  });
});

describe('Yuque enterprise namespace validation and field', () => {
  test('allows empty or *.yuque.com domains and rejects spoofed/non-https hosts', () => {
    expect(validateYuqueNamespace('')).toEqual({ valid: true, host: null, error: null });
    expect(buildYuqueNamespaceHeaders('')).toBeUndefined();

    expect(validateYuqueNamespace('https://Team.Yuque.com/api/v2')).toEqual({
      valid: true,
      host: 'team.yuque.com',
      error: null,
    });
    expect(buildYuqueNamespaceHeaders('team.yuque.com')).toEqual({
      [YUQUE_NAMESPACE_HEADER]: 'team.yuque.com',
    });

    expect(validateYuqueNamespace('https://yuque.com.evil.example/api/v2').valid).toBe(false);
    expect(validateYuqueNamespace('http://team.yuque.com').valid).toBe(false);
    expect(validateYuqueNamespace('evil.example').valid).toBe(false);
    expect(validateYuqueNamespace('127.0.0.1').valid).toBe(false);
    expect(validateYuqueNamespace('user@team.yuque.com').valid).toBe(false);
    expect(validateYuqueNamespace('team.yuque.com:8443').valid).toBe(false);
    expect(buildYuqueNamespaceHeaders('yuque.com.evil.example')).toBeUndefined();

    expect(isYuqueConnector({ name: '语雀 (Yuque)', url: 'https://cn.mcp.kortix.com/yuque' })).toBe(
      true,
    );
  });

  test('YuqueNamespaceField renders validation error for non-*.yuque.com input', async () => {
    let value = 'yuque.com.evil.example';
    let renderer!: ReactTestRenderer;
    await act(() => {
      renderer = create(
        React.createElement(YuqueNamespaceField, {
          value,
          onChange: (next) => {
            value = next;
          },
        }),
      );
    });

    const err = renderer.root.find((n) => n.props['data-slot'] === 'yuque-namespace-error');
    expect(JSON.stringify(err.children)).toContain('*.yuque.com');
  });
});

describe('CN instance_url client validator & mcpServers JSON extraction', () => {
  test('validates https URLs, enforces allowedHosts exact/subdomain match, and blocks SSRF/spoofing', () => {
    expect(
      validateCnInstanceUrlClient('https://dashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp', [
        'dashscope.aliyuncs.com',
      ]),
    ).toEqual({
      ok: true,
      url: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp',
    });

    expect(
      validateCnInstanceUrlClient('https://svc.cloud.tencent.com/mcp', [
        'cloud.tencent.com',
        'tencentcloudapi.com',
        'tcloudbase.com',
      ]).ok,
    ).toBe(true);

    for (const bad of [
      '',
      'http://dashscope.aliyuncs.com/mcp',
      'https://localhost/mcp',
      'https://127.0.0.1/mcp',
      'https://10.0.0.1/mcp',
      'https://192.168.1.1/mcp',
      'https://169.254.169.254/latest',
      'https://[::1]/mcp',
      'https://user:pass@dashscope.aliyuncs.com/mcp',
      'https://evil-modelscope.net/inst/sse',
      'https://mcp.api-inference.modelscope.net.evil.com/inst/sse',
    ]) {
      expect(
        validateCnInstanceUrlClient(bad, [
          'dashscope.aliyuncs.com',
          'mcp.api-inference.modelscope.net',
        ]).ok,
        bad,
      ).toBe(false);
    }
  });

  test('extracts url and transport from pasted mcpServers JSON snippet', () => {
    const json = JSON.stringify({
      mcpServers: {
        modelscope_demo: {
          url: 'https://mcp.api-inference.modelscope.net/abc123/sse',
          type: 'sse',
        },
      },
    });
    expect(parseCnInstanceUrlInput(json, ['mcp.api-inference.modelscope.net'])).toEqual({
      ok: true,
      url: 'https://mcp.api-inference.modelscope.net/abc123/sse',
      transport: 'sse',
      fromJson: true,
    });

    const spoofJson = JSON.stringify({
      mcpServers: {
        bad: { url: 'https://evil-modelscope.net/abc123/sse' },
      },
    });
    expect(parseCnInstanceUrlInput(spoofJson, ['mcp.api-inference.modelscope.net']).ok).toBe(false);
  });
});
