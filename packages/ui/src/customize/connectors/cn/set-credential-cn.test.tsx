import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, expect, mock, test } from 'bun:test';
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
mock.module('../../../primitives/toast', () => ({
  errorToast: () => {},
  successToast: () => {},
  warningToast: () => {},
}));

const credentialUpdates: Array<{ connectionId: string; input: unknown }> = [];
const upsertedSecrets: Array<{ name: string; value?: string }> = [];
const secretBindings: Array<{ slug: string; identifier: string | null }> = [];
let mockConnectorUrl = 'https://mcp.feishu.cn/mcp';
let mockSharedConfigured = true;

const sdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...sdk,
  getConnectorConfig: async () => ({
    slug: 'feishu',
    name: 'Feishu',
    provider: 'mcp',
    platform: null,
    credentialMode: 'shared',
    authorizationStrategy: 'project',
    app: null,
    account: null,
    url: mockConnectorUrl,
    transport: 'http',
    endpoint: null,
    baseUrl: null,
    spec: null,
    auth: { type: 'custom', in: 'header', name: 'X-Lark-MCP-TAT', prefix: null },
    headers: {},
  }),
  discoverConnectionOAuth2Resource: async () => ({
    discovery: { status: 'none', scopes: [], metadata: {} },
  }),
  listWorkspaceSecrets: async () => ({
    can_manage: true,
    items: mockSharedConfigured
      ? [
          {
            identifier: 'KORTIX_PLAZA_ALIYUN_BAILIAN_API_KEY',
            name: 'KORTIX_PLAZA_ALIYUN_BAILIAN_API_KEY',
            project_id: 'p1',
            secret_id: 'sec_1',
            created_by: 'u1',
            created_at: null,
            updated_at: null,
            configured: true,
            mine: null,
            effective_source: 'shared',
            can_manage_shared: true,
          },
        ]
      : [],
    required: [],
    optional: [],
  }),
  updateConnectionCredential: async (_pid: string, connectionId: string, input: unknown) => {
    credentialUpdates.push({ connectionId, input });
    return { ok: true as const };
  },
  upsertWorkspaceSecret: async (_pid: string, input: { name: string; value?: string }) => {
    upsertedSecrets.push({ name: input.name, value: input.value });
    return {};
  },
  setConnectorSecretBinding: async (_pid: string, slug: string, identifier: string | null) => {
    secretBindings.push({ slug, identifier });
    return { ok: true };
  },
}));

const { SetCredentialModal } = await import('../../sections/connectors-view');

async function flushQueries() {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function renderModal(element: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(React.createElement(QueryClientProvider, { client }, element));
  });
  await act(async () => {
    await flushQueries();
  });
  return renderer;
}

beforeEach(() => {
  credentialUpdates.length = 0;
  upsertedSecrets.length = 0;
  secretBindings.length = 0;
  mockConnectorUrl = 'https://mcp.feishu.cn/mcp';
  mockSharedConfigured = true;
});

test('SetCredentialModal renders Feishu BYO form and saves declarative token_exchange payload', async () => {
  const renderer = await renderModal(
    React.createElement(SetCredentialModal, {
      projectId: 'p1',
      connector: {
        slug: 'feishu',
        name: '飞书 (Feishu)',
        provider: 'mcp',
        status: 'needs_auth',
        credentialMode: 'shared',
        authorizationStrategy: 'project',
        sensitive: false,
        actions: [],
        authSecret: 'X-Lark-MCP-TAT',
        secretSet: false,
      },
      connectionId: 'conn_1',
      owner: 'project',
      open: true,
      onOpenChange: () => {},
      onSaved: () => {},
    }),
  );

  const inputs = renderer.root.findAllByType('input');
  expect(inputs).toHaveLength(2);

  await act(async () => {
    inputs[0]!.props.onChange({ target: { value: 'cli_synthetic_id' } });
  });
  await act(async () => {
    renderer.root.findAllByType('input')[1]!.props.onChange({
      target: { value: 'sec_synthetic_secret' },
    });
  });

  await act(async () => {
    renderer.root.findByType('form').props.onSubmit({ preventDefault: () => {} });
    await flushQueries();
  });

  expect(credentialUpdates).toEqual([
    {
      connectionId: 'conn_1',
      input: {
        token_exchange: {
          token_url: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
          method: 'POST',
          request_format: 'json',
          params: { app_id: 'cli_synthetic_id', app_secret: 'sec_synthetic_secret' },
          response_mapping: {
            access_token_path: 'tenant_access_token',
            expires_in_path: 'expire',
            ok_field: 'code',
            ok_value: 0,
            error_message_path: 'msg',
          },
        },
      },
    },
  ]);
});

test('SetCredentialModal renders PlazaKeyModeSelector for aliyun-bailian and supports shared reuse or BYO', async () => {
  mockConnectorUrl = 'https://dashscope.aliyuncs.com/api/v1/mcps/amap/sse';
  const renderer = await renderModal(
    React.createElement(SetCredentialModal, {
      projectId: 'p1',
      plazaGroup: 'aliyun-bailian',
      connector: {
        slug: 'bailian-amap',
        name: '阿里云百炼 · 高德地图',
        provider: 'mcp',
        status: 'needs_auth',
        credentialMode: 'shared',
        authorizationStrategy: 'project',
        sensitive: false,
        actions: [],
        authSecret: 'Authorization',
        secretSet: false,
      },
      connectionId: 'conn_plaza_1',
      owner: 'me',
      open: true,
      onOpenChange: () => {},
      onSaved: () => {},
    }),
  );

  // Shared key is configured -> 1-click Save binds KORTIX_PLAZA_ALIYUN_BAILIAN_API_KEY
  await act(async () => {
    renderer.root.findByType('form').props.onSubmit({ preventDefault: () => {} });
    await flushQueries();
  });
  expect(secretBindings).toEqual([
    { slug: 'bailian-amap', identifier: 'KORTIX_PLAZA_ALIYUN_BAILIAN_API_KEY' },
  ]);

  // Switch to BYO mode and save personal key
  const byoRadio = renderer.root
    .findAllByType('button')
    .find((b) => b.props['data-plaza-mode'] === 'byo');
  expect(byoRadio).toBeDefined();
  await act(async () => {
    byoRadio!.props.onClick();
  });

  const byoInput = renderer.root.findByType('input');
  await act(async () => {
    byoInput.props.onChange({ target: { value: 'sk-personal-bailian' } });
  });

  await act(async () => {
    renderer.root.findByType('form').props.onSubmit({ preventDefault: () => {} });
    await flushQueries();
  });
  expect(credentialUpdates).toEqual([
    { connectionId: 'conn_plaza_1', input: { value: 'sk-personal-bailian' } },
  ]);
});
