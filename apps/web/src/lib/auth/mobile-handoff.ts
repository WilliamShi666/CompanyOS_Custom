const MOBILE_CALLBACK_FLAG = 'mobile_callback';
const KORTIX_CALLBACK_HOSTS = new Set(['kortix.com', 'www.kortix.com', 'staging.kortix.com']);

type MobileSessionHandoffInput = {
  origin: string;
  state: string | null | undefined;
  accessToken: string | null | undefined;
  refreshToken: string | null | undefined;
};

/**
 * Build the final native-session handoff after web authentication.
 *
 * Production mobile flows use the verified HTTPS app-link route first, so the
 * OS can open the installed app without relying on an async custom-scheme
 * navigation. Local development keeps the existing custom-scheme callback.
 *
 * The session tokens go in the URL fragment, never the query (CASA ADA 2.1.1):
 * a browser sends no fragment to a server, so when the OS does not hand the
 * link to the app, the tokens reach neither Vercel nor its logs. The browser
 * fallback page forwards the fragment to the app (`desktop-bounce.ts`). Every
 * app version above the production minimum (1.5.5) reads the tokens from the
 * fragment (`apps/mobile/app/_layout.tsx`, `lib/auth/callback-tokens.ts`).
 */
export function buildMobileSessionHandoffUrl({
  origin,
  state,
  accessToken,
  refreshToken,
}: MobileSessionHandoffInput): string | null {
  if (!state || !accessToken || !refreshToken) return null;

  let url: URL;
  try {
    const candidate = new URL(origin);
    url =
      candidate.protocol === 'https:' && KORTIX_CALLBACK_HOSTS.has(candidate.hostname)
        ? new URL('/auth/callback', candidate)
        : new URL('kortix://auth/callback');
  } catch {
    url = new URL('kortix://auth/callback');
  }

  url.searchParams.set(MOBILE_CALLBACK_FLAG, '1');
  url.searchParams.set('state', state);
  url.hash = new URLSearchParams({ access_token: accessToken, refresh_token: refreshToken }).toString();
  return url.toString();
}
