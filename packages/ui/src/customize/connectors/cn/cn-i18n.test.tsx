import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { IntlTestProvider } from '../../../test-utils/intl';
import { CnByoAppForm, YuqueNamespaceField, emptyCnByoAppDraft } from './cn-byo-app-form';
import { PlazaKeyModeSelector } from './plaza-key-mode-selector';
import { wayDescription } from '../install/install-dialog';
import { createTranslator } from '../../../i18n';

const EN_MESSAGES = JSON.parse(
  readFileSync(
    join(import.meta.dir, '../../../../../../apps/web/translations/en.json'),
    'utf8',
  ),
) as Record<string, unknown>;
const ZH_MESSAGES = JSON.parse(
  readFileSync(
    join(import.meta.dir, '../../../../../../apps/web/translations/zh.json'),
    'utf8',
  ),
) as Record<string, unknown>;

function renderWithLocale(locale: 'en' | 'zh', element: React.ReactElement): string {
  return renderToStaticMarkup(
    <IntlTestProvider
      locale={locale}
      messages={(locale === 'zh' ? ZH_MESSAGES : EN_MESSAGES) as never}
    >
      {element}
    </IntlTestProvider>,
  );
}

describe('CN connector UI i18n (zh and en)', () => {
  test('PlazaKeyModeSelector renders Simplified Chinese labels under zh and English under en', () => {
    const element = (
      <PlazaKeyModeSelector
        plazaGroup="aliyun-bailian"
        mode="shared"
        onModeChange={() => {}}
        sharedConfigured={false}
        canManageShared
        sharedKeyValue=""
        onSharedKeyValueChange={() => {}}
        byoKeyValue=""
        onByoKeyValueChange={() => {}}
      />
    );

    const zhHtml = renderWithLocale('zh', element);
    expect(zhHtml).toContain('阿里云百炼 API 密钥');
    expect(zhHtml).toContain('使用工作区共享密钥');
    expect(zhHtml).toContain('未配置');
    expect(zhHtml).toContain('使用我自己的 API 密钥');
    expect(zhHtml).not.toContain('Use Workspace Shared Key');

    const enHtml = renderWithLocale('en', element);
    expect(enHtml).toContain('Aliyun Bailian API key');
    expect(enHtml).toContain('Use Workspace Shared Key');
    expect(enHtml).toContain('Not configured');
    expect(enHtml).toContain('Use My Own API Key');
  });

  test('CnByoAppForm renders Chinese labels for Feishu and WeCom under zh', () => {
    const feishuZh = renderWithLocale(
      'zh',
      <CnByoAppForm value={emptyCnByoAppDraft('feishu')} onChange={() => {}} />,
    );
    expect(feishuZh).toContain('区域');
    expect(feishuZh).toContain('中国版 (open.feishu.cn)');
    expect(feishuZh).toContain('国际版 (open.larksuite.com)');
    expect(feishuZh).toContain('来自飞书 / Lark 开放平台的自建应用凭证');

    const wecomZh = renderWithLocale(
      'zh',
      <CnByoAppForm value={emptyCnByoAppDraft('wecom')} onChange={() => {}} />,
    );
    expect(wecomZh).toContain('需配置可信 IP 白名单');
    expect(wecomZh).toContain('KORTIX_WECOM_EGRESS_PROXY_URL');
  });

  test('YuqueNamespaceField renders Chinese label and hint under zh', () => {
    const zhHtml = renderWithLocale(
      'zh',
      <YuqueNamespaceField value="" onChange={() => {}} />,
    );
    expect(zhHtml).toContain('企业空间域名（可选）');
    expect(zhHtml).toContain('X-Kortix-Yuque-Namespace');
  });

  test('wayDescription localizes KORTIX_CN_MCP adapter copy for zh and en', () => {
    const zhT = createTranslator({
      locale: 'zh',
      messages: ZH_MESSAGES as never,
      namespace: 'connectorPages' as never,
    });
    const enT = createTranslator({
      locale: 'en',
      messages: EN_MESSAGES as never,
      namespace: 'connectorPages' as never,
    });

    const cnWay = { kind: 'mcp' as const, oneClick: true, url: 'https://cn.mcp.kortix.com/feishu' };
    expect(wayDescription(zhT as never, cnWay, '飞书')).toContain('通过内置适配器直连 飞书 官方 API');
    expect(wayDescription(enT as never, cnWay, 'Feishu')).toContain(
      "connects directly to Feishu's official API through its built-in adapter",
    );
  });
});
