/**
 * `/computer`: this computer for the TUI's host, and the open session's link
 * (`useSessionComputer`, `GET /kortix/computer` on the session's daemon).
 */

import { useSessionComputer } from '@kortix/sdk/react';
import { useMemo } from 'react';

import { ComputerStatusSheet } from './computer-sheet.tsx';
import { computerHere, offerKey } from './connect.ts';
import { computerStatusLines } from './offer.ts';

export function ComputerPanel({
  backendUrl,
  projectId,
  sessionId,
  width,
  onConnect,
  onClose,
}: {
  backendUrl: string;
  projectId: string | null;
  sessionId: string | null;
  width: number;
  onConnect(): void;
  onClose(): void;
}) {
  // Read once per open: the agent's files change only when the person connects.
  const here = useMemo(() => computerHere(backendUrl), [backendUrl]);
  const session = useSessionComputer(projectId, sessionId);
  const lines = computerStatusLines({
    here,
    hostOrigin: offerKey(backendUrl),
    session: session.status,
    hasSession: Boolean(sessionId),
  });
  return (
    <ComputerStatusSheet
      width={width}
      lines={lines}
      canConnect={here.kind !== 'connected'}
      onConnect={onConnect}
      onClose={onClose}
    />
  );
}
