import { describe, expect, test } from 'bun:test';

import type { ComputerHere } from '@kortix/cli/src/commands/computer.ts';
import type { SessionComputerStatus } from '@kortix/sdk';

import {
  COMPUTER_OFFER,
  computerConnectToast,
  computerStatusLines,
  notNow,
  shouldOfferComputer,
} from './offer.ts';

const ORIGIN = 'https://api.example.test';
const base = {
  here: { kind: 'not_connected' } as const,
  origin: ORIGIN,
  dismissed: {},
  tty: true,
  inSession: false,
};

describe('shouldOfferComputer', () => {
  test('not connected, never dismissed, a person at a terminal: offered', () => {
    expect(shouldOfferComputer(base)).toBe(true);
  });

  test('connected to this host: not offered', () => {
    const here: ComputerHere = {
      kind: 'connected',
      apiUrl: `${ORIGIN}/v1/tunnel`,
      state: 'online',
      access: 'ask',
      capabilities: [],
    };
    expect(shouldOfferComputer({ ...base, here })).toBe(false);
  });

  test('paired with another API origin: offered, its sessions cannot reach it', () => {
    expect(
      shouldOfferComputer({
        ...base,
        here: { kind: 'other_host', apiUrl: 'https://other.test/v1/tunnel' },
      }),
    ).toBe(true);
  });

  test('Kortix no longer accepts it: offered', () => {
    expect(shouldOfferComputer({ ...base, here: { kind: 'needs_reconnect', apiUrl: null } })).toBe(
      true,
    );
  });

  test('"Not now" once: offered again on the next start', () => {
    expect(shouldOfferComputer({ ...base, dismissed: { [ORIGIN]: 1 } })).toBe(true);
  });

  test('"Not now" twice: never again on this host, and still on another', () => {
    expect(shouldOfferComputer({ ...base, dismissed: { [ORIGIN]: 2 } })).toBe(false);
    expect(shouldOfferComputer({ ...base, dismissed: { 'https://other.test': 2 } })).toBe(true);
  });

  test('no TTY: not offered, the connect flow needs a person at a terminal', () => {
    expect(shouldOfferComputer({ ...base, tty: false })).toBe(false);
  });

  test('inside a Kortix session: not offered, there is no computer of the person here', () => {
    expect(shouldOfferComputer({ ...base, inSession: true })).toBe(false);
  });
});

describe('notNow', () => {
  test('counts per host, and keeps the other hosts', () => {
    expect(notNow({}, ORIGIN)).toEqual({ [ORIGIN]: 1 });
    expect(notNow({ [ORIGIN]: 1, 'https://other.test': 1 }, ORIGIN)).toEqual({
      [ORIGIN]: 2,
      'https://other.test': 1,
    });
  });
});

describe('the copy', () => {
  test('the sheet is a title and one line', () => {
    expect(COMPUTER_OFFER.title).toBe('Connect this computer');
    expect(COMPUTER_OFFER.line).toBe(
      'Your private sessions open its files, its clipboard and its localhost, as if they ran here.',
    );
  });

  test('a connect ends in one toast line: the result, or what failed and the fix', () => {
    const connected: ComputerHere = {
      kind: 'connected',
      apiUrl: null,
      state: 'online',
      access: null,
      capabilities: [],
    };
    expect(computerConnectToast({ code: 0, error: null }, connected)).toEqual({
      message: 'Computer connected',
      kind: 'info',
    });
    expect(
      computerConnectToast(
        {
          code: 127,
          error: 'Could not run npx. Install Node.js, or the Kortix desktop app, and try again.',
        },
        base.here,
      ),
    ).toEqual({
      message:
        'Could not connect this computer. Install Node.js, or the Kortix desktop app, and try again.',
      kind: 'error',
    });
    expect(computerConnectToast({ code: 130, error: null }, base.here)).toEqual({
      message: 'Connect cancelled',
      kind: 'info',
    });
    expect(computerConnectToast({ code: 1, error: null }, base.here)).toEqual({
      message:
        'Could not connect this computer. Run /computer to try again, or kortix computer connect in a terminal.',
      kind: 'error',
    });
    // The agent ended well but this host's sessions still cannot reach it.
    expect(computerConnectToast({ code: 0, error: null }, base.here).kind).toBe('error');
  });
});

describe('/computer', () => {
  test('not connected: the state and how to connect', () => {
    expect(
      computerStatusLines({
        here: base.here,
        hostOrigin: ORIGIN,
        session: undefined,
        hasSession: false,
      }),
    ).toEqual([
      { label: 'this computer', value: 'Not connected' },
      { label: 'host', value: ORIGIN },
      { label: 'this session', value: '—' },
    ]);
  });

  test("connected: the API, the access mode, the switches, and this session's link", () => {
    const here: ComputerHere = {
      kind: 'connected',
      apiUrl: `${ORIGIN}/v1/tunnel`,
      state: 'online',
      access: 'ask',
      capabilities: ['filesystem', 'shell'],
    };
    const session: SessionComputerStatus = {
      linked: true,
      computer: { name: 'Synthetic Mac', os: 'macos', user: 'you', home: '/Users/you' },
      allows: { files: true, write: true, clipboard: true, open: true, notify: false },
      mount: { state: 'mounted' },
      mapped: ['/Users/you'],
      unavailable: null,
      since: '2026-12-05T12:00:00.000Z',
    };
    expect(computerStatusLines({ here, hostOrigin: ORIGIN, session, hasSession: true })).toEqual([
      { label: 'this computer', value: 'Connected · Online' },
      { label: 'API', value: `${ORIGIN}/v1/tunnel` },
      { label: 'access', value: 'Ask each time' },
      { label: 'switches', value: 'Files, Terminal' },
      { label: 'this session', value: 'Linked to Synthetic Mac · files, write, clipboard, open' },
    ]);
  });

  test('the session line names why there is no link, or that it is not known yet', () => {
    const lines = (session: unknown) =>
      computerStatusLines({
        here: base.here,
        hostOrigin: ORIGIN,
        session: session as never,
        hasSession: true,
      }).at(-1);
    expect(lines(undefined)).toEqual({ label: 'this session', value: 'Not read yet' });
    expect(lines(null)).toEqual({
      label: 'this session',
      value: 'This session runs an older daemon without the computer link',
    });
    expect(
      lines({
        linked: false,
        unavailable: {
          reason: 'not_private',
          message: 'A shared session never reaches a computer.',
        },
      }),
    ).toEqual({ label: 'this session', value: 'A shared session never reaches a computer.' });
  });

  test('another host: named, so the person knows why sessions here cannot reach it', () => {
    expect(
      computerStatusLines({
        here: { kind: 'other_host', apiUrl: 'https://other.test/v1/tunnel' },
        hostOrigin: ORIGIN,
        session: undefined,
        hasSession: false,
      })[0],
    ).toEqual({
      label: 'this computer',
      value: 'Connected to https://other.test/v1/tunnel, not to this host',
    });
  });
});
