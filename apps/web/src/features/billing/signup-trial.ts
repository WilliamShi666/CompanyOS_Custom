import {
  createWorkspaceSession,
  getAccountState,
  listWorkspaces,
  setWorkspaceOnboardingComplete,
  startSignupTrial,
  syncSubscription,
} from '@kortix/sdk';

/**
 * The signup trial on the web (KRTX-5516). A person's first workspace goes
 * straight from its create to the trial Checkout (`POST /billing/trial`). The
 * Checkout returns to the workspace with one of these params, naming the
 * account; `useSignupTrialReturn` (billing-return.tsx) handles both.
 */
export const SIGNUP_TRIAL_PARAM = 'signup_trial';
export const SIGNUP_TRIAL_CANCELED_PARAM = 'signup_trial_canceled';

function trialReturnUrls(projectId: string, accountId: string) {
  const url = (param: string) => {
    const target = new URL(`/workspaces/${encodeURIComponent(projectId)}`, window.location.origin);
    target.searchParams.set(param, accountId);
    return target.toString();
  };
  return { successUrl: url(SIGNUP_TRIAL_PARAM), cancelUrl: url(SIGNUP_TRIAL_CANCELED_PARAM) };
}

/**
 * Send the person to the trial Checkout of this workspace. False when the API
 * has no trial for it (the trial is off, or it is not their first workspace):
 * the caller opens the workspace instead. A trial workspace is onboarded in
 * its chat (`startOnboardingChat`), so it is marked onboarded first: its home
 * never shows the setup wizard, after the Checkout or after leaving it.
 */
export async function openSignupTrialCheckout(projectId: string, accountId: string): Promise<boolean> {
  const result = await startSignupTrial({ accountId, ...trialReturnUrls(projectId, accountId) });
  if (result.status !== 'checkout_created') return false;
  await setWorkspaceOnboardingComplete(projectId, true).catch(() => undefined);
  window.location.assign(result.checkout_url);
  return true;
}

/**
 * The create is still between its row insert and its seed (the repository
 * or config-volume starter): `metadata.git.seed.reason` is `pending`. The
 * workspace has no manifest yet, and a failed seed deletes the row.
 */
export function workspaceSeedPending(metadata: Record<string, unknown> | null | undefined): boolean {
  const git = metadata?.git;
  if (!git || typeof git !== 'object' || !('seed' in git)) return false;
  const seed = git.seed;
  return Boolean(seed && typeof seed === 'object' && 'reason' in seed && seed.reason === 'pending');
}

/**
 * The return's first step (KRTX-5522): the account's workspace, ready and
 * onboarded. The Checkout opens while the workspace still provisions, so the
 * person can be back before it exists or while it seeds; this polls up to
 * `attempts` times, `intervalMs` apart, until the row is there and its seed
 * is done (`workspaceSeedPending`). By account, not by the return URL's id: a
 * reload during the create can hold the account's one workspace under another
 * id. The stamp is the one `openSignupTrialCheckout` could not write on a
 * workspace that did not exist yet. Null when no ready workspace appears: the
 * create failed (a failed seed deletes its row), and the account (with any
 * trial it started) waits in the workspace list for Set up.
 */
export async function settleSignupTrialWorkspace(
  accountId: string,
  { attempts = 40, intervalMs = 1500 }: { attempts?: number; intervalMs?: number } = {},
): Promise<string | null> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, intervalMs));
    const workspace = (await listWorkspaces().catch(() => [])).find((row) => row.account_id === accountId);
    if (!workspace || workspaceSeedPending(workspace.metadata)) continue;
    if (!workspace.metadata?.onboarding_completed_at) await setWorkspaceOnboardingComplete(workspace.project_id, true);
    return workspace.project_id;
  }
  return null;
}

/** Live trial or paid plan: what the Checkout return waits for before it starts the onboarding chat. */
const STARTED = new Set(['trialing', 'active']);

/**
 * Whether the trial has started on the server. The webhook starts it,
 * usually within seconds of the Checkout return; `syncSubscription` pulls it
 * across sooner when the account already names the subscription. Polls up to
 * `attempts` times, `intervalMs` apart.
 */
export async function waitForTrialStart(
  accountId: string,
  { attempts = 20, intervalMs = 1500 }: { attempts?: number; intervalMs?: number } = {},
): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await syncSubscription(accountId).catch(() => undefined);
    const state = await getAccountState({ accountId, skipCache: true }).catch(() => null);
    if (state && STARTED.has(state.subscription.status)) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

/**
 * The onboarding chat's session id: derived from the workspace, so every
 * return of one trial names the same chat. The API answers a second create
 * of the id with 409, so the kickoff is sent once even from two browsers.
 */
export async function onboardingSessionId(projectId: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`signup-trial-onboarding:${projectId}`)),
  ).slice(0, 16);
  digest[6] = (digest[6] & 0x0f) | 0x40;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const startedKey = (sessionId: string) => `kortix:onboarding-chat:${sessionId}`;

/**
 * Start the onboarding chat with `kickoff` as its first message, once. This
 * browser remembers it started the chat; another browser gets the API's 409
 * for the same id and opens the chat that exists.
 */
export async function startOnboardingChat(projectId: string, kickoff: string): Promise<string> {
  const sessionId = await onboardingSessionId(projectId);
  if (!window.localStorage.getItem(startedKey(sessionId))) {
    try {
      await createWorkspaceSession(projectId, { session_id: sessionId, initial_prompt: kickoff });
    } catch (error) {
      if ((error as { code?: string }).code !== 'session_already_exists') throw error;
    }
    window.localStorage.setItem(startedKey(sessionId), '1');
  }
  return sessionId;
}

/**
 * The Checkout came back with the card confirmed: wait for the trial on the
 * server, then start the onboarding chat once. `pending` (the trial never
 * showed up in time) starts nothing; a later return runs this again.
 */
export async function finishSignupTrialReturn(
  projectId: string,
  accountId: string,
  kickoff: string,
  wait: Parameters<typeof waitForTrialStart>[1] = {},
): Promise<{ status: 'pending' } | { status: 'started'; sessionId: string }> {
  if (!(await waitForTrialStart(accountId, wait))) return { status: 'pending' };
  return { status: 'started', sessionId: await startOnboardingChat(projectId, kickoff) };
}
