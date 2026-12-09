/**
 * The messages waiting to send, as the top section of the composer card
 * (design.md, "Thread additions"). Collapsed: one line, the count and the
 * first message. Expanded: one row per message with Send now (Try again on a
 * failed row) and Remove, the composer's 36pt round controls.
 */
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View, useWindowDimensions } from 'react-native';
import type { SessionPrompt, SessionPromptActions } from '@kortix/sdk';
import { COMPOSER_CONTROL_HIT_SLOP } from '@/components/kortix/composer';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Separator } from '@/components/ui/separator';
import { Text } from '@/components/ui/text';
import { CaretDownIcon, ClockIcon, WarningCircleIcon, XIcon } from '@/lib/icons';
import type { AvatarPerson } from '@/lib/session/participants';
import {
  queueHeaderLabel,
  queueRowCaption,
  queueRowSendLabel,
  queueRowText,
  type QueueTranslateFn,
} from '@/lib/session/queue-undo';
import { ParticipantAvatar } from './ParticipantAvatar';

interface QueuePanelProps {
  messages: SessionPrompt[];
  senderOf: (prompt: SessionPrompt) => AvatarPerson | null;
  actionsOf: (prompt: SessionPrompt) => SessionPromptActions;
  onRemove: (id: string) => Promise<void>;
  onSendNow: (id: string) => Promise<void>;
}

const rowText = (row: SessionPrompt, t: QueueTranslateFn) =>
  queueRowText(row.text, t) ||
  (row.attachments?.length
    ? t('session.queue.attachment', 'Attachment')
    : t('session.queue.message', 'Message'));

export function QueuePanel({
  messages,
  senderOf,
  actionsOf,
  onRemove,
  onSendNow,
}: QueuePanelProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  // One action at a time: a second tap before the first settles does nothing.
  const acting = useRef(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const { height } = useWindowDimensions();
  const failed = messages.filter((row) => row.state === 'failed');
  const head = failed[0] ?? messages[0];
  if (!head) return null;
  const label = queueHeaderLabel(messages.length, failed.length, t);
  const preview = rowText(head, t);
  const act = async (promptId: string, action: (id: string) => Promise<void>) => {
    if (acting.current) return;
    acting.current = true;
    setPendingId(promptId);
    try {
      await action(promptId);
    } finally {
      acting.current = false;
      setPendingId(null);
    }
  };

  return (
    <View>
      <Button
        variant="ghost"
        onPress={() => setExpanded((open) => !open)}
        accessibilityState={{ expanded }}
        accessibilityLabel={expanded ? label : `${label}. ${preview}`}
        accessibilityHint={
          expanded
            ? t('session.queue.hidesHint', 'Hides the queued messages')
            : t('session.queue.showsHint', 'Shows the queued messages')
        }
        className="h-11 w-full justify-start gap-2 rounded-2xl px-2">
        <Icon
          as={failed.length ? WarningCircleIcon : ClockIcon}
          size={16}
          className={failed.length ? 'text-destructive' : 'text-muted-foreground'}
        />
        <Text variant="small" className={failed.length ? 'text-destructive' : undefined}>
          {label}
        </Text>
        {/* The button's text color would win over the variant's. */}
        <Text variant="muted" numberOfLines={1} className="min-w-0 flex-1 text-muted-foreground">
          {expanded ? '' : preview}
        </Text>
        <Icon
          as={CaretDownIcon}
          size={14}
          className="text-muted-foreground"
          style={expanded ? { transform: [{ rotate: '180deg' }] } : undefined}
        />
      </Button>
      {expanded && (
        <ScrollView
          style={{ maxHeight: Math.min(240, height / 3) }}
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled">
          {messages.map((row, index) => {
            const sender = senderOf(row);
            const actions = actionsOf(row);
            const caption = queueRowCaption(row, t);
            const busy = pendingId === row.prompt_id;
            const sendLabel = queueRowSendLabel(row, t);
            const text = rowText(row, t);
            return (
              <View
                key={row.prompt_id}
                accessibilityLabel={t('session.queue.itemA11y', {
                  index: index + 1,
                  total: messages.length,
                  defaultValue: 'Queued message {{index}} of {{total}}',
                })}
                className="min-h-11 flex-row items-center gap-2 py-1 pl-2">
                {sender && <ParticipantAvatar person={sender} />}
                <View className={busy ? 'min-w-0 flex-1 opacity-50' : 'min-w-0 flex-1'}>
                  <Text variant="small" numberOfLines={2} className="leading-5">
                    {text}
                  </Text>
                  {caption && (
                    <Text
                      variant="muted"
                      numberOfLines={2}
                      className={row.state === 'failed' ? 'text-xs text-destructive' : 'text-xs'}>
                      {caption}
                    </Text>
                  )}
                </View>
                {actions.own && (
                  <Button
                    variant="secondary"
                    size="sm"
                    className="h-9 rounded-full"
                    hitSlop={COMPOSER_CONTROL_HIT_SLOP}
                    disabled={pendingId !== null}
                    accessibilityLabel={`${sendLabel}: ${text}`}
                    accessibilityHint={
                      row.state === 'failed' ? undefined : t('session.queue.sendsNextHint', 'Sends this message next')
                    }
                    onPress={() => void act(row.prompt_id, onSendNow)}>
                    <Text>{sendLabel}</Text>
                  </Button>
                )}
                {actions.removable && (
                  <Button
                    variant="ghost"
                    size="icon-md"
                    className="rounded-full"
                    hitSlop={COMPOSER_CONTROL_HIT_SLOP}
                    disabled={pendingId !== null}
                    accessibilityLabel={t('session.queue.removeA11y', {
                      text,
                      defaultValue: 'Remove from queue: {{text}}',
                    })}
                    onPress={() => void act(row.prompt_id, onRemove)}>
                    <Icon as={XIcon} size={16} className="text-muted-foreground" />
                  </Button>
                )}
              </View>
            );
          })}
        </ScrollView>
      )}
      <Separator className="mx-2 mt-1" />
    </View>
  );
}
