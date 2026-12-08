/**
 * Connecting this computer from the TUI: the same flow as
 * `kortix computer connect` (`connectThisComputer`), with the tty handed over.
 *
 * The agent shows a device code and opens a browser page, and the person may
 * press Ctrl-C. So the TUI suspends its renderer for the run, exactly as the
 * full-screen terminal does (`features/terminal/full-screen.ts`): no alternate
 * screen, no mouse reporting, stdin released. It resumes on every way out and
 * the React tree never unmounts.
 */

import {
  type ComputerHere,
  connectThisComputer,
  defaultDeps,
  readComputerHere,
} from '@kortix/cli/src/commands/computer.ts';

import { prefsPath, readPrefs, writePrefs } from '../../lib/prefs.ts';
import type { ToastKind } from '../../ui/index.ts';
import { computerConnectToast, notNow, shouldOfferComputer } from './offer.ts';

/** The key `tui.json` counts "Not now" under: the host's API origin. */
export function offerKey(backendUrl: string): string {
  return new URL(backendUrl).origin;
}

/** This computer for the host at `backendUrl`, from the agent's files. */
export function computerHere(backendUrl: string): ComputerHere {
  return readComputerHere(defaultDeps(), backendUrl);
}

/** Whether the TUI offers to connect this computer at boot. */
export function offerComputerAtBoot(backendUrl: string, path: string = prefsPath()): boolean {
  const deps = defaultDeps();
  return shouldOfferComputer({
    here: readComputerHere(deps, backendUrl),
    origin: offerKey(backendUrl),
    dismissed: readPrefs(path).computerOffer ?? {},
    tty: process.stdin.isTTY === true && process.stdout.isTTY === true,
    inSession: deps.inSession,
  });
}

/** One more "Not now" for this host. The second one ends the offer there. */
export function recordNotNow(backendUrl: string, path: string = prefsPath()): void {
  writePrefs(
    { computerOffer: notNow(readPrefs(path).computerOffer ?? {}, offerKey(backendUrl)) },
    path,
  );
}

/** One connect at a time: two agents would fight for the same terminal. */
let running = false;

/**
 * Runs the connect with the tty handed to the agent, and returns the one
 * toast line it ends with. Never throws.
 */
export async function connectFromTui(
  renderer: { suspend(): void; resume(): void },
  backendUrl: string,
): Promise<{ message: string; kind: ToastKind }> {
  if (running) return { message: 'A connect is already running', kind: 'info' };
  running = true;
  // Ctrl-C while the agent runs stops the agent. The TUI ignores it: with the
  // renderer suspended the terminal is cooked and the key is a signal.
  const ignore = (): void => {};
  process.on('SIGINT', ignore);
  renderer.suspend();
  try {
    process.stdout.write('\n');
    const result = await connectThisComputer(defaultDeps(), backendUrl, {
      say: (text) => void process.stdout.write(text),
    });
    return computerConnectToast(result, computerHere(backendUrl));
  } catch (error) {
    return computerConnectToast(
      {
        code: 1,
        error: `Could not run the agent. ${error instanceof Error ? error.message : String(error)}`,
      },
      { kind: 'not_connected' },
    );
  } finally {
    renderer.resume();
    process.removeListener('SIGINT', ignore);
    running = false;
  }
}
