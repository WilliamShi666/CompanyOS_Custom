"use client";

import {
  connectorDerivedState,
  getDiscoverConnector,
  getSlackInstallation,
  getSlackMode,
  getWorkspaceModelPicker,
  inviteWorkspaceMember,
  listConnectors,
  setWorkspaceOnboardingComplete,
  setWorkspaceOnboardingProfile,
  type AdminConnector,
  type DiscoverConnectorDetail,
  type KortixProject,
  type OnboardingProfile,
  type OnboardingUseCase,
} from "@kortix/sdk";
import { contract, FRESHNESS, qk, useTeamsInstall } from "@kortix/sdk/react";
import {
  ArrowRightIcon,
  CalculatorIcon,
  CodeIcon,
  DotsThreeIcon,
  HandshakeIcon,
  type Icon,
  KeyIcon,
  LifebuoyIcon,
  MagnifyingGlassIcon,
  MegaphoneIcon,
  PenNibIcon,
  RocketLaunchIcon,
  UserIcon,
  UsersThreeIcon,
} from "@phosphor-icons/react";
import { chalkColors } from "@kortix/shared";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

import { parseInviteEmails } from "../../access/access/invite-people-dialog";
import { useCatalog } from "../../customize/connectors/catalog/use-catalog";
import { useCatalogAutoload } from "../../customize/connectors/catalog/use-catalog-autoload";
import { appNameKey, catalogEntryFromDiscover, type CatalogEntry } from "../../customize/connectors/catalog/catalog-entry";
import { useTranslations } from "../../i18n";
import { StepNav } from "../../internal/auth/auth-primitives";
import { ConnectorLogo } from "../../internal/connector-logo/connector-logo";
import { MicrosoftTeams } from "../../internal/icons/microsoft-teams";
import { Slack } from "../../internal/icons/slack";
import { SolidCheckIcon } from "../../internal/icons/solid-check-icon";
import { useCan } from "../../internal/lib/use-permission";
import { cn } from "../../internal/lib/utils";
import { Alert, AlertActions, AlertDescription } from "../../primitives/alert";
import { Button } from "../../primitives/button";
import { Dialog, DialogPopup, DialogPortal } from "../../primitives/dialog";
import { FadedScrollArea } from "../../primitives/faded-scroll-area";
import { Input } from "../../primitives/input";
import {
  InputGroupSearch,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from "../../primitives/input-group";
import { faviconUrlForHostname } from "../../lib/favicon";
import { KortixLogo } from "../../primitives/kortix-logo";
import { SessionDotMatrix } from "../../primitives/dot-matrix/session-dot-matrix";
import { Skeleton } from "../../primitives/skeleton";
import { UiLink } from "../../providers/ui-provider";
import { isRunnableModel } from "../../session/models/model-availability";
import { ModelConnectionLayoutContext } from "../../session/models/model-connection-layout";
import { ConnectPlanRows } from "../../session/models/subscription-offer";
import { useModelConnectionGate } from "../../session/models/use-model-connection-gate";
import { flattenCatalog } from "../../session/models/use-workspace-model-gate";
import {
  connectApp,
  connectMcpApp,
  connectionSlugFor,
  connectReturnUrl,
  McpSignInFailedError,
  McpSignInUnavailableError,
  onboardingConnectRoute,
} from "../projects/onboarding/connect-app";
import {
  firstOnboardingStep,
  forgetSignupChannel,
  onboardingAppIds,
  profileToSave,
  readOnboardingProfile,
  readOnboardingChat,
  readSignupSolo,
  useCases,
  visibleOnboardingSteps,
  type OnboardingChat,
  type OnboardingStep,
} from "./workspace-onboarding-steps";

/**
 * The guided setup of a new workspace, before its first chat: who the team is,
 * which model runs, which tools the agents reach. Every answer is a real write
 * that the wizard waits for; a step a person skips stays "Not connected", never
 * "Connected". Finishing stamps the workspace onboarded
 * (`PATCH /workspaces/:id/onboarding`), then `onFinished` opens the first chat.
 *
 * Completion is workspace-wide: the stamp ends the wizard for every member.
 * Answers already saved resume the wizard on any device.
 */
export function WorkspaceOnboardingWizard(props: {
  projectId: string;
  project: KortixProject;
  onFinished: () => void;
}) {
  return <WorkspaceOnboardingWizardState key={props.projectId} {...props} />;
}

function WorkspaceOnboardingWizardState({
  projectId,
  project,
  onFinished,
}: {
  projectId: string;
  project: KortixProject;
  onFinished: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const savedProfile = readOnboardingProfile(project);
  const [step, setStep] = useState<OnboardingStep>(() =>
    firstOnboardingStep(savedProfile),
  );
  // The team chat `/signup` heard about. The browser holds it, so the server
  // render reads none and the client fills it in.
  const chat = useSyncExternalStore(noSubscription, readOnboardingChat, noChat);
  // Inviting is offered to a person who may invite members, unless `/signup`
  // heard they work alone.
  const solo = useSyncExternalStore(noSubscription, readSignupSolo, notSolo);
  // While the probe answers, the step counts: Apps never offers "Open
  // workspace" to a person the invite step is about to appear for.
  const invitePermission = useCan({ accountId: project.account_id }, "member.invite");
  const canInvite = invitePermission.allowed === true || invitePermission.isLoading;

  const models = useWorkspaceModels(projectId);
  const apps = useWorkspaceApps(projectId);
  const finish = useFinish(projectId, onFinished);
  // The apps picked on `apps`, in pick order; `connect` signs each one in.
  // An app is one name: the catalogue can hold a Kortix and a managed record
  // of the same app, and picking either picks that app once.
  const [picked, setPicked] = useState<CatalogEntry[]>([]);
  // Apps signed in on the connect step, by app name. The pick grid reads them
  // too: its catalogue data stays cached, so going back must still say Connected.
  const [signedIn, setSignedIn] = useState<ReadonlySet<string>>(() => new Set());
  const markSignedIn = (entry: CatalogEntry) =>
    setSignedIn((current) => new Set(current).add(appNameKey(entry.name)));
  // The app whose sign-in popup is open. Leaving the connect step then would
  // drop the popup's guard, so the step bar waits for it.
  const [connecting, setConnecting] = useState<string | null>(null);
  // Picks that still need a sign-in; one signed in here needs nothing more.
  const pending = picked.filter((entry) => !signedIn.has(appNameKey(entry.name)));
  // Once the pick has shown, the connect step stays in the count, so the total
  // never shrinks; with nothing to sign in, navigation passes over it.
  const [pickSeen, setPickSeen] = useState(false);
  if (step === "apps" && !pickSeen) setPickSeen(true);
  const togglePicked = (entry: CatalogEntry) =>
    setPicked((current) =>
      current.some((item) => appNameKey(item.name) === appNameKey(entry.name))
        ? current.filter((item) => appNameKey(item.name) !== appNameKey(entry.name))
        : [...current, entry],
    );

  const steps = visibleOnboardingSteps({
    current: step,
    modelReady: models.ready > 0,
    chat,
    // Shown while picking, so the step count holds still as tiles toggle.
    connect: step === "apps" || pickSeen || pending.length > 0,
    invite: canInvite && !solo,
  });
  const index = steps.indexOf(step);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const moved = useRef(false);
  useEffect(() => {
    if (moved.current) headingRef.current?.focus();
  }, [step]);
  const go = (next: OnboardingStep) => {
    moved.current = true;
    setStep(next);
  };
  const progress = (current: number) =>
    t("progress", { current: current + 1, total: steps.length });
  const next = () => go(steps[Math.min(index + 1, steps.length - 1)]);
  // From the pick, the connect step is skipped when nothing is left to sign in.
  const afterApps =
    steps[index + 1] === "connect" && pending.length === 0 ? steps[index + 2] : steps[index + 1];

  // The model step can be reached before the model read lands: a saved
  // profile resumes on it, and a profile save that started before the read
  // advances with the step list of that moment. The first time the step shows
  // with the read settled, a runnable model skips it. A model connected later,
  // on the step, shows as ready and waits for Continue.
  const [modelChecked, setModelChecked] = useState(false);
  if (!modelChecked && step === "model" && !models.loading) {
    setModelChecked(true);
    if (models.ready > 0) setStep(chat ? "chat" : "apps");
  }

  const chatName = chat === "teams" ? t("chat.teams") : "Slack";
  const title =
    step === "chat" ? t("chat.title", { channel: chatName }) : t(`${step}.title`);
  // The question says enough on its own; the other steps say why they ask.
  const description = step === "profile" ? null : t(`${step}.description`);

  return (
    // A full-screen modal over the whole app: setup is the one thing to do,
    // so nothing else (sidebar, composer) competes with it. It closes only by
    // finishing; Escape and outside clicks do nothing.
    <Dialog open modal>
      <DialogPortal>
        <DialogPopup
          aria-labelledby={headingId}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onOpenAutoFocus={(event) => event.preventDefault()}
          className="bg-background fixed inset-0 z-50 flex flex-col overflow-y-auto outline-none"
          data-testid="workspace-onboarding"
        >
          <header className="grid h-14 shrink-0 grid-cols-[1fr_auto_1fr] items-center px-5">
            <KortixLogo size={20} variant="icon" className="text-foreground" />
            <StepNav
              className="w-40 sm:w-56"
              current={index}
              total={steps.length}
              label={progress(index)}
              stepLabel={progress}
              onSelect={(target) =>
                go(steps[target] === "connect" && pending.length === 0 ? "apps" : steps[target])
              }
              disabled={finish.busy || connecting !== null}
            />
          </header>
          {/* The step sits in the middle of the screen; a long step scrolls
              the whole modal instead of pushing the header off. */}
          <main className="flex flex-1 flex-col items-center justify-center px-6 pt-6 pb-20">
            {/* The pick holds a grid of the whole catalogue: it gets room for three columns. */}
            <div className={cn("flex w-full flex-col", step === "apps" ? "max-w-xl" : "max-w-md")}>
              <h1
                id={headingId}
                ref={headingRef}
                tabIndex={-1}
                className="text-foreground text-center text-2xl font-medium tracking-tight text-balance outline-none"
              >
                {title}
              </h1>
              {description ? (
                <p className="text-muted-foreground mt-2 text-center text-sm text-pretty">
                  {description}
                </p>
              ) : null}
        <div className="mt-8">
          {step === "profile" ? (
            <ProfileStep
              projectId={projectId}
              saved={savedProfile}
              onSaved={next}
            />
          ) : step === "model" ? (
            <ModelStep projectId={projectId} models={models} onNext={next} />
          ) : step === "chat" ? (
            <ChatStep
              projectId={projectId}
              chat={chat ?? "slack"}
              apps={apps}
              onNext={next}
            />
          ) : step === "apps" ? (
            <AppsStep
              projectId={projectId}
              useCase={savedProfile.use_case}
              apps={apps}
              picked={picked}
              pendingCount={pending.length}
              signedIn={signedIn}
              onToggle={togglePicked}
              finish={finish}
              onNext={afterApps ? () => go(afterApps) : undefined}
              // The invite step waits on the permission probe: Continue holds
              // until it answers, so a denial never lands on that step.
              nextPending={invitePermission.isLoading}
            />
          ) : step === "connect" ? (
            <ConnectStep
              projectId={projectId}
              apps={apps}
              picked={picked}
              signedIn={signedIn}
              onSignedIn={markSignedIn}
              connecting={connecting}
              setConnecting={setConnecting}
              finish={finish}
              onNext={index < steps.length - 1 ? next : undefined}
              nextPending={invitePermission.isLoading}
            />
          ) : (
            <InviteStep projectId={projectId} finish={finish} />
          )}
        </div>
            </div>
          </main>
        </DialogPopup>
      </DialogPortal>
    </Dialog>
  );
}

/** The stored chat never changes while the wizard is open. */
const noSubscription = () => () => {};
const noChat = (): OnboardingChat | null => null;
const notSolo = () => false;

type FinishView = {
  run: () => Promise<void>;
  busy: boolean;
  error: string | null;
};

/**
 * Stamps the workspace onboarded, then opens it. Waited for: the wizard leaves
 * only once the server holds the stamp, so a refused write keeps the person on
 * the step with the reason.
 */
function useFinish(projectId: string, onFinished: () => void): FinishView {
  const t = useTranslations("workspaceOnboarding");
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await setWorkspaceOnboardingComplete(projectId, true);
      await queryClient.cancelQueries({
        queryKey: qk.project.summary(projectId),
      });
      queryClient.setQueryData(qk.project.summary(projectId), updated);
      forgetSignupChannel();
      onFinished();
    } catch (cause) {
      setError(t("finish.failed", { reason: errorText(cause) }));
      setBusy(false);
    }
  };
  return { run, busy, error };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A step's actions, stacked: the one forward action full width, a quiet
 * secondary (Skip) under it. Back lives in the step navigation above the
 * heading, never here.
 */
function StepActions({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("mt-8 flex flex-col items-center gap-2", className)}>
      {children}
    </div>
  );
}

/** The quiet way past an optional step. */
function SkipButton({
  onClick,
  disabled = false,
}: {
  onClick: () => void;
  disabled?: boolean;
}) {
  const t = useTranslations("workspaceOnboarding");
  return (
    <Button
      type="button"
      variant="link"
      size="sm"
      className="text-muted-foreground hover:text-foreground hit-area-2 no-underline hover:no-underline"
      disabled={disabled}
      onClick={onClick}
    >
      {t("skip")}
    </Button>
  );
}

/** Each use case's mark in the one-click list. */
const USE_CASE_ICONS: Record<OnboardingUseCase, Icon> = {
  founder: RocketLaunchIcon,
  engineering: CodeIcon,
  product_design: PenNibIcon,
  sales: HandshakeIcon,
  marketing: MegaphoneIcon,
  support: LifebuoyIcon,
  finance_ops: CalculatorIcon,
  hr_recruiting: UsersThreeIcon,
  other: DotsThreeIcon,
};

/**
 * One question, one click: the pick is saved and the wizard moves on. The
 * answer is saved with the workspace; skipping is fine.
 */
function ProfileStep({
  projectId,
  saved,
  onSaved,
}: {
  projectId: string;
  saved: OnboardingProfile;
  onSaved: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState<OnboardingUseCase | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pick = async (useCase: OnboardingUseCase) => {
    if (saving) return;
    setSaving(useCase);
    setError(null);
    try {
      // The answer is saved before the step moves on, and the cache takes the
      // server's copy, so a reload resumes from what the server holds.
      const updated = await setWorkspaceOnboardingProfile(
        projectId,
        profileToSave({ use_case: useCase, use_case_note: "", company_domain: "" }),
      );
      // A read already in flight would land after this and put the old row back.
      await queryClient.cancelQueries({
        queryKey: qk.project.summary(projectId),
      });
      queryClient.setQueryData(qk.project.summary(projectId), updated);
      onSaved();
    } catch (cause) {
      setError(t("profile.saveFailed", { reason: errorText(cause) }));
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div
        role="group"
        aria-label={t("profile.title")}
        className="grid grid-cols-1 gap-2 sm:grid-cols-2"
      >
        {useCases.map((id) => {
          const Mark = USE_CASE_ICONS[id];
          return (
            <button
              key={id}
              type="button"
              aria-pressed={saved.use_case === id}
              aria-busy={saving === id || undefined}
              disabled={saving !== null}
              onClick={() => void pick(id)}
              className={cn(
                "bg-popover text-foreground hover:bg-accent flex h-12 items-center gap-3 rounded-md border px-4 text-left text-sm transition-colors duration-fast disabled:opacity-60",
                "focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
                saved.use_case === id && "border-foreground",
              )}
            >
              {saving === id ? (
                <SessionDotMatrix size={14} className="shrink-0" />
              ) : (
                <Mark className="text-muted-foreground size-4 shrink-0" />
              )}
              <span className="min-w-0 truncate">{t(`useCases.${id}`)}</span>
            </button>
          );
        })}
      </div>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <StepActions>
        <SkipButton disabled={saving !== null} onClick={onSaved} />
      </StepActions>
    </div>
  );
}

type ModelsView = {
  loading: boolean;
  failed: boolean;
  ready: number;
  retry: () => void;
};

/**
 * How many models this viewer can run, from the model list the composer reads.
 * Not the workspace gate's open/blocked verdict: that is a navigation policy,
 * and it can open on a remembered or failed read.
 */
function useWorkspaceModels(projectId: string): ModelsView {
  const query = useQuery({
    queryKey: qk.project.modelPicker(projectId),
    queryFn: () => getWorkspaceModelPicker(projectId),
    ...contract("config"),
    retry: false,
    // A model connected in the provider dialog or in another tab shows up here.
    refetchInterval: (current) =>
      current.state.data &&
      !flattenCatalog(current.state.data).some(isRunnableModel)
        ? 10_000
        : false,
  });
  return {
    loading: query.isLoading,
    failed: query.isError,
    ready: query.data
      ? flattenCatalog(query.data).filter(isRunnableModel).length
      : 0,
    retry: () => void query.refetch(),
  };
}

function ModelStep({
  projectId,
  models,
  onNext,
}: {
  projectId: string;
  models: ModelsView;
  onNext: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const { openConnectProvider, modal } = useModelConnectionGate(undefined, {
    projectId,
  });
  return (
    <div className="flex flex-col gap-5">
      {modal}
      {models.loading ? (
        <Skeleton className="h-12 w-full" />
      ) : models.failed ? (
        <Alert variant="destructive">
          <AlertDescription>{t("model.readFailed")}</AlertDescription>
          <AlertActions>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={models.retry}
            >
              {t("tryAgain")}
            </Button>
          </AlertActions>
        </Alert>
      ) : models.ready > 0 ? (
        <div className="bg-popover flex items-center gap-3 rounded-md border px-3 py-3 text-sm">
          <StatusMark done />
          <span className="text-foreground">
            {t("model.ready", { count: models.ready })}
          </span>
        </div>
      ) : (
        <>
          <ModelConnectionLayoutContext.Provider value="above">
            <ConnectPlanRows
              projectId={projectId}
              dismissible={false}
              className="sm:grid-cols-1"
            />
          </ModelConnectionLayoutContext.Provider>
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="w-full gap-1.5"
            onClick={() => openConnectProvider("providers")}
          >
            <KeyIcon className="size-4 shrink-0" />
            {t("model.addKey")}
          </Button>
        </>
      )}
      <StepActions>
        {models.ready > 0 ? (
          <Button
            type="button"
            size="lg"
            className="hit-area-y-1 w-full gap-1.5"
            onClick={onNext}
          >
            {t("continue")}
            <ArrowRightIcon className="size-4 shrink-0" />
          </Button>
        ) : (
          <SkipButton onClick={onNext} />
        )}
      </StepActions>
    </div>
  );
}

/** A Teams install the bot can answer in: published, or one that never publishes. */
function teamsLive(
  install: { publishState?: string | null } | null | undefined,
): boolean {
  return Boolean(install) && (install?.publishState == null || install.publishState === "published");
}

/**
 * The team chat `/signup` was told about. Adding Kortix to it is the step's
 * one main action; the install runs in a new tab, and the step reads the
 * server's install when the person comes back, so a skipped step never reads
 * "Connected".
 */
function ChatStep({
  projectId,
  chat,
  apps,
  onNext,
}: {
  projectId: string;
  chat: OnboardingChat;
  apps: AppsView;
  onNext: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const teams = useTeamsInstall(chat === "teams" ? projectId : null);
  const refetchTeams = teams.refetch;
  useEffect(() => {
    if (chat !== "teams") return;
    const onFocus = () => void refetchTeams();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [chat, refetchTeams]);

  const done = chat === "slack" ? apps.slackInstalled : teamsLive(teams.data);
  const brand = chat === "teams" ? "Teams" : "Slack";
  // Slack's one-click install where this server has the Slack app; otherwise
  // the Channels page, which holds every other way to connect.
  const installUrl = chat === "slack" ? apps.slackInstallUrl : null;
  const label = installUrl
    ? t("chat.add", { channel: brand })
    : t("chat.setUp", { channel: brand });
  const Mark = chat === "teams" ? MicrosoftTeams : Slack;
  const name = chat === "teams" ? t("chat.teams") : "Slack";

  if (done) {
    return (
      <>
        <ul>
          <AppRow
            logo={
              <span aria-hidden className="flex size-8 shrink-0 items-center justify-center">
                <Mark className="size-5" />
              </span>
            }
            name={name}
            meta={t("chat.meta")}
            done
            action={null}
          />
        </ul>
        <StepActions>
          <Button type="button" size="lg" className="hit-area-y-1 w-full gap-1.5" onClick={onNext}>
            {t("continue")}
            <ArrowRightIcon className="size-4 shrink-0" />
          </Button>
        </StepActions>
      </>
    );
  }

  return (
    <StepActions className="mt-0">
      <Button asChild size="lg" className="hit-area-y-1 w-full gap-2">
        {installUrl ? (
          <a href={installUrl} target="_blank" rel="noopener noreferrer">
            <Mark className="size-4 shrink-0" />
            {label}
          </a>
        ) : (
          <UiLink
            href={`/workspaces/${projectId}/admin/connectors?scope=channels`}
            target="_blank"
            rel="noopener noreferrer"
          >
            <Mark className="size-4 shrink-0" />
            {label}
          </UiLink>
        )}
      </Button>
      <SkipButton onClick={onNext} />
    </StepActions>
  );
}

type AppsView = {
  loading: boolean;
  failed: boolean;
  connectors: AdminConnector[];
  slackInstalled: boolean;
  slackInstallUrl: string | null;
  refresh: () => void;
};

/** The workspace's connectors and its Slack install, from the Customize pages' cache entries. */
function useWorkspaceApps(projectId: string): AppsView {
  const connectorsQuery = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract(FRESHNESS.connectors),
    refetchOnWindowFocus: true,
  });
  const slackInstall = useQuery({
    queryKey: ["channels", "slack-install", projectId],
    queryFn: () => getSlackInstallation(projectId),
    // The install runs in another tab: the return to this one must read it,
    // whatever the host's default staleness.
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const slackMode = useQuery({
    queryKey: ["channels", "slack-mode", projectId],
    queryFn: () => getSlackMode(projectId),
  });
  const connectors = connectorsQuery.data?.connectors ?? [];
  const slackInstalled = Boolean(slackInstall.data);
  return {
    loading: connectorsQuery.isLoading || slackInstall.isLoading,
    failed: connectorsQuery.isError || slackInstall.isError,
    connectors,
    slackInstalled,
    slackInstallUrl: slackMode.data?.oauth_available
      ? slackMode.data.install_url
      : null,
    refresh: () => {
      void connectorsQuery.refetch();
      void slackInstall.refetch();
    },
  };
}

function connectorState(
  connector: AdminConnector | undefined,
): "connected" | "missing" | "needs_account" {
  if (!connector) return "missing";
  const state = connectorDerivedState(connector);
  return state === "connected" ||
    (state === null && connector.status === "active")
    ? "connected"
    : "needs_account";
}

/** Team chats have their own step (from `/signup`) and their own page: never a tool row. */
const CHAT_APPS = new Set(["slack", "microsoft-teams", "microsoftteams", "teams", "telegram", "discord", "whatsapp"]);
/** Skeleton tiles while the catalogue's first page loads: four rows of the grid. */
const PICK_SKELETONS = 12;

/** Whether the step can sign this app in, in place: a team chat or an app with no one-click route never shows. */
function pickable(entry: CatalogEntry): boolean {
  return !CHAT_APPS.has(entry.slug.toLowerCase()) && onboardingConnectRoute(entry.connector) !== null;
}

/**
 * The server's installed profiles of an app, matched by kind: never a profile
 * that only shares its name. `installed` is the catalogue's list of the app's
 * installed connector slugs.
 */
function installedOf(
  entry: CatalogEntry,
  installed: readonly string[] | undefined,
  connectors: readonly AdminConnector[],
): AdminConnector[] {
  const slugs = installed ?? entry.connector.installed ?? [];
  return connectors.filter(
    (connector) => connector.provider === entry.connector.kind && slugs.includes(connector.slug),
  );
}

/**
 * The profiles of the one way the connect step signs in (the same MCP URL, or
 * the managed app), so a retry never reuses another endpoint's profile. Older
 * servers list no per-way profiles; then every profile of the app counts.
 */
function wayInstalled(entry: CatalogEntry, detail: DiscoverConnectorDetail | undefined): string[] | undefined {
  const route = onboardingConnectRoute(entry.connector);
  const bare = (url: string | null | undefined) => url?.replace(/\/+$/, "");
  const way = detail?.variants?.find((variant) =>
    route?.kind === "mcp"
      ? variant.kind === "mcp" && bare(variant.url) === bare(route.url)
      : variant.kind === route?.kind,
  );
  // A newer server lists profiles per way: a way it does not list has none.
  if (detail?.variants?.some((variant) => variant.installed !== undefined)) return way?.installed ?? [];
  return detail?.installed;
}

/**
 * The pick: every app the step can sign in, in one searchable grid. The use
 * case's apps lead, then the catalogue in its own order. A click selects an
 * app; nothing is connected here. The next step (`connect`) signs each picked
 * app in. An app already connected reads Connected and cannot be picked.
 */
function AppsStep({ projectId, useCase, apps, picked, pendingCount, signedIn, onToggle, finish, onNext, nextPending = false }: {
  projectId: string;
  /** The first step's answer. Without one the catalogue leads. */
  useCase: OnboardingUseCase | undefined;
  apps: AppsView;
  picked: readonly CatalogEntry[];
  /** Picks that still need a sign-in. */
  pendingCount: number;
  /** Apps signed in on the connect step, by app name. */
  signedIn: ReadonlySet<string>;
  onToggle: (entry: CatalogEntry) => void;
  /** The step's one forward action opens the workspace through this, when it is the last step. */
  finish: FinishView;
  /** The next step, when this one is not the last. */
  onNext?: () => void;
  /** Whether the next step is still being decided. */
  nextPending?: boolean;
}) {
  const t = useTranslations("workspaceOnboarding");
  const [query, setQuery] = useState("");
  const catalog = useCatalog(projectId, query, { enabled: true, oneClick: true });
  const searching = catalog.activeQuery.length > 0;
  // The use case's apps lead the grid. An app the catalogue does not serve to
  // this workspace drops out.
  const forUseCase = useQueries({
    queries: onboardingAppIds(useCase).map((id) => ({
      queryKey: ["onboarding-app", projectId, id],
      queryFn: () => getDiscoverConnector(projectId, id),
      staleTime: 5 * 60_000,
      retry: false,
    })),
  });
  const leading = searching
    ? []
    : forUseCase.flatMap((result) => {
        if (!result.data?.item) return [];
        // The detail answer holds the installed profiles beside the item, per
        // way; the tile reads the profiles of the way the connect step uses.
        const entry = catalogEntryFromDiscover(result.data.item);
        const installed = wayInstalled(entry, result.data) ?? result.data.item.installed;
        return [catalogEntryFromDiscover({ ...result.data.item, installed })];
      });
  // Each app once, by name: the first record (the use case's, then the
  // catalogue's own order) stands for its twins.
  const seen = new Set<string>();
  // The picks lead while browsing, so each stays in view and one click undoes it.
  const shown = [...(searching ? [] : picked), ...leading, ...catalog.entries].filter((entry) => {
    if (!pickable(entry)) return false;
    const name = appNameKey(entry.name);
    return seen.has(name) ? false : (seen.add(name), true);
  });
  const loading = catalog.isLoading || (!searching && forUseCase.some((result) => result.isPending));
  const sentinelRef = useCatalogAutoload({
    // A failed page waits for "Show more apps" instead of retrying on its own.
    hasMore: catalog.hasMore && !catalog.isError,
    isLoadingMore: catalog.isLoadingMore,
    loadMore: catalog.loadMore,
  });
  const pickedNames = new Set(picked.map((entry) => appNameKey(entry.name)));

  return (
    <>
      {apps.failed || catalog.isError ? (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{t("apps.readFailed")}</AlertDescription>
          <AlertActions>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                apps.refresh();
                catalog.refetch();
              }}
            >
              {t("tryAgain")}
            </Button>
          </AlertActions>
        </Alert>
      ) : null}
      <InputGroupSearch>
        <InputGroupSearchIcon>
          <MagnifyingGlassIcon />
        </InputGroupSearchIcon>
        <InputGroupSearchInput
          size="md"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t("apps.search")}
          aria-label={t("apps.search")}
        />
      </InputGroupSearch>
      {/* The grid scrolls in place, so Continue stays on screen with any number of apps. */}
      <FadedScrollArea fadeColor="from-background" rootClassName="mt-3 h-[min(24rem,calc(100dvh-24rem))] min-h-32" className="-mx-1 px-1">
        <div className={cn("pb-1", catalog.isRefreshing && "opacity-60 transition-opacity duration-fast")}>
          {loading ? (
            <div aria-label={t("apps.loading")} className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {Array.from({ length: PICK_SKELETONS }, (_, position) => (
                <Skeleton key={position} className="h-12 w-full" />
              ))}
            </div>
          ) : shown.length === 0 ? (
            <p className="text-muted-foreground py-10 text-center text-sm">
              {t("apps.noMatch", { query: catalog.activeQuery })}
            </p>
          ) : (
            <ul aria-label={t("apps.title")} className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {shown.map((entry) => {
                const connected =
                  signedIn.has(appNameKey(entry.name)) ||
                  installedOf(entry, undefined, apps.connectors).some(
                    (connector) => connectorState(connector) === "connected",
                  );
                return (
                  <li key={entry.key}>
                    <AppTile
                      entry={entry}
                      selected={pickedNames.has(appNameKey(entry.name))}
                      connected={connected}
                      onToggle={() => onToggle(entry)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
          <div ref={sentinelRef} aria-hidden className="h-px" />
          {catalog.isLoadingMore ? (
            <div className="flex justify-center py-3">
              <SessionDotMatrix size={14} />
            </div>
          ) : catalog.hasMore && !loading ? (
            // The fallback when the scroll marker cannot load the next page.
            <div className="flex justify-center py-3">
              <Button type="button" variant="outline" size="sm" onClick={() => catalog.loadMore()}>
                {t("apps.loadMore")}
              </Button>
            </div>
          ) : null}
        </div>
      </FadedScrollArea>
      {onNext ? (
        <StepActions>
          <Button
            type="button"
            size="lg"
            className="hit-area-y-1 w-full gap-1.5"
            disabled={nextPending}
            aria-busy={nextPending || undefined}
            onClick={onNext}
          >
            {nextPending ? <SessionDotMatrix size={14} className="shrink-0" /> : null}
            {pendingCount > 0 ? t("apps.continueWith", { count: pendingCount }) : t("continue")}
            {nextPending ? null : <ArrowRightIcon className="size-4 shrink-0" />}
          </Button>
        </StepActions>
      ) : (
        <FinishActions finish={finish} />
      )}
    </>
  );
}

/**
 * One app in the pick grid: its logo and name, the whole tile one toggle. A
 * picked tile draws the foreground border and the check; a connected one reads
 * Connected and takes no click.
 */
function AppTile({ entry, selected, connected, onToggle }: {
  entry: CatalogEntry;
  selected: boolean;
  connected: boolean;
  onToggle: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  return (
    <button
      type="button"
      aria-pressed={connected ? undefined : selected}
      aria-disabled={connected || undefined}
      onClick={connected ? undefined : onToggle}
      className={cn(
        "bg-popover flex h-12 w-full items-center gap-2.5 rounded-md border px-2.5 text-left transition-colors duration-fast outline-none",
        "focus-visible:ring-ring/50 focus-visible:ring-[3px]",
        connected
          ? "cursor-default"
          : selected
            ? "border-foreground bg-muted"
            : "hover:bg-accent cursor-pointer",
      )}
    >
      <ConnectorLogo source={{ icon: entry.icon }} size="md" />
      {/* A connected app says so under its name, so the name keeps its width. */}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn("text-foreground text-sm", connected ? "truncate" : "line-clamp-2 leading-tight")}>
          {entry.name}
        </span>
        {connected ? (
          <span className="text-muted-foreground truncate text-xs leading-tight">{t("connected")}</span>
        ) : null}
      </span>
      {connected ? null : selected ? (
        <SolidCheckIcon aria-hidden className="text-foreground size-4 shrink-0" />
      ) : null}
    </button>
  );
}

/**
 * The picked apps, each signed in from its own row in a popup, in place. A row
 * reads "Connected" only from the server's installed profile of that app,
 * matched by kind, or from a sign-in that finished here.
 */
function ConnectStep({
  projectId, apps, picked, signedIn, onSignedIn, connecting, setConnecting, finish, onNext, nextPending = false,
}: {
  projectId: string;
  apps: AppsView;
  picked: readonly CatalogEntry[];
  signedIn: ReadonlySet<string>;
  onSignedIn: (entry: CatalogEntry) => void;
  /** The app whose popup is open; the wizard holds it so it outlives this step. */
  connecting: string | null;
  setConnecting: (key: string | null) => void;
  finish: FinishView;
  onNext?: () => void;
  nextPending?: boolean;
}) {
  const t = useTranslations("workspaceOnboarding");
  const installedDetails = useQueries({
    queries: picked.map((entry) => ({
      queryKey: ["onboarding-installed", projectId, entry.connector.id, apps.connectors],
      queryFn: () => getDiscoverConnector(projectId, entry.connector.id),
      staleTime: 0,
    })),
  });
  const [failures, setFailures] = useState<Record<string, string>>({});
  // Rows whose sign-in finished here: Connected at once, before the server's
  // connector list catches up with the tool sync.
  // The connector slug a first attempt chose, so a retry reuses the connector
  // it created instead of adding a second one.
  const chosenSlugs = useRef<Record<string, string>>({});
  // The MCP connector a first attempt added, so a retry signs that one in
  // before the server's installed list has caught up.
  const createdSlugs = useRef<Record<string, string>>({});

  const connect = (entry: CatalogEntry, existing: AdminConnector | undefined) => {
    const route = onboardingConnectRoute(entry.connector);
    if (connecting || !route) return;
    const key = entry.key;
    const slug =
      existing?.slug ??
      connectionSlugFor(
        route,
        chosenSlugs.current[key],
        apps.connectors.map((connector) => connector.slug),
      );
    chosenSlugs.current[key] = slug;
    setConnecting(key);
    setFailures(({ [key]: _dropped, ...rest }) => rest);
    // Both routes open the sign-in popup inside this click, before any request.
    const flow =
      route.kind === "composio"
        ? connectApp(
            {
              projectId,
              app: { slug: route.slug, name: route.name, provider: "composio" },
              connectorSlug: slug,
              created: Boolean(existing),
            },
            undefined,
            apps.refresh,
          )
        : connectMcpApp(
            {
              projectId,
              app: { name: route.name, url: route.url },
              existingSlug: existing?.slug ?? createdSlugs.current[key],
              connectorSlug: slug,
              takenSlugs: apps.connectors.map((connector) => connector.slug),
              returnUrl: connectReturnUrl(window.location.origin),
            },
            undefined,
            (created) => {
              createdSlugs.current[key] = created;
              apps.refresh();
            },
          );
    flow
      .then(() => onSignedIn(entry))
      .catch((cause: unknown) => {
        const message = errorText(cause);
        // Closing the popup is the person changing their mind, not a failure.
        if (/popup closed/i.test(message)) return;
        const shown =
          cause instanceof McpSignInUnavailableError
            ? t("apps.signInUnavailable", { name: entry.name })
            : cause instanceof McpSignInFailedError
              ? t("apps.signInFailed", { name: entry.name })
              : message;
        setFailures((current) => ({ ...current, [key]: shown }));
      })
      .finally(() => {
        setConnecting(null);
        apps.refresh();
      });
  };

  return (
    <>
      <ul className="flex flex-col gap-2">
        {picked.map((entry, index) => {
          const installed = installedOf(entry, wayInstalled(entry, installedDetails[index]?.data), apps.connectors);
          const done =
            signedIn.has(appNameKey(entry.name)) ||
            installed.some((connector) => connectorState(connector) === "connected");
          return (
            <AppRow
              key={entry.key}
              name={entry.name}
              meta=""
              logo={<ConnectorLogo source={{ icon: entry.icon }} size="md" />}
              done={done}
              error={failures[entry.key]}
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={connecting !== null}
                  aria-busy={connecting === entry.key || undefined}
                  aria-label={t("apps.connectName", { name: entry.name })}
                  onClick={() => connect(entry, installed[0])}
                >
                  {connecting === entry.key ? <SessionDotMatrix size={14} className="shrink-0" /> : null}
                  {t("apps.connect")}
                </Button>
              }
            />
          );
        })}
      </ul>
      {onNext ? (
        <StepActions>
          <Button
            type="button"
            size="lg"
            className="hit-area-y-1 w-full gap-1.5"
            // An open sign-in popup finishes, or fails out loud, before the step changes.
            disabled={nextPending || connecting !== null}
            aria-busy={nextPending || undefined}
            onClick={onNext}
          >
            {nextPending ? <SessionDotMatrix size={14} className="shrink-0" /> : null}
            {t("continue")}
            {nextPending ? null : <ArrowRightIcon className="size-4 shrink-0" />}
          </Button>
        </StepActions>
      ) : (
        <FinishActions finish={finish} disabled={connecting !== null} />
      )}
    </>
  );
}

/** The last step's one forward action: open the workspace, with the reason when that fails. */
function FinishActions({ finish, disabled = false }: { finish: FinishView; disabled?: boolean }) {
  const t = useTranslations("workspaceOnboarding");
  return (
    <>
      {finish.error ? (
        <Alert variant="destructive" className="mt-4">
          <AlertDescription>{finish.error}</AlertDescription>
        </Alert>
      ) : null}
      <StepActions>
        <Button
          type="button"
          size="lg"
          className="hit-area-y-1 w-full gap-1.5"
          disabled={finish.busy || disabled}
          aria-busy={finish.busy || undefined}
          onClick={() => void finish.run()}
        >
          {finish.busy ? <SessionDotMatrix size={14} className="shrink-0" /> : null}
          {t("finish.cta")}
          {finish.busy ? null : <ArrowRightIcon className="size-4 shrink-0" />}
        </Button>
      </StepActions>
    </>
  );
}

/**
 * Invite teammates by email: one field, several emails. Each email is one
 * `POST /workspaces/:id/members` as a member; a row lists every invite the
 * server took. An email that failed stays in the field with the reason, so a
 * fix is one more click. Opening the workspace never waits on an invite.
 */
function InviteStep({ projectId, finish }: { projectId: string; finish: FinishView }) {
  const t = useTranslations("workspaceOnboarding");
  const [draft, setDraft] = useState("");
  const [sent, setSent] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const send = async () => {
    if (sending) return;
    const { emails, rest } = parseInviteEmails(draft, sent);
    if (rest) {
      setError(t("invite.invalid", { value: rest }));
      return;
    }
    if (emails.length === 0) {
      setError(draft.trim() ? t("invite.already") : t("invite.empty"));
      return;
    }
    setSending(true);
    setError(null);
    const results = await Promise.allSettled(
      emails.map((email) => inviteWorkspaceMember(projectId, { email, role: "member" })),
    );
    const ok = emails.filter((_, index) => results[index]?.status === "fulfilled");
    const failed = emails.flatMap((email, index) => {
      const result = results[index];
      return result?.status === "rejected" ? [{ email, reason: errorText(result.reason) }] : [];
    });
    setSent((current) => [...current, ...ok]);
    setDraft(failed.map((failure) => failure.email).join(", "));
    setError(
      failed.length > 0
        ? failed.map((failure) => t("invite.failed", { email: failure.email, reason: failure.reason })).join(" ")
        : null,
    );
    setSending(false);
  };

  return (
    <>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <Input
          type="text"
          inputMode="email"
          autoComplete="off"
          aria-label={t("invite.label")}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "workspace-onboarding-invite-error" : undefined}
          placeholder={t("invite.placeholder")}
          value={draft}
          disabled={sending}
          onChange={(event) => {
            setDraft(event.target.value);
            if (error) setError(null);
          }}
          className="flex-1"
        />
        <Button
          type="submit"
          variant="outline"
          disabled={sending || !draft.trim()}
          aria-busy={sending || undefined}
          // The field's height, not the button ladder's: the two read as one control.
          className="h-auto shrink-0 gap-1.5 self-stretch py-0"
        >
          {sending ? <SessionDotMatrix size={14} className="shrink-0" /> : null}
          {t("invite.send")}
        </Button>
      </form>
      {error ? (
        <p id="workspace-onboarding-invite-error" role="alert" className="text-kortix-red mt-2 text-xs">
          {error}
        </p>
      ) : null}
      {sent.length > 0 ? (
        <ul className="mt-4 flex flex-col gap-2">
          {sent.map((email) => (
            <AppRow
              key={email}
              logo={<InviteeMark email={email} />}
              name={email}
              meta={t("invite.meta")}
              done
              doneLabel={t("invite.sent")}
              action={null}
            />
          ))}
        </ul>
      ) : null}
      <FinishActions finish={finish} />
    </>
  );
}

/**
 * The favicon of the teammate's email domain, their company's mark. The
 * favicon service answers a domain it does not know with a 16px placeholder;
 * that, or a failed load, shows a solid person on the email's own chalk
 * color instead.
 */
function InviteeMark({ email }: { email: string }) {
  const [missing, setMissing] = useState(false);
  const domain = email.slice(email.lastIndexOf("@") + 1);
  const chalk = chalkColors(email);
  return (
    <span
      aria-hidden
      className="bg-muted flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-md"
      style={missing ? { backgroundColor: chalk.background, color: chalk.foreground } : undefined}
    >
      {missing ? (
        <UserIcon weight="fill" className="size-4" />
      ) : (
        <img
          src={faviconUrlForHostname(domain)}
          alt=""
          referrerPolicy="no-referrer"
          className="size-full object-cover"
          onLoad={(event) => {
            if (event.currentTarget.naturalWidth <= 16) setMissing(true);
          }}
          onError={() => setMissing(true)}
        />
      )}
    </span>
  );
}

function AppRow({
  logo,
  name,
  meta,
  done,
  doneLabel,
  error,
  action,
}: {
  logo: React.ReactNode;
  name: string;
  meta: string;
  done: boolean;
  /** What a done row says. Default "Connected". */
  doneLabel?: string;
  error?: string;
  action: React.ReactNode;
}) {
  const t = useTranslations("workspaceOnboarding");
  return (
    <li className="bg-popover flex items-center gap-3 rounded-lg border px-3 py-2.5">
      {logo}
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-foreground truncate text-sm font-medium">{name}</span>
        {error || meta ? (
          <span
            role={error ? "alert" : undefined}
            className={cn(
              "text-xs",
              error ? "text-kortix-red text-pretty" : "text-muted-foreground truncate",
            )}
            title={error ?? meta}
          >
            {error ?? meta}
          </span>
        ) : null}
      </div>
      {done ? (
        <span role="status" className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs">
          <StatusMark done />
          {doneLabel ?? t("connected")}
        </span>
      ) : (
        action
      )}
    </li>
  );
}

/** Done: the green check. Not done: an empty dashed ring, never a check. */
function StatusMark({ done }: { done: boolean }) {
  return done ? (
    <SolidCheckIcon className="text-kortix-green size-4 shrink-0" />
  ) : (
    <span
      aria-hidden
      className="border-muted-foreground size-4 shrink-0 rounded-full border border-dashed"
    />
  );
}
