/**
 * Connecting the computer the TUI runs on: the pure rules.
 *
 * A connected computer gives the person's private sessions its files at their
 * own paths, its clipboard, `open <url>`, notifications and its localhost
 * (`@kortix/agent-tunnel`, `kortix computer connect`). Nothing else in the TUI
 * offers it, so the TUI asks once: on boot, when this computer does not serve
 * this host's sessions. "Not now" twice on one host is never again there.
 *
 * Whether it is connected comes from the agent's own files
 * (`readComputerHere`, `apps/cli/src/commands/computer.ts`): no process runs
 * at boot.
 */

import type { ComputerHere } from '@kortix/cli/src/commands/computer.ts';
import { ACCESS_NAMES, CAPABILITY_NAMES } from '@kortix/cli/src/commands/computer.ts';
import type { SessionComputerStatus } from '@kortix/sdk';

import type { ToastKind } from '../../ui/index.ts';

export const COMPUTER_OFFER = {
  title: 'Connect this computer',
  line: 'Your private sessions open its files, its clipboard and its localhost, as if they ran here.',
} as const;

/** "Not now" this many times on one host: the TUI stops asking there. */
const NEVER_AFTER = 2;

/** "Not now" count per API origin (`tui.json` `computerOffer`). */
export type ComputerOfferDismissals = Readonly<Record<string, number>>;

export function shouldOfferComputer(input: {
  here: ComputerHere;
  /** The TUI host's API origin. */
  origin: string;
  dismissed: ComputerOfferDismissals;
  /** stdin and stdout are a terminal: the connect flow asks the person there. */
  tty: boolean;
  /** The TUI runs inside a Kortix session: that sandbox is no person's computer. */
  inSession: boolean;
}): boolean {
  if (!input.tty || input.inSession) return false;
  if (input.here.kind === 'connected') return false;
  return (input.dismissed[input.origin] ?? 0) < NEVER_AFTER;
}

/** The dismissals after one more "Not now" on `origin`. */
export function notNow(dismissed: ComputerOfferDismissals, origin: string): Record<string, number> {
  return { ...dismissed, [origin]: (dismissed[origin] ?? 0) + 1 };
}

/** Exit code of an agent the person stopped with Ctrl-C. */
const INTERRUPTED = 130;

/**
 * The one toast line a connect ends with: the result, or what failed and the
 * fix. `here` is this computer read again after the agent ended.
 */
export function computerConnectToast(
  result: { code: number; error: string | null },
  here: ComputerHere,
): { message: string; kind: ToastKind } {
  if (result.code === 0 && here.kind === 'connected')
    return { message: 'Computer connected', kind: 'info' };
  if (result.code === INTERRUPTED) return { message: 'Connect cancelled', kind: 'info' };
  if (result.error) {
    // The agent's line starts "Could not run …": the toast names the object, then keeps the fix.
    const fix = result.error.replace(/^Could not run [^.]*\.\s*/, '');
    return { message: `Could not connect this computer. ${fix}`.trim(), kind: 'error' };
  }
  return {
    message:
      'Could not connect this computer. Run /computer to try again, or kortix computer connect in a terminal.',
    kind: 'error',
  };
}

const STATE_NAMES: Record<string, string> = {
  online: 'Online',
  connecting: 'Connecting',
  standby: 'Connecting',
  offline: 'Offline',
};

const ALLOW_ORDER = ['files', 'write', 'clipboard', 'open', 'notify'] as const;

function sessionLine(
  status: SessionComputerStatus | null | undefined,
  hasSession: boolean,
): string {
  if (!hasSession) return '—';
  if (status === undefined) return 'Not read yet';
  if (status === null) return 'This session runs an older daemon without the computer link';
  if (status.linked) {
    const allows = ALLOW_ORDER.filter((key) => status.allows[key]).join(', ') || 'nothing';
    return `Linked to ${status.computer?.name ?? 'your computer'} · ${allows}`;
  }
  return (
    status.unavailable?.message ?? 'Not linked yet: the first request for a computer path links it'
  );
}

/** The rows of `/computer`. */
export function computerStatusLines(input: {
  here: ComputerHere;
  hostOrigin: string;
  /** `useSessionComputer(...).status` for the open session. */
  session: SessionComputerStatus | null | undefined;
  hasSession: boolean;
}): { label: string; value: string }[] {
  const { here } = input;
  const session = { label: 'this session', value: sessionLine(input.session, input.hasSession) };
  if (here.kind === 'not_connected') {
    return [
      { label: 'this computer', value: 'Not connected' },
      { label: 'host', value: input.hostOrigin },
      session,
    ];
  }
  if (here.kind === 'other_host') {
    return [
      {
        label: 'this computer',
        value: `Connected to ${here.apiUrl ?? 'another host'}, not to this host`,
      },
      { label: 'host', value: input.hostOrigin },
      session,
    ];
  }
  if (here.kind === 'needs_reconnect') {
    return [
      { label: 'this computer', value: 'Kortix no longer accepts it: connect it again' },
      { label: 'API', value: here.apiUrl ?? input.hostOrigin },
      session,
    ];
  }
  return [
    {
      label: 'this computer',
      value: `Connected · ${STATE_NAMES[here.state ?? 'offline'] ?? 'Offline'}`,
    },
    { label: 'API', value: here.apiUrl ?? input.hostOrigin },
    { label: 'access', value: here.access ? (ACCESS_NAMES[here.access] ?? here.access) : 'Always' },
    {
      label: 'switches',
      value: here.capabilities.map((key) => CAPABILITY_NAMES[key] ?? key).join(', ') || 'none on',
    },
    session,
  ];
}
