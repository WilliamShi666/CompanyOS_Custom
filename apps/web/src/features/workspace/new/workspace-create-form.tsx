'use client';

import { readAccountParam } from '@kortix/ui/workspace/new/account-param';
import { readSourceParam } from '@kortix/ui/workspace/new/source-param';
import { useTranslations } from '@/i18n/use-translations';
import { AnimatePresence, m } from 'motion/react';
import { useReducedMotion } from '@kortix/ui/internal/hooks/use-reduced-motion';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { Button } from '@kortix/ui/button';
import { Checkbox } from '@kortix/ui/checkbox';
import { Input } from '@kortix/ui/input';
import { KortixLogo } from '@kortix/ui/kortix-logo';
import { Label } from '@kortix/ui/label';
import { ProjectIconField } from '@kortix/ui/workspace/projects/modal/project-icon-field';
import { useAuth } from '@/features/providers/auth-provider';
import { AdvancedFields } from '@kortix/ui/workspace/new/advanced-fields';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '@kortix/ui/disclosure';
import { useGitAccountChoiceShown } from '@kortix/ui/workspace/new/use-git-account-choice';
import {
  INITIAL_FORM_STATE,
  isSubmittable,
  type NewWorkspaceFormState,
} from '@kortix/ui/workspace/new/new-workspace-form';
import { useCreateWorkspace } from '@kortix/ui/workspace/new/use-create-workspace';
import { WorkspaceHandoff } from '@kortix/ui/workspace/new/workspace-handoff';
import {
  suggestWorkspaceName,
  validateWorkspaceName,
  workspaceNameMessage,
} from '@kortix/ui/workspace/new/workspace-name';
import { useWorkspaceDirectory } from '@kortix/ui/workspace/sidebar/use-workspace-directory';
import { canCreateWorkspace, ownGitSourceWorkspaceId } from '@kortix/ui/workspace/project-selector/project-selector-model';
import { useAdminRole } from '@kortix/ui/internal/hooks/admin/use-admin-role';
import { isAccountCreationRestricted, isBillingEnabled } from '@/lib/config';
import { sanitizeAuthReturnUrl } from '@/lib/auth/return-url';
import { cn, uiRoutes } from '@kortix/ui';
import { openSignupTrialCheckout } from '@/features/billing/signup-trial';

/**
 * The form <-> `WorkspaceHandoff` swap's ONLY transition — a plain opacity
 * cross-fade, no transform. The two states are different heights and the page
 * centers its column, so the swap already reflows; a slide or scale on top of
 * that reads as two competing motions. `mode="wait"` for the same reason —
 * overlapping two blocks of different heights shows both at once at two
 * vertical rhythms.
 *
 * Kept short because this is the response to pressing Create — 300ms total,
 * exit at ~66% of enter. The handoff's own caption stagger runs inside this
 * fade, so a slower swap would swallow it.
 */
const EASE_OUT: [number, number, number, number] = [0, 0, 0.2, 1];
const SWAP_IN = { duration: 0.18, ease: EASE_OUT };
const SWAP_OUT = { duration: 0.12, ease: EASE_OUT };

/**
 * The icon reveal — the name field gives up room for a tile that was not there.
 *
 * `ease-in-out`, not this file's `EASE_OUT`: this is a RESIZE of a row already
 * on screen, and an ease-out snaps it to a stop. Animating `width` is the
 * sanctioned exception to transform-and-opacity-only — both ends are KNOWN
 * (`0` and `ICON_WIDTH`), so there is no `auto` to measure and nothing outside
 * this one row to reflow. Exit runs at ~77% of enter.
 */
const EASE_IN_OUT: [number, number, number, number] = [0.77, 0, 0.175, 1];
const ICON_REVEAL = { duration: 0.22, ease: EASE_IN_OUT };
const ICON_HIDE = { duration: 0.17, ease: EASE_IN_OUT };

/**
 * The icon column's open width: the `size-10` tile PLUS the gap after it.
 * Border-box clamps content, not padding, so the animated `paddingRight`
 * (`ICON_GAP`) is carved out of this width — at the old `2.5rem` a wider gap
 * only clipped the tile. `size-10` is `10 × --spacing` (0.23rem) = 2.3rem.
 * Keep in step with the trigger's own `triggerClassName` below.
 */
const ICON_GAP = '0.5rem';
/** Tile + gap: 2.3rem + `ICON_GAP`. Change the two together. */
const ICON_WIDTH = '2.8rem';

/**
 * The one create-a-workspace form (KRTX-5440). `/workspaces/new` renders it,
 * and so does `/workspaces` for a person with no workspace and no invite, so
 * both doors show the same fields, the same Advanced fold and the same
 * request.
 *
 * The primary form is the name, the icon and Create. Advanced holds every
 * optional choice (the repository source and the EU data boundary) and starts
 * collapsed: a name-only create is a Kortix-managed workspace with no data
 * boundary. Advanced closes at any time; what it holds stays in the form state
 * and is sent with the create.
 *
 * No account picker: a workspace is one account and its project (Workspaces
 * D3), so Create makes the whole workspace, and the server always makes its
 * new account. The managed source sends `new_workspace: true`. The GitHub
 * sources name the account whose GitHub connection they use
 * (`githubSourceAccount`: a workspace the caller owns or administers), because
 * installations are account-scoped; the server creates the new workspace with
 * a grant for the one repository.
 *
 * It issues no MUTATING request on mount. The only write is the one the submit
 * button drives, through `useCreateWorkspace`, with a stable
 * `idempotency_key`. It reads the workspace directory (the same queries the
 * chooser and the switcher read) for the source account.
 *
 * Self-host with account creation restricted (`KORTIX_RESTRICT_ACCOUNT_CREATION`)
 * lets only a platform admin create; the form says to ask an admin for an
 * invite.
 *
 * `firstWorkspace` (the chooser of a person with no workspace and no invite,
 * on a deployment with billing): the form creates the workspace by itself,
 * with its suggested name and no click (KRTX-5516), the same single create
 * with the same `idempotency_key`. The signup trial's Checkout opens when the
 * API offers one (`openSignupTrialCheckout`), as soon as the create is
 * accepted and before its repository exists (KRTX-5522); the Checkout's
 * return waits for the workspace (`SignupTrialReturnWatcher`). Without a
 * trial the workspace opens as usual. A failed create shows the form, its
 * error and Try again.
 */
export function WorkspaceCreateForm({
  connectComputer: connectComputerProp = false,
  firstWorkspace = false,
  footer,
  onSubmittingChange,
}: {
  /** Create at once and offer the signup trial: see above. */
  firstWorkspace?: boolean;
  /** Open the created workspace on its Computer settings (`?connect=computer` does the same). */
  connectComputer?: boolean;
  /** Under the form, hidden with it while the create runs. */
  footer?: ReactNode;
  /** The create started or ended: the host withholds its escapes meanwhile. */
  onSubmittingChange?: (submitting: boolean) => void;
}) {
  const t = useTranslations('newWorkspace');
  const tWorkspaces = useTranslations('workspaces.create');
  const { user } = useAuth();
  const searchParams = useSearchParams();
  const router = useRouter();
  const connectComputer = connectComputerProp || searchParams?.get('connect') === 'computer';
  // `?returnUrl=` sends the person back where a workspace was missing (the
  // CLI sign-in page) once it exists. Same-origin paths only
  // (`sanitizeAuthReturnUrl`); anything else falls back to the workspace.
  const rawReturnUrl = searchParams?.get('returnUrl');
  const returnUrl = rawReturnUrl ? sanitizeAuthReturnUrl(rawReturnUrl, '') : '';
  // A return URL or the Computer settings name their own destination: those
  // creates keep the click and open where they were asked to.
  const autoCreate = firstWorkspace && isBillingEnabled() && !returnUrl && !connectComputer;

  // `?source=` is how the picked repository source survives the real
  // navigation to `/github/setup` and back (`readSourceParam`). Read into the
  // INITIAL state only — a lazy `useState` initializer, so a later param
  // change never fights the user's own Select.
  const initialSource = readSourceParam(new URLSearchParams(searchParams?.toString() ?? ''));

  // `?account=` survives the round trip to `/github/setup` (`readAccountParam`).
  // It only ever names the GitHub source account; any other id is ignored
  // below (`effectiveAccountId`).
  const returnedAccountId = readAccountParam(new URLSearchParams(searchParams?.toString() ?? ''));

  const [state, setState] = useState<NewWorkspaceFormState>(() => ({
    ...INITIAL_FORM_STATE,
    ...(initialSource ? { source: initialSource } : {}),
  }));
  const [touched, setTouched] = useState(false);
  // Seed a friendly default name once, after mount — not in the `useState`
  // initializer, because a random value there differs between the server
  // render and the client's first render (a hydration mismatch). A name the
  // user already has is never replaced.
  useEffect(() => {
    setState((current) => (current.name ? current : { ...current, name: suggestWorkspaceName() }));
  }, []);
  const reduceMotion = useReducedMotion();
  // One source for "is the icon column open" — the animation, the a11y
  // attributes and the inert gate all read the same value.
  const showIcon = state.name.trim().length > 0;
  // The trial Checkout opens as soon as the create is accepted, while the
  // repository is still being made (KRTX-5522); the create ends on the server
  // after the page has left. The end of the create opens the workspace only
  // when no Checkout opened, and asks for one itself on an API that reports
  // no acceptance.
  const trialCheckout = useRef<Promise<boolean> | null>(null);
  const openTrial = (projectId: string, accountId: string) =>
    openSignupTrialCheckout(projectId, accountId).catch(() => false);
  const {
    create,
    status,
    error: createError,
    retry,
    canRetry,
    phase,
  } = useCreateWorkspace({
    onAccepted: autoCreate
      ? ({ account_id: accountId, project_id: projectId }) => {
          trialCheckout.current = openTrial(projectId, accountId);
        }
      : undefined,
    enterProject: returnUrl
      ? () => router.replace(returnUrl)
      : connectComputer
        ? (projectId) => router.replace(`/workspaces/${encodeURIComponent(projectId)}/settings/computer`)
        : autoCreate
          ? (projectId, project) =>
              void (trialCheckout.current ?? openTrial(projectId, project.account_id)).then((opened) => {
                if (!opened) router.replace(uiRoutes().project(encodeURIComponent(projectId)));
              })
          : undefined,
  });
  const submitting = status === 'creating';
  useEffect(() => {
    onSubmittingChange?.(submitting);
  }, [onSubmittingChange, submitting]);

  // Every name error the form model refuses live reports itself live
  // (`workspaceNameMessage`): the too-long and illegal-character errors
  // disable Create the moment they exist, so the message must be there when
  // the button goes dark. Only "required" waits for the field to be left
  // once: it is also true before the first keystroke, and validating it on
  // the first keystroke would tell the user "Name is required" while they
  // are still typing the name.
  const nameError = useMemo(
    () => workspaceNameMessage(validateWorkspaceName(state.name), touched, t),
    [state.name, t, touched],
  );

  // The account whose GitHub connection the GitHub sources use, if any
  // (`AdvancedFields`). The managed source names no account.
  const directory = useWorkspaceDirectory();
  const sourceAccountId = directory.githubSourceAccount?.account_id ?? null;
  const effectiveAccountId =
    returnedAccountId && returnedAccountId !== sourceAccountId ? null : sourceAccountId;
  // Your own GitLab or Bitbucket connects through a workspace you own.
  const gitSourceWorkspaceId = ownGitSourceWorkspaceId(directory.workspaces);
  const effectiveState: NewWorkspaceFormState = { ...state, accountId: effectiveAccountId, gitSourceWorkspaceId };
  // Advanced starts collapsed, and opens on load only when `?source=` brought
  // back a GitHub pick from `/github/setup`. It stays open where the instance
  // has no managed git: there the repository choice is required, not optional.
  const [advancedOpen, setAdvancedOpen] = useState(() => initialSource !== null && initialSource !== 'managed');
  const gitChoiceRequired = useGitAccountChoiceShown();
  const advancedShown = advancedOpen || gitChoiceRequired;

  const { data: adminRole } = useAdminRole();
  const restrictedOut = !canCreateWorkspace({
    restricted: isAccountCreationRestricted(),
    isPlatformAdmin: Boolean(adminRole?.isAdmin),
  });

  // What blocks submit is a missing input (`isSubmittable`), the directory
  // still loading, an in-flight create, or a restricted instance. There is no
  // plan cap to pre-check: every create makes a new workspace.
  const canSubmit =
    isSubmittable(effectiveState) &&
    !directory.loading &&
    !submitting &&
    !restrictedOut;

  // The one automatic create: once, when the suggested name and the directory
  // are in. A failure leaves the form up; Try again or Create retries it.
  const autoCreated = useRef(false);
  useEffect(() => {
    if (!autoCreate || autoCreated.current || !canSubmit) return;
    autoCreated.current = true;
    void create(effectiveState);
  }, [autoCreate, canSubmit, create, effectiveState]);

  return (
    // TWO states, one swap — see the `SWAP_IN`/`SWAP_OUT` doc comment above.
    // `initial={false}` so neither side fades in on first paint. On success the
    // orchestration navigates to `/workspaces/<id>` (KRTX-1419), so there is no
    // post-create window for the form to reappear in. The header lives INSIDE
    // the form branch: "Create a workspace" above a screen that is already
    // creating one is stale.
    <AnimatePresence mode="wait" initial={false}>
      {submitting ? (
        <m.div
          key="handoff"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1, transition: SWAP_IN }}
          exit={{ opacity: 0, transition: SWAP_OUT }}
        >
          {/* `state.name` is the form's own state, so the name shown is the
              one submitted. `phase` is the latest streamed provisioning phase
              (KRTX-1543); `null` (GitHub sources, fallback) renders the base
              screen. */}
          <WorkspaceHandoff workspaceName={state.name.trim()} phase={phase} />
        </m.div>
      ) : (
        <m.div
          key="form"
          className="flex flex-col gap-10"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1, transition: SWAP_IN }}
          exit={{ opacity: 0, transition: SWAP_OUT }}
        >
          <header className="flex flex-col items-center gap-2 text-center">
            <KortixLogo size={28} variant="icon" className="mb-3" />
            <h1 className="text-foreground text-2xl font-semibold tracking-tight">{tWorkspaces('title')}</h1>
            <p className="text-muted-foreground text-sm text-balance">{tWorkspaces('description')}</p>
          </header>

          <form
            className="flex flex-col gap-6"
            data-testid="workspace-create-form"
            onSubmit={(event) => {
              event.preventDefault();
              setTouched(true);
              if (!canSubmit) return;
              void create(effectiveState);
            }}
          >
            {/* No card. A single question does not need a bordered surface. */}
            <div className="flex flex-col space-y-4">
            <div className={cn('grid grid-cols-[auto_1fr] items-end', state.icon && 'gap-0')}>
              <m.div
                // ONE element, always mounted, retargeting its width —
                // NOT an AnimatePresence enter/exit. Mount/unmount
                // restarts from zero, so backspacing to empty and typing
                // again (one space flips `trim()`) put a second tile in
                // the grid track while the first was still leaving. A
                // persistent element blends instead: interrupt it
                // mid-collapse and it turns around from where it is.
                initial={false}
                animate={
                  reduceMotion
                    ? { opacity: showIcon ? 1 : 0 }
                    : {
                        width: showIcon ? ICON_WIDTH : 0,
                        // Animated, not a static `pr-3`: border-box clamps
                        // CONTENT, not padding, so a fixed padding-right
                        // survives `width: 0` as a 12px stub holding the
                        // column open. This closes it completely.
                        paddingRight: showIcon ? ICON_GAP : 0,
                        opacity: showIcon ? 1 : 0,
                        filter: showIcon ? 'blur(0px)' : 'blur(2px)',
                      }
                }
                transition={showIcon ? ICON_REVEAL : ICON_HIDE}
                // Collapsed, the box is still in the DOM at zero width —
                // without these it stays focusable and clickable.
                aria-hidden={!showIcon}
                inert={!showIcon ? true : undefined}
                className="overflow-hidden"
              >
                <ProjectIconField
                  value={state.icon}
                  onChange={(emoji) => setState((s) => ({ ...s, icon: { emoji } }))}
                  onGlyphChange={(glyph) => setState((s) => ({ ...s, icon: { glyph } }))}
                  fallbackLabel={state.name}
                  triggerClassName="size-10"
                />
              </m.div>

              {/* NO `col-span-2` when the name is empty. It looks like it
                    should reclaim the width, but the icon is still a grid
                    item needing track 1 — so spanning both tracks pushes it
                    onto a SECOND ROW, and the tile lands above the field
                    instead of beside it. That is what read as a broken exit
                    animation. Unnecessary as well as harmful: with the icon
                    track collapsed to nothing, `1fr` already takes the whole
                    row. */}
              <div className="flex w-full min-w-0 flex-col space-y-3">
                <Label htmlFor="workspace-name">{t('name.label')}</Label>
                <Input
                  id="workspace-name"
                  autoFocus
                  autoCapitalize="none"
                  autoCorrect="off"
                  value={state.name}
                  onChange={(event) => setState((s) => ({ ...s, name: event.target.value }))}
                  onBlur={() => setTouched(true)}
                  placeholder={t('name.placeholder')}
                  // No `maxLength`: the browser would clip typed and pasted
                  // names at the limit with no message, and the validation
                  // below would stay unreachable. The limit is enforced by
                  // `isSubmittable` (shared form model) + the live message.
                  size="md"
                  className="w-full"
                  aria-invalid={nameError ? true : undefined}
                  aria-describedby={nameError ? 'workspace-name-error' : undefined}
                />
              </div>
            </div>

              {/* Below the grid, not inside the field's column: the message
                  is about the row as a whole and gets the full width. */}
              {nameError ? (
                <p id="workspace-name-error" className="text-destructive text-xs">
                  {nameError}
                </p>
              ) : null}

              {/* The free-credit rule, before the create (finding 10): one
                  grant per person, on their first workspace. */}
              {isBillingEnabled() ? (
                <p className="text-muted-foreground text-xs" data-testid="create-free-credits-rule">
                  {tWorkspaces('freeCreditsRule')}
                </p>
              ) : null}

              {!directory.loading && restrictedOut ? (
                <p className="text-muted-foreground text-xs">
                  {tWorkspaces('restricted', { email: user?.email ?? '' })}
                </p>
              ) : null}
            </div>

            <Button type="submit" size="lg" disabled={!canSubmit} className="w-full">
              {tWorkspaces('submit')}
            </Button>
            <Disclosure open={advancedShown} onOpenChange={setAdvancedOpen} className="flex flex-col">
              <DisclosureTrigger>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground hover:text-foreground self-center"
                  data-testid="new-workspace-advanced"
                >
                  {t('advanced')}
                </Button>
              </DisclosureTrigger>
              <DisclosureContent>
                <div className="flex flex-col space-y-6 pt-4">
                  {/* `effectiveAccountId`: the GitHub source account. Null hides
                      the GitHub sources (their installations are account-scoped);
                      managed needs no account. */}
                  <AdvancedFields
                    forceChoice
                    connectComputer={connectComputer}
                    state={state}
                    accountId={effectiveAccountId}
                    gitSourceWorkspaceId={gitSourceWorkspaceId}
                    noGitHubSourceAccount={!directory.loading && !directory.githubSourceAccount}
                    onChange={setState}
                  />
                  {/* The EU data boundary, chosen at the start: the create turns
                      the switch on before the workspace has Files or a sandbox,
                      so nothing has to be removed first. Unchecked by default:
                      it turns off Composio connectors. Managed source only: a
                      GitHub source keeps the config on GitHub. Changed later in
                      Workspace settings → General → Compliance
                      (`DataBoundaryCard`). */}
                  {state.source === 'managed' ? (
                    <label className="flex cursor-pointer items-start gap-2.5" data-testid="create-eu-data-boundary">
                      <Checkbox
                        checked={state.euDataBoundary === true}
                        onCheckedChange={(checked) => setState((s) => ({ ...s, euDataBoundary: checked }))}
                        className="mt-px"
                      />
                      <span className="min-w-0 leading-tight">
                        <span className="text-foreground block text-sm">{tWorkspaces('euDataBoundary')}</span>
                        <span className="text-muted-foreground mt-1 block text-xs">{tWorkspaces('euDataBoundaryHint')}</span>
                      </span>
                    </label>
                  ) : null}
                </div>
              </DisclosureContent>
            </Disclosure>

            {/* Form-level, not a field error: every failure `messageFor`
                (`use-create-workspace.ts`) maps is about the SUBMIT, not a single field. `role="alert"` announces it the moment
                `status` flips to `'error'`. Retry is gated on `canRetry`: the
                managed-git-unavailable 503 is a server configuration state,
                and `retry` reuses the SAME idempotency key, so it can never
                turn that into a success. */}
            {status === 'error' && createError ? (
              <div role="alert" className="flex flex-col items-center gap-1.5">
                <p className="text-destructive text-center text-xs">{createError}</p>
                {canRetry ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground hover:text-foreground"
                    onClick={retry}
                  >
                    {t('actions.tryAgain')}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </form>
          {footer}
        </m.div>
      )}
    </AnimatePresence>
  );
}
