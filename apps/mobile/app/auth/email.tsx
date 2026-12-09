/**
 * Email auth screen — sign in or create an account with email.
 *
 * Pushed from the welcome screen's "Continue with email". Layout follows the
 * Raycast iOS sign-up screen: back button + title, stacked pill fields, one
 * primary button; the account switch sits at the bottom.
 * Google and Apple live only on the welcome screen.
 *
 * Email methods come from env (lib/auth/auth-config): a one-time code and/or a
 * password. The code step replaces the form in place; back returns to the form.
 *
 * `?method=sso` (the welcome screen's "Continue with SSO", self-hosted instances):
 * the email alone, then the domain's identity provider in the browser.
 *
 * SSO required (KRTX-1716, lib/auth/sso-required): before a password, code,
 * sign-up or password-reset attempt the screen asks the API whether the
 * email's domain requires single sign-on. If it does, GoTrue is not called:
 * the SSO form replaces the form, the email kept, with the reason above it.
 * `?reason=sso_required&email=` opens the screen that way after the root
 * layout signs out a session the API refused with 403 `sso_required`. The SSO
 * form holds for that address only: an edited email gets the form back.
 */

import * as React from 'react';
import { BackHandler, View, type TextInputInstance } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useColorScheme } from 'nativewind';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { CaretLeftIcon as ChevronLeft } from '@/lib/icons';
import * as Haptics from 'expo-haptics';
import { checkAccessEmail } from '@kortix/sdk';

import { PillInput } from '@/components/kortix/pill-input';
import { useFieldRefocus } from '@/lib/ui/use-field-refocus';
import { SettingsGroup } from '@/components/kortix/settings-list';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { API_URL } from '@/api/config';
import { supabase } from '@/api/supabase';
import { useAuthContext, useLanguage } from '@/contexts';
import { magicLinkEnabled, passwordEnabled, type AuthMethod } from '@/lib/auth/auth-config';
import { emailRequiresSso } from '@/lib/auth/sso-required';
import { log } from '@/lib/logger';
import { analytics } from '@/lib/analytics';

/**
 * Email and password sit in one settings group (Jay, 2026-10-08): each field is
 * a `SettingsGroup` row tile, so the pill input drops its own fill and radius
 * and takes a settings row's height (`py-3` around 16px text) and inset.
 */
const FIELD_ROW_STYLE = {
  height: 48,
  borderRadius: 0,
  backgroundColor: 'transparent',
  paddingHorizontal: 16,
} as const;

/** Supabase email OTP length; the code field submits itself at this length. */
const OTP_LENGTH = 6;
const MIN_PASSWORD_LENGTH = 8;

type TranslateFn = (key: string, options?: any) => string;

const friendlySignInError = (t: TranslateFn, msg?: string): string => {
  if (!msg) return t('auth.couldNotSignIn', 'Could not sign in.');
  if (msg.includes('Invalid login credentials')) return t('auth.incorrectCredentials', 'Incorrect email or password.');
  if (msg.includes('Email not confirmed')) return t('auth.confirmEmailFirst', 'Confirm your email before signing in.');
  return msg;
};

const friendlySsoError = (t: TranslateFn, email: string, msg?: string): string | null => {
  if (msg && /cancel/i.test(msg)) return null;
  if (!msg || /not found|no sso provider|sso_provider_not_found|saml/i.test(msg)) {
    const domain = email.split('@')[1] ?? t('auth.thisDomain', 'this domain');
    return t('auth.ssoNotSetUp', {
      defaultValue: 'Single sign-on is not set up for {{domain}}.',
      domain,
    });
  }
  return msg;
};

const friendlyCodeError = (t: TranslateFn, msg?: string): string => {
  if (!msg) return t('auth.couldNotSendCode', 'Could not send a code.');
  if (/signups? not allowed|not allowed for otp|user not found|no user/i.test(msg)) {
    return t('auth.noAccountUsesEmail', 'No account uses this email. Create an account first.');
  }
  return msg;
};

/** The web form's pre-check: true when the email's domain requires single sign-on. */
const requiresSso = (email: string) =>
  emailRequiresSso(email, (address) => checkAccessEmail(address, { backendUrl: API_URL }));

export default function EmailAuthScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();
  const { t } = useLanguage();
  const { signIn, signUp, signInWithMagicLink, signInWithSSO, resetPassword } = useAuthContext();
  const params = useLocalSearchParams<{ method?: string; reason?: string; email?: string }>();
  // The address the API said must use single sign-on, else null.
  const [ssoRequiredFor, setSsoRequiredFor] = React.useState<string | null>(
    params.reason === 'sso_required' ? (params.email ?? '').trim().toLowerCase() : null
  );

  const [mode, setMode] = React.useState<'signin' | 'signup'>('signin');
  // Password first, like web (#9103): typing a password costs no auth email,
  // and the email code stays one tap away ("Use email code").
  const [method, setMethod] = React.useState<AuthMethod>(passwordEnabled ? 'password' : 'magic');
  const [email, setEmail] = React.useState(params.email ?? '');
  const [password, setPassword] = React.useState('');
  const ssoRequired = ssoRequiredFor !== null && email.trim().toLowerCase() === ssoRequiredFor;
  const ssoOnly = params.method === 'sso' || ssoRequired;
  const [loading, setLoading] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [info, setInfo] = React.useState<string | null>(null);
  const [sentEmail, setSentEmail] = React.useState<string | null>(null);
  const [otpCode, setOtpCode] = React.useState('');
  const [verifying, setVerifying] = React.useState(false);

  const passwordRef = React.useRef<TextInputInstance>(null);
  // Back from Mail with the code: the keyboard comes back on a tap and on return.
  const codeRef = React.useRef<TextInputInstance>(null);
  const refocusCode = useFieldRefocus(codeRef, !verifying);
  // Set when the user switches to a password, so the new field takes focus.
  const focusPasswordOnMount = React.useRef(false);

  const isSignup = !ssoOnly && mode === 'signup';
  // Creating an account always takes a password; signing in may use a code.
  const showPasswordField = !ssoOnly && (isSignup || method === 'password');
  const canSwitchMethod = !ssoOnly && !isSignup && magicLinkEnabled && passwordEnabled;
  const awaitingCode = !isSignup && method === 'magic' && !!sentEmail;
  const busy = loading || verifying;

  const emailValid = /\S+@\S+\.\S+/.test(email.trim());
  const canSubmit = showPasswordField
    ? emailValid && password.length >= MIN_PASSWORD_LENGTH
    : emailValid;

  const clearMessages = React.useCallback(() => {
    setErrorMessage(null);
    setInfo(null);
  }, []);

  const resetToForm = React.useCallback(() => {
    setSentEmail(null);
    setOtpCode('');
    clearMessages();
  }, [clearMessages]);

  // The domain requires single sign-on: the SSO form replaces this one.
  const switchToSso = React.useCallback(
    (address: string) => {
      setPassword('');
      resetToForm();
      setSsoRequiredFor(address);
    },
    [resetToForm]
  );

  // ── Every email door: validate, then one loading pass with fresh messages ──
  // `invalid`: why the input cannot be sent, else null. `checkSso`: ask the API
  // whether the domain requires single sign-on first (every door but SSO's).
  const submitEmail = React.useCallback(
    async (invalid: string | null, run: (trimmedEmail: string) => Promise<void>, checkSso = true) => {
      if (invalid) {
        setErrorMessage(invalid);
        return;
      }
      setLoading(true);
      clearMessages();
      try {
        const trimmedEmail = email.trim().toLowerCase();
        if (checkSso && (await requiresSso(trimmedEmail))) {
          switchToSso(trimmedEmail);
          return;
        }
        await run(trimmedEmail);
      } finally {
        setLoading(false);
      }
    },
    [email, clearMessages, switchToSso]
  );

  // ── Sign in: send a code, or check the password ───────────────────────────
  const handleSignIn = React.useCallback(() => {
    const resending = !!sentEmail;
    return submitEmail(
      emailValid ? null : t('auth.enterValidEmail', 'Enter a valid email address.'),
      async (trimmedEmail) => {
        try {
          if (method === 'magic') {
            const res = await signInWithMagicLink({ email: trimmedEmail });
            if (!res?.success) {
              setErrorMessage(friendlyCodeError(t, res?.error?.message));
              return;
            }
            setSentEmail(trimmedEmail);
            setOtpCode('');
            if (resending) setInfo(t('auth.newCodeSent', 'New code sent.'));
            return;
          }
          const res = await signIn({ email: trimmedEmail, password });
          if (!res?.success) {
            setErrorMessage(friendlySignInError(t, res?.error?.message));
            return;
          }
          router.replace('/');
        } catch (err: any) {
          log.error('Email sign-in exception:', err);
          setErrorMessage(err?.message || t('auth.couldNotSignIn', 'Could not sign in.'));
        }
      }
    );
  }, [emailValid, sentEmail, method, password, signIn, signInWithMagicLink, submitEmail, router, t]);

  // ── Create account ────────────────────────────────────────────────────────
  const handleSignUp = React.useCallback(() => {
    const invalid = !emailValid
      ? t('auth.enterValidEmail', 'Enter a valid email address.')
      : password.length < MIN_PASSWORD_LENGTH
        ? t('auth.passwordMinLength', {
            defaultValue: 'Use at least {{count}} characters for your password.',
            count: MIN_PASSWORD_LENGTH,
          })
        : null;
    return submitEmail(invalid, async (trimmedEmail) => {
      try {
        const res = await signUp({ email: trimmedEmail, password });
        if (!res?.success) {
          setErrorMessage(res?.error?.message || t('auth.couldNotCreateAccount', 'Could not create your account.'));
          return;
        }
        if (res.requiresEmailConfirmation) {
          setInfo(t('auth.confirmAccountPrompt', 'Check your email to confirm your account, then sign in.'));
          return;
        }
        router.replace('/');
      } catch (err: any) {
        log.error('Sign-up exception:', err);
        setErrorMessage(err?.message || t('auth.couldNotCreateAccount', 'Could not create your account.'));
      }
    });
  }, [emailValid, password, signUp, submitEmail, router, t]);

  // ── SSO: the email's domain → its identity provider in the browser ───────
  const handleSso = React.useCallback(
    () =>
      submitEmail(
        emailValid ? null : t('auth.enterWorkEmail', 'Enter your work email address.'),
        async (trimmedEmail) => {
          const res = await signInWithSSO(trimmedEmail);
          // Success is routed away by the auth layout.
          if (!res?.success) setErrorMessage(friendlySsoError(t, trimmedEmail, res?.error?.message));
        },
        false
      ),
    [emailValid, signInWithSSO, submitEmail, t]
  );

  const submit = ssoOnly ? handleSso : isSignup ? handleSignUp : handleSignIn;

  // ── Verify the emailed code ───────────────────────────────────────────────
  // `codeArg` lets the field submit the digits it just received, before the
  // `otpCode` state update has re-rendered this callback.
  const handleVerifyCode = React.useCallback(
    async (codeArg?: string) => {
      const code = (codeArg ?? otpCode).trim();
      if (code.length < OTP_LENGTH) {
        setErrorMessage(
          t('auth.enterDigitCode', {
            defaultValue: 'Enter the {{count}}-digit code from your email.',
            count: OTP_LENGTH,
          })
        );
        return;
      }
      setVerifying(true);
      clearMessages();
      // The app may have restarted since the code was sent: this launch finishes the sign-in.
      analytics.authStarted('email');
      try {
        const { data, error } = await supabase.auth.verifyOtp({
          email: (sentEmail ?? email).trim().toLowerCase(),
          token: code,
          type: 'email',
        });
        if (error) {
          setErrorMessage(
            /expired|invalid/i.test(error.message)
              ? t('auth.codeExpiredOrIncorrect', 'This code is expired or incorrect. Request a new one.')
              : error.message
          );
          return;
        }
        if (data.session) router.replace('/');
      } catch (err: any) {
        setErrorMessage(err?.message || t('auth.couldNotVerifyCode', 'Could not verify the code.'));
      } finally {
        setVerifying(false);
      }
    },
    [otpCode, sentEmail, email, clearMessages, router, t]
  );

  // Digits only; the code submits itself once complete.
  const handleCodeChange = React.useCallback(
    (value: string) => {
      const digits = value.replace(/\D/g, '').slice(0, OTP_LENGTH);
      setOtpCode(digits);
      setErrorMessage(null);
      if (digits.length === OTP_LENGTH && !verifying) void handleVerifyCode(digits);
    },
    [handleVerifyCode, verifying]
  );

  // ── Forgot password ───────────────────────────────────────────────────────
  // A recovery link would sign in the password identity the org closed.
  const handleForgotPassword = React.useCallback(
    () =>
      submitEmail(
        emailValid ? null : t('auth.enterEmailFirst', 'Enter your email address first.'),
        async (trimmedEmail) => {
          const res = await resetPassword({ email: trimmedEmail });
          if (!res?.success) {
            setErrorMessage(res?.error?.message || t('auth.couldNotSendResetEmail', 'Could not send the reset email.'));
            return;
          }
          setInfo(t('auth.checkEmailResetLink', 'Check your email for a link to reset your password.'));
        }
      ),
    [emailValid, resetPassword, submitEmail, t]
  );

  const toggleMode = React.useCallback(() => {
    void Haptics.selectionAsync();
    setMode((m) => (m === 'signin' ? 'signup' : 'signin'));
    resetToForm();
  }, [resetToForm]);

  const toggleMethod = React.useCallback(() => {
    void Haptics.selectionAsync();
    // Never carry a typed password across a method switch.
    setPassword('');
    focusPasswordOnMount.current = method === 'magic';
    setMethod((m) => (m === 'magic' ? 'password' : 'magic'));
    resetToForm();
  }, [method, resetToForm]);

  React.useEffect(() => {
    if (method !== 'password' || !focusPasswordOnMount.current) return;
    focusPasswordOnMount.current = false;
    passwordRef.current?.focus();
  }, [method]);

  // ── Back: the code step returns to the form; the form leaves the screen ──
  const handleBack = React.useCallback(() => {
    if (awaitingCode) {
      resetToForm();
      return;
    }
    if (router.canGoBack()) router.back();
    else router.replace('/auth');
  }, [awaitingCode, resetToForm, router]);

  React.useEffect(() => {
    if (!awaitingCode) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      resetToForm();
      return true;
    });
    return () => sub.remove();
  }, [awaitingCode, resetToForm]);

  const title = awaitingCode
    ? t('auth.checkYourEmail', 'Check your email')
    : ssoOnly
      ? t('auth.signInWithSso', 'Sign in with SSO')
      : isSignup
      ? t('auth.createYourAccount', 'Create your account')
      : t('auth.signInToYourAccount', 'Sign in to your account');

  const primaryLabel = ssoOnly
    ? loading
      ? t('auth.openingSignIn', 'Opening sign-in…')
      : t('auth.continueWithSso', 'Continue with SSO')
    : isSignup
    ? loading
      ? t('auth.creatingAccount', 'Creating account…')
      : t('auth.createAccount', 'Create account')
    : method === 'magic'
      ? loading
        ? t('auth.sendingCode', 'Sending code…')
        : t('common.continue', 'Continue')
      : loading
        ? t('auth.signingIn', 'Signing in…')
        : t('auth.signIn', 'Sign in');

  const messageText = errorMessage ? (
    <Text variant="muted" className="mt-3 text-destructive">
      {errorMessage}
    </Text>
  ) : info ? (
    <Text variant="muted" className="mt-3">
      {info}
    </Text>
  ) : null;

  return (
    <>
      {/* During the code step, swipe-back would skip the form; the header
          back button and Android back return to it instead. */}
      <Stack.Screen options={{ headerShown: false, gestureEnabled: !awaitingCode }} />
      <StatusBar style={colorScheme === 'dark' ? 'light' : 'dark'} />

      <View className="flex-1 bg-background">
        {/* Header — back button + title */}
        <View className="flex-row items-center gap-3 px-5 pb-2" style={{ paddingTop: insets.top + 8 }}>
          <Button
            variant="outline"
            size="icon"
            className="rounded-full"
            accessibilityLabel={awaitingCode ? t('auth.backToEmail', 'Back to email') : t('common.back', 'Back')}
            onPress={handleBack}>
            <Icon as={ChevronLeft} size={20} />
          </Button>
          <Text variant="large" className="flex-1" numberOfLines={1}>
            {title}
          </Text>
        </View>

        <KeyboardAwareScrollView
          bottomOffset={24}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            // flexGrow lets the spacer below pin the account switch to the
            // bottom of the screen when the form is short.
            flexGrow: 1,
            paddingHorizontal: 20,
            paddingTop: 16,
            paddingBottom: insets.bottom + 16,
          }}>
          {awaitingCode ? (
            /* ── Code step ── */
            <View>
              <Text variant="muted">{t('auth.enterCodeSentTo', 'Enter the code we sent to')}</Text>
              <Text variant="small" className="mt-1.5">
                {sentEmail}
              </Text>

              <PillInput
                ref={codeRef}
                onPressIn={refocusCode}
                value={otpCode}
                onChangeText={handleCodeChange}
                placeholder={t('auth.code', 'Code')}
                accessibilityLabel={t('auth.verificationCode', 'Verification code')}
                keyboardType="number-pad"
                textContentType="oneTimeCode"
                autoComplete="one-time-code"
                maxLength={OTP_LENGTH}
                editable={!verifying}
                autoFocus
                style={{ marginTop: 20, fontVariant: ['tabular-nums'] }}
              />

              {messageText}

              <Button
                size="lg"
                variant={verifying ? 'secondary' : 'default'}
                className="mt-3 rounded-full"
                disabled={verifying || otpCode.length < OTP_LENGTH}
                onPress={() => void handleVerifyCode()}>
                <Text>{verifying ? t('auth.verifying', 'Verifying…') : t('auth.verify', 'Verify')}</Text>
              </Button>

              <View className="mt-2 flex-row items-center justify-center">
                <Button variant="ghost" size="sm" disabled={busy} onPress={() => void handleSignIn()}>
                  <Text>{t('auth.resendCode', 'Resend code')}</Text>
                </Button>
                <Button variant="ghost" size="sm" disabled={verifying} onPress={resetToForm}>
                  <Text>{t('auth.changeEmail', 'Change email')}</Text>
                </Button>
              </View>
            </View>
          ) : (
            /* ── Sign in / Create account ── */
            <View>
              {ssoRequired && (
                <Text variant="muted" className="mb-5">
                  {t(
                    'auth.ssoRequired',
                    'Your organization requires single sign-on. Continue with SSO instead.'
                  )}
                </Text>
              )}
              <SettingsGroup>
                <PillInput
                  style={FIELD_ROW_STYLE}
                  value={email}
                  onChangeText={(value) => {
                    setEmail(value);
                    clearMessages();
                  }}
                  placeholder={ssoOnly ? t('auth.workEmail', 'Work email') : t('auth.emailAddress', 'Email address')}
                  accessibilityLabel={t('auth.emailAddress', 'Email address')}
                  keyboardType="email-address"
                  // `username`, not `emailAddress`/`email`: iOS AutoFill and
                  // Android password managers pair a saved password with the
                  // field marked as the account name, even when it is an email.
                  textContentType="username"
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!busy}
                  returnKeyType={showPasswordField ? 'next' : 'go'}
                  submitBehavior={showPasswordField ? 'submit' : 'blurAndSubmit'}
                  onSubmitEditing={() => {
                    if (showPasswordField) passwordRef.current?.focus();
                    else void submit();
                  }}
                />

                {showPasswordField && (
                  <PillInput
                    ref={passwordRef}
                    style={FIELD_ROW_STYLE}
                    value={password}
                    onChangeText={(value) => {
                      setPassword(value);
                      clearMessages();
                    }}
                    placeholder={
                      isSignup
                        ? t('auth.passwordWithMin', {
                            defaultValue: 'Password ({{count}}+ characters)',
                            count: MIN_PASSWORD_LENGTH,
                          })
                        : t('auth.password', 'Password')
                    }
                    accessibilityLabel={t('auth.password', 'Password')}
                    secureTextEntry
                    textContentType={isSignup ? 'newPassword' : 'password'}
                    autoComplete={isSignup ? 'new-password' : 'password'}
                    editable={!busy}
                    returnKeyType="go"
                    onSubmitEditing={() => void submit()}
                  />
                )}
              </SettingsGroup>

              {messageText}

              <Button
                size="lg"
                variant={loading ? 'secondary' : 'default'}
                className="mt-3 rounded-full"
                disabled={busy || !canSubmit}
                onPress={() => void submit()}>
                <Text>{primaryLabel}</Text>
              </Button>

              {!ssoOnly && !isSignup && method === 'password' && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-2 self-center"
                  disabled={busy}
                  onPress={handleForgotPassword}>
                  <Text>{t('auth.forgotPassword', 'Forgot password?')}</Text>
                </Button>
              )}

            </View>
          )}

          {/* Pinned to the bottom: the account switch, then the sign-in
              method switch. */}
          <View className="flex-1" />
          <View className="pt-8">
            {!awaitingCode && !ssoOnly && (
              <Button size="lg" className="rounded-full" disabled={busy} onPress={toggleMode}>
                <Text>{isSignup ? t('auth.signIn', 'Sign in') : t('auth.createAccount', 'Create account')}</Text>
              </Button>
            )}
            {/* Also shown on the code step: switching to a password leaves the
                code step for the form, keeps the email, and focuses the
                password field. */}
            {canSwitchMethod && (
              <Button
                size="lg"
                variant="secondary"
                className={awaitingCode ? 'rounded-full' : 'mt-3 rounded-full'}
                disabled={busy}
                onPress={toggleMethod}>
                <Text>{method === 'magic' ? t('auth.usePassword', 'Use password') : t('auth.useEmailCode', 'Use email code')}</Text>
              </Button>
            )}
          </View>
        </KeyboardAwareScrollView>
      </View>
    </>
  );
}
