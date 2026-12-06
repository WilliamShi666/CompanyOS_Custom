import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { SESSION_LOG_SCHEMA } from '@kortix/sdk';
import { qk, useSessionStateStore } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Container, type Root } from 'react-dom/client';

const windowObject = new Window({ url: 'http://localhost/', width: 1280, height: 800 });
const keys = [
  'window',
  'document',
  'navigator',
  'customElements',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
  'Event',
  'CustomEvent',
  'FocusEvent',
  'KeyboardEvent',
  'MouseEvent',
  'PointerEvent',
  ...Object.getOwnPropertyNames(windowObject).filter((k) => /^[A-Z]/.test(k) && !(k in globalThis)),
];
const originals = keys.map((k) => ({ k, d: Object.getOwnPropertyDescriptor(globalThis, k) }));
const overrides: Record<string, unknown> = {
  window: windowObject,
  document: windowObject.document,
  getComputedStyle: windowObject.getComputedStyle.bind(windowObject),
  requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
};
for (const k of keys) {
  const value = k in overrides ? overrides[k] : Reflect.get(windowObject, k);
  if (value !== undefined) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
}
afterAll(() => {
  for (const { k, d } of originals) {
    if (d) Object.defineProperty(globalThis, k, d);
    else Reflect.deleteProperty(globalThis, k);
  }
  windowObject.happyDOM.abort();
});

const { TooltipProvider } = await import('../../../primitives/tooltip');
const { IntlTestProvider } = await import('../../../test-utils/intl');
type AgentRow = import('../../agents/agent-model').AgentRow;
const { MultiAgentDetailPanel } = await import('../../agents/multi-agent-detail-panel');
const {
  BackgroundTasksCard,
  BackgroundTasksDetail,
  isFinishedAgent,
} = await import('./background-tasks-card');

const row = (handle: string, state: AgentRow['state'], line: string | null = null): AgentRow => ({
  sessionId: `ses-${handle}`,
  handle,
  agent: null,
  named: true,
  state,
  attention: null,
  line,
  activityMs: Date.UTC(2026, 10, 23, 9, 48),
  workingSinceMs: null,
});

function withProviders(node: ReactNode, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return createElement(
    IntlTestProvider,
    { locale: 'en', onError: () => {}, children: null },
    createElement(
      QueryClientProvider,
      { client },
      createElement(TooltipProvider, null, node),
    ),
  );
}

const roots: Root[] = [];

async function renderMounted(node: ReactNode, client?: QueryClient): Promise<string> {
  const host = windowObject.document.createElement('div');
  windowObject.document.body.appendChild(host);
  const root = createRoot(host as unknown as Container);
  roots.push(root);
  await act(async () => root.render(withProviders(node, client)));
  return host.innerHTML;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => root.unmount());
  }
  windowObject.document.body.innerHTML = '';
  useSessionStateStore.getState().reset();
});

describe('Background tasks', () => {
  test('a done agent is finished; working, waiting, failed and stopped agents stay in the list', () => {
    expect(isFinishedAgent(row('a', 'completed'))).toBe(true);
    expect(isFinishedAgent(row('a', 'idle'))).toBe(true);
    for (const state of ['working', 'needs_input', 'failed', 'stopped'] as const) {
      expect(isFinishedAgent(row('a', state))).toBe(false);
    }
  });

  test('BackgroundTasksCard, BackgroundTasksDetail, and MultiAgentDetailPanel wire live threads and kortix.control.multi_agent', async () => {
    const projectId = 'proj-live';
    const sessionId = 'ses-root-live';
    const nowIso = new Date().toISOString();

    // Seed an in-process SessionLogThread (`claude-task:t-1`) into the session log store.
    useSessionStateStore.getState().applySessionLogPage(sessionId, {
      session: { session_id: sessionId, title: 'Lead', created_at: nowIso, restore_grade: 'native' },
      generation: 1,
      threads: [
        {
          schema: SESSION_LOG_SCHEMA,
          v: 1,
          thread_id: 'root',
          parent_thread_id: null,
          spawned_by: null,
          agent: 'build',
          title: 'Lead',
          created_at: nowIso,
        },
        {
          schema: SESSION_LOG_SCHEMA,
          v: 1,
          thread_id: 'claude-task:t-1',
          parent_thread_id: 'root',
          spawned_by: { message_id: 'm0', call_id: 'c0' },
          agent: 'researcher',
          nickname: 'scout',
          title: 'Audit API routes',
          created_at: nowIso,
        },
      ],
      thread_id: 'claude-task:t-1',
      messages: [
        {
          schema: SESSION_LOG_SCHEMA,
          v: 1,
          message_id: 'm1',
          thread_id: 'claude-task:t-1',
          seq: 1,
          role: 'assistant',
          kind: 'turn',
          status: 'streaming',
          in_context: true,
          model: null,
          usage: null,
          finish: null,
          error: null,
          created_at: nowIso,
          completed_at: null,
          producer: { harness: 'claude-code', harness_version: '1.0', adapter_version: '1.0' },
          blocks: [
            {
              id: 'b1',
              type: 'tool_call',
              call_id: 'tc-1',
              name: 'grep',
              kind: 'search',
              title: 'Searching session routes',
              status: 'running',
              input: {},
            },
          ],
        },
      ],
      has_more: false,
    });

    // Seed a live `kortix.control.multi_agent` cache update for a second agent (`codex-agent:c-2`).
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(qk.project.sessionMultiAgent(projectId, sessionId), {
      agents: [
        {
          id: 'codex-agent:c-2',
          thread_id: 'codex-agent:c-2',
          name: 'verifier',
          execution_kind: 'in_process_thread',
          liveness: 'waiting_approval',
          current_action: 'Waiting for shell approval',
          attention: 'approval',
        },
      ],
    });

    const cardJson = await renderMounted(
      createElement(BackgroundTasksCard, {
        projectId,
        sessionId,
        live: true,
        onOpenDetail: () => {},
      }),
      client,
    );
    expect(cardJson).toContain('background-task-node');
    expect(cardJson).toContain('scout');
    expect(cardJson).toContain('Searching session routes');
    expect(cardJson).toContain('verifier');
    expect(cardJson).toContain('Waiting for shell approval');

    const detailJson = await renderMounted(
      createElement(BackgroundTasksDetail, {
        projectId,
        sessionId,
        live: true,
      }),
      client,
    );
    expect(detailJson).toContain('background-task-detail-node');
    expect(detailJson).toContain('liveness-badge');
    expect(detailJson).toContain('scout');
    expect(detailJson).toContain('verifier');

    const panelJson = await renderMounted(
      createElement(MultiAgentDetailPanel, {
        projectId,
        sessionId,
        live: true,
      }),
      client,
    );
    expect(panelJson).toContain('scout');
    expect(panelJson).toContain('verifier');
  });

  test('renders harness icon and display name on projection nodes and MultiAgentDetailPanel roster + drill-in header without duplicate icons', async () => {
    const projectId = 'proj-harness';
    const sessionId = 'ses-root-harness';
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(qk.project.sessionMultiAgent(projectId, sessionId), {
      agents: [
        {
          id: 'ds-worker-1',
          thread_id: 'ds-worker-1',
          name: 'worker',
          handle: 'worker',
          harness: 'deepseek-harness',
          execution_kind: 'in_process_thread',
          liveness: 'working',
          current_action: 'Checking logs',
        },
      ],
    });

    const cardHtml = await renderMounted(
      createElement(BackgroundTasksCard, {
        projectId,
        sessionId,
        live: true,
        onOpenDetail: () => {},
      }),
      client,
    );
    expect(cardHtml).toContain('data-harness-icon="deepseek-harness"');
    expect(cardHtml).toContain('DeepSeek Harness');

    const detailHtml = await renderMounted(
      createElement(BackgroundTasksDetail, {
        projectId,
        sessionId,
        live: true,
      }),
      client,
    );
    expect(detailHtml).toContain('data-harness-icon="deepseek-harness"');
    expect(detailHtml).toContain('DeepSeek Harness');

    const panelHtml = await renderMounted(
      createElement(MultiAgentDetailPanel, {
        projectId,
        sessionId,
        live: true,
        initialAgentId: 'ds-worker-1',
      }),
      client,
    );
    expect(panelHtml).toContain('data-harness="deepseek-harness"');
    expect(panelHtml).toContain('data-slot="subagent-header-harness"');
    expect(panelHtml).toContain('DeepSeek Harness');
    // Header renders AgentFace once (inside header) plus body detail, never two icons in <header>.
    const headerMatch = panelHtml.match(/<header[^>]*>[\s\S]*?<\/header>/);
    expect(headerMatch?.[0].match(/data-harness-icon="deepseek-harness"/g)).toHaveLength(1);
  });
});
