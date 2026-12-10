import { expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const translations = () => ({
  useLocale: () => 'en',
  useTranslations: (ns?: string) => {
    const t = (key: string, values?: Record<string, string>) => {
      if (ns === 'connectorPages' && key === 'wayKortixCnOneClick') {
        return `Kortix connects directly to ${values?.name ?? ''}'s official API through its built-in adapter. Sign in once to connect.`;
      }
      if (ns === 'connectorPages' && key === 'wayKortixCnSetup') {
        return `Kortix connects directly to ${values?.name ?? ''}'s official API through its built-in adapter. Enter your app credentials or token after install.`;
      }
      return values ? `${key}:${JSON.stringify(values)}` : key;
    };
    t.raw = (key: string) => key;
    t.rich = (key: string) => key;
    return t;
  },
});
mock.module('../../../i18n', translations);
mock.module('@kortix/ui/i18n', translations);

const host = (tag: string) =>
  function Collaborator({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) {
    return React.createElement(tag, props, children);
  };

mock.module('../../../primitives/modal', () =>
  Object.fromEntries(
    ['Modal', 'ModalBody', 'ModalContent', 'ModalDescription', 'ModalFooter', 'ModalHeader', 'ModalTitle'].map(
      (name) => [name, host('div')],
    ),
  ),
);

import { InstallDialog, type InstallDialogSubmission } from './install-dialog';

async function renderDialog(element: React.ReactElement) {
  let renderer!: ReactTestRenderer;
  await act(() => {
    renderer = create(element);
  });
  return renderer;
}

test('pure-CJK appName can submit InstallDialog cleanly', async () => {
  const confirmed: string[] = [];
  const renderer = await renderDialog(
    React.createElement(InstallDialog, {
      appName: '高德地图',
      way: { kind: 'mcp', oneClick: false, url: 'https://mcp.amap.com/sse' },
      open: true,
      pending: false,
      onOpenChange: () => {},
      onConfirm: (name) => confirmed.push(name),
    }),
  );

  const submitButton = renderer.root.findAllByType('button').find((b) => b.props.type === 'submit');
  expect(submitButton?.props.disabled).toBe(false);

  await act(async () => {
    renderer.root.findByType('form').props.onSubmit({ preventDefault: () => {} });
  });
  expect(confirmed).toEqual(['高德地图']);
});

test('plazaGroup renders PlazaKeyModeSelector with 1-click shared key reuse and BYO mode', async () => {
  const submissions: InstallDialogSubmission[] = [];
  const renderer = await renderDialog(
    React.createElement(InstallDialog, {
      appName: '阿里云百炼 · 天眼查',
      way: { kind: 'mcp', oneClick: false, url: 'https://dashscope.aliyuncs.com/api/v1/mcps/tianyancha/sse' },
      sourceTrust: 'managed_plaza',
      plazaGroup: 'aliyun-bailian',
      plazaState: { sharedConfigured: true, canManageShared: true },
      open: true,
      pending: false,
      onOpenChange: () => {},
      onConfirm: () => {},
      onConfirmOptions: (sub) => submissions.push(sub),
    }),
  );

  // SourceTrustBadge renders Managed Plaza
  const trustBadge = renderer.root.findAll(
    (node) => node.props['data-slot'] === 'source-trust-badge',
  )[0];
  expect(trustBadge?.props['data-trust']).toBe('managed_plaza');

  // Shared key already configured -> 1-click submit enabled
  const submitButton = renderer.root.findAllByType('button').find((b) => b.props.type === 'submit');
  expect(submitButton?.props.disabled).toBe(false);

  await act(async () => {
    renderer.root.findByType('form').props.onSubmit({ preventDefault: () => {} });
  });
  expect(submissions[0]).toEqual({
    name: '阿里云百炼 · 天眼查',
    plaza: { mode: 'shared' },
  });
});

test('Feishu BYO app renders CnByoAppForm and emits token_exchange payload without raw JSON', async () => {
  const submissions: InstallDialogSubmission[] = [];
  const renderer = await renderDialog(
    React.createElement(InstallDialog, {
      appName: '飞书 (Feishu)',
      way: { kind: 'mcp', oneClick: false, url: 'https://mcp.feishu.cn/mcp' },
      sourceTrust: 'official_direct',
      open: true,
      pending: false,
      onOpenChange: () => {},
      onConfirm: () => {},
      onConfirmOptions: (sub) => submissions.push(sub),
    }),
  );

  const inputs = renderer.root.findAllByType('input');
  expect(inputs).toHaveLength(2);
  await act(() => {
    inputs[0]!.props.onChange({ target: { value: 'cli_synthetic_id' } });
  });
  await act(() => {
    renderer.root.findAllByType('input')[1]!.props.onChange({
      target: { value: 'sec_synthetic_secret' },
    });
  });

  await act(async () => {
    renderer.root.findByType('form').props.onSubmit({ preventDefault: () => {} });
  });
  expect(submissions[0]?.tokenExchange).toMatchObject({
    token_url: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
    method: 'POST',
    request_format: 'json',
    params: { app_id: 'cli_synthetic_id', app_secret: 'sec_synthetic_secret' },
  });
});

test('built-in cn.mcp.kortix.com adapter displays built-in adapter description instead of generic remote MCP', async () => {
  const rendererByo = await renderDialog(
    React.createElement(InstallDialog, {
      appName: '飞书 (Feishu)',
      way: { kind: 'mcp', oneClick: false, url: 'https://cn.mcp.kortix.com/feishu' },
      sourceTrust: 'builtin_adapter',
      open: true,
      pending: false,
      onOpenChange: () => {},
      onConfirm: () => {},
    }),
  );
  const byoText = JSON.stringify(rendererByo.toJSON());
  expect(byoText).toContain('built-in adapter');
  expect(byoText).not.toContain('wayMcpSetup');

  const rendererOneClick = await renderDialog(
    React.createElement(InstallDialog, {
      appName: '飞书 (Feishu)',
      way: { kind: 'mcp', oneClick: true, url: 'https://cn.mcp.kortix.com/feishu' },
      sourceTrust: 'builtin_adapter',
      open: true,
      pending: false,
      onOpenChange: () => {},
      onConfirm: () => {},
    }),
  );
  const oneClickText = JSON.stringify(rendererOneClick.toJSON());
  expect(oneClickText).toContain('built-in adapter');
  expect(oneClickText).toContain('Sign in once to connect');
  expect(oneClickText).not.toContain('wayMcpOneClick');
});

test('Yuque built-in adapter validates optional *.yuque.com namespace and emits X-Kortix-Yuque-Namespace header', async () => {
  const submissions: InstallDialogSubmission[] = [];
  const renderer = await renderDialog(
    React.createElement(InstallDialog, {
      appName: '语雀 (Yuque)',
      way: { kind: 'mcp', oneClick: false, url: 'https://cn.mcp.kortix.com/yuque' },
      sourceTrust: 'builtin_adapter',
      open: true,
      pending: false,
      onOpenChange: () => {},
      onConfirm: () => {},
      onConfirmOptions: (sub) => submissions.push(sub),
    }),
  );

  // Invalid domain blocks submission
  await act(() => {
    renderer.root.findByType('input').props.onChange({
      target: { value: 'yuque.com.evil.example' },
    });
  });
  const submitBlocked = renderer.root
    .findAllByType('button')
    .find((b) => b.props.type === 'submit');
  expect(submitBlocked?.props.disabled).toBe(true);

  // Valid *.yuque.com enables submission and emits X-Kortix-Yuque-Namespace
  await act(() => {
    renderer.root.findByType('input').props.onChange({
      target: { value: 'https://acme.yuque.com' },
    });
  });
  const submitReady = renderer.root
    .findAllByType('button')
    .find((b) => b.props.type === 'submit');
  expect(submitReady?.props.disabled).toBe(false);

  await act(async () => {
    renderer.root.findByType('form').props.onSubmit({ preventDefault: () => {} });
  });
  expect(submissions[0]).toEqual({
    name: '语雀 (Yuque)',
    headers: { 'X-Kortix-Yuque-Namespace': 'acme.yuque.com' },
  });
});

test('cnSetup api_key mode renders guided key field and emits apiKey when entered', async () => {
  const submissions: InstallDialogSubmission[] = [];
  const renderer = await renderDialog(
    React.createElement(InstallDialog, {
      appName: '高德地图 (Amap)',
      way: { kind: 'mcp', oneClick: false, url: 'https://mcp.amap.com/sse' },
      sourceTrust: 'official_direct',
      cnSetup: {
        mode: 'api_key',
        fields: [{ key: 'apiKey', label: 'Amap Web Service Key', secret: true, required: true }],
        authHint: 'Enter your Amap Web Service API key (passed as ?key=).',
      },
      open: true,
      pending: false,
      onOpenChange: () => {},
      onConfirm: () => {},
      onConfirmOptions: (sub) => submissions.push(sub),
    }),
  );

  const input = renderer.root.findByType('input');
  await act(() => {
    input.props.onChange({ target: { value: 'amap-synthetic-key' } });
  });
  await act(async () => {
    renderer.root.findByType('form').props.onSubmit({ preventDefault: () => {} });
  });
  expect(submissions[0]).toEqual({
    name: '高德地图 (Amap)',
    apiKey: 'amap-synthetic-key',
  });
});

test('cnSetup instance_url mode validates host, parses mcpServers JSON, toggles transport, and allows optional key when requiresApiKey=false', async () => {
  const submissions: InstallDialogSubmission[] = [];
  const renderer = await renderDialog(
    React.createElement(InstallDialog, {
      appName: '魔搭 ModelScope',
      way: { kind: 'mcp', oneClick: false, url: 'https://mcp.api-inference.modelscope.net/sse' },
      sourceTrust: 'managed_plaza',
      plazaGroup: 'modelscope',
      plazaState: { sharedConfigured: false, canManageShared: true },
      cnSetup: {
        mode: 'instance_url',
        sharedSecretName: 'PLAZA_MODELSCOPE_API_KEY',
        requiresApiKey: false,
        defaultTransport: 'sse',
        allowedHosts: ['mcp.api-inference.modelscope.net'],
        urlPlaceholder: 'https://mcp.api-inference.modelscope.net/<instance-id>/sse',
        urlHint: 'Paste your per-user hosted SSE URL or mcpServers JSON.',
        docsUrl: 'https://www.modelscope.cn/mcp',
      },
      open: true,
      pending: false,
      onOpenChange: () => {},
      onConfirm: () => {},
      onConfirmOptions: (sub) => submissions.push(sub),
    }),
  );

  // Docs link renders
  const docsLink = renderer.root.find((n) => n.props['data-slot'] === 'cn-instance-docs-link');
  expect(docsLink.props.href).toBe('https://www.modelscope.cn/mcp');

  // Submit is disabled when URL is empty
  const findSubmit = () =>
    renderer.root.findAllByType('button').find((b) => b.props.type === 'submit');
  expect(findSubmit()?.props.disabled).toBe(true);

  const urlInput = () =>
    renderer.root.find((n) => n.props['data-slot'] === 'cn-instance-url-input');

  // Disallowed spoofed host displays inline error and blocks submit
  await act(() => {
    urlInput().props.onChange({ target: { value: 'https://evil-modelscope.net/abc/sse' } });
  });
  expect(findSubmit()?.props.disabled).toBe(true);
  const errEl = renderer.root.find((n) => n.props['data-slot'] === 'cn-instance-url-error');
  expect(JSON.stringify(errEl.children)).toContain('mcp.api-inference.modelscope.net');

  // Pasting mcpServers JSON auto-extracts URL & transport and enables submit WITHOUT requiring an API key
  await act(() => {
    urlInput().props.onChange({
      target: {
        value: JSON.stringify({
          mcpServers: {
            ms_inst: {
              url: 'https://mcp.api-inference.modelscope.net/inst-42/sse',
              type: 'sse',
            },
          },
        }),
      },
    });
  });
  expect(findSubmit()?.props.disabled).toBe(false);

  // Can switch transport to Streamable HTTP manually
  const httpBtn = renderer.root.find((n) => n.props['data-transport'] === 'http');
  await act(() => {
    httpBtn.props.onClick();
  });

  await act(async () => {
    renderer.root.findByType('form').props.onSubmit({ preventDefault: () => {} });
  });
  expect(submissions[0]).toEqual({
    name: '魔搭 ModelScope',
    instanceUrl: 'https://mcp.api-inference.modelscope.net/inst-42/sse',
    transport: 'http',
  });
});

test('cnSetup instance_url mode enforces API key when requiresApiKey=true (Aliyun Bailian)', async () => {
  const submissions: InstallDialogSubmission[] = [];
  const renderer = await renderDialog(
    React.createElement(InstallDialog, {
      appName: '阿里云百炼',
      way: { kind: 'mcp', oneClick: false, url: 'https://dashscope.aliyuncs.com/api/v1/mcps' },
      sourceTrust: 'managed_plaza',
      plazaGroup: 'aliyun-bailian',
      plazaState: { sharedConfigured: true, canManageShared: true },
      cnSetup: {
        mode: 'instance_url',
        sharedSecretName: 'PLAZA_ALIYUN_BAILIAN_API_KEY',
        requiresApiKey: true,
        defaultTransport: 'http',
        allowedHosts: ['dashscope.aliyuncs.com'],
        urlPlaceholder: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp',
        docsUrl: 'https://bailian.console.aliyun.com/',
      },
      open: true,
      pending: false,
      onOpenChange: () => {},
      onConfirm: () => {},
      onConfirmOptions: (sub) => submissions.push(sub),
    }),
  );

  const urlInput = renderer.root.find((n) => n.props['data-slot'] === 'cn-instance-url-input');
  await act(() => {
    urlInput.props.onChange({
      target: { value: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp' },
    });
  });

  await act(async () => {
    renderer.root.findByType('form').props.onSubmit({ preventDefault: () => {} });
  });
  expect(submissions[0]).toEqual({
    name: '阿里云百炼',
    instanceUrl: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebParser/mcp',
    transport: 'http',
    plaza: { mode: 'shared' },
  });
});
