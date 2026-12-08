'use client';

import { ApiError, type Bot, type BotImessageHandle } from '@kortix/sdk';
import { useBotImessageHandles, useCreateBotImessagePairing, useRemoveBotImessageHandle } from '@kortix/sdk/react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { qrPath } from '../../internal/components/mobile-store-qr';
import { cn } from '../../lib/utils';
import { CopyButton } from '../../markdown/copy-button';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import Loading from '../../primitives/loading';
import { SettingsEmpty } from '../../primitives/settings-row';
import { errorToast, successToast } from '../../primitives/toast';
import { BOT_SETTINGS_CARD, BOT_SETTINGS_ROW, BotSettingsRow, BotSettingsSection } from './bot-settings-section';

/**
 * The QR code's tile and ink: dark modules on white in both themes, because
 * phone cameras read dark-on-light reliably and many scanners reject an
 * inverted code (`MobileStoreQr` draws its code the same way).
 */
const QR_TILE = 'size-44 shrink-0 rounded-md border bg-white p-3';
const QR_INK = '#000';

/** Messages opens an `sms:` link only on Apple devices (the same check as `bot-view.tsx`). */
const isApple = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** The API answers 403 `feature_disabled` when `kortix_bot` is off, and 404 `imessage_unavailable` when the server has no iMessage provider. */
const unavailable = (error: unknown) => error instanceof ApiError && (error.code === 'feature_disabled' || error.code === 'imessage_unavailable');

/** The pairing text inside `sms:<line>&body=<text>` (the message Messages opens with); the bare code when the link has none. */
function pairingMessage(smsUrl: string, code: string): string {
  const at = smsUrl.indexOf('body=');
  if (at < 0) return code;
  try {
    return decodeURIComponent(smsUrl.slice(at + 'body='.length)) || code;
  } catch {
    return code;
  }
}

/** Whole minutes left until `expiresAt`, rounded up; 0 once it has passed. */
const minutesLeft = (expiresAt: string, now: number) => Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 60_000));

/**
 * The iMessage pane (flag `kortix_bot`, shown when the server has an iMessage
 * provider): connect the caller's phone to the Bot. Opening the pane issues one
 * pairing code; the code and the line show as their own rows, each with a copy
 * button. "Open Messages" (Apple devices only) sends it from this device; the
 * QR code sends it from an iPhone. A code works for 15 minutes; the pane
 * counts the minutes down and issues a new one when it runs out. Below: the
 * caller's connected numbers, re-read every 2 s while the pane is open. A
 * number that appears while the pane is open is announced, and a new code
 * replaces the used one. Disconnect asks first.
 */
export function BotSettingsImessage({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.settings');
  const tBot = useTranslations('botPage');
  const locale = useLocale();
  const id = useId();
  const pair = useCreateBotImessagePairing(projectId, bot.bot_id);
  const handles = useBotImessageHandles(projectId, bot.bot_id, { poll: true });
  const remove = useRemoveBotImessageHandle(projectId, bot.bot_id);
  const [qrOpen, setQrOpen] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // One code per opening. The ref keeps StrictMode's second effect run from issuing a second code.
  const issued = useRef(false);
  const { mutate } = pair;
  // A new code restarts the clock: a `now` from before it was issued reads one minute too many.
  const issue = useCallback(() => mutate(undefined, { onSuccess: () => setNow(Date.now()) }), [mutate]);
  useEffect(() => {
    if (issued.current) return;
    issued.current = true;
    issue();
  }, [issue]);

  const pairing = pair.data;
  // Idle is the first render, before the effect issues the code: a spinner, not the failure line.
  const issuing = pair.isIdle || pair.isPending;
  const qr = useMemo(() => (pairing ? qrPath(pairing.qr_url) : null), [pairing]);
  const minutes = pairing ? minutesLeft(pairing.expires_at, now) : 0;
  const expired = !!pairing && minutes === 0;

  // The clock: one tick each time the minute count changes, so "Expires in" stays true.
  useEffect(() => {
    if (!pairing || expired) return;
    const left = Date.parse(pairing.expires_at) - Date.now();
    const timer = setTimeout(() => setNow(Date.now()), (left % 60_000 || 60_000) + 50);
    return () => clearTimeout(timer);
  }, [pairing, expired, now]);

  // An expired code is replaced once, while the pane is open.
  const renewedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!expired || !pairing || pair.isPending || renewedFor.current === pairing.code) return;
    renewedFor.current = pairing.code;
    issue();
  }, [expired, pairing, pair.isPending, issue]);

  // A number that appears while the pane is open has used the code: say so, and issue a fresh one.
  // A refused disconnect puts its number back: that return is not a new connection.
  const known = useRef<Set<string> | null>(null);
  const disconnecting = useRef(new Set<string>());
  useEffect(() => {
    const list = handles.data?.handles;
    if (!list) return;
    const before = known.current;
    known.current = new Set(list.map((entry) => entry.handle));
    if (!before) return;
    const added = list.filter((entry) => !before.has(entry.handle) && !disconnecting.current.delete(entry.handle));
    if (added.length === 0) return;
    for (const entry of added) successToast(t('imessageConnected', { handle: entry.handle, name: bot.name }));
    issue();
  }, [handles.data, bot.name, t, issue]);

  const day = (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(iso));

  if (unavailable(pair.error) || unavailable(handles.error) || handles.data?.available === false) {
    return <p className="text-muted-foreground text-sm">{t('imessageUnavailable')}</p>;
  }

  const disconnect = (handle: string) => {
    setConfirming(null);
    disconnecting.current.add(handle);
    // Optimistic: the row leaves at once; a refusal puts it back.
    remove.mutate(handle, {
      onSuccess: () => {
        disconnecting.current.delete(handle);
        successToast(t('imessageRemoved', { handle }));
      },
      onError: () => errorToast(t('imessageRemoveFailed', { handle })),
    });
  };

  const list: BotImessageHandle[] = handles.data?.handles ?? [];
  const text = pairing ? pairingMessage(pairing.sms_url, pairing.code) : '';
  const ready = !!pairing && !issuing && !expired;
  return (
    <div className="space-y-6">
      <BotSettingsSection
        title={t('imessageConnect')}
        action={
          ready ? (
            <span className="text-muted-foreground text-xs tabular-nums">{t('imessageExpiresIn', { minutes })}</span>
          ) : null
        }
      >
        <div aria-busy={issuing || undefined}>
          {pair.isError && !issuing ? (
            <div className={BOT_SETTINGS_CARD}>
              <BotSettingsRow label={t('imessagePairFailed')}>
                <Button variant="secondary" size="sm" onClick={issue}>
                  {t('imessageNewCode')}
                </Button>
              </BotSettingsRow>
            </div>
          ) : !ready || !pairing ? (
            // The rows' own height (code and line), so nothing moves when the code arrives.
            <div className={cn(BOT_SETTINGS_CARD, 'flex h-28 items-center justify-center')}>
              <Loading className="size-5" />
            </div>
          ) : (
            <div className={BOT_SETTINGS_CARD}>
              <BotSettingsRow label={t('imessageCode')}>
                <span className="text-foreground font-mono text-lg tracking-[0.2em] tabular-nums">{pairing.code}</span>
                <CopyButton code={text} label={t('imessageCopyMessage')} />
              </BotSettingsRow>
              <BotSettingsRow label={t('imessageTextTo')}>
                <span className="text-foreground font-mono text-sm tabular-nums">{pairing.line_handle}</span>
                <CopyButton code={pairing.line_handle} label={t('imessageCopyLine')} />
              </BotSettingsRow>
              {isApple ? (
                <BotSettingsRow label={t('imessageThisDevice')} description={t('imessageThisDeviceHint')}>
                  <Button asChild variant="secondary" size="sm">
                    <a href={pairing.sms_url}>{t('imessageOpenMessages')}</a>
                  </Button>
                </BotSettingsRow>
              ) : null}
              <BotSettingsRow label={t('imessageIphone')} description={t('imessageIphoneHint')}>
                <Button
                  variant="secondary"
                  size="sm"
                  aria-expanded={qrOpen}
                  aria-controls={`${id}-qr`}
                  onClick={() => setQrOpen((open) => !open)}
                >
                  {qrOpen ? t('imessageHideQr') : t('imessageShowQr')}
                </Button>
              </BotSettingsRow>
              {qrOpen && qr ? (
                <div id={`${id}-qr`} className="flex justify-center px-4 py-6">
                  <div className={QR_TILE}>
                    <svg
                      viewBox={`0 0 ${qr.size} ${qr.size}`}
                      className="size-full"
                      shapeRendering="crispEdges"
                      role="img"
                      aria-label={t('imessageQrLabel', { name: bot.name })}
                    >
                      <path d={qr.d} fill={QR_INK} />
                    </svg>
                  </div>
                </div>
              ) : null}
            </div>
          )}
          {ready ? <p className="text-muted-foreground mt-2 text-xs text-pretty">{t('imessageManual', { text })}</p> : null}
        </div>
      </BotSettingsSection>

      <BotSettingsSection title={t('imessageNumbers')} labelId={`${id}-numbers`}>
        {handles.isLoading ? (
          <div aria-busy className="flex justify-center py-2">
            <Loading className="size-4" />
          </div>
        ) : handles.isError && !handles.data ? (
          <div className={BOT_SETTINGS_CARD}>
            <BotSettingsRow label={t('imessageNumbersLoadFailed')}>
              <Button variant="secondary" size="sm" onClick={() => void handles.refetch()}>
                {tBot('tryAgain')}
              </Button>
            </BotSettingsRow>
          </div>
        ) : list.length === 0 ? (
          <SettingsEmpty>{t('imessageNumbersEmpty')}</SettingsEmpty>
        ) : (
          <ul className={BOT_SETTINGS_CARD} aria-labelledby={`${id}-numbers`}>
            {list.map((entry) => (
              <li key={entry.handle} className={BOT_SETTINGS_ROW}>
                <div className="min-w-0 flex-1">
                  <p className="text-foreground truncate font-mono text-sm leading-tight tabular-nums">{entry.handle}</p>
                  <p className="text-muted-foreground mt-1 text-xs leading-tight">
                    {entry.last_message_at
                      ? t('imessageLastText', { date: day(entry.last_message_at) })
                      : t('imessageConnectedOn', { date: day(entry.created_at) })}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  className="shrink-0"
                  aria-label={t('imessageDisconnectLabel', { handle: entry.handle })}
                  onClick={() => setConfirming(entry.handle)}
                >
                  {t('imessageDisconnect')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </BotSettingsSection>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => (open ? undefined : setConfirming(null))}
        title={t('imessageDisconnectTitle', { handle: confirming ?? '' })}
        description={t('imessageDisconnectDescription', { name: bot.name })}
        confirmLabel={t('imessageDisconnect')}
        confirmVariant="destructive"
        onConfirm={() => {
          if (confirming) disconnect(confirming);
        }}
      />
    </div>
  );
}
