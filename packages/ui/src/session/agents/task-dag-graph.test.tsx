import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
  configureKortix,
  MULTI_AGENT_PROJECTION_SCHEMA_VERSION,
  platformConfig,
  SESSION_LOG_SCHEMA,
  type MultiAgentProjection,
  type PeerHandoffEvent,
  type SessionLogThread,
  type TaskNode,
} from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Container, type Root } from 'react-dom/client';
import type { SessionPanelValue } from '../panel/session-panel-provider';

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

const { useKortixComputerStore } = await import('../../internal/stores/kortix-computer-store');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { SessionPanelContext } = await import('../panel/session-panel-provider');
const { MultiAgentDetailPanel } = await import('./multi-agent-detail-panel');

const roots: Root[] = [];

function wrap(node: ReactNode, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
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

async function mount(node: ReactNode, client?: QueryClient) {
  const host = windowObject.document.createElement('div');
  windowObject.document.body.appendChild(host);
  const root = createRoot(host as unknown as Container);
  roots.push(root);
  await act(async () => {
    root.render(wrap(node, client));
  });
  return {
    host,
    rerender: async (next: ReactNode) => {
      await act(async () => {
        root.render(wrap(next, client));
      });
    },
    unmount: async () => {
      const idx = roots.indexOf(root);
      if (idx >= 0) roots.splice(idx, 1);
      await act(async () => {
        root.unmount();
      });
    },
  };
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => root.unmount());
  }
  useKortixComputerStore.getState().setPanelSplit(null);
  windowObject.document.body.innerHTML = '';
});

function click(el: ReturnType<typeof windowObject.document.querySelector> | undefined) {
  if (!el) throw new Error('Expected element to click');
  el.dispatchEvent(new windowObject.MouseEvent('mousedown', { bubbles: true, button: 0 }));
  el.dispatchEvent(new windowObject.MouseEvent('click', { bubbles: true, button: 0 }));
}

const TS = '2026-11-29T12:00:00.000Z';

function buildDshProjection(statusOverride?: Partial<Record<number, TaskNode['status']>>): MultiAgentProjection {
  const taskDefs: Array<[number, string, number[], TaskNode['status'], string]> = [
    [1, 'Architecture contract', [], 'completed', 'architect'],
    [2, 'Backend task router', [1], 'in_progress', 'coder-1'],
    [3, 'DAG layout engine', [1], 'completed', 'coder-2'],
    [4, 'Migration schema check', [1], 'failed', 'db-ops'],
    [5, 'Mailbox approval UI', [3], 'in_progress', 'coder-2'],
    [6, 'Integration wiring', [2, 3, 5], 'blocked', 'coder-1'],
    [7, 'Regression suite', [4, 6], 'blocked', 'qa-agent'],
    [8, 'Release sign-off', [6, 7], 'blocked', 'architect'],
  ];

  const tasks: TaskNode[] = taskDefs.map(([seq, subject, deps, defaultStatus, owner]) => {
    const status = statusOverride?.[seq] ?? defaultStatus;
    return {
      id: String(seq),
      seq,
      subject,
      description: subject,
      status,
      raw_status: status === 'ready' || status === 'blocked' ? 'pending' : status,
      owner_handle: owner,
      owner_session_id: `dsh-${owner}`,
      depends_on: deps,
      blocks: [],
      summary: status === 'failed' ? 'Constraint check failed' : null,
      created_at: TS,
      updated_at: TS,
    };
  });

  return {
    schema: MULTI_AGENT_PROJECTION_SCHEMA_VERSION,
    session_id: 'ses-lead',
    project_id: 'proj-1',
    generated_at: TS,
    agents: [
      {
        id: 'dsh-architect',
        name: 'architect',
        handle: 'architect',
        role: 'teammate',
        execution_kind: 'in_process_thread',
        harness: 'deepseek-harness',
        liveness: 'completed',
        current_action: 'Published contract',
        thread_id: 'dsh-architect',
        can_steer: false,
        can_stop: false,
        can_open_session: false,
      },
      {
        id: 'dsh-coder-1',
        name: 'coder-1',
        handle: 'coder-1',
        role: 'teammate',
        execution_kind: 'in_process_thread',
        harness: 'deepseek-harness',
        liveness: 'working',
        current_action: 'Implementing task router',
        thread_id: 'dsh-coder-1',
        can_steer: true,
        can_stop: true,
        can_open_session: false,
      },
      {
        id: 'dsh-coder-2',
        name: 'coder-2',
        handle: 'coder-2',
        role: 'teammate',
        execution_kind: 'in_process_thread',
        harness: 'deepseek-harness',
        liveness: 'working',
        current_action: 'Building DAG canvas',
        thread_id: 'dsh-coder-2',
        can_steer: true,
        can_stop: true,
        can_open_session: false,
      },
      {
        id: 'dsh-db-ops',
        name: 'db-ops',
        handle: 'db-ops',
        role: 'teammate',
        execution_kind: 'in_process_thread',
        harness: 'deepseek-harness',
        liveness: 'failed',
        current_action: 'Migration check',
        error_code: 'migration_failed',
        error_message: 'Missing status check constraint',
        thread_id: 'dsh-db-ops',
        can_steer: false,
        can_stop: false,
        can_open_session: false,
      },
      {
        id: 'dsh-qa-agent',
        name: 'qa-agent',
        handle: 'qa-agent',
        role: 'teammate',
        execution_kind: 'in_process_thread',
        harness: 'deepseek-harness',
        liveness: 'waiting_approval',
        current_action: 'Waiting for staging reset approval',
        thread_id: 'dsh-qa-agent',
        can_steer: true,
        can_stop: true,
        can_open_session: false,
      },
    ],
    tasks,
    handoffs: [
      {
        id: 'hm-1',
        from_id: 'dsh-qa-agent',
        from_handle: 'qa-agent',
        to_id: 'ses-lead',
        to_handle: 'captain',
        type: 'message',
        status: 'held',
        summary: 'Approve DB reset before regression?',
        message: 'Task #4 failed. Approve DB reset before running #7?',
        notify_when_idle: true,
        requires_approval: true,
        created_at: TS,
        decided_at: null,
      },
      {
        id: 'hm-2',
        from_id: 'dsh-architect',
        from_handle: 'architect',
        to_id: 'dsh-coder-1',
        to_handle: 'coder-1',
        type: 'message',
        status: 'delivered',
        summary: 'Contract frozen',
        message: 'Proceed with backend router.',
        notify_when_idle: false,
        requires_approval: false,
        created_at: TS,
        decided_at: TS,
      },
    ],
    capabilities: {
      has_agents: true,
      has_tasks: true,
      has_dag_edges: true,
      has_mailboxes: true,
    },
    counts: {
      total_agents: 5,
      active_agents: 2,
      waiting_approval: 1,
      stalled_agents: 0,
      crashed_agents: 0,
      completed_agents: 1,
      failed_agents: 1,
      pending_approvals: 2,
      total_tasks: 8,
      completed_tasks: 2,
    },
  };
}

const DSH_THREADS: SessionLogThread[] = [
  {
    schema: SESSION_LOG_SCHEMA,
    v: 1,
    thread_id: 'dsh-coder-1',
    parent_thread_id: 'ses-lead',
    spawned_by: null,
    agent: 'coder-1',
    nickname: 'coder-1',
    title: 'Implementing task router',
    created_at: TS,
    messages: [
      {
        schema: SESSION_LOG_SCHEMA,
        v: 1,
        message_id: 'm-c1',
        thread_id: 'dsh-coder-1',
        seq: 1,
        role: 'assistant',
        kind: 'turn',
        status: 'streaming',
        in_context: true,
        model: null,
        usage: null,
        finish: null,
        error: null,
        created_at: TS,
        completed_at: null,
        producer: { harness: 'deepseek-harness', harness_version: '1.0', adapter_version: '1.0' },
        blocks: [{ id: 'b1', type: 'text', text: 'Wiring team-tasks routes' }],
      },
    ],
  },
];

describe('MultiAgentDetailPanel progressive disclosure, TaskDagGraph & TeamActivityFeed', () => {
  test('Codex session without tasks or handoffs renders only the Agents tab', async () => {
    const codexProjection: MultiAgentProjection = {
      schema: MULTI_AGENT_PROJECTION_SCHEMA_VERSION,
      session_id: 'ses-codex',
      project_id: 'proj-1',
      generated_at: TS,
      agents: [buildDshProjection().agents[1]!],
      tasks: [],
      handoffs: [],
      capabilities: {
        has_agents: true,
        has_tasks: false,
        has_dag_edges: false,
        has_mailboxes: false,
      },
      counts: {
        total_agents: 1,
        active_agents: 1,
        waiting_approval: 0,
        stalled_agents: 0,
        crashed_agents: 0,
        completed_agents: 0,
        failed_agents: 0,
        pending_approvals: 0,
        total_tasks: 0,
        completed_tasks: 0,
      },
    };

    const { host } = await mount(
      createElement(MultiAgentDetailPanel, {
        projectId: 'proj-1',
        sessionId: 'ses-codex',
        projection: codexProjection,
      }),
    );

    const tabs = [...host.querySelectorAll('[data-slot="tabs-trigger"]')].map((el) => el.textContent?.trim());
    expect(tabs).toHaveLength(1);
    expect(tabs[0]).toContain('Agents');
    expect(host.textContent).not.toContain('Task Graph');
    expect(host.textContent).not.toContain('Activity');
  });

  test('dsh-agent-teams 8-node diamond DAG reveals 3 tabs, defaults to Graph with 70% wide split, drills in with <- Task Graph, and approves held message optimistically', async () => {
    const projection = buildDshProjection();
    const wideEvents: boolean[] = [];
    const approvedIds: string[] = [];

    const { host, rerender } = await mount(
      createElement(MultiAgentDetailPanel, {
        projectId: 'proj-1',
        sessionId: 'ses-lead',
        projection,
        threads: DSH_THREADS,
        onWideSplitChange: (wide) => wideEvents.push(wide),
        onApproveHeld: (handoff: PeerHandoffEvent) => {
          approvedIds.push(handoff.id);
        },
      }),
    );

    // 1. All 3 tabs are present
    const triggers = [...host.querySelectorAll('[data-slot="tabs-trigger"]')];
    expect(triggers).toHaveLength(3);
    expect(triggers[0]!.textContent).toContain('Agents');
    expect(triggers[1]!.textContent).toContain('Task Graph');
    expect(triggers[2]!.textContent).toContain('Activity');

    // Drill-in from Agents tab preserves "Team" breadcrumb
    const firstAgentButton = host.querySelector('[data-testid="multi-agent-row"] button');
    await act(async () => click(firstAgentButton));
    expect(host.querySelector('[data-testid="subagent-back-to-team"]')?.textContent).toContain('Team');
    await act(async () => click(host.querySelector('[data-testid="subagent-back-to-team"]')));

    // 2. Switch to Task Graph -> defaults to Graph view and signals 70% wide split
    const taskGraphTab = [...host.querySelectorAll('[data-slot="tabs-trigger"]')][1]!;
    await act(async () => click(taskGraphTab));
    const panelEl = host.querySelector('[data-testid="multi-agent-detail-panel"]');
    expect(panelEl?.getAttribute('data-wide-split')).toBe('true');
    expect(wideEvents.at(-1)).toBe(true);
    expect(host.querySelector('[data-testid="task-dag-graph"]')).not.toBeNull();
    expect(host.querySelectorAll('[data-testid="dag-task-node"]')).toHaveLength(8);
    expect(host.querySelectorAll('[data-edge-failed="true"]').length).toBeGreaterThan(0);

    // Record initial coordinates for zero-shift stability
    const initialCoords = [...host.querySelectorAll('[data-testid="dag-task-node"]')].map((n) => [
      n.getAttribute('data-task-id'),
      n.getAttribute('data-x'),
      n.getAttribute('data-y'),
    ]);

    // Mutate task #2 status in-place and rerender: coordinates must stay 100% identical
    const updatedProjection = buildDshProjection({ 2: 'completed' });
    await rerender(
      createElement(MultiAgentDetailPanel, {
        projectId: 'proj-1',
        sessionId: 'ses-lead',
        projection: updatedProjection,
        threads: DSH_THREADS,
        onWideSplitChange: (wide) => wideEvents.push(wide),
        onApproveHeld: (handoff: PeerHandoffEvent) => {
          approvedIds.push(handoff.id);
        },
      }),
    );

    const updatedCoords = [...host.querySelectorAll('[data-testid="dag-task-node"]')].map((n) => [
      n.getAttribute('data-task-id'),
      n.getAttribute('data-x'),
      n.getAttribute('data-y'),
    ]);
    expect(updatedCoords).toEqual(initialCoords);
    expect(
      host.querySelector('[data-testid="dag-task-node"][data-task-id="2"]')?.getAttribute('data-task-status'),
    ).toBe('completed');

    // Toggle to List view -> drops wide split
    await act(async () => click(host.querySelector('[data-testid="tasks-view-list"]')));
    expect(host.querySelector('[data-testid="multi-agent-detail-panel"]')?.getAttribute('data-wide-split')).toBe('false');
    await act(async () => click(host.querySelector('[data-testid="tasks-view-graph"]')));
    expect(host.querySelector('[data-testid="multi-agent-detail-panel"]')?.getAttribute('data-wide-split')).toBe('true');

    // 3. Click @coder-1 on task #2 -> opens LocalSubagentView with "Task Graph" breadcrumb
    await act(async () => click(host.querySelector('[data-testid="dag-owner-2"]')));
    expect(host.querySelector('[data-testid="local-subagent-view"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="subagent-back-to-team"]')?.textContent).toContain('Task Graph');
    expect(host.textContent).toContain('Wiring team-tasks routes');

    // Back returns to Task Graph
    await act(async () => click(host.querySelector('[data-testid="subagent-back-to-team"]')));
    expect(host.querySelector('[data-testid="task-dag-graph"]')).not.toBeNull();

    // 4. Switch to Activity tab -> HeldMessageCard is pinned, Approve transitions held -> delivered
    const activityTab = [...host.querySelectorAll('[data-slot="tabs-trigger"]')][2]!;
    await act(async () => click(activityTab));
    expect(host.querySelector('[data-testid="held-message-card"]')).not.toBeNull();

    const approveBtn = [...host.querySelectorAll('[data-testid="held-message-card"] button')].find(
      (btn) => btn.textContent?.trim() === 'Approve',
    );
    await act(async () => click(approveBtn));

    expect(approvedIds).toEqual(['hm-1']);
    expect(host.querySelector('[data-testid="held-message-card"]')).toBeNull();
    expect(
      host.querySelector('[data-handoff-id="hm-1"]')?.getAttribute('data-handoff-status'),
    ).toBe('delivered');
    expect(host.querySelector('[data-handoff-id="hm-1"]')?.textContent).toContain('Delivered');
  });

  test('tasks without depends_on default to List view instead of Graph', async () => {
    const flatProjection = buildDshProjection();
    flatProjection.tasks = flatProjection.tasks.slice(0, 2).map((t) => ({ ...t, depends_on: [] }));
    flatProjection.capabilities = { ...flatProjection.capabilities, has_dag_edges: false };

    const { host } = await mount(
      createElement(MultiAgentDetailPanel, {
        projectId: 'proj-1',
        sessionId: 'ses-lead',
        projection: flatProjection,
        initialTab: 'tasks',
      }),
    );

    expect(host.querySelector('[data-testid="task-dag-graph"]')).toBeNull();
    expect(host.textContent).toContain('Architecture contract');
    expect(host.querySelector('[data-testid="multi-agent-detail-panel"]')?.getAttribute('data-wide-split')).toBe('false');
  });

  test('syncs activeTab when initialTab prop changes and restores panelSplit to null on unmount', async () => {
    const projection = buildDshProjection();
    const panelValue: SessionPanelValue = {
      sessionId: 'ses-lead',
      projectId: 'proj-1',
      projectSessionId: 'ses-lead',
      files: [],
      context: { files: [], web: [], tools: [] },
      sources: [],
      apps: [],
      isSessionBusy: false,
      detail: null,
      terminalOpen: false,
      terminalSwap: false,
      openDetail: () => {},
      handleOpenOutput: () => {},
      closeDetail: () => {},
      openTerminal: () => {},
      closeTerminal: () => {},
      openBrowser: () => {},
      openFiles: () => {},
      openAudit: () => {},
      openReminders: () => {},
      openDesktop: () => {},
    };

    const renderWithTab = (initialTab: 'agents' | 'tasks' | 'activity') =>
      createElement(
        SessionPanelContext.Provider,
        { value: panelValue },
        createElement(MultiAgentDetailPanel, {
          projectId: 'proj-1',
          sessionId: 'ses-lead',
          projection,
          threads: DSH_THREADS,
          initialTab,
        }),
      );

    useKortixComputerStore.getState().setPanelSplit(null);
    const { host, rerender, unmount } = await mount(renderWithTab('agents'));

    expect(host.querySelector('[data-testid="multi-agent-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="task-dag-graph"]')).toBeNull();
    expect(useKortixComputerStore.getState().panelSplit).toBeNull();

    await rerender(renderWithTab('tasks'));
    expect(host.querySelector('[data-testid="task-dag-graph"]')).not.toBeNull();
    expect(useKortixComputerStore.getState().panelSplit).toBe(70);

    await rerender(renderWithTab('activity'));
    expect(host.querySelector('[data-testid="held-message-card"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="task-dag-graph"]')).toBeNull();
    expect(useKortixComputerStore.getState().panelSplit).toBeNull();

    await rerender(renderWithTab('tasks'));
    expect(host.querySelector('[data-testid="task-dag-graph"]')).not.toBeNull();
    expect(useKortixComputerStore.getState().panelSplit).toBe(70);

    await unmount();
    expect(useKortixComputerStore.getState().panelSplit).toBeNull();
  });

  test('approving and denying a teammate->teammate held message from the lead panel targets receiver to_id', async () => {
    const prevConfig = platformConfig();
    const requests: Array<{ url: string; method: string }> = [];
    const invalidatedKeys: unknown[] = [];
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const origInvalidate = queryClient.invalidateQueries.bind(queryClient);
    queryClient.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
      if (filters?.queryKey) invalidatedKeys.push(filters.queryKey);
      return origInvalidate(filters as never);
    }) as typeof queryClient.invalidateQueries;

    configureKortix({
      backendUrl: 'http://test.local',
      getToken: async () => 'tok',
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        requests.push({ url, method });
        if (method === 'GET' && url.includes('/peer-messages')) {
          return new Response(JSON.stringify({ messages: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const status = url.endsWith('/deny') ? 'denied' : 'delivered';
        return new Response(
          JSON.stringify({
            id: url.includes('hm-peer-deny') ? 'hm-peer-deny' : 'hm-peer-approve',
            project_id: 'proj-1',
            from_session_id: 'sess-worker-a',
            from_handle: 'worker-a',
            to_session_id: 'sess-worker-b',
            to_handle: 'worker-b',
            type: 'message',
            message: 'Peer handoff payload',
            summary: 'Peer handoff',
            status,
            notify_when_idle: false,
            created_at: TS,
            decided_at: TS,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    try {
      const projection: MultiAgentProjection = {
        ...buildDshProjection(),
        session_id: 'sess-lead',
        handoffs: [
          {
            id: 'hm-peer-approve',
            from_id: 'sess-worker-a',
            from_handle: 'worker-a',
            to_id: 'sess-worker-b',
            to_handle: 'worker-b',
            type: 'message',
            status: 'held',
            summary: 'Handoff 1',
            message: 'Please review schema changes.',
            notify_when_idle: false,
            requires_approval: true,
            created_at: TS,
            decided_at: null,
          },
          {
            id: 'hm-peer-deny',
            from_id: 'sess-worker-a',
            from_handle: 'worker-a',
            to_id: 'sess-worker-b',
            to_handle: 'worker-b',
            type: 'message',
            status: 'held',
            summary: 'Handoff 2',
            message: 'Please reset staging cache.',
            notify_when_idle: false,
            requires_approval: true,
            created_at: TS,
            decided_at: null,
          },
        ],
      };

      const { host } = await mount(
        createElement(MultiAgentDetailPanel, {
          projectId: 'proj-1',
          sessionId: 'sess-lead',
          projection,
          initialTab: 'activity',
        }),
        queryClient,
      );

      const firstCard = host.querySelector('[data-held-message="hm-peer-approve"]');
      const approveBtn = [...(firstCard?.querySelectorAll('button') ?? [])].find(
        (btn) => btn.textContent?.trim() === 'Approve',
      );
      await act(async () => click(approveBtn));

      const secondCard = host.querySelector('[data-held-message="hm-peer-deny"]');
      const denyBtn = [...(secondCard?.querySelectorAll('button') ?? [])].find(
        (btn) => btn.textContent?.trim() === 'Deny',
      );
      await act(async () => click(denyBtn));

      expect(requests.filter((r) => r.method === 'POST')).toEqual([
        {
          method: 'POST',
          url: 'http://test.local/workspaces/proj-1/sessions/sess-worker-b/peer-messages/hm-peer-approve/approve',
        },
        {
          method: 'POST',
          url: 'http://test.local/workspaces/proj-1/sessions/sess-worker-b/peer-messages/hm-peer-deny/deny',
        },
      ]);
      expect(invalidatedKeys).toContainEqual(qk.project.sessionAgents('proj-1', 'sess-worker-b'));
      expect(invalidatedKeys).toContainEqual(qk.project.sessionAgents('proj-1', 'sess-lead'));
    } finally {
      configureKortix(prevConfig);
    }
  });
});
