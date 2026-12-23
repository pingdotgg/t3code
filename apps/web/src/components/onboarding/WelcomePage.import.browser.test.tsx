import { RegistryContext } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type AgentSessionProjectCandidate,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type EnvironmentCloudLinkStateResult,
  type HostPrerequisitesResult,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
type Project = { id: ProjectId; environmentId: EnvironmentId; workspaceRoot: string };
type CreateProjectInput = {
  environmentId: EnvironmentId;
  input: { projectId: ProjectId; workspaceRoot: string };
};
const state = vi.hoisted(() => ({
  sessions: new Map<string, unknown>(),
  projects: null as unknown,
  providers: null as unknown,
  config: null as unknown,
  candidates: null as unknown,
  createProject: vi.fn(),
  importThreads: vi.fn(),
  refreshProviders: vi.fn(),
  mutateProviderInstance: vi.fn(),
  completeOnboarding: vi.fn(),
  onDone: vi.fn(),
  scan: vi.fn(),
  refreshScan: vi.fn(),
  waitForProject: vi.fn(),
  cloud: false,
  auth: { isLoaded: true, isSignedIn: false, userId: null as string | null },
  linkState: null as unknown,
  linkError: null as string | null,
  refreshLinkState: vi.fn(),
  scanError: null as string | null,
  scanPending: false,
  runningTerminalIds: null as unknown,
  openTerminal: vi.fn(),
  writeTerminal: vi.fn(),
  closeTerminal: vi.fn(),
  openScratchProject: vi.fn(),
  prerequisites: null as unknown,
}));

vi.mock(import("@t3tools/client-runtime/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((runtime: never) => ({
      ...actual.createEnvironmentSessionAtoms(runtime),
      sessionStateAtom: (id: EnvironmentId) => state.sessions.get(id),
    })) as never,
  };
});
vi.mock(import("../../cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => state.cloud,
}));
vi.mock(import("@clerk/react"), async (original) => ({
  ...(await original()),
  useAuth: (() => state.auth) as never,
}));
vi.mock(import("../clerk/clerkLoadFailure"), async (original) => ({
  ...(await original()),
  useClerkLoadFailed: () => false,
}));
vi.mock(import("../clerk/useT3ConnectAuthPrompt"), async (original) => ({
  ...(await original()),
  useT3ConnectAuthPrompt: (() => ({ openAuthPrompt: () => {} })) as never,
}));
vi.mock(import("../../cloud/cloudLinkState"), async (original) => {
  const { useAtomValue } = await import("@effect/atom-react");
  return {
    ...(await original()),
    useCloudLinkState: (() => ({
      data: useAtomValue(state.linkState as Atom.Atom<EnvironmentCloudLinkStateResult | null>),
      error: state.linkError,
      isPending: false,
      refresh: state.refreshLinkState,
    })) as never,
  };
});
vi.mock(import("../../onboarding/firstRun"), async (original) => ({
  ...(await original()),
  completeOnboarding: state.completeOnboarding,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [{ environmentId: "primary", label: "primary" }],
  })) as never,
  usePrimaryEnvironmentId: (() => "primary") as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: (() => state.providers) as never,
      configValueAtom: (() => state.config) as never,
      hostPrerequisites: (() => state.prerequisites) as never,
      refreshProviders: "refreshProviders" as never,
      mutateProviderInstance: "mutateProviderInstance" as never,
    },
  };
});
vi.mock(import("../../state/entities"), async (original) => {
  const { useAtomValue } = await import("@effect/atom-react");
  return {
    ...(await original()),
    useProjects: (() => useAtomValue(state.projects as Atom.Atom<Project[]>)) as never,
    readProjects: (() => appAtomRegistry.get(state.projects as Atom.Atom<Project[]>)) as never,
    waitForProject: ((ref: unknown) => state.waitForProject(ref)) as never,
  };
});
vi.mock(import("../../state/projects"), async (original) => ({
  ...(await original()),
  projectEnvironment: { create: "createProject" } as never,
}));
vi.mock(import("../../state/agentSessions"), async (original) => ({
  ...(await original()),
  agentSessionImport: "importThreads" as never,
}));
vi.mock(import("../../onboarding/useProjectScans"), async (original) => {
  const { useAtomValue } = await import("@effect/atom-react");
  return {
    ...(await original()),
    useProjectScans: (ids: readonly EnvironmentId[]) => {
      const candidates = useAtomValue(
        state.candidates as Atom.Atom<AgentSessionProjectCandidate[]>,
      );
      return ids.map((environmentId) => {
        state.scan({ environmentId });
        return {
          environmentId,
          data: (state.scanPending ? null : { candidates, truncated: false }) as never,
          isPending: state.scanPending,
          error: state.scanError,
          refresh: state.refreshScan,
        };
      });
    },
  };
});
vi.mock(import("../../hooks/useScratchProject"), async (original) => ({
  ...(await original()),
  useScratchProject: (() => ({ openScratchProject: state.openScratchProject })) as never,
}));
vi.mock(import("../../state/terminal"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    terminalEnvironment: {
      ...actual.terminalEnvironment,
      open: "openTerminal",
      write: "writeTerminal",
      close: "closeTerminal",
    } as never,
  };
});
vi.mock(import("../../state/terminalSessions"), async (original) => {
  const { useAtomValue } = await import("@effect/atom-react");
  return {
    ...(await original()),
    useThreadRunningTerminalIds: (() =>
      useAtomValue(state.runningTerminalIds as Atom.Atom<ReadonlyArray<string>>)) as never,
  };
});
vi.mock(import("../ThreadTerminalDrawer"), async (original) => ({
  ...(await original()),
  TerminalViewport: () => <div />,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((
    command:
      | "createProject"
      | "importThreads"
      | "refreshProviders"
      | "mutateProviderInstance"
      | "openTerminal"
      | "writeTerminal"
      | "closeTerminal",
  ) => state[command]) as never,
}));

import { welcomeImportSelectionKey } from "../../onboarding/welcomeState";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { WelcomePage } from "./WelcomePage";

const primaryId = EnvironmentId.make("primary");
const readyClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

function session(scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState {
  return {
    authenticated: true,
    scopes: [AuthOrchestrationReadScope, ...scopes],
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
  };
}

function sessionAtom(environmentId: EnvironmentId) {
  return state.sessions.get(environmentId) as Atom.Writable<SessionResult>;
}

function projectsAtom() {
  return state.projects as Atom.Writable<ReadonlyArray<Project>>;
}

function candidatesAtom() {
  return state.candidates as Atom.Writable<ReadonlyArray<AgentSessionProjectCandidate>>;
}

function setGrant(environmentId: EnvironmentId, allowed: boolean) {
  appAtomRegistry.set(
    sessionAtom(environmentId),
    AsyncResult.success(session(allowed ? [AuthOrchestrationOperateScope] : [])),
  );
}

// Default selection only picks recently active projects, so pin "now".
const NOW = Date.parse("2026-01-01T00:00:00.000Z");

function candidate(
  path: string,
  overrides: Partial<AgentSessionProjectCandidate> = {},
): AgentSessionProjectCandidate {
  return {
    path,
    title: path.split("/").at(-1)!,
    sources: ["codex"],
    threadCount: 10,
    lastActiveAt: new Date(NOW - 60_000).toISOString(),
    alreadyImported: false,
    ...overrides,
  };
}

function recordProject({ environmentId, input }: CreateProjectInput) {
  appAtomRegistry.set(projectsAtom(), [
    ...appAtomRegistry.get(projectsAtom()),
    { id: input.projectId, environmentId, workspaceRoot: input.workspaceRoot },
  ]);
  return AsyncResult.success(undefined);
}

// Resolves once the project reaches the mocked projects atom; the real helper's timeout is
// replaced per test with a rejection.
function waitForRecordedProject(ref: { environmentId: EnvironmentId; projectId: string }) {
  const find = () =>
    appAtomRegistry
      .get(projectsAtom())
      .find(
        (project) => project.id === ref.projectId && project.environmentId === ref.environmentId,
      );
  return new Promise<Project>((resolve) => {
    const current = find();
    if (current) return resolve(current);
    const unsubscribe = appAtomRegistry.subscribe(projectsAtom(), () => {
      const project = find();
      if (!project) return;
      unsubscribe();
      resolve(project);
    });
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function pageText() {
  return document.body.textContent ?? "";
}

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

async function click(label: string) {
  const target = button(label);
  expect(target.disabled).toBe(false);
  await act(async () => target.click());
}

// Agent history is read only after "Find my projects", so most cases press it right away.
async function mountWelcome({ findProjects = true, reviewProjects = false } = {}) {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <WelcomePage
          environmentId={primaryId}
          onDone={state.onDone}
          reviewProjects={reviewProjects}
        />
      </RegistryContext.Provider>,
    ),
  );
  if (findProjects && pageText().includes("Find my projects")) await click("Find my projects");
  const owned = stack.move();
  return Object.assign(screen, { [Symbol.asyncDispose]: () => owned.disposeAsync() });
}

// The mocked modules read `state`, so every test starts by replacing all of it.
// Returns the clock spy so each test can `using` it; the spy would otherwise outlive the test.
function setup() {
  const now = vi.spyOn(Date, "now").mockReturnValue(NOW);
  state.sessions.clear();
  for (const id of [primaryId]) {
    state.sessions.set(
      id,
      Atom.make<SessionResult>(AsyncResult.success(session([AuthOrchestrationOperateScope]))).pipe(
        Atom.keepAlive,
      ),
    );
  }
  state.projects = Atom.make<ReadonlyArray<Project>>([]).pipe(Atom.keepAlive);
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([readyClaude]).pipe(Atom.keepAlive);
  state.config = Atom.make(null).pipe(Atom.keepAlive);
  state.candidates = Atom.make<ReadonlyArray<AgentSessionProjectCandidate>>([
    candidate("/projects/first"),
    candidate("/projects/second"),
  ]).pipe(Atom.keepAlive);
  state.createProject
    .mockReset()
    .mockImplementation(async (input: CreateProjectInput) => recordProject(input));
  state.importThreads
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ importedCount: 1, skippedCount: 0 }));
  state.refreshProviders.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.mutateProviderInstance.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.completeOnboarding.mockReset().mockResolvedValue(undefined);
  state.onDone.mockReset();
  state.scan.mockReset();
  state.refreshScan.mockReset();
  state.waitForProject.mockReset().mockImplementation(waitForRecordedProject);
  state.cloud = false;
  state.auth = { isLoaded: true, isSignedIn: false, userId: null };
  state.linkState = Atom.make<EnvironmentCloudLinkStateResult | null>(null).pipe(Atom.keepAlive);
  state.linkError = null;
  state.refreshLinkState.mockReset();
  state.scanError = null;
  state.scanPending = false;
  state.runningTerminalIds = Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive);
  for (const command of [state.openTerminal, state.writeTerminal, state.closeTerminal]) {
    command.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  }
  state.openScratchProject
    .mockReset()
    .mockResolvedValue({ id: ProjectId.make("scratch"), environmentId: primaryId });
  state.prerequisites = Atom.make(
    AsyncResult.success<HostPrerequisitesResult>({ missing: [] }),
  ).pipe(Atom.keepAlive);
  localStorage.removeItem(welcomeImportSelectionKey(primaryId));
  return now;
}

it("reads no agent history until Find my projects is pressed, which can also allow usage stats", async () => {
  using _now = setup();
  appAtomRegistry.set(state.config as Atom.Writable<unknown>, {
    environment: { platform: { os: "darwin" } },
    settings: { providerInstances: {} },
  });
  await using _screen = await mountWelcome({ findProjects: false });
  expect(pageText()).toContain("Bring in your projects");
  expect(state.scan).not.toHaveBeenCalled();

  await click("Find my projects");
  expect(state.scan).toHaveBeenCalledWith({ environmentId: primaryId });
  expect(state.mutateProviderInstance).toHaveBeenCalledWith({
    environmentId: primaryId,
    input: {
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId: readyClaude.instanceId,
        instance: { driver: readyClaude.driver, usageAccess: "allowed" },
      },
    },
  });
  await vi.waitFor(() => button("Import 2 projects and start"));
});

it("completes accepted imports when permission is revoked after the final server write", async () => {
  using _now = setup();
  appAtomRegistry.set(candidatesAtom(), [candidate("/projects/first")]);
  const imported = deferred<{ importedCount: number; skippedCount: number }>();
  state.importThreads.mockImplementationOnce(async () =>
    AsyncResult.success(await imported.promise),
  );
  await using _screen = await mountWelcome();
  await click("Import 1 project and start");
  await act(async () => {
    setGrant(primaryId, false);
    imported.resolve({ importedCount: 1, skippedCount: 0 });
    await imported.promise;
  });
  expect(state.createProject).toHaveBeenCalledOnce();
  expect(state.importThreads).toHaveBeenCalledOnce();
  expect(state.completeOnboarding).toHaveBeenCalledOnce();
  expect(state.onDone).toHaveBeenCalledOnce();
});

it("waits for a ready agent to start, and Start without an agent still finishes setup", async () => {
  using _now = setup();
  appAtomRegistry.set(state.providers as Atom.Writable<ReadonlyArray<ServerProvider>>, []);
  await using _screen = await mountWelcome();
  expect(button("Start").disabled).toBe(true);
  // With no agent turned on there is no history to look through.
  expect(pageText()).not.toContain("Find my projects");
  expect(state.scan).not.toHaveBeenCalled();

  await click("Start without an agent");
  await vi.waitFor(() => expect(state.onDone).toHaveBeenCalledOnce());
  expect(state.createProject).not.toHaveBeenCalled();
});

it("checks an agent again once its install command finishes in the setup terminal", async () => {
  using _now = setup();
  appAtomRegistry.set(
    sessionAtom(primaryId),
    AsyncResult.success(session([AuthOrchestrationOperateScope, AuthTerminalOperateScope])),
  );
  appAtomRegistry.set(state.config as Atom.Writable<unknown>, {
    cwd: "/Users/dev",
    environment: { platform: { os: "darwin" } },
    keybindings: [],
    settings: { providerInstances: {}, projectSettingsOverrides: {} },
  });
  appAtomRegistry.set(state.providers as Atom.Writable<ReadonlyArray<ServerProvider>>, [
    { ...readyClaude, installed: false, status: "error", auth: { status: "unknown" } },
  ]);
  await using _screen = await mountWelcome();
  // An older server cannot install Claude Code itself, so its install step opens the terminal.
  await vi.waitFor(() => button("Set up"));
  await click("Set up");
  await click("Open terminal");
  await vi.waitFor(() => expect(state.writeTerminal).toHaveBeenCalledOnce());
  const { terminalId } = state.openTerminal.mock.calls[0]![0].input;
  const runningTerminalIds = state.runningTerminalIds as Atom.Writable<ReadonlyArray<string>>;
  const recheck = { environmentId: primaryId, input: { instanceId: readyClaude.instanceId } };

  await act(async () => appAtomRegistry.set(runningTerminalIds, [terminalId]));
  expect(state.refreshProviders).not.toHaveBeenCalledWith(recheck);
  // The shell stays open at its prompt after the install, so only the command exits.
  await act(async () => appAtomRegistry.set(runningTerminalIds, []));
  expect(state.refreshProviders).toHaveBeenCalledWith(recheck);
  expect(state.closeTerminal).not.toHaveBeenCalled();
});

const openCodeOff: ServerProvider = {
  instanceId: ProviderInstanceId.make("opencode"),
  driver: ProviderDriverKind.make("opencode"),
  enabled: false,
  installed: false,
  version: null,
  status: "disabled",
  auth: { status: "unknown" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  setup: { canInstall: true, canAuthenticate: false },
};
const freeModel = {
  slug: "opencode/big-pickle",
  name: "Big Pickle",
  isCustom: false,
  capabilities: null,
};

// OpenCode is off on a computer with no ready agent, so Welcome offers Start free.
function setupFreeStart() {
  const now = setup();
  appAtomRegistry.set(
    sessionAtom(primaryId),
    AsyncResult.success(session([AuthOrchestrationOperateScope, AuthProvidersManageScope])),
  );
  appAtomRegistry.set(state.config as Atom.Writable<unknown>, {
    cwd: "/Users/dev",
    environment: { platform: { os: "darwin" } },
    keybindings: [],
    settings: {
      providerInstances: { opencode: { driver: "opencode", enabled: false } },
      projectSettingsOverrides: {},
    },
  });
  appAtomRegistry.set(state.providers as Atom.Writable<ReadonlyArray<ServerProvider>>, [
    openCodeOff,
  ]);
  return now;
}

// The server turns OpenCode on and reports it ready with the given account and catalog.
async function openCodeReady(provider: Partial<ServerProvider>) {
  await act(async () => {
    appAtomRegistry.set(state.providers as Atom.Writable<ReadonlyArray<ServerProvider>>, [
      {
        ...openCodeOff,
        enabled: true,
        installed: true,
        version: "2.0.0",
        status: "ready",
        setup: { canInstall: true, canAuthenticate: true },
        ...provider,
      },
    ]);
    appAtomRegistry.set(state.config as Atom.Writable<unknown>, {
      cwd: "/Users/dev",
      environment: { platform: { os: "darwin" } },
      keybindings: [],
      settings: {
        providerInstances: { opencode: { driver: "opencode", enabled: true } },
        projectSettingsOverrides: {},
      },
    });
  });
}

const freeAuth = { status: "unknown", type: "opencode-free", label: "Free models" } as const;

it("Start free opens a thread on a free OpenCode model and keeps saved import picks", async () => {
  using _now = setupFreeStart();
  const saved = { knownKeys: ["/projects/first"], keys: ["/projects/first"], optedOut: false };
  localStorage.setItem(welcomeImportSelectionKey(primaryId), JSON.stringify(saved));
  state.scanPending = true;
  await using _screen = await mountWelcome({ findProjects: false });

  await click("Start free");
  await openCodeReady({
    auth: freeAuth,
    models: [
      { ...freeModel, slug: "opencode/other-free" },
      { ...freeModel, isDefault: true },
    ],
  });
  await vi.waitFor(() =>
    expect(state.onDone).toHaveBeenCalledWith(
      { environmentId: primaryId, projectId: ProjectId.make("scratch") },
      { instanceId: openCodeOff.instanceId, model: "opencode/big-pickle" },
    ),
  );
  expect(JSON.parse(localStorage.getItem(welcomeImportSelectionKey(primaryId))!)).toEqual(saved);
});

it("Start free never opens a thread on an OpenCode account's paid models", async () => {
  using _now = setupFreeStart();
  await using _screen = await mountWelcome({ findProjects: false });

  await click("Start free");
  // An auth timeout leaves a catalog with no indication of who pays for it.
  await openCodeReady({ models: [freeModel] });
  await vi.waitFor(() => expect(button("Try again").disabled).toBe(false));
  expect(state.openScratchProject).not.toHaveBeenCalled();
  state.refreshProviders.mockClear();
  await click("Try again");
  expect(state.refreshProviders).toHaveBeenCalledWith({
    environmentId: primaryId,
    input: { instanceId: openCodeOff.instanceId },
  });
  await openCodeReady({
    auth: { status: "authenticated", type: "opencode", label: "Anthropic" },
    models: [
      { slug: "anthropic/claude-opus", name: "Claude Opus", isCustom: false, capabilities: null },
    ],
  });
  await vi.waitFor(() => expect(pageText()).toContain("OpenCode has no free models right now."));
  expect(state.openScratchProject).not.toHaveBeenCalled();
  expect(state.completeOnboarding).not.toHaveBeenCalled();
  expect(state.onDone).not.toHaveBeenCalled();
});

it("Start free stays on Welcome with Try again when the thread cannot open", async () => {
  using _now = setupFreeStart();
  state.openScratchProject.mockResolvedValueOnce(null);
  await using _screen = await mountWelcome({ findProjects: false });

  await click("Start free");
  await openCodeReady({ auth: freeAuth, models: [freeModel] });
  await vi.waitFor(() => button("Try again"));
  expect(pageText()).toContain("Could not start OpenCode.");
  expect(state.completeOnboarding).not.toHaveBeenCalled();
  expect(state.onDone).not.toHaveBeenCalled();

  await click("Try again");
  await vi.waitFor(() => expect(state.onDone).toHaveBeenCalledOnce());
  expect(state.openScratchProject).toHaveBeenCalledTimes(2);
});

it("Start free leaves setup unfinished when its first thread fails to open", async () => {
  using _now = setupFreeStart();
  state.onDone.mockRejectedValueOnce(new Error("navigation failed"));
  await using _screen = await mountWelcome({ findProjects: false });

  await click("Start free");
  await openCodeReady({ auth: freeAuth, models: [freeModel] });
  await vi.waitFor(() => button("Try again"));
  expect(state.onDone).toHaveBeenCalledOnce();
  expect(state.completeOnboarding).not.toHaveBeenCalled();

  await click("Try again");
  await vi.waitFor(() => expect(state.completeOnboarding).toHaveBeenCalledOnce());
  expect(state.onDone).toHaveBeenCalledTimes(2);
});

it("Start free lands nowhere once Welcome closes while its project opens", async () => {
  using _now = setupFreeStart();
  const project = deferred<{ id: ProjectId; environmentId: EnvironmentId }>();
  state.openScratchProject.mockReturnValueOnce(project.promise);
  await using screen = await mountWelcome({ findProjects: false });

  await click("Start free");
  await openCodeReady({ auth: freeAuth, models: [freeModel] });
  await vi.waitFor(() => expect(state.openScratchProject).toHaveBeenCalledOnce());
  await screen.unmount();
  await act(async () => {
    project.resolve({ id: ProjectId.make("scratch"), environmentId: primaryId });
    await project.promise;
  });
  expect(state.completeOnboarding).not.toHaveBeenCalled();
  expect(state.onDone).not.toHaveBeenCalled();
});

it("turns Start free off while an import from Settings runs", async () => {
  using _now = setupFreeStart();
  const imported = deferred<{ importedCount: number; skippedCount: number }>();
  state.importThreads.mockImplementation(async () => AsyncResult.success(await imported.promise));
  await using _screen = await mountWelcome({ reviewProjects: true });
  expect(button("Start free").disabled).toBe(false);

  await click("Start without an agent");
  await vi.waitFor(() => expect(button("Start free").disabled).toBe(true));
  await act(async () => {
    imported.resolve({ importedCount: 1, skippedCount: 0 });
    await imported.promise;
  });
  await vi.waitFor(() => expect(state.onDone).toHaveBeenCalledOnce());
});

it("runs one missing tool's install at a time", async () => {
  using _now = setup();
  appAtomRegistry.set(
    sessionAtom(primaryId),
    AsyncResult.success(
      session([AuthOrchestrationOperateScope, AuthTerminalOperateScope, AuthProvidersManageScope]),
    ),
  );
  appAtomRegistry.set(state.providers as Atom.Writable<ReadonlyArray<ServerProvider>>, [
    openCodeOff,
  ]);
  appAtomRegistry.set(state.config as Atom.Writable<unknown>, {
    cwd: "/Users/dev",
    environment: { platform: { os: "linux" } },
    keybindings: [],
    settings: { providerInstances: {}, projectSettingsOverrides: {} },
  });
  // Created, not set, so a recheck reads the same missing tools.
  state.prerequisites = Atom.make(
    AsyncResult.success<HostPrerequisitesResult>({
      missing: [
        { kind: "git", fix: { type: "command", command: "brew install git", needsAdmin: false } },
        { kind: "curl", fix: { type: "command", command: "brew install curl", needsAdmin: false } },
      ],
    }),
  ).pipe(Atom.keepAlive);
  await using _screen = await mountWelcome({ findProjects: false });

  await click("Start free");
  await openCodeReady({ installed: false, version: null, status: "error" });
  await vi.waitFor(() => expect(button("Try again").disabled).toBe(true));
  expect(pageText()).toContain("Needs curl to install");
  await click("Install");
  expect(button("Installing…").disabled).toBe(true);
  // Opening curl's terminal now would stop git's install.
  expect(button("Install").disabled).toBe(true);
  await vi.waitFor(() => expect(state.writeTerminal).toHaveBeenCalledOnce());
  const { terminalId } = state.openTerminal.mock.calls[0]![0].input;
  const runningTerminalIds = state.runningTerminalIds as Atom.Writable<ReadonlyArray<string>>;
  await act(async () => appAtomRegistry.set(runningTerminalIds, [terminalId]));
  await act(async () => appAtomRegistry.set(runningTerminalIds, []));
  expect(button("Install").disabled).toBe(false);
  // Git's install failed, so its row offers it again and runs it in a new terminal.
  expect(pageText()).not.toContain("Installing…");
  await click("Install");
  await vi.waitFor(() => expect(state.writeTerminal).toHaveBeenCalledTimes(2));
  expect(state.openTerminal.mock.calls[1]![0].input.terminalId).not.toBe(terminalId);
});
