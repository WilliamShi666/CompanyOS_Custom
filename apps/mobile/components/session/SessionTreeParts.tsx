/**
 * SessionTreeParts — the pieces the drawer and the Sessions page share to show
 * a server-nested session list (KRTX-639):
 *
 * - `StarterLabel`: who started the run (`sessionStarter`): a glyph for an
 *   automated starter (schedule, webhook, channel, API key), the name for a
 *   member. No robot emoji.
 * - `ExpandControl`: the child count, as the toggle. It toggles a parent's
 *   children. Its own hit target, so a tap never opens the session.
 * - `SessionChildren`: one parent's children, loaded 20 at a time
 *   (`useSessionChildren`), with "Show more". Nothing loads while collapsed
 *   (the caller mounts it only for an expanded parent).
 *
 * Layout rules: apps/mobile/design.md → Project sidebar → Nesting and starters.
 */

import * as React from 'react';
import { Pressable, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { CountBadge } from '@/components/kortix/count-badge';
import { Text } from '@/components/ui/text';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { haptics } from '@/lib/haptics';
import {
  ChatCircleIcon,
  ClockIcon,
  EnvelopeIcon,
  KeyIcon,
  LightningIcon,
  WebhooksLogoIcon,
  type AppIcon,
} from '@/lib/icons';
import { SlackIcon } from '@/components/icons/slack-icon';
import { useSessionChildren } from '@/lib/projects/hooks';
import type { ProjectSession } from '@/lib/projects/projects-client';
import { sessionDisplayTitle } from '@/lib/session/session-list';
import type { SessionStarter, StarterIcon } from '@/lib/session/session-tree';

// Slack is drawn with its own four-color mark (`SlackIcon`), as on web.
const STARTER_ICONS: Record<Exclude<NonNullable<StarterIcon>, 'slack'>, AppIcon> = {
  clock: ClockIcon,
  webhook: WebhooksLogoIcon,
  lightning: LightningIcon,
  envelope: EnvelopeIcon,
  chat: ChatCircleIcon,
  key: KeyIcon,
};

/** One muted line: [glyph] label. */
export function StarterLabel({ starter }: { starter: SessionStarter }) {
  const { t } = useTranslation();
  return (
    <View
      className="flex-row items-center gap-1"
      accessible
      accessibilityLabel={t('session.tree.startedByLabel', {
        defaultValue: 'Started by {{label}}',
        label: starter.label,
      })}>
      {starter.icon === 'slack' ? (
        <SlackIcon size={12} />
      ) : starter.icon ? (
        <Icon as={STARTER_ICONS[starter.icon]} size={12} className="text-muted-foreground" />
      ) : null}
      <Text variant="muted" style={{ fontSize: 13, lineHeight: 17 }} numberOfLines={1} className="shrink">
        {starter.label}
      </Text>
    </View>
  );
}

/** The child count, as the toggle (no caret, as on web); tap toggles the parent's children. */
export function ExpandControl({
  count,
  expanded,
  onToggle,
  title,
}: {
  count: number;
  expanded: boolean;
  onToggle: () => void;
  /** The parent's title, for the screen reader. */
  title: string;
}) {
  const { t } = useTranslation();
  const action = expanded ? t('session.tree.collapseCap', 'Collapse') : t('session.tree.expandCap', 'Expand');
  return (
    <Pressable
      onPress={() => {
        haptics.selection();
        onToggle();
      }}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={t('session.tree.toggleSubAgentsA11y', {
        count,
        action,
        title,
        defaultValue_one: '{{action}} {{count}} sub-agent session of {{title}}',
        defaultValue_other: '{{action}} {{count}} sub-agent sessions of {{title}}',
      })}
      accessibilityState={{ expanded }}
      className="flex-row items-center gap-1 rounded-sm px-1 py-0.5 active:bg-foreground/5">
      <CountBadge
        count={count}
        textClassName={expanded ? 'text-foreground' : 'text-muted-foreground'}
        className={expanded ? 'bg-foreground/[0.12]' : undefined}
      />
    </Pressable>
  );
}

export interface SessionChildrenProps {
  projectId: string;
  parent: ProjectSession;
  /** The active search text: narrows the children to the ones it matched. */
  q?: string;
  /** Renders one child row. `trunkBelow` is true while a later row (or "Show more") follows. */
  renderChild: (child: ProjectSession, trunkBelow: boolean) => React.ReactNode;
  /** Left inset of "Show more", on the children's edge. */
  moreInset?: number;
  /** Loaders draw only while this surface is in front. */
  showLoader?: boolean;
}

export function SessionChildren({ projectId, parent, q, renderChild, moreInset = 0, showLoader = true }: SessionChildrenProps) {
  const { t } = useTranslation();
  const query = useSessionChildren(projectId, parent.session_id, { q });
  const { sessions, hasNextPage, isFetchingNextPage, isPending, isError, fetchNextPage, refetch } = query;

  if (isPending && !isError) {
    return (
      <View className="items-center py-2" accessibilityLabel={t('session.tree.loadingSubAgents', 'Loading sub-agent sessions')}>
        {showLoader ? <KortixLoader size="small" /> : null}
      </View>
    );
  }
  if (sessions.length === 0) {
    return isError ? (
      <View className="items-start px-4 py-1" style={{ marginLeft: moreInset }}>
        <Button variant="ghost" size="sm" onPress={() => void refetch()}>
          <Text>{t('session.tree.couldNotLoadRetry', "Couldn't load. Try again")}</Text>
        </Button>
      </View>
    ) : null;
  }
  return (
    <View>
      {sessions.map((child, index) =>
        renderChild(child, hasNextPage || index < sessions.length - 1)
      )}
      {hasNextPage ? (
        <View style={{ marginLeft: moreInset }} className="items-start px-2 py-1">
          <Button
            variant="ghost"
            size="sm"
            disabled={isFetchingNextPage}
            onPress={() => {
              haptics.tap();
              void fetchNextPage();
            }}
            accessibilityLabel={t('session.tree.showMoreSubAgentsA11y', {
              defaultValue: 'Show more sub-agent sessions of {{title}}',
              title: sessionDisplayTitle(parent),
            })}>
            <Text>{isFetchingNextPage ? t('session.tree.loading', 'Loading…') : t('session.drawer.showMore', 'Show more')}</Text>
          </Button>
        </View>
      ) : null}
    </View>
  );
}
