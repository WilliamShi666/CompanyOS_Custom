/**
 * Session trust as the rules enforce it (shared/session-trust.ts records it):
 * behind the workspace flag `untrusted_sessions`, off by default.
 */
import { projectFeatureFlagEnabled } from '../feature-flags/for-project';
import { requestMemo } from '../lib/request-context';
import { sessionTrust, type SessionTrust } from '../shared/session-trust';

/**
 * The trust the rules apply to a session of `projectId`: its own trust while
 * the workspace has `untrusted_sessions` on; a principal while it is off. The
 * mark is kept either way, so turning the flag on applies at once.
 */
export async function enforcedSessionTrust(projectId: string | null, sessionId: string): Promise<SessionTrust> {
  if (!projectId) return sessionTrust(sessionId);
  // Read once per request: the rule gate and the gateway both ask.
  const on = await requestMemo(`flag:untrusted_sessions:${projectId}`, () => projectFeatureFlagEnabled(projectId, 'untrusted_sessions'));
  if (!on) return 'principal';
  return sessionTrust(sessionId);
}
