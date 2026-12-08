import { expect, mock, test } from 'bun:test';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';
import { sessionApprovals } from '@/lib/session/session-approvals';
import type { SessionAudit } from '@kortix/sdk';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const host = (tag: string) => (props: React.PropsWithChildren<Record<string, unknown>>) =>
  React.createElement(tag, props, props.children);
mock.module('react-native', () => ({ View: host('view') }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/components/ui/icon', () => ({ Icon: host('icon') }));
mock.module('@/components/ui/skeleton', () => ({ Skeleton: host('skeleton') }));
mock.module('@/components/diff/PatchDiffView', () => ({ fileStatusMeta: () => ({}) }));
mock.module('@/components/kortix/settings-list', () => ({ SettingsGroup: host('group'), SettingsRow: host('row') }));
mock.module('@/lib/icons', () => ({ ClockIcon: host('clock') }));
mock.module('@/lib/utils/open-link', () => ({ openLink() {}, openExternalLink() {} }));
const { ReviewBody } = await import('./ReviewItemBody');

const audit: SessionAudit = {
  session_id: 'synthetic-session', agent: null, count: 1,
  actions: [{
    execution_id: 'synthetic-draft', action: 'gmail.send_draft', connector_id: null,
    status: 'pending_approval', risk: 'write', acted_by: null, acted_by_email: null,
    resolved_by: null, resolved_by_email: null, resolved_at: null,
    at: '2026-12-01T00:00:00Z', can_resolve: true,
    result_summary: { args_preview: { draft_id: 'opaque-draft' }, resolved_error: 'unavailable' },
  }],
};

for (const authorized of [true, false]) {
  test(`real review body preserves provider failure context; authorized=${authorized}`, async () => {
    const [item] = sessionApprovals({ ...audit, actions: audit.actions.map((action) => ({ ...action, can_resolve: authorized })) }, 'synthetic-project', audit.session_id);
    let tree: ReactTestRenderer | undefined;
    await act(async () => {
      tree = create(<ReviewBody projectId="synthetic-project" item={item} actionable={authorized}
        onAnswer={() => {}} diff={undefined} diffLoading={false} diffFailed={false}
        onRetryDiff={() => {}} onOpenFile={() => {}} isDark={false} />);
    });
    const rendered = JSON.stringify(tree?.toJSON());
    if (authorized) {
      expect(rendered).toContain("Couldn't load the draft. Review the agent's description carefully.");
      expect(rendered).toContain('opaque-draft');
    } else {
      expect(rendered).not.toContain("Couldn't load the draft");
      expect(rendered).not.toContain('opaque-draft');
      expect(rendered).toContain('You do not have access');
    }
  });
}
