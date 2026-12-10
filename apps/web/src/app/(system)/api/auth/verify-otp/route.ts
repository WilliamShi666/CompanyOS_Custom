import { getTranslations } from '@/i18n/get-translations';
import { normalizeLocale } from '@/i18n/locale';
import { NextRequest, NextResponse } from 'next/server';

import { buildMobileSessionHandoffUrl } from '@/lib/auth/mobile-handoff';
import { markSessionCookiesHttpOnly, toPublicSession } from '@/lib/auth/server-session';
import { sameOriginRequest } from '@/lib/auth/submit-auth';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

// ---------------------------------------------------------------------------
// POST /api/auth/verify-otp — trade an email code or a one-time token hash for
// a session. The session lands in the HttpOnly cookie on THIS response; the
// browser gets only the public part (`lib/auth/server-session.ts`).
//
//   { email, token, type: 'email' }        the six-digit code on /auth
//   { token_hash, type: 'magiclink' }      the Kortix in Chrome side panel
//   + mobileCallbackState                  answer the native hand-off URL too
// ---------------------------------------------------------------------------

const NO_STORE = { 'Cache-Control': 'no-store, private' } as const;

type Body = {
  email?: unknown;
  token?: unknown;
  token_hash?: unknown;
  type?: unknown;
  mobileCallbackState?: unknown;
  locale?: unknown;
};

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

export async function POST(request: NextRequest) {
  const t = await getTranslations('auth.routeErrors');
  if (!sameOriginRequest(request)) {
    return NextResponse.json({ error: { message: t('crossSite') } }, { status: 403, headers: NO_STORE });
  }
  let body: Body;
  try {
    body = (await request.json()) as Body;
  } catch {
    return NextResponse.json({ error: { message: t('invalidRequest') } }, { status: 400, headers: NO_STORE });
  }

  const email = text(body.email);
  const token = text(body.token);
  const tokenHash = text(body.token_hash);
  const supabase = await createClient();
  const verified =
    body.type === 'email' && email && token
      ? await supabase.auth.verifyOtp({ email, token, type: 'email' })
      : body.type === 'magiclink' && tokenHash
        ? await supabase.auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' })
        : null;

  if (!verified) {
    return NextResponse.json({ error: { message: t('invalidRequest') } }, { status: 400, headers: NO_STORE });
  }
  if (verified.error || !verified.data.session) {
    return NextResponse.json(
      { error: { message: verified.error?.message ?? 'Verification failed', code: verified.error?.code ?? null } },
      { status: 400, headers: NO_STORE },
    );
  }

  const explicitLocale =
    normalizeLocale(text(body.locale)) ??
    normalizeLocale(request.headers.get('x-next-intl-locale'));
  let sessionUser = verified.data.user;
  if (explicitLocale && sessionUser && !sessionUser.user_metadata?.locale) {
    try {
      await supabase.auth.updateUser({
        data: {
          ...(sessionUser.user_metadata ?? {}),
          locale: explicitLocale,
        },
      });
      sessionUser = {
        ...sessionUser,
        user_metadata: { ...(sessionUser.user_metadata ?? {}), locale: explicitLocale },
      };
    } catch {
      // Non-blocking: never fail OTP verification if locale seeding fails.
    }
  }

  await markSessionCookiesHttpOnly();
  const session = verified.data.session;
  const mobileCallbackState = text(body.mobileCallbackState);
  return NextResponse.json(
    {
      session: toPublicSession(session, sessionUser),
      // The app signs in with the same session it would have read from the
      // cookie. Built here: the refresh token never reaches page scripts.
      mobileHandoffUrl: mobileCallbackState
        ? buildMobileSessionHandoffUrl({
            origin: request.headers.get('origin') ?? request.nextUrl.origin,
            state: mobileCallbackState,
            accessToken: session.access_token,
            refreshToken: session.refresh_token,
          })
        : null,
    },
    { headers: NO_STORE },
  );
}
