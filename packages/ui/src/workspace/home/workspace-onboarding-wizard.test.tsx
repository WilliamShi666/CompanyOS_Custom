import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type {
  AdminConnector,
  DiscoverConnector,
  KortixProject,
  OnboardingProfile,
} from "@kortix/sdk";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { act } from "react";

/**
 * The workspace setup wizard: every answer is a real write the wizard waits
 * for, a refused write keeps the step with its reason, and a skipped step
 * reads "Not connected" / "Skip for now", never "Connected".
 */

const browser = new Window({ url: "http://localhost" });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser,
  document: browser.document,
  navigator: browser.navigator,
  HTMLElement: browser.HTMLElement,
  HTMLInputElement: browser.HTMLInputElement,
  Element: browser.Element,
  Node: browser.Node,
  Event: browser.Event,
  MouseEvent: browser.MouseEvent,
  PointerEvent: browser.PointerEvent,
  FocusEvent: browser.FocusEvent,
  KeyboardEvent: browser.KeyboardEvent,
  CustomEvent: browser.CustomEvent,
  getComputedStyle: browser.getComputedStyle.bind(browser),
  // The pick grid's scroll area watches its size; happy-dom has no observer.
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

// After the globals: react-dom decides at load whether the DOM has `input` events.
const { createRoot } = await import("react-dom/client");

const PROJECT = "synthetic-workspace";
let models: Array<{ enabled: boolean; available: boolean }> = [];
/** Holds the model read open until a test resolves it. */
let modelsGate: Promise<void> | null = null;
let connectors: AdminConnector[] = [];
let extraCatalog: DiscoverConnector[] = [];
let installedProfiles: string[] | undefined;
let detailVariants: { kind: string; url: string | null; installed?: string[] }[] = [];
/** The server's installed profiles per managed app id (catalog `installed`). */
let managedInstalled: Record<string, string[]> = {};
/** The workspace's Slack install and Teams install, as the server returns them. */
let slackInstallation: unknown = null;
let teamsInstallation: { publishState?: string | null } | null = null;
const catalog = (): DiscoverConnector[] => [
  ...extraCatalog,
  ...["GitHub", "Gmail", "Notion", "Figma"].map((name): DiscoverConnector => ({ id: name.toLowerCase(), slug: name.toLowerCase(), name, kind: "composio", description: null, url: null, icon: null, domain: "example.test", categories: [], feeds: [], popularity: null, installed: managedInstalled[name.toLowerCase()] ?? [] })),
];
const saveProfile = mock(async (_id: string, profile: OnboardingProfile) =>
  project({ onboarding: profile }),
);
const stamp = mock(async (_id: string, _completed: boolean) =>
  project({ onboarding_completed_at: "2026-11-27T00:00:00Z" }),
);
const connectApp = mock(
  async (_input: unknown, _deps?: unknown, _onCreated?: () => void) => {},
);
const invite = mock(async (_id: string, input: { email: string; role?: string }) => {
  if (input.email.startsWith("taken")) throw new Error("Already a member");
  return {} as never;
});
/** The `member.invite` verdict the permission probe answers. */
let canInvite = false;
/** Whether the probe has not answered yet. */
let inviteLoading = false;
const connectMcpApp = mock(
  async (_input: unknown, _deps?: unknown, _onCreated?: () => void) => {},
);

function project(metadata: Record<string, unknown>): KortixProject {
  return {
    id: PROJECT,
    account_id: "synthetic-account",
    metadata,
  } as unknown as KortixProject;
}

const sdk = await import("@kortix/sdk");
mock.module("@kortix/sdk", () => ({
  ...sdk,
  setWorkspaceOnboardingProfile: saveProfile,
  setWorkspaceOnboardingComplete: stamp,
  inviteWorkspaceMember: invite,
  getWorkspaceModelPicker: async () => {
    await modelsGate;
    return { models };
  },
  listConnectors: async () => ({ connectors }),
  listDiscoverConnectors: async () => ({ items: catalog(), hasMore: false }),
  listDiscoverSections: async () => ({ popular: [], categories: [], sections: [] }),
  listConnectToolkits: async (_id: string, query: { q?: string }) => ({ provider: 'composio', toolkits: query.q === 'Slack' ? [{ slug: 'Slack', name: 'Slack', connected: false, isNoAuth: false, logo: null }] : query.q === 'Figma' ? [{ slug: 'figma', name: 'Figma', connected: false, isNoAuth: false, logo: null }] : [], hasMore: false }),
  getDiscoverConnector: async (_id: string, id: string) => ({ item: catalog().find((item) => item.id === id), variants: detailVariants, installed: installedProfiles ?? catalog().find((item) => item.id === id)?.installed }),
  getSlackInstallation: async () => slackInstallation,
  getSlackMode: async () => ({
    oauth_available: true,
    install_url: "https://slack.test/install",
  }),
}));
const sdkReact = await import("@kortix/sdk/react");
mock.module("@kortix/sdk/react", () => ({
  ...sdkReact,
  useTeamsInstall: () => ({ data: teamsInstallation, refetch: async () => {} }),
}));
const gate = await import("../../session/models/use-workspace-model-gate");
mock.module("../../session/models/use-workspace-model-gate", () => ({
  ...gate,
  flattenCatalog: (catalog: { models: typeof models }) => catalog.models,
}));
const connection =
  await import("../../session/models/use-model-connection-gate");
mock.module("../../session/models/use-model-connection-gate", () => ({
  ...connection,
  useModelConnectionGate: () => ({
    openConnectProvider: () => {},
    modal: null,
  }),
}));
const offer = await import("../../session/models/subscription-offer");
mock.module("../../session/models/subscription-offer", () => ({
  ...offer,
  ConnectPlanRows: () => null,
}));
const permission = await import("../../internal/lib/use-permission");
mock.module("../../internal/lib/use-permission", () => ({
  ...permission,
  useCan: () => ({ allowed: canInvite, reason: "test", isLoading: inviteLoading, isError: false }),
}));
const connect = await import("../projects/onboarding/connect-app");
mock.module("../projects/onboarding/connect-app", () => ({
  ...connect,
  connectApp,
  connectMcpApp,
}));

// The entrance animation is motion's; happy-dom cancels it with an AbortError.
const primitives = await import("../../internal/auth/auth-primitives");
mock.module("../../internal/auth/auth-primitives", () => ({
  ...primitives,
  Rise: ({ children }: { children: React.ReactNode }) => children,
}));

const { WorkspaceOnboardingWizard } =
  await import("./workspace-onboarding-wizard");
const { TestUiHost } = await import("../../test-utils/ui-host");
const { IntlTestProvider } = await import("../../test-utils/intl");
const { defaultUiMessages } = await import("../../i18n");

const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
const onFinished = mock(() => {});
let renderedClient: QueryClient;
// Every client a render made: an earlier one's in-flight query can resolve after
// teardown removes `window`, and its notification then throws (CI, 2026-12-04).
const clients: QueryClient[] = [];

async function render(saved: OnboardingProfile = {}, projectId = PROJECT) {
  renderedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(renderedClient);
  await act(async () =>
    root.render(
      <QueryClientProvider
        client={
          renderedClient
        }
      >
        <IntlTestProvider
          locale="en"
          messages={defaultUiMessages}
          onError={() => {}}
        >
          <TestUiHost viewerId="synthetic-user">
            <WorkspaceOnboardingWizard
              projectId={projectId}
              project={{ ...project({ onboarding: saved }), project_id: projectId }}
              onFinished={onFinished}
            />
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
}

const settle = () =>
  act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
const heading = () => document.querySelector("[data-testid=workspace-onboarding] h1")?.textContent;
const text = () => document.querySelector("[data-testid=workspace-onboarding]")?.textContent ?? "";
const button = (name: string) =>
  Array.from(document.body.querySelectorAll("button")).find(
    (b) => (b.getAttribute("aria-label") ?? document.getElementById(b.getAttribute("aria-labelledby") ?? "")?.textContent ?? b.textContent) === name,
  );
const click = async (name: string) => {
  const target = button(name);
  if (!target)
    throw new Error(
      `no button "${name}" in: ${Array.from(document.body.querySelectorAll("button"))
        .map((b) => b.textContent)
        .join(" | ")}`,
    );
  await act(async () => target.click());
  await settle();
};
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    // React tracks the last value it saw; the prototype setter bypasses that
    // tracker, so the input event reads as a change.
    const setter = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(input),
      "value",
    )!.set!;
    setter.call(input, value);
    input.dispatchEvent(
      new browser.Event("input", { bubbles: true }) as unknown as Event,
    );
    input.dispatchEvent(
      new browser.Event("change", { bubbles: true }) as unknown as Event,
    );
  });
}

afterEach(async () => {
  await act(async () => root.render(null));
  for (const client of clients.splice(0)) {
    await client.cancelQueries();
    client.clear();
  }
  await settle();
  models = [];
  modelsGate = null;
  connectors = [];
  extraCatalog = [];
  installedProfiles = undefined;
  detailVariants = [];
  managedInstalled = {};
  slackInstallation = null;
  teamsInstallation = null;
  window.localStorage.clear();
  canInvite = false;
  inviteLoading = false;
  invite.mockClear();
  saveProfile.mockClear();
  stamp.mockClear();
  connectApp.mockClear();
  connectMcpApp.mockClear();
  onFinished.mockClear();
});
afterAll(async () => {
  await act(async () => root.unmount());
  await settle();
  await browser.happyDOM.abort();
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const progress = () =>
  document.body.querySelector("[data-testid=workspace-onboarding] nav")?.getAttribute("aria-label");
/** The first progress segment: a button only once that step is passed. */
const firstStep = () =>
  document.body.querySelector<HTMLButtonElement>("[data-testid=workspace-onboarding] nav button") ?? undefined;
const goToStep = async (position: number) => {
  const target = document.body.querySelectorAll<HTMLButtonElement>("[data-testid=workspace-onboarding] nav button")[position - 1];
  if (!target) throw new Error(`step ${position} is not a passed step`);
  await act(async () => target.click());
  await settle();
};
const goToFirstStep = async () => {
  const target = firstStep();
  if (!target) throw new Error("the first step is not a passed step");
  await act(async () => target.click());
  await settle();
};
const link = (name: string) =>
  Array.from(document.body.querySelectorAll("a")).find((a) => a.textContent === name);
const row = (name: string) =>
  Array.from(document.body.querySelectorAll("li")).find((item) => item.textContent?.includes(name));
/** The catalog read starts with the apps step; wait for its row. */
async function waitForRow(name: string) {
  for (let attempt = 0; attempt < 20 && !row(name); attempt++) await settle();
}
/** An app's tile in the pick grid. */
const tile = (name: string) => row(name)?.querySelector("button") ?? undefined;
/** Picks each app on the apps step, then moves on to the connect step. */
async function pickAndContinue(...names: string[]) {
  for (const name of names) {
    await waitForRow(name);
    await click(name);
  }
  await click(`Continue with ${names.length} ${names.length === 1 ? "app" : "apps"}`);
  expect(heading()).toBe("Connect your tools");
}

test("a new workspace starts on the profile; one pick saves it and moves on", async () => {
  await render();
  expect(heading()).toBe("What will you use Kortix for?");
  expect(button("Skip for now")).toBeDefined();
  expect(progress()).toBe("Step 1 of 3");

  await click("Engineering");

  expect(saveProfile).toHaveBeenCalledWith(PROJECT, { use_case: "engineering" });
  expect(heading()).toBe("Connect a model");
  expect(progress()).toBe("Step 2 of 3");
});

test("a model read that lands while the profile saves still skips the model step", async () => {
  models = [{ enabled: true, available: true }];
  let releaseModels = () => {};
  modelsGate = new Promise((resolve) => (releaseModels = resolve));
  let releaseSave = () => {};
  saveProfile.mockImplementationOnce(async (_id, profile) => {
    await new Promise<void>((resolve) => (releaseSave = resolve));
    return project({ onboarding: profile });
  });
  await render();

  await click("Engineering");
  await act(async () => releaseModels());
  await settle();
  await act(async () => releaseSave());
  await settle();

  expect(heading()).toBe("Which tools does your team use?");
});

test("switching workspace resets the step", async () => {
  await render({ use_case: "engineering" });
  await click("Skip for now");
  expect(heading()).toBe("Which tools does your team use?");

  await render({}, "synthetic-second-workspace");
  expect(heading()).toBe("What will you use Kortix for?");
  expect(progress()).toBe("Step 1 of 3");
  expect(firstStep()).toBeUndefined();
  expect(connectApp).not.toHaveBeenCalled();
});

test("a refused profile save keeps the step and shows the reason", async () => {
  saveProfile.mockImplementationOnce(async () => {
    throw new Error("You cannot change this workspace.");
  });
  await render();
  await click("Sales");

  expect(heading()).toBe("What will you use Kortix for?");
  expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
    "Your answers were not saved. You cannot change this workspace.",
  );
});

test("a saved use case resumes on the model step; nothing connected reads as skipped, never connected", async () => {
  await render({ use_case: "founder" });
  expect(heading()).toBe("Connect a model");
  expect(text()).not.toContain("models ready");
  await click("Skip for now");

  expect(heading()).toBe("Which tools does your team use?");
  expect(text()).not.toContain("Connected");
  expect(button("Open workspace")).toBeDefined();
  expect(stamp).not.toHaveBeenCalled();
});

test("a runnable model skips the model step; a connected app reads as connected", async () => {
  models = [
    { enabled: true, available: true },
    { enabled: true, available: false },
  ];
  connectors = [
    {
      slug: "github-a1",
      name: "GitHub",
      provider: "composio",
      status: "active",
      state: "connected",
    } as AdminConnector,
  ];
  managedInstalled = { github: ["github-a1"] };
  await render({ use_case: "founder" });
  expect(heading()).toBe("Which tools does your team use?");
  // The connect step counts while picking, so the total holds still as tiles toggle.
  expect(progress()).toBe("Step 2 of 3");
  await waitForRow("GitHub");
  // A connected app reads Connected, in words, and cannot be picked; the rest can.
  expect(tile("GitHub")?.getAttribute("aria-disabled")).toBe("true");
  expect(tile("GitHub")?.textContent).toContain("Connected");
  expect(tile("Gmail")?.getAttribute("aria-pressed")).toBe("false");
  await goToFirstStep();
  expect(heading()).toBe("What will you use Kortix for?");
});

test("Slack picked on /signup adds one chat step with the one-click install; skipping it reads as not connected", async () => {
  window.localStorage.setItem("kortix:signup-channel", "slack");
  await render({ use_case: "founder" });
  expect(heading()).toBe("Connect a model");
  expect(progress()).toBe("Step 2 of 4");
  await click("Skip for now");

  expect(heading()).toBe("Add Kortix to Slack");
  const install = link("Add to Slack");
  expect(install?.getAttribute("href")).toBe("https://slack.test/install");
  expect(install?.getAttribute("target")).toBe("_blank");
  expect(text()).not.toContain("Connected");
  await click("Skip for now");
  expect(heading()).toBe("Which tools does your team use?");
});

test("a runnable model resumes on the chat step, and an installed Slack reads as connected", async () => {
  window.localStorage.setItem("kortix:signup-channel", "slack");
  models = [{ enabled: true, available: true }];
  slackInstallation = { team_id: "synthetic-team" };
  await render({ use_case: "founder" });
  expect(heading()).toBe("Add Kortix to Slack");
  expect(document.body.querySelector('li [role="status"]')?.textContent).toBe("Connected");
  await click("Continue");
  expect(heading()).toBe("Which tools does your team use?");
});

test("Teams picked on /signup links to the Channels page until its install is live", async () => {
  window.localStorage.setItem("kortix:signup-channel", "teams");
  models = [{ enabled: true, available: true }];
  teamsInstallation = { publishState: "pending" };
  await render({ use_case: "founder" });
  expect(heading()).toBe("Add Kortix to Microsoft Teams");
  expect(link("Set up Teams")?.getAttribute("href")).toBe(
    `/workspaces/${PROJECT}/admin/connectors?scope=channels`,
  );
  expect(text()).not.toContain("Connected");

  teamsInstallation = { publishState: "published" };
  await render({ use_case: "founder" });
  expect(document.body.querySelector('li [role="status"]')?.textContent).toBe("Connected");
});

test("email or solo on /signup adds no chat step", async () => {
  window.localStorage.setItem("kortix:signup-channel", "email");
  await render({ use_case: "founder" });
  expect(progress()).toBe("Step 2 of 3");
  await click("Skip for now");
  expect(heading()).toBe("Which tools does your team use?");
});

test("finishing waits for the stamp: a refused stamp keeps the wizard open with the reason", async () => {
  stamp.mockImplementationOnce(async () => {
    throw new Error("Network error");
  });
  await render({ use_case: "founder" });
  await click("Skip for now");
  await click("Open workspace");

  expect(stamp).toHaveBeenCalledWith(PROJECT, true);
  expect(onFinished).not.toHaveBeenCalled();
  const alerts = Array.from(document.body.querySelectorAll('[role="alert"]')).map(
    (alert) => alert.textContent,
  );
  expect(alerts).toContain("Setup could not be finished. Network error");

  await click("Open workspace");
  expect(stamp).toHaveBeenCalledTimes(2);
  expect(onFinished).toHaveBeenCalledTimes(1);
});

test("while the stamp is in flight the passed steps are disabled, so a late answer cannot pull the person off another step", async () => {
  let resolveStamp!: (value: KortixProject) => void;
  stamp.mockImplementationOnce(
    () => new Promise<KortixProject>((resolve) => (resolveStamp = resolve)),
  );
  await render({ use_case: "founder" });
  await click("Skip for now");
  await click("Open workspace");

  expect(firstStep()?.disabled).toBe(true);
  expect(button("Open workspace")?.getAttribute("aria-busy")).toBe("true");
  expect(onFinished).not.toHaveBeenCalled();

  await act(async () =>
    resolveStamp(project({ onboarding_completed_at: "2026-11-27T00:00:00Z" })),
  );
  await settle();
  expect(onFinished).toHaveBeenCalledTimes(1);
});

test("a profile saved with only a team size resumes past the profile", async () => {
  await render({ company_size: "51-200" });
  expect(heading()).toBe("Connect a model");
  await goToFirstStep();
  expect(heading()).toBe("What will you use Kortix for?");
});

test("the apps step lists the catalogue to pick from; picking connects nothing", async () => {
  await render({ use_case: "engineering" });
  await click("Skip for now");
  await waitForRow("GitHub");
  for (const name of ["GitHub", "Gmail", "Notion", "Figma"]) expect(tile(name)).toBeDefined();
  // Nothing picked: the step is the last one and opens the workspace.
  expect(button("Open workspace")).toBeDefined();
  await click("GitHub");
  expect(tile("GitHub")?.getAttribute("aria-pressed")).toBe("true");
  await click("Gmail");
  await click("Gmail");
  expect(tile("Gmail")?.getAttribute("aria-pressed")).toBe("false");
  expect(connectApp).not.toHaveBeenCalled();
  // A pick adds the connect step, so the forward action moves on.
  expect(progress()).toBe("Step 3 of 4");
  expect(button("Open workspace")).toBeUndefined();
});

test("with nothing picked, Continue passes over the connect step and the step total holds", async () => {
  canInvite = true;
  await render({ use_case: "engineering" });
  await click("Skip for now");
  await waitForRow("GitHub");
  const onPick = progress();
  await click("Continue");
  expect(heading()).toBe("Invite your team");
  // Same total as on the pick: the passed-over step still counts.
  expect(progress()?.split(" of ")[1]).toBe(onPick?.split(" of ")[1]);
});

test("a use-case app connected here reads Connected from the detail's installed profiles", async () => {
  extraCatalog = [{
    id: "kortix:linear", slug: "linear", name: "Linear", kind: "mcp",
    mcpUrl: "https://mcp.example.test/linear", oneClick: true,
    description: null, url: null, icon: null, domain: "example.test",
    categories: [], feeds: ["kortix"], popularity: null, installed: [],
  }];
  // The detail endpoint answers the installed profiles beside the item.
  installedProfiles = ["linear-a1"];
  connectors = [{
    slug: "linear-a1", name: "Linear", provider: "mcp", status: "active", state: "connected",
    credentialMode: "shared", authorizationStrategy: "project",
    sensitive: false, actions: [], authSecret: null, secretSet: true,
  }];
  await render({ use_case: "engineering" });
  await click("Skip for now");
  await waitForRow("Linear");
  for (let attempt = 0; attempt < 20 && tile("Linear")?.getAttribute("aria-disabled") !== "true"; attempt++) await settle();
  expect(tile("Linear")?.getAttribute("aria-disabled")).toBe("true");
});

for (const way of ["same endpoint", "other endpoint"] as const) {
  test(`a use-case tile reads Connected only from a profile of its own endpoint: ${way}`, async () => {
    extraCatalog = [{
      id: "kortix:linear", slug: "linear", name: "Linear", kind: "mcp",
      mcpUrl: "https://mcp.example.test/linear", oneClick: true,
      description: null, url: null, icon: null, domain: "example.test",
      categories: [], feeds: ["kortix"], popularity: null, installed: [],
    }];
    installedProfiles = ["linear-a1"];
    // The server lists profiles per way; the same URL may end in a slash.
    detailVariants = [
      { kind: "mcp", url: "https://mcp.example.test/linear/", installed: way === "same endpoint" ? ["linear-a1"] : [] },
      { kind: "mcp", url: "https://other.example.test/linear", installed: way === "same endpoint" ? [] : ["linear-a1"] },
    ];
    connectors = [{
      slug: "linear-a1", name: "Linear", provider: "mcp", status: "active", state: "connected",
      credentialMode: "shared", authorizationStrategy: "project",
      sensitive: false, actions: [], authSecret: null, secretSet: true,
    }];
    await render({ use_case: "engineering" });
    await click("Skip for now");
    await waitForRow("Linear");
    for (let attempt = 0; attempt < 20; attempt++) await settle();
    expect(tile("Linear")?.getAttribute("aria-disabled") ?? null).toBe(way === "same endpoint" ? "true" : null);
  });
}

test("an app the catalogue holds twice shows once, and one pick marks it", async () => {
  extraCatalog = [{
    id: "kortix:github", slug: "github-kortix", name: "GitHub", kind: "mcp",
    mcpUrl: "https://mcp.example.test/github", oneClick: true,
    description: null, url: null, icon: null, domain: "example.test",
    categories: [], feeds: ["kortix"], popularity: null, installed: [],
  }];
  await render({ use_case: "engineering" });
  await click("Skip for now");
  await waitForRow("Gmail");
  const tiles = () => Array.from(document.body.querySelectorAll("ul button")).filter((b) => b.textContent === "GitHub");
  expect(tiles().length).toBe(1);
  await click("GitHub");
  expect(tiles()[0]?.getAttribute("aria-pressed")).toBe("true");
  expect(button("Continue with 1 app")).toBeDefined();
});

test("the connect step lists only the picked apps and signs in only the one clicked", async () => {
  await render({ use_case: "engineering" });
  await click("Skip for now");
  await pickAndContinue("GitHub", "Notion");
  expect(row("Gmail")).toBeUndefined();
  expect(button("Connect Notion")).toBeDefined();
  await click("Connect GitHub");
  expect(connectApp).toHaveBeenCalledTimes(1);
  expect((connectApp.mock.calls[0]?.[0] as { app: { slug: string } }).app.slug).toBe("github");
  expect(row("GitHub")?.querySelector('[role="status"]')?.textContent).toBe("Connected");
  expect(button("Open workspace")).toBeDefined();
  // Back on the pick, the picks are kept.
  await goToStep(3);
  expect(tile("Notion")?.getAttribute("aria-pressed")).toBe("true");
  // The app signed in here reads Connected, though the catalogue data is cached.
  expect(tile("GitHub")?.getAttribute("aria-disabled")).toBe("true");
});

for (const match of ["other-kind", "other-profile", "needs-auth", "connected"] as const) {
  test(`MCP setup uses its installed profile and kind: ${match}`, async () => {
    extraCatalog = [{
      id: "synthetic-mcp", slug: "github-mcp", name: "GitHub MCP", kind: "mcp",
      mcpUrl: "https://mcp.example.test/mcp", oneClick: true,
      description: null, url: null, icon: null, domain: "example.test",
      categories: [], feeds: [], popularity: null, installed: ["github-mcp-a1"],
    }];
    connectors = [{
      slug: match === "other-profile" ? "other-github" : "github-mcp-a1",
      name: "GitHub MCP", provider: match === "other-kind" ? "composio" : "mcp",
      status: match === "needs-auth" ? "needs_auth" : "active",
      state: match === "needs-auth" ? "needs_account" : "connected",
      credentialMode: "shared", authorizationStrategy: "project",
      sensitive: false, actions: [], authSecret: null, secretSet: match !== "needs-auth",
    }];
    await render({ use_case: "engineering" });
    await click("Skip for now");
    await waitForRow("GitHub MCP");
    // Only the connected profile of this app's kind reads Connected, and it cannot be picked.
    expect(tile("GitHub MCP")?.getAttribute("aria-disabled") ?? null).toBe(match === "connected" ? "true" : null);
    if (match === "connected") return;
    await pickAndContinue("GitHub MCP");
    expect(row("GitHub MCP")?.querySelector('[role="status"]')).toBeNull();
    // Never a link out to Settings: the row signs in here.
    expect(row("GitHub MCP")?.querySelector("a")).toBeNull();
    expect(button("Connect GitHub MCP")).toBeDefined();
    expect(connectApp).not.toHaveBeenCalled();
  });
}

test("Connect on a Kortix MCP app signs in here instead of opening Settings", async () => {
  extraCatalog = [{
    id: "synthetic-atlassian", slug: "atlassian", name: "Atlassian", kind: "mcp",
    mcpUrl: "https://mcp.example.test/v1/mcp", oneClick: true,
    description: null, url: null, icon: null, domain: "example.test",
    categories: [], feeds: ["kortix"], popularity: null, installed: [],
  }];
  await render({ use_case: "engineering" });
  await click("Skip for now");
  await pickAndContinue("Atlassian");
  await click("Connect Atlassian");
  expect(connectMcpApp).toHaveBeenCalledTimes(1);
  const input = connectMcpApp.mock.calls[0]?.[0] as { app: { name: string; url: string }; existingSlug?: string; returnUrl: string };
  expect(input.app).toEqual({ name: "Atlassian", url: "https://mcp.example.test/v1/mcp" });
  expect(input.existingSlug).toBeUndefined();
  // The provider returns the popup to the bare result frame, never a Settings page.
  expect(input.returnUrl.endsWith("/connect/done")).toBe(true);
  expect(connectApp).not.toHaveBeenCalled();
  expect(heading()).toBe("Connect your tools");
});

test("MCP setup refreshes installation identity after a new profile arrives", async () => {
  extraCatalog = [{ id: "fresh-mcp", slug: "fresh-mcp", name: "Fresh MCP", kind: "mcp", mcpUrl: "https://fresh.example.test/mcp", oneClick: true, description: null, url: null, icon: null, domain: "example.test", categories: [], feeds: [], popularity: null, installed: [] }];
  await render({ use_case: "engineering" });
  await click("Skip for now");
  await pickAndContinue("Fresh MCP");
  expect(text()).not.toContain("Connected");
  installedProfiles = ["fresh-profile"];
  connectors = [{ slug: "fresh-profile", name: "Renamed profile", provider: "mcp", status: "active", state: "connected", credentialMode: "shared", authorizationStrategy: "project", sensitive: false, actions: [], authSecret: null, secretSet: true }];
  await act(async () => { await renderedClient.invalidateQueries(); });
  for (let attempt = 0; attempt < 20 && !document.body.querySelector('li [role="status"]'); attempt++) await settle();
  expect(heading()).toBe("Connect your tools");
  expect(document.body.querySelector('li [role="status"]')?.textContent).toBe("Connected");
});

for (const match of ["same-name-other-app", "renamed-installed", "installed-needs-auth"] as const) {
  test(`managed setup uses the server-installed profile, not the name: ${match}`, async () => {
    const installed = match !== "same-name-other-app";
    connectors = [{
      slug: installed ? "work-github" : "slack-x1",
      name: installed ? "Work code" : "GitHub",
      provider: "composio",
      status: match === "installed-needs-auth" ? "needs_auth" : "active",
      state: match === "installed-needs-auth" ? "needs_account" : "connected",
      credentialMode: "shared", authorizationStrategy: "project",
      sensitive: false, actions: [], authSecret: null, secretSet: true,
    }];
    if (installed) managedInstalled = { github: ["work-github"] };
    await render({ use_case: "engineering" });
    await click("Skip for now");
    await waitForRow("GitHub");
    expect(tile("GitHub")?.getAttribute("aria-disabled") ?? null).toBe(match === "renamed-installed" ? "true" : null);
    if (match === "renamed-installed") return;
    await pickAndContinue("GitHub");
    await click("Connect GitHub");
    const input = connectApp.mock.calls[0]?.[0] as { connectorSlug: string; created: boolean };
    // An installed profile is reused; a same-name profile of another app is never taken over.
    expect(input.created).toBe(installed);
    if (installed) expect(input.connectorSlug).toBe("work-github");
    else expect(input.connectorSlug).not.toBe("slack-x1");
  });
}

test("a person who may invite members gets an invite step last; each email is one invite, a refused one stays typed", async () => {
  canInvite = true;
  await render({ use_case: "founder" });
  expect(progress()).toBe("Step 2 of 4");
  await click("Skip for now");
  expect(heading()).toBe("Which tools does your team use?");
  // The apps step is no longer the last: its forward action moves on.
  expect(button("Open workspace")).toBeUndefined();
  await click("Continue");
  expect(heading()).toBe("Invite your team");

  const field = document.body.querySelector<HTMLInputElement>('input[aria-label="Teammate emails"]')!;
  await type(field, "Ada@example.test, taken@example.test");
  await click("Invite");

  expect(invite.mock.calls.map(([id, input]) => [id, input])).toEqual([
    [PROJECT, { email: "ada@example.test", role: "member" }],
    [PROJECT, { email: "taken@example.test", role: "member" }],
  ]);
  expect(row("ada@example.test")?.textContent).toContain("Invited");
  expect(row("taken@example.test")).toBeUndefined();
  expect(field.value).toBe("taken@example.test");
  expect(document.body.querySelector('[role="alert"]')?.textContent).toBe("taken@example.test: Already a member");

  await click("Open workspace");
  expect(stamp).toHaveBeenCalledWith(PROJECT, true);
});

test("an entry that is not an email sends nothing and says which", async () => {
  canInvite = true;
  await render({ use_case: "founder" });
  await click("Skip for now");
  await click("Continue");
  const field = document.body.querySelector<HTMLInputElement>('input[aria-label="Teammate emails"]')!;
  await type(field, "ada@example.test nope");
  await click("Invite");
  expect(invite).not.toHaveBeenCalled();
  expect(document.body.querySelector('[role="alert"]')?.textContent).toBe("Not an email: nope");
});

test("solo on /signup, or no right to invite, adds no invite step", async () => {
  canInvite = true;
  window.localStorage.setItem("kortix:signup-channel", "solo");
  await render({ use_case: "founder" });
  expect(progress()).toBe("Step 2 of 3");
  await act(async () => root.render(null));
  window.localStorage.clear();
  canInvite = false;
  await render({ use_case: "founder" });
  expect(progress()).toBe("Step 2 of 3");
});

test("while the invite permission is unanswered, Apps holds Continue instead of finishing", async () => {
  inviteLoading = true;
  await render({ use_case: "founder" });
  await click("Skip for now");
  expect(button("Open workspace")).toBeUndefined();
  expect(button("Continue")?.disabled).toBe(true);
});
