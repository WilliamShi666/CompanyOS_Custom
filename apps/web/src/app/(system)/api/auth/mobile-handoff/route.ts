import { NextRequest, NextResponse } from 'next/server';

import { buildMobileSessionHandoffUrl } from '@/lib/auth/mobile-handoff';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

// ---------------------------------------------------------------------------
// GET /api/auth/mobile-handoff?state=<app state> — hand the web session this
// browser already has to the Kortix mobile app.
//
// The session cookie is HttpOnly, so the /auth page can no longer read the
// tokens and build the hand-off URL itself. The page navigates here instead and
// this answers a 302 to the same hand-off URL (`mobile-handoff.ts`: the tokens
// ride in the fragment). Only a top-level document navigation gets the
// redirect: a `fetch` or a frame (`Sec-Fetch-Dest` other than `document`) is
// refused, so no page script can read the tokens from the answer.
// ---------------------------------------------------------------------------

const NO_STORE = {
  'Cache-Control': 'no-store, private',
  'Referrer-Policy': 'no-referrer',
} as const;

function authPage(request: NextRequest, error: string): NextResponse {
  const url = new URL('/auth', request.nextUrl.origin);
  url.searchParams.set('error', error);
  return NextResponse.redirect(url, { status: 303, headers: NO_STORE });
}

export async function GET(request: NextRequest) {
  const dest = request.headers.get('sec-fetch-dest');
  if (dest && dest !== 'document') {
    return new NextResponse(null, { status: 403, headers: NO_STORE });
  }
  const state = request.nextUrl.searchParams.get('state');
  if (!state) return authPage(request, 'invalid_mobile_callback');

  const supabase = await createClient();
  const { data } = await supabase.auth.getSession();
  const handoffUrl = data.session
    ? buildMobileSessionHandoffUrl({
        origin: request.nextUrl.origin,
        state,
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
      })
    : null;
  if (!handoffUrl) return authPage(request, 'no_session');

  return NextResponse.redirect(handoffUrl, { status: 303, headers: NO_STORE });
}
