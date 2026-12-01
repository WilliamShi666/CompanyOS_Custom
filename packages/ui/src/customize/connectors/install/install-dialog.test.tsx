import { expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const translations = () => ({
  useLocale: () => 'en',
  useTranslations: () => {
    const t = (key: string, values?: Record<string, string>) =>
      values ? `${key}:${JSON.stringify(values)}` : key;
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
