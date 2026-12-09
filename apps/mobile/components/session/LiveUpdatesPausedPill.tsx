/**
 * LiveUpdatesPausedPill — "Live updates paused · Reconnect" (COR-144). A bar
 * directly above the chat input, drawn as the composer card, the same look and
 * slot as `SandboxHealthPill`. `SessionPage` shows it when the thread's live
 * stream stopped (gave up, a 401/403, or no connection for
 * `STREAM_STALLED_MS`) and the sandbox itself is reachable; an unreachable
 * sandbox shows `SandboxHealthPill` instead. Hidden while offline: the global
 * "No internet connection" banner already says why.
 *
 * Reconnect restarts the stream at once (`useStreamHealthStore.reconnect` →
 * the SDK's `notifyHostSignal('retry')`), past any backoff or park.
 */


import { useTranslation } from 'react-i18next';
import { ArrowClockwiseIcon } from '@/lib/icons';
import { haptics } from '@/lib/haptics';
import { useOnlineStatus } from '@/lib/network/use-online-status';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import { ComposerStatusAction, ComposerStatusPill } from './ComposerStatusPill';

interface LiveUpdatesPausedPillProps {
  onReconnect: () => void;
}

export function LiveUpdatesPausedPill({ onReconnect }: LiveUpdatesPausedPillProps) {
  const { t } = useTranslation();
  const online = useOnlineStatus();
  const orange = THEME.accent[useTone()].orange;
  if (!online) return null;

  const handleReconnect = () => {
    haptics.tap();
    onReconnect();
  };

  return (
    <ComposerStatusPill
      accessibilityLiveRegion="polite"
      dotColor={orange}
      label={t('session.liveUpdates.paused', 'Live updates paused')}
      actions={
        <ComposerStatusAction
          icon={ArrowClockwiseIcon}
          label={t('session.liveUpdates.reconnect', 'Reconnect')}
          accessibilityLabel={t('session.liveUpdates.reconnectA11y', 'Reconnect live updates')}
          onPress={handleReconnect}
        />
      }
    />
  );
}
