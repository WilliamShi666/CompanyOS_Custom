/**
 * The connect-this-computer sheets, drawn in the panel slot above the input
 * like `/status`: the one-time offer at boot, and `/computer`.
 */

import { useKeyboard, usePaste } from '@opentui/react';

import { matchesBinding } from '../../keymap.ts';
import { theme } from '../../theme.ts';
import { COMPUTER_OFFER } from './offer.ts';

function Sheet({
  title,
  hint,
  width,
  children,
}: {
  title: string;
  hint: string;
  width: number;
  children: React.ReactNode;
}) {
  return (
    <box
      border
      borderStyle="rounded"
      borderColor={theme.border}
      title={` ${title} `}
      titleColor={theme.dim}
      backgroundColor={theme.bg}
      bottomTitle={` ${hint} `}
      bottomTitleAlignment="right"
      flexDirection="column"
      width={width}
      paddingLeft={1}
      paddingRight={1}
    >
      {children}
    </box>
  );
}

/** The offer: Enter connects, Esc is "Not now". */
export function ComputerOfferSheet({
  width,
  onConnect,
  onNotNow,
  onDismiss,
  promptEmpty = true,
}: {
  width: number;
  onConnect(): void;
  onNotNow(): void;
  /** The person started typing: the offer steps aside for this run. */
  onDismiss(): void;
  /** The prompt has no text. Enter over a draft sends the draft, never connects. */
  promptEmpty?: boolean;
}) {
  // A hint, not a dialog: the prompt input keeps the keyboard. Typing or
  // pasting moves the offer out of the way and the key still reaches the input,
  // so Enter afterwards sends the prompt instead of connecting.
  useKeyboard((key) => {
    if (key.name === 'return') {
      if (!promptEmpty) return onDismiss();
      key.preventDefault();
      onConnect();
      return;
    }
    if (matchesBinding(key, 'back')) {
      key.preventDefault();
      onNotNow();
      return;
    }
    if (!key.ctrl && !key.meta && key.sequence.length === 1 && key.sequence >= ' ') onDismiss();
  });
  usePaste(() => onDismiss());
  return (
    <Sheet title={COMPUTER_OFFER.title} hint="Enter connect · Esc not now" width={width}>
      <text fg={theme.fg}>{COMPUTER_OFFER.line}</text>
    </Sheet>
  );
}

/** `/computer`: this computer and this session's link. Enter connects while it is not connected. */
export function ComputerStatusSheet({
  width,
  lines,
  canConnect,
  onConnect,
  onClose,
}: {
  width: number;
  lines: readonly { label: string; value: string }[];
  canConnect: boolean;
  onConnect(): void;
  onClose(): void;
}) {
  useKeyboard((key) => {
    if (key.name === 'return') {
      key.preventDefault();
      if (canConnect) onConnect();
      else onClose();
      return;
    }
    if (matchesBinding(key, 'back')) {
      key.preventDefault();
      onClose();
    }
  });
  const labelWidth = Math.max(...lines.map((line) => line.label.length), 0) + 2;
  const room = Math.max(width - 4 - labelWidth, 8);
  return (
    <Sheet
      title="Computer"
      hint={canConnect ? 'Enter connect · Esc close' : 'Esc close'}
      width={width}
    >
      {lines.map((line) => (
        <text key={line.label} wrapMode="none" height={1}>
          <span fg={theme.faint}>{line.label.padEnd(labelWidth)}</span>
          <span fg={theme.fg}>
            {line.value.length > room ? `${line.value.slice(0, room - 1)}…` : line.value}
          </span>
        </text>
      ))}
    </Sheet>
  );
}
