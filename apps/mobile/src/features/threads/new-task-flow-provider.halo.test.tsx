import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { createEnvironmentSubscriptionAtomFamily } from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type VcsListRefsResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, useEffect, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { ComposerDraft } from "../../state/use-composer-drafts";

const mocks = vi.hoisted(() => ({
  restoreModelOptions: vi.fn((value: unknown) => value),
  projects: vi.fn(),
  status: vi.fn(),
  refs: vi.fn(),
  readFile: vi.fn(),
  session: vi.fn(),
  presentation: vi.fn(),
  registry: vi.fn(),
  drafts: vi.fn(),
  snapshot: vi.fn(),
  createDraft: vi.fn(),
  retargetDraft: vi.fn(),
  writeSettings: vi.fn(),
  writeText: vi.fn(),
  serverConfig: vi.fn(),
  stickyModel: vi.fn<() => ModelSelection | null>(),
  openScratch: vi.fn(),
  prepareTriage: vi.fn(),
  repositoryChoices: vi.fn(),
  refreshRepositoryChoices: vi.fn(),
  appActive: new Set<() => void>(),
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: Atom.Atom<unknown>) => mocks.registry().get(atom),
    set: (atom: Atom.Writable<unknown, unknown>, value: unknown) =>
      mocks.registry().set(atom, value),
  },
}));
vi.mock("../../state/entities", () => ({
  useProjects: mocks.projects,
  useThreadShells: () => [],
  useEnvironmentServerConfig: () => mocks.serverConfig() ?? null,
  useServerConfigs: () => new Map(),
}));
vi.mock("../../state/vcs", () => ({
  vcsEnvironment: { status: mocks.status, listRefs: mocks.refs },
}));
vi.mock("../../state/filesystem", () => ({ filesystemEnvironment: {} }));
vi.mock("../../state/projects", () => ({
  projectEnvironment: { readFile: mocks.readFile, openScratch: {} },
}));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: mocks.session },
}));
vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: mocks.presentation,
}));
vi.mock("../../state/orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("../../state/threads", () => ({ olderSettledThreads: {}, threadFamilies: {} }));
vi.mock("../../state/pull-requests", () => ({ composerPullRequests: {} }));
vi.mock("../../state/olderSettledShelf", () => ({ useOlderSettledCount: () => 0 }));
vi.mock("../../state/project-grouping", () => ({
  useMobileProjectGroupingSettings: () => ({ sidebarProjectGroupingMode: "none" }),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.openScratch }));
vi.mock("../triage/usePrepareTriage", () => ({ usePrepareTriage: () => mocks.prepareTriage }));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnections: () => ({ savedConnectionsById: {} }),
  useRemoteConnectionStatus: () => ({ connectedEnvironments: [] }),
  setPendingConnectionError: vi.fn(),
}));
vi.mock("../../state/use-model-option-memory", () => ({
  rememberModelOptions: vi.fn(),
  withRememberedModelOptions: mocks.restoreModelOptions,
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: Atom.make(AsyncResult.success({})),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  composerDraftsLoadedAtom: Atom.make(true),
  useComposerDraft: mocks.drafts,
  getComposerDraftSnapshot: mocks.snapshot,
  createNewTaskDraft: mocks.createDraft,
  retargetNewTaskDraft: mocks.retargetDraft,
  updateComposerDraftSettings: mocks.writeSettings,
  setComposerDraftText: mocks.writeText,
  useStickyComposerModelSelection: () => mocks.stickyModel() ?? null,
  isNewTaskDraftKey: (key: string) => key.startsWith("new-task:"),
  clearComposerDraft: vi.fn(),
  appendComposerDraftAttachments: vi.fn(),
  removeComposerDraftAttachment: vi.fn(),
  replaceComposerDraftAttachments: vi.fn(),
  setStickyComposerModelSelection: vi.fn(),
  setComposerDraftContext: vi.fn(),
  scheduleUnusedComposerAttachmentCleanup: vi.fn(),
  isComposerDraftEmpty: (draft: ComposerDraft) =>
    draft.text === "" && draft.attachments.length === 0,
}));

vi.mock("../../state/peerLinks", () => ({ useLinkedEnvironments: () => new Map() }));
vi.mock("../../state/project-has-threads", () => ({ useProjectHasThreads: () => false }));
vi.mock("../../state/workspace", () => ({
  useConnectionsReady: () => true,
  useWorkspaceEnvironments: () => [],
}));
vi.mock("../../state/shell", () => ({ useEnvironmentShellReadiness: () => ({}) }));
vi.mock("../../lib/clock", () => ({ useNowMinuteMs: () => 0 }));
vi.mock("../../lib/appState", () => ({
  subscribeAppActive: (onActive: () => void) => {
    mocks.appActive.add(onActive);
    return () => mocks.appActive.delete(onActive);
  },
}));
vi.mock("../../state/use-worktree-repository-choices", () => ({
  useWorktreeRepositoryChoices: () => mocks.repositoryChoices(),
}));

import { mobilePreferencesAtom } from "../../state/preferences";
import { NewTaskFlowProvider, useNewTaskFlow } from "./new-task-flow-provider";

function project(environment: string, id: string): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make(environment),
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: `/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: "worktree",
    scripts: [],
    createdAt: "2026-10-26T00:00:00Z",
    updatedAt: "2026-10-26T00:00:00Z",
  };
}

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.appActive.clear();
  mocks.repositoryChoices.mockReturnValue({
    choices: [],
    tracksGitRepositories: false,
    refresh: mocks.refreshRepositoryChoices,
  });
  const registry = AtomRegistry.make();
  mocks.registry.mockReturnValue(registry);
  const projects = [project("one", "a"), project("one", "b"), project("two", "b")];
  mocks.projects.mockReturnValue(projects);
  mocks.presentation.mockReturnValue({
    isReady: true,
    presentation: { connection: { phase: "connected", error: null } },
  });
  const events: string[] = [];
  let checkout = "main";
  let checkoutIsRepo = true;
  let holdStatus = false;
  const emitters = new Map<string, (branch: string, isRepo?: boolean) => void>();
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
      followStream: (_environmentId, source) => source,
    } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
  );
  const status = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "test:new-task-status",
    idleTtlMs: 10_000,
    subscribe: ({ cwd }: { cwd: string }) =>
      Stream.callback<{ refName: string; isRepo: boolean }>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            events.push(`start:${cwd}`);
            const emit = (refName: string, isRepo = true) =>
              void Queue.offerUnsafe(queue, { refName, isRepo });
            emitters.set(cwd, emit);
            if (!holdStatus) emit(checkout, checkoutIsRepo);
          }),
          () => Effect.sync(() => void events.push(`stop:${cwd}`)),
        ),
      ),
  });
  mocks.status.mockImplementation(status);
  const refs = Atom.family((key: string) =>
    Atom.make(() => {
      const [, cwd] = JSON.parse(key) as [string, string];
      const result: VcsListRefsResult = {
        refs: [{ name: "main", current: true, isDefault: true, worktreePath: cwd }],
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: null,
        totalCount: 1,
      };
      return AsyncResult.success(result);
    }).pipe(Atom.keepAlive),
  );
  mocks.refs.mockImplementation(({ environmentId, input }) =>
    refs(JSON.stringify([environmentId, input.cwd])),
  );
  const session = Atom.make(
    AsyncResult.success({ authenticated: true, scopes: [AuthFilesystemReadScope] }),
  );
  mocks.session.mockReturnValue(session);
  const file = Atom.make(AsyncResult.success({ exists: true, contents: "{}" }));
  mocks.readFile.mockReturnValue(file);

  const empty: ComposerDraft = { text: "", attachments: [] };
  const drafts = Atom.make<Record<string, ComposerDraft>>({}).pipe(Atom.keepAlive);
  const snapshot = (key: string | null): ComposerDraft =>
    (key === null ? undefined : registry.get(drafts)[key]) ?? empty;
  const write = (key: string, patch: Partial<ComposerDraft>) =>
    registry.set(drafts, { ...registry.get(drafts), [key]: { ...snapshot(key), ...patch } });
  mocks.drafts.mockImplementation((key: string | null) => {
    const all = useAtomValue(drafts);
    return (key === null ? undefined : all[key]) ?? empty;
  });
  mocks.snapshot.mockImplementation(snapshot);
  mocks.createDraft.mockImplementation((target) => {
    const key = `new-task:${Object.keys(registry.get(drafts)).length}`;
    write(key, { project: target });
    return key;
  });
  mocks.retargetDraft.mockImplementation((key, target) =>
    write(key, { project: target, workspaceSelection: undefined }),
  );
  mocks.writeSettings.mockImplementation(write);
  mocks.writeText.mockImplementation((key, text) => write(key, { text }));
  let current: ReturnType<typeof useNewTaskFlow>;
  function Probe(props: { readonly pickOnMount?: EnvironmentProject }) {
    const value = useNewTaskFlow();
    useLayoutEffect(() => {
      current = value;
    });
    // Mirrors the draft screen applying its route project on mount, before the provider's effects run.
    useEffect(() => {
      if (props.pickOnMount) value.setProject(props.pickOnMount);
    }, []);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  return {
    projects,
    events,
    checkout(branch: string, isRepo = true) {
      checkout = branch;
      checkoutIsRepo = isRepo;
    },
    holdStatus() {
      holdStatus = true;
    },
    offline() {
      mocks.presentation.mockReturnValue({
        isReady: true,
        presentation: { connection: { phase: "offline", error: null } },
      });
      holdStatus = true;
    },
    snapshot,
    clearWorkspace(key: string) {
      act(() => write(key, { workspaceSelection: undefined }));
    },
    get current() {
      return current;
    },
    async render(active: boolean, pickOnMount?: EnvironmentProject) {
      await act(async () =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewTaskFlowProvider active={active} flowKey="test-flow">
              <Probe pickOnMount={pickOnMount} />
            </NewTaskFlowProvider>
          </RegistryContext.Provider>,
        ),
      );
      // The draft screen applies a project whenever it shows without a draft.
      if (active && current.draftKey === null) {
        await act(async () => current.setProject(projects[0]!));
      }
    },
    async emit(cwd: string, branch: string, isRepo = true) {
      await act(async () => emitters.get(cwd)!(branch, isRepo));
    },
    async expireIdle() {
      await act(async () => vi.advanceTimersByTime(11_000));
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
      vi.useRealTimers();
    },
  };
}

it("keeps the draft on a project the screen picks as it mounts", async () => {
  using screen = setup();
  await screen.render(true, screen.projects[2]);
  expect(screen.current.selectedProject).toEqual(screen.projects[2]);
  expect(screen.snapshot(screen.current.draftKey).project).toEqual({
    environmentId: "two",
    projectId: "b",
  });
});

it("owns a status stream only while the draft is active, retaining draft choices on reopen", async () => {
  using screen = setup();
  await screen.render(false);
  expect(screen.current.selectedProject).toEqual(screen.projects[0]);
  expect.soft([...screen.events]).toEqual([]);
  expect(mocks.createDraft).not.toHaveBeenCalled();

  await screen.render(true);
  expect(screen.events).toEqual(["start:/a"]);
  const draftKey = screen.current.draftKey!;
  act(() => screen.current.setPrompt("keep this draft"));

  await act(async () => screen.current.setProject(screen.projects[1]!));
  expect(screen.current.prompt).toBe("keep this draft");
  expect(screen.current.draftKey).toBe(draftKey);
  expect(screen.events).toEqual(["start:/a", "start:/b"]);
  await act(async () => screen.current.selectEnvironment(EnvironmentId.make("two")));
  expect(screen.current.selectedProject).toEqual(screen.projects[2]);
  expect(screen.snapshot(draftKey).project).toEqual({
    environmentId: "two",
    projectId: "b",
  });
  expect(screen.events).toEqual(["start:/a", "start:/b", "start:/b"]);
  // A late old-project result cannot replace the current environment's checkout.
  await screen.emit("/a", "stale-branch");
  expect(screen.current.currentCheckoutBranchName).toBe("main");
  expect(screen.snapshot(draftKey).workspaceSelection).toBeUndefined();
  act(() => screen.current.setWorkspaceMode("worktree"));
  act(() =>
    screen.current.selectBranch({
      name: "feature",
      current: false,
      isDefault: false,
      worktreePath: null,
    }),
  );
  act(() => screen.current.setStartFromOrigin(true));
  const chosenWorkspace = screen.snapshot(draftKey).workspaceSelection;
  expect(chosenWorkspace).toEqual({
    mode: "worktree",
    branch: "feature",
    worktreePath: null,
    startFromOrigin: true,
  });

  await screen.render(false);
  const settingsWrites = mocks.writeSettings.mock.calls.length;
  await screen.expireIdle();
  expect.soft(screen.events.filter((event) => event.startsWith("stop:"))).toHaveLength(3);
  expect(mocks.writeSettings).toHaveBeenCalledTimes(settingsWrites);
  expect(screen.snapshot(draftKey).workspaceSelection).toEqual(chosenWorkspace);
  expect(screen.current.prompt).toBe("keep this draft");

  screen.checkout("updated-checkout");
  await screen.render(true);
  expect.soft(screen.events.filter((event) => event.startsWith("start:"))).toHaveLength(4);
  expect.soft(screen.current.currentCheckoutBranchName).toBe("updated-checkout");
  expect(screen.current.prompt).toBe("keep this draft");
  expect(screen.snapshot(draftKey).workspaceSelection).toEqual(chosenWorkspace);
});

it("does not persist a provisional workspace default after releasing inactive status", async () => {
  using screen = setup();
  await screen.render(true);
  await screen.emit("/a", "main", false);
  const draftKey = screen.current.draftKey!;
  screen.clearWorkspace(draftKey);
  mocks.writeSettings.mockClear();
  expect(screen.snapshot(draftKey).workspaceSelection).toBeUndefined();
  await screen.render(false);
  expect(screen.snapshot(draftKey).workspaceSelection).toBeUndefined();
  expect(mocks.writeSettings).not.toHaveBeenCalled();
  await screen.expireIdle();
  screen.holdStatus();
  await screen.render(true);
  expect(screen.snapshot(draftKey).workspaceSelection).toBeUndefined();
  await screen.emit("/a", "main", false);
  expect(screen.snapshot(draftKey).workspaceSelection).toBeUndefined();
  expect(mocks.writeSettings).not.toHaveBeenCalled();
});

it("re-reads tracked folders while a new worktree has no repository to offer", async () => {
  using screen = setup();
  mocks.projects.mockReturnValue(
    mocks.projects().map((item: EnvironmentProject) => ({
      ...item,
      trackedFolders: [{ name: "service", path: "/service" }],
    })),
  );
  await screen.render(true);
  expect(screen.current.workspaceMode).toBe("worktree");
  expect(mocks.refreshRepositoryChoices).toHaveBeenCalledOnce();

  // A repository can get its first commit while the app is in the background, also while the
  // draft is on its current checkout because nothing offered a worktree yet.
  act(() => screen.current.setWorkspaceMode("local"));
  act(() => mocks.appActive.forEach((onActive) => onActive()));
  expect(mocks.refreshRepositoryChoices).toHaveBeenCalledTimes(2);
});

it("uses cached repository capability and branch defaults while offline", async () => {
  using screen = setup();
  screen.offline();
  await screen.render(true);
  expect(screen.current.currentCheckoutBranchName).toBeNull();
  expect(screen.current.isGitRepoKnown).toBe(true);
  expect(screen.current.workspaceMode).toBe("worktree");
  expect(screen.current.selectedBranchName).toBe("main");
  const draftKey = screen.current.draftKey!;
  expect(screen.snapshot(draftKey).workspaceSelection).toBeUndefined();
  await screen.render(false);
  await screen.expireIdle();
  await screen.render(true);
  expect(screen.current.draftKey).toBe(draftKey);
  expect(screen.current.selectedBranchName).toBe("main");
});

const playbookPrompt = (machine: string) =>
  `Read [triage-playbook.md](/${machine}/triage-playbook.md) and follow it. `;

/** A triage draft on machine one's No project home; machine two opens its own. */
async function renderTriageDraft(screen: ReturnType<typeof setup>) {
  mocks.serverConfig.mockReturnValue({
    scratchWorkspaceRoot: "/a",
    providers: [],
    settings: DEFAULT_SERVER_SETTINGS,
  });
  mocks.openScratch.mockResolvedValue({ _tag: "Success", value: screen.projects[2] });
  await screen.render(true);
  act(() => screen.current.setPrompt(`${playbookPrompt("one")}It is slow.`));
}

it("takes a triage draft's session along when its machine changes", async () => {
  using screen = setup();
  await renderTriageDraft(screen);
  mocks.prepareTriage.mockResolvedValue({
    _tag: "Success",
    value: { prompt: playbookPrompt("two") },
  });

  await act(async () => {
    await screen.current.switchEnvironment(EnvironmentId.make("two"));
  });

  expect(screen.current.prompt).toBe(`${playbookPrompt("two")}It is slow.`);
  expect(screen.current.selectedProject).toEqual(screen.projects[2]);
});

it.each([
  [
    "a project is picked",
    1,
    (flow: ReturnType<typeof useNewTaskFlow>, picked: EnvironmentProject) =>
      flow.setProject(picked),
  ],
  [
    "a send starts and ends",
    0,
    (flow: ReturnType<typeof useNewTaskFlow>) => {
      flow.setSubmitting(true);
      flow.setSubmitting(false);
    },
  ],
] as const)(
  "leaves a triage draft alone when %s while its new machine prepares",
  async (_name, expectedProject, interrupt) => {
    using screen = setup();
    await renderTriageDraft(screen);
    let finishPreparing!: (result: unknown) => void;
    mocks.prepareTriage.mockReturnValue(
      new Promise((resolve) => {
        finishPreparing = resolve;
      }),
    );

    let switching!: Promise<boolean>;
    act(() => {
      switching = screen.current.switchEnvironment(EnvironmentId.make("two"));
    });
    await act(async () => interrupt(screen.current, screen.projects[1]!));
    let switched = true;
    await act(async () => {
      finishPreparing({ _tag: "Success", value: { prompt: playbookPrompt("two") } });
      switched = await switching;
    });

    expect(switched).toBe(false);
    expect(screen.current.prompt).toBe(`${playbookPrompt("one")}It is slow.`);
    expect(screen.current.selectedProject).toEqual(screen.projects[expectedProject]);
  },
);

it("prefers project override over mobile default, and mobile default or sticky over the server-wide default", async () => {
  using screen = setup();
  const claude = ProviderInstanceId.make("claudeAgent");
  const serverWideDefault: ModelSelection = { instanceId: claude, model: "opus" };
  const projectOverride: ModelSelection = { instanceId: claude, model: "haiku" };
  const mobileDefault: ModelSelection = { instanceId: claude, model: "sonnet" };
  const sticky: ModelSelection = { instanceId: claude, model: "sticky-model" };
  const baseConfig = {
    providers: [
      {
        instanceId: claude,
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: ["opus", "haiku", "sonnet", "sticky-model"].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        })),
      },
    ],
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [claude]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
      },
      defaultModelSelection: serverWideDefault,
      projectSettingsOverrides: {},
    },
  };

  mocks.serverConfig.mockReturnValue(baseConfig);
  mocks.stickyModel.mockReturnValue(sticky);
  const preferencesAtom = mobilePreferencesAtom as unknown as Atom.Writable<
    AsyncResult.AsyncResult<{ readonly modelPresets?: readonly unknown[] }>,
    AsyncResult.AsyncResult<{ readonly modelPresets?: readonly unknown[] }>
  >;
  mocks.registry().set(preferencesAtom, AsyncResult.success({}));

  await screen.render(true);
  expect(screen.current.selectedModel).toEqual(sticky);

  act(() => {
    mocks.registry().set(
      preferencesAtom,
      AsyncResult.success({
        modelPresets: [
          {
            id: "preset-1",
            environmentId: EnvironmentId.make("one"),
            selection: mobileDefault,
            isDefault: true,
          },
        ],
      }),
    );
  });
  await screen.render(true);
  expect(screen.current.selectedModel).toEqual(mobileDefault);

  mocks.serverConfig.mockReturnValue({
    ...baseConfig,
    settings: {
      ...baseConfig.settings,
      projectSettingsOverrides: {
        [ProjectId.make("a")]: { defaultModelSelection: projectOverride },
      },
    },
  });
  await screen.render(true);
  expect(screen.current.selectedModel).toEqual(projectOverride);
});

it("falls back from a mobile default whose provider is out of quota, like a project default", async () => {
  using screen = setup();
  const claude = ProviderInstanceId.make("claudeAgent");
  const codex = ProviderInstanceId.make("codex");
  const mobileDefault: ModelSelection = { instanceId: claude, model: "sonnet" };
  const fallback: ModelSelection = { instanceId: codex, model: "gpt-6.1-sol" };
  const provider = (instanceId: typeof claude, driver: string, slug: string) => ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    displayName: driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [{ slug, name: slug, isCustom: false, capabilities: null }],
  });
  mocks.serverConfig.mockReturnValue({
    providers: [
      {
        ...provider(claude, "claudeAgent", "sonnet"),
        usageLimits: {
          checkedAt: "2026-09-03T11:00:00.000Z",
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 100,
              windowDurationMins: 300,
              resetsAt: "2999-01-01T00:00:00.000Z",
            },
          ],
        },
      },
      provider(codex, "codex", "gpt-6.1-sol"),
    ],
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [claude]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
        [codex]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      fallbackModelSelection: fallback,
    },
  });
  mocks.stickyModel.mockReturnValue(null);
  const preferencesAtom = mobilePreferencesAtom as unknown as Atom.Writable<
    AsyncResult.AsyncResult<{ readonly modelPresets?: readonly unknown[] }>,
    AsyncResult.AsyncResult<{ readonly modelPresets?: readonly unknown[] }>
  >;
  mocks.registry().set(
    preferencesAtom,
    AsyncResult.success({
      modelPresets: [
        {
          id: "preset-default",
          environmentId: EnvironmentId.make("one"),
          selection: mobileDefault,
          isDefault: true,
        },
      ],
    }),
  );

  await screen.render(true);
  expect(screen.current.selectedModel).toEqual(fallback);
});

it("skips a mobile default preset whose provider does not support the project runtime mode", async () => {
  using screen = setup();
  const claude = ProviderInstanceId.make("claudeAgent");
  const restricted = ProviderInstanceId.make("restricted");
  const mobileDefault: ModelSelection = { instanceId: restricted, model: "restricted-model" };
  const sticky: ModelSelection = { instanceId: claude, model: "sonnet" };
  mocks.serverConfig.mockReturnValue({
    providers: [
      {
        instanceId: claude,
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "sonnet", name: "Sonnet", isCustom: false, capabilities: null }],
      },
      {
        instanceId: restricted,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Restricted",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        supportedRuntimeModes: ["approval-required"],
        models: [
          { slug: "restricted-model", name: "Restricted", isCustom: false, capabilities: null },
        ],
      },
    ],
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultRuntimeMode: "auto",
      providerInstances: {
        [claude]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
        [restricted]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    },
  });
  mocks.stickyModel.mockReturnValue(sticky);
  const preferencesAtom = mobilePreferencesAtom as unknown as Atom.Writable<
    AsyncResult.AsyncResult<{ readonly modelPresets?: readonly unknown[] }>,
    AsyncResult.AsyncResult<{ readonly modelPresets?: readonly unknown[] }>
  >;
  mocks.registry().set(
    preferencesAtom,
    AsyncResult.success({
      modelPresets: [
        {
          id: "preset-restricted",
          environmentId: EnvironmentId.make("one"),
          selection: mobileDefault,
          isDefault: true,
        },
      ],
    }),
  );

  await screen.render(true);
  expect(screen.current.selectedModel).toEqual(sticky);
});

it("saves the effort chosen in the picker over the previously remembered effort", async () => {
  using screen = setup();
  mocks.serverConfig.mockReturnValue({
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test-model", name: "Test Model", isCustom: false, capabilities: null }],
      },
    ],
  });
  await screen.render(true);
  const options = [{ id: "reasoningEffort", value: "high" }];
  const selection = { instanceId: "codex", model: "test-model" };
  mocks.restoreModelOptions.mockReturnValueOnce({
    ...selection,
    options: [{ id: "reasoningEffort", value: "low" }],
  });
  act(() => screen.current.setSelectedModelKey("codex:test-model", options));
  expect(screen.snapshot(screen.current.draftKey).modelSelection).toEqual({
    ...selection,
    options,
  });
});
