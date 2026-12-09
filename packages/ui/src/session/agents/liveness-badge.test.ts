import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AGENT_LIVENESS_STATES,
  MULTI_AGENT_PROJECTION_SCHEMA_VERSION,
  SESSION_LOG_SCHEMA,
  type AgentLivenessState,
  type MultiAgentProjection,
  type SessionLogThread,
} from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { STATUS_DOT, STATUS_TEXT } from '../../primitives/status';
import { TooltipProvider } from '../../primitives/tooltip';
import { IntlTestProvider } from '../../test-utils/intl';
import {
  formatLivenessDuration,
  groupAgentsByUrgency,
  LIVENESS_DISPLAY,
  LivenessBadge,
  livenessDisplayMeta,
  livenessUrgencyGroup,
} from './liveness-badge';
import { executionKindLabel, MultiAgentDetailPanel } from './multi-agent-detail-panel';

const extraEn = JSON.parse(
  readFileSync(
    join(import.meta.dir, '../../../../../apps/web/translations/en.json'),
    'utf8',
  ),
) as Record<string, unknown>;

function wrap(node: ReactNode) {
  return createElement(
    IntlTestProvider,
    { locale: 'en', messages: extraEn as never, onError: () => {}, children: null },
    createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      createElement(TooltipProvider, null, node),
    ),
  );
}

describe('7-state liveness mappings and badge', () => {
  test('maps every canonical AgentLivenessState to @kortix/ui/status tones and urgency', () => {
    expect(Object.keys(LIVENESS_DISPLAY).sort()).toEqual([...AGENT_LIVENESS_STATES].sort());

    expect(livenessDisplayMeta('working')).toMatchObject({
      tone: 'success',
      urgency: 'working',
      textClass: STATUS_TEXT.success,
      dotClass: STATUS_DOT.success,
    });
    expect(livenessDisplayMeta('waiting_approval')).toMatchObject({
      tone: 'warning',
      urgency: 'needs_attention',
      textClass: STATUS_TEXT.warning,
      dotClass: STATUS_DOT.warning,
    });
    expect(livenessDisplayMeta('stalled')).toMatchObject({
      tone: 'warning',
      urgency: 'needs_attention',
      textClass: STATUS_TEXT.warning,
      dotClass: STATUS_DOT.warning,
    });
    expect(livenessDisplayMeta('crashed')).toMatchObject({
      tone: 'destructive',
      urgency: 'needs_attention',
      textClass: STATUS_TEXT.destructive,
      dotClass: STATUS_DOT.destructive,
    });
    expect(livenessDisplayMeta('failed')).toMatchObject({
      tone: 'destructive',
      urgency: 'needs_attention',
      textClass: STATUS_TEXT.destructive,
      dotClass: STATUS_DOT.destructive,
    });
    expect(livenessDisplayMeta('starting')).toMatchObject({
      tone: 'neutral',
      urgency: 'working',
      textClass: STATUS_TEXT.neutral,
      dotClass: STATUS_DOT.neutral,
    });
    expect(livenessDisplayMeta('completed')).toMatchObject({
      tone: 'neutral',
      urgency: 'completed',
      textClass: STATUS_TEXT.neutral,
      dotClass: STATUS_DOT.neutral,
    });
  });

  test('groupAgentsByUrgency buckets Needs attention -> Working -> Completed and orders deterministically', () => {
    const items: Array<{ id: string; liveness: AgentLivenessState }> = [
      { id: 'a-done', liveness: 'completed' },
      { id: 'a-start', liveness: 'starting' },
      { id: 'a-fail', liveness: 'failed' },
      { id: 'a-stall', liveness: 'stalled' },
      { id: 'a-work', liveness: 'working' },
      { id: 'a-crash', liveness: 'crashed' },
      { id: 'a-wait', liveness: 'waiting_approval' },
    ];
    for (const item of items) {
      expect(['needs_attention', 'working', 'completed']).toContain(livenessUrgencyGroup(item.liveness));
    }
    const grouped = groupAgentsByUrgency(items);
    expect(grouped.needs_attention.map((i) => i.id)).toEqual(['a-wait', 'a-stall', 'a-crash', 'a-fail']);
    expect(grouped.working.map((i) => i.id)).toEqual(['a-work', 'a-start']);
    expect(grouped.completed.map((i) => i.id)).toEqual(['a-done']);
  });

  test('LivenessBadge renders tabular-nums elapsed and stalled quiet hint across all 7 states', () => {
    expect(formatLivenessDuration(90_000)).toBe('1m');
    expect(formatLivenessDuration(3_720_000)).toBe('1h 02m');

    for (const state of AGENT_LIVENESS_STATES) {
      const html = renderToStaticMarkup(
        wrap(createElement(LivenessBadge, { state, durationMs: 45_000 })),
      );
      expect(html).toContain(`data-liveness="${state}"`);
      expect(html).toContain('tabular-nums');
      expect(html).not.toContain('sr-only');
      if (state === 'stalled') expect(html).toContain('quiet 45s');
      else expect(html).toContain('45s');
    }
  });
});

describe('MultiAgentDetailPanel Phase 1 Agents tab and ExternalWorkerView fallback', () => {
  const nowIso = (offsetMs: number) => new Date(Date.now() - offsetMs).toISOString();

  const baseProjection: MultiAgentProjection = {
    schema: MULTI_AGENT_PROJECTION_SCHEMA_VERSION,
    session_id: 'ses-lead',
    project_id: 'proj-1',
    generated_at: nowIso(0),
    agents: [
      {
        id: 'agent-wait',
        child_session_id: 'ses-wait',
        parent_id: 'ses-lead',
        name: 'reviewer',
        handle: 'reviewer',
        role: 'subagent',
        execution_kind: 'cloud_session',
        liveness: 'waiting_approval',
        current_action: 'Waiting on push permission',
        current_tool: 'bash',
        working_since: nowIso(30_000),
        last_activity_at: nowIso(5_000),
        error_code: null,
        error_message: null,
        can_steer: true,
        can_stop: true,
        can_open_session: true,
      },
      {
        id: 'agent-work',
        child_session_id: 'ses-work',
        parent_id: 'ses-lead',
        name: 'builder',
        handle: 'builder',
        role: 'subagent',
        execution_kind: 'in_process_thread',
        liveness: 'working',
        current_action: 'Running targeted tests',
        current_tool: 'bash',
        working_since: nowIso(12_000),
        last_activity_at: nowIso(1_000),
        error_code: null,
        error_message: null,
        can_steer: true,
        can_stop: true,
        can_open_session: false,
      },
      {
        id: 'agent-done',
        child_session_id: 'ses-done',
        parent_id: 'ses-lead',
        name: 'planner',
        handle: 'planner',
        role: 'subagent',
        execution_kind: 'local_subagent',
        liveness: 'completed',
        current_action: 'Finished plan',
        current_tool: null,
        working_since: nowIso(60_000),
        last_activity_at: nowIso(40_000),
        error_code: null,
        error_message: null,
        can_steer: false,
        can_stop: false,
        can_open_session: true,
      },
    ],
    tasks: [],
    handoffs: [],
    capabilities: {
      has_agents: true,
      has_tasks: false,
      has_dag_edges: false,
      has_mailboxes: false,
    },
    counts: {
      total_agents: 3,
      active_agents: 2,
      waiting_approval: 1,
      stalled_agents: 0,
      crashed_agents: 0,
      completed_agents: 1,
      failed_agents: 0,
      pending_approvals: 1,
      total_tasks: 0,
      completed_tasks: 0,
    },
  };

  test('renders Agents tab with urgency groups and execution_kind hints', () => {
    const html = renderToStaticMarkup(
      wrap(
        createElement(MultiAgentDetailPanel, {
          projectId: 'proj-1',
          sessionId: 'ses-lead',
          projection: baseProjection,
        }),
      ),
    );
    expect(html).toContain('Team');
    expect(html).toContain('Agents');
    expect(html).toContain('Needs attention');
    expect(html).toContain('Working');
    expect(html).toContain('Completed');
    expect(html).toContain('Cloud sandbox');
    expect(html).toContain('In-process');
    expect(executionKindLabel('external_worker')).toBe('External worker');
  });

  test('renders ExternalWorkerView with <- Team breadcrumb when external_worker agent is selected', () => {
    const extProjection: MultiAgentProjection = {
      ...baseProjection,
      agents: [
        {
          ...baseProjection.agents[0]!,
          id: 'ext-1',
          child_session_id: null,
          name: 'ci-runner',
          execution_kind: 'external_worker' as never,
          liveness: 'stalled',
          current_action: 'Awaiting webhook callback',
          can_open_session: false,
        },
      ],
    };
    const html = renderToStaticMarkup(
      wrap(
        createElement(MultiAgentDetailPanel, {
          projectId: 'proj-1',
          sessionId: 'ses-lead',
          projection: extProjection,
          initialAgentId: 'ext-1',
        }),
      ),
    );
    expect(html).toContain('data-testid="external-worker-view"');
    expect(html).toContain('data-testid="subagent-back-to-team"');
    expect(html).toContain('Team');
    expect(html).toContain('External worker');
    expect(html).toContain('Awaiting webhook callback');
  });

  test('renders design-system-compliant Team header, ButtonGroup, and borderless roster rows', () => {
    const html = renderToStaticMarkup(
      wrap(
        createElement(MultiAgentDetailPanel, {
          projectId: 'proj-1',
          sessionId: 'ses-lead',
          projection: baseProjection,
        }),
      ),
    );
    expect(html).toContain('<h2 class="text-foreground truncate text-sm font-medium">Team</h2>');
    expect(html).not.toContain('font-semibold');
    expect(html).toContain('data-slot="button-group"');
    expect(html).toContain('duration-fast');
    const rowTags = html.match(/<li[^>]*data-testid="multi-agent-row"[^>]*>/g) ?? [];
    expect(rowTags.length).toBeGreaterThan(0);
    for (const tag of rowTags) {
      expect(tag).not.toContain('border-b');
      expect(tag).not.toContain('last:border-b-0');
    }
  });

  test('renders LocalSubagentView with thread messages instead of SubagentPanel for in_process_thread and local_subagent', () => {
    const inProcessProjection: MultiAgentProjection = {
      ...baseProjection,
      agents: [
        {
          ...baseProjection.agents[1]!,
          id: 'claude-task:t-1',
          child_session_id: null,
          thread_id: 'claude-task:t-1',
          execution_kind: 'in_process_thread',
          liveness: 'working',
          current_action: 'Inspecting workspace',
          current_tool: 'grep',
        },
        {
          ...baseProjection.agents[2]!,
          id: 'local-1',
          child_session_id: 'codex-agent:should-not-open-cloud',
          thread_id: 'codex-agent:c-1',
          execution_kind: 'local_subagent',
          liveness: 'working',
        },
      ],
    };
    const threads: SessionLogThread[] = [
      {
        schema: SESSION_LOG_SCHEMA,
        v: 1,
        thread_id: 'claude-task:t-1',
        parent_thread_id: 'root',
        spawned_by: null,
        agent: 'builder',
        title: 'Inspecting workspace',
        created_at: nowIso(15_000),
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
            created_at: nowIso(10_000),
            completed_at: null,
            producer: { harness: 'claude-code', harness_version: '1.0', adapter_version: '1.0' },
            blocks: [{ id: 'b1', type: 'text', text: 'Scanning src/session files' }],
          },
        ],
      },
    ];

    const inProcessHtml = renderToStaticMarkup(
      wrap(
        createElement(MultiAgentDetailPanel, {
          projectId: 'proj-1',
          sessionId: 'ses-lead',
          projection: inProcessProjection,
          threads,
          initialAgentId: 'claude-task:t-1',
          onSteerAgent: () => {},
        }),
      ),
    );
    expect(inProcessHtml).toContain('data-testid="local-subagent-view"');
    expect(inProcessHtml).toContain('data-testid="subagent-back-to-team"');
    expect(inProcessHtml).toContain('data-testid="liveness-badge"');
    expect(inProcessHtml).toContain('Inspecting workspace');
    expect(inProcessHtml).toContain('grep');
    expect(inProcessHtml).toContain('Scanning src/session files');
    expect(inProcessHtml).toContain('Steer builder');
    expect(inProcessHtml).not.toContain('data-testid="subagent-panel"');

    const localHtml = renderToStaticMarkup(
      wrap(
        createElement(MultiAgentDetailPanel, {
          projectId: 'proj-1',
          sessionId: 'ses-lead',
          projection: inProcessProjection,
          initialAgentId: 'local-1',
        }),
      ),
    );
    expect(localHtml).toContain('data-testid="local-subagent-view"');
    expect(localHtml).not.toContain('data-testid="subagent-panel"');
  });
});
