'use client';

import { setBootstrapAuthToken, setCachedAuthToken } from '@/lib/auth-token';
import {
  getBrowserSession,
  onBrowserAuthChange,
  type BrowserSession,
} from '@/lib/auth/browser-session';
import { IDENTITY_MARKER_KEY, shouldResetClientState } from '@/lib/auth/identity-marker';
import { performSignOut } from '@/lib/auth/perform-sign-out';
import { adoptDeviceCaches } from '@/lib/device-caches';
import { safeGetItem, safeSetItem } from '@kortix/ui/internal/lib/storage/managed-storage';
import { rememberValidatedUser } from '@/lib/supabase/mfa';
import { resetClientState } from '@/lib/utils/reset-client-state';
import type { User } from '@supabase/supabase-js';
import {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { withAuthBootstrapTimeout } from './auth-bootstrap';
// Auth tracking moved to AuthEventTracker component (handles OAuth redirects)

/**
 * The browser's view of the session: the access token, its expiry and the
 * user. Never the refresh token: the session cookie is HttpOnly and only the
 * server holds it (`lib/auth/browser-session.ts`).
 */
export type AuthSession = BrowserSession;

type AuthContextType = {
  session: AuthSession | null;
  user: User | null;
  isLoading: boolean;
  bootstrapError: Error | null;
  retryAuth: () => void;
  signOut: () => Promise<void>;
};

const AUTH_BOOTSTRAP_TIMEOUT_MS = 15_000;

const AuthContext = createContext<AuthContextType | undefined>(undefined);

let initialSessionRead: Promise<BrowserSession | null> | null = null;
let initialSessionReadTaken = false;

/**
 * Starts the bootstrap's session read (`GET /api/auth/session`, which also
 * validates the session with GoTrue) during the first render, once per
 * document. The bootstrap effect runs only after the page hydrates, and
 * hydration waits for the i18n catalog (`I18nProvider`). Started here, the
 * auth round trip runs beside the catalog download instead of after it.
 */
function startInitialSessionRead() {
  if (typeof window === 'undefined' || initialSessionRead || initialSessionReadTaken) return;
  initialSessionRead = getBrowserSession();
  // The bootstrap awaits it and handles the error. This handler only keeps a
  // rejection that lands before it awaits from reading as unhandled.
  initialSessionRead.catch(() => {});
}

/** The first bootstrap takes the started read, once. Retries read again. */
function takeInitialSessionRead(): Promise<BrowserSession | null> | null {
  const read = initialSessionRead;
  initialSessionRead = null;
  initialSessionReadTaken = true;
  return read;
}

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  startInitialSessionRead();
  const [session, setSession] = useState<AuthSession | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [bootstrapError, setBootstrapError] = useState<Error | null>(null);
  const [bootstrapAttempt, setBootstrapAttempt] = useState(0);
  const retryAuth = useCallback(() => {
    setIsLoading(true);
    setBootstrapError(null);
    setBootstrapAttempt((attempt) => attempt + 1);
  }, []);
  /**
   * The last user THIS document published. The localStorage marker cannot do
   * this job: it is one origin-wide value, so two tabs signed into two accounts
   * overwrite each other's while each keeps its own React Query cache. See
   * `lib/auth/identity-marker.ts` for what each marker is allowed to mean.
   */
  const lastUserIdRef = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    /**
     * Make the client state safe to hand to `nextUserId`, then record that it
     * belongs to them. Resolves only once any wipe has finished, so callers can
     * publish the new user immediately after awaiting it.
     */
    const adoptUser = async (nextUserId: string) => {
      const mustReset = shouldResetClientState({
        inDocumentUserId: lastUserIdRef.current,
        persistedUserId: safeGetItem(IDENTITY_MARKER_KEY),
        nextUserId,
      });

      if (mustReset) {
        // Cross-tab SIGNED_IN can replace the user without SIGNED_OUT.
        // Fence pending requests before cleanup yields or the new token lands.
        setBootstrapAuthToken(null);
        setCachedAuthToken(null);
        try {
          await resetClientState();
        } catch (error) {
          // Swallowed on purpose. This runs BEFORE the user is published and
          // before `isLoading` is cleared; an escaping rejection would leave
          // the whole app parked on the loading frame forever.
          console.error('[AuthProvider] Failed to clear state for the incoming user:', error);
        }
      }

      lastUserIdRef.current = nextUserId;
      safeSetItem(IDENTITY_MARKER_KEY, nextUserId);
      // Before the publish, like the reset above: the first frame that knows
      // this user already has their cached projects and sessions to render.
      adoptDeviceCaches(nextUserId);
    };

    const getInitialSession = async () => {
      const early = bootstrapAttempt === 0 ? takeInitialSessionRead() : null;
      try {
        // The route validates the session with GoTrue (`getUser`) and expires
        // the cookie on a definitive rejection (a session from before a DB
        // reset, a revoked one): a dead session answers `null` here. A GoTrue
        // outage keeps the session, unvalidated — the same verdicts this
        // provider applied itself before (`isDefinitiveSessionRejection`).
        const currentSession = await withAuthBootstrapTimeout(
          early ?? getBrowserSession(),
          AUTH_BOOTSTRAP_TIMEOUT_MS,
        );
        if (!active) return;

        // The sign-in gate's first AAL read reuses this answer instead of a
        // second auth round trip (see `rememberValidatedUser`).
        rememberValidatedUser(currentSession?.user ?? null);

        // Before the publish, not after: the state on screen belongs to
        // whoever the markers name, and handing it to a different account —
        // even for the length of one render — is the bug this guard exists for.
        if (currentSession?.user?.id) {
          await adoptUser(currentSession.user.id);
          if (!active) return;
        }

        setSession(currentSession);
        setUser(currentSession?.user ?? null);
        if (currentSession?.access_token) {
          setCachedAuthToken(currentSession.access_token);
          setBootstrapAuthToken(null);
        }
      } catch (error) {
        if (!active) return;
        console.warn('[AuthProvider] Failed to bootstrap initial session:', error);
        setBootstrapError(
          error instanceof Error && error.message.startsWith('Authentication did not answer')
            ? new Error('Authentication is not responding. Check your connection and retry.')
            : error instanceof Error
              ? error
              : new Error('Authentication failed'),
        );
      } finally {
        if (active) setIsLoading(false);
      }
    };

    getInitialSession();

    // Changes after the first answer: this tab's sign-in or MFA upgrade, a
    // refresh, and other tabs' sign-in or sign-out (the browser session
    // relays them over a BroadcastChannel, as auth-js did).
    const unsubscribe = onBrowserAuthChange(async (event, newSession) => {
      const nextUserId = newSession?.user?.id;

      // A cross-user switch (another tab signed in as someone else) arrives as
      // SIGNED_IN. Publishing first would hand the previous account's mounted
      // caches to the new user for the whole length of the reset, which is
      // long enough for every consumer that reads on mount to fetch against
      // them.
      if (nextUserId && event === 'SIGNED_IN') {
        await adoptUser(nextUserId);
        if (!active) return;
      }

      setSession(newSession);
      setUser(newSession?.user ?? null);

      // Only getInitialSession clears initial loading, after validation and
      // identity cleanup.
      switch (event) {
        case 'SIGNED_IN': {
          if (newSession?.access_token) {
            setCachedAuthToken(newSession.access_token);
            setBootstrapAuthToken(null);
          }
          break;
        }
        case 'SIGNED_OUT':
          setBootstrapAuthToken(null);
          setCachedAuthToken(null);
          await resetClientState();
          // This branch no longer calls `safeRemoveItem(IDENTITY_MARKER_KEY)`
          // directly — an earlier revision did, which deleted the exact
          // value the next `SIGNED_IN` compares against, so after an
          // explicit logout the cross-user reset could never fire. But the
          // marker does NOT survive this branch: `resetClientState()` above
          // -> `clearUserLocalStorage()` runs a PREFIX sweep, and
          // `IDENTITY_MARKER_KEY` ('kortix-last-user-id') matches
          // `APP_STORAGE_PREFIXES[0]` ('kortix-') and is not on
          // `KEEP_STORAGE_KEYS` — so it is swept like every other per-user
          // key. That is SAFE, not a residual hole: `shouldResetClientState`
          // reads an absent marker as UNKNOWN, and unknown resets (see its
          // own doc comment). The next sign-in rewrites the marker
          // unconditionally (`safeSetItem` in `adoptUser`, above) regardless
          // of whether this branch ran.
          break;
        case 'TOKEN_REFRESHED':
          if (newSession?.access_token) {
            setCachedAuthToken(newSession.access_token);
            setBootstrapAuthToken(null);
          }
          break;
        case 'MFA_CHALLENGE_VERIFIED':
          if (newSession?.access_token) {
            setCachedAuthToken(newSession.access_token);
            setBootstrapAuthToken(null);
          }
          break;
        default:
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [bootstrapAttempt]);

  // Memoize the context value to prevent cascading re-renders of the entire
  // component tree on every auth state change (e.g. silent token refreshes).
  //
  // `signOut` is the shared `performSignOut` itself, not a provider-local
  // wrapper: it is a module constant, so it is stable across renders, and
  // routing it through here is what keeps every consumer of `useAuth()` on the
  // one sign-out path instead of hand-rolling a fifth cleanup.
  const value = useMemo<AuthContextType>(
    () => ({
      session,
      user,
      isLoading,
      bootstrapError,
      retryAuth,
      signOut: performSignOut,
    }),
    [session, user, isLoading, bootstrapError, retryAuth],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
