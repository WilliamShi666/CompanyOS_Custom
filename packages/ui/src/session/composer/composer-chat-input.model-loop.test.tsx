import { afterEach, describe, expect, mock, test } from 'bun:test';
import { createElement, type ComponentProps } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

import type { ProviderListResponse } from '@kortix/sdk';
import { KortixWorkspaceProvider, resetIdentityState } from '@kortix/sdk/react';
import type { SessionChatInput } from './session-chat-input';

let latestInner: ComponentProps<typeof SessionChatInput> | undefined;
let innerRenderCount = 0;

const realInput = await import('./session-chat-input');
mock.module('./session-chat-input', () => ({
  ...realInput,
  SessionChatInput: (props: ComponentProps<typeof SessionChatInput>) => {
    innerRenderCount += 1;
    latestInner = props;
    return null;
  },
}));

let mockProviders: ProviderListResponse | undefined;
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useRuntimeAgents: () => ({ data: [{ name: 'kortix', mode: 'primary' }] }),
  useRuntimeProviders: () => ({ data: mockProviders, isLoading: false }),
  useRuntimeConfig: () => ({ data: undefined }),
  useRuntimeCommands: () => ({ data: [] }),
  useProjectConfig: () => undefined,
}));

const { ComposerChatInput } = await import('./composer-chat-input');

let root: ReactTestRenderer | undefined;
let queryClient: QueryClient | undefined;

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = undefined;
  queryClient?.clear();
  queryClient = undefined;
  latestInner = undefined;
  innerRenderCount = 0;
  mockProviders = undefined;
  resetIdentityState();
});

async function mountComposer(props?: Partial<ComponentProps<typeof ComposerChatInput>>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient = client;
  await act(async () => {
    root = create(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          KortixWorkspaceProvider,
          { projectId: 'synthetic-workspace' },
          createElement(ComposerChatInput, {
            projectId: 'synthetic-workspace',
            onSend: async () => undefined,
            ...props,
          }),
        ),
      ),
    );
  });
}

describe('ComposerChatInput harness-model compatibility effect', () => {
  test('does not enter an infinite update loop when no offered/runnable model is available', async () => {
    // Reproduces workspace home when catalog lists models that are disabled or unavailable
    // (`enabled: false` / `available: false`): `currentKey` resolves to `undefined` while
    // `local.model.list` is non-empty.
    mockProviders = {
      connected: ['kortix'],
      default: { kortix: 'anthropic/claude-sonnet-4' },
      all: [
        {
          id: 'kortix',
          name: 'Kortix',
          source: 'gateway',
          env: [],
          options: {},
          models: {
            'anthropic/claude-sonnet-4': {
              id: 'anthropic/claude-sonnet-4',
              name: 'Claude Sonnet 4',
              enabled: false,
              available: false,
              wire_apis: ['anthropic-messages'],
            },
          },
        },
      ],
    } as unknown as ProviderListResponse;

    await mountComposer({ defaultHarness: 'pi' });
    expect(latestInner?.selectedModel).toBeNull();
    expect(innerRenderCount).toBeLessThan(10);
  });

  test('does not enter an infinite update loop when no model in the list is compatible with the active harness', async () => {
    mockProviders = {
      connected: ['kortix'],
      default: { kortix: 'anthropic/claude-sonnet-4' },
      all: [
        {
          id: 'kortix',
          name: 'Kortix',
          source: 'gateway',
          env: [],
          options: {},
          models: {
            'anthropic/claude-sonnet-4': {
              id: 'anthropic/claude-sonnet-4',
              name: 'Claude Sonnet 4',
              enabled: true,
              available: true,
              wire_apis: ['anthropic-messages'],
            },
          },
        },
      ],
    } as unknown as ProviderListResponse;

    await mountComposer({ defaultHarness: 'codex' });
    expect(latestInner?.selectedModel).toEqual({
      providerID: 'kortix',
      modelID: 'anthropic/claude-sonnet-4',
    });
    expect(innerRenderCount).toBeLessThan(10);
  });

  test('switches once to a compatible runnable model when one exists', async () => {
    mockProviders = {
      connected: ['kortix'],
      default: { kortix: 'anthropic/claude-sonnet-4' },
      all: [
        {
          id: 'kortix',
          name: 'Kortix',
          source: 'gateway',
          env: [],
          options: {},
          models: {
            'anthropic/claude-sonnet-4': {
              id: 'anthropic/claude-sonnet-4',
              name: 'Claude Sonnet 4',
              enabled: true,
              available: true,
              wire_apis: ['anthropic-messages'],
            },
            'openai/gpt-5': {
              id: 'openai/gpt-5',
              name: 'GPT-5',
              enabled: true,
              available: true,
              wire_apis: ['openai-responses'],
            },
          },
        },
      ],
    } as unknown as ProviderListResponse;

    await mountComposer({ defaultHarness: 'codex' });
    expect(latestInner?.selectedModel).toEqual({
      providerID: 'kortix',
      modelID: 'openai/gpt-5',
    });
    expect(innerRenderCount).toBeLessThan(10);
  });
});
