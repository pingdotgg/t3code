import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { createEnvironmentSubscriptionAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { VcsListRefsResult } from "@t3tools/contracts/git";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, useEffect, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { ComposerDraft } from "../../state/use-composer-drafts";

const mocks = vi.hoisted(() => ({
  restoreModelOptions: vi.fn((value: unknown) => value),
  projects: vi.fn(),
  threadShells: vi.fn(),
  connectedEnvironments: vi.fn(),
  serverConfigs: vi.fn(),
  dialogAlert: vi.fn(),
  status: vi.fn(),
  refs: vi.fn(),
  launchFresh: vi.fn(),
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
  useEnvironmentServerConfig: () => mocks.serverConfig() ?? null,
  useServerConfigs: () => mocks.serverConfigs(),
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
  useEnvironmentConnection: mocks.presentation,
}));
vi.mock("../../state/orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("../../state/threads", () => ({
  olderSettledThreads: {},
  threadFamilies: {},
  environmentThreadShells: {
    threadShellsAtom: Atom.make(() => mocks.threadShells()),
  },
}));
vi.mock("../../state/pull-requests", () => ({ composerPullRequests: {} }));
vi.mock("../../components/ui/Dialog", () => ({ alert: mocks.dialogAlert }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.openScratch }));
vi.mock("../triage/usePrepareTriage", () => ({ usePrepareTriage: () => mocks.prepareTriage }));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnectionStatus: () => ({ connectedEnvironments: mocks.connectedEnvironments() }),
  setPendingConnectionError: vi.fn(),
}));
vi.mock("../../state/use-model-option-memory", () => ({
  rememberModelOptions: vi.fn(),
  withRememberedModelOptions: mocks.restoreModelOptions,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  composerDraftsLoadedAtom: Atom.make(true),
  useComposerDraft: mocks.drafts,
  getComposerDraftSnapshot: mocks.snapshot,
  createNewTaskDraft: mocks.createDraft,
  isDraftTiedToMachine: () => false,
  retargetNewTaskDraft: mocks.retargetDraft,
  newWorktreeBase: () => null,
  updateComposerDraftSettings: mocks.writeSettings,
  setComposerDraftText: mocks.writeText,
  useStickyComposerModelSelection: () => null,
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

vi.mock("../../state/launch-fresh", () => ({
  useLaunchFresh: (waits = true) => !waits || mocks.launchFresh(),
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

import { scopedProjectKey } from "../../lib/scopedEntities";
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
  mocks.threadShells.mockReturnValue([]);
  mocks.connectedEnvironments.mockReturnValue([]);
  mocks.serverConfigs.mockReturnValue(new Map());
  mocks.presentation.mockReturnValue({
    isReady: true,
    connection: { phase: "connected", error: null },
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
  mocks.retargetDraft.mockImplementation((key, target) => {
    write(key, { project: target, workspaceSelection: undefined });
    return true;
  });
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
        connection: { phase: "offline", error: null },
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
    async renderWithoutDraft() {
      await act(async () =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewTaskFlowProvider active={false}>
              <Probe />
            </NewTaskFlowProvider>
          </RegistryContext.Provider>,
        ),
      );
    },
    async render(active: boolean, pickOnMount?: EnvironmentProject, routeDraftId?: string) {
      await act(async () =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewTaskFlowProvider active={active} flowKey="test-flow" routeDraftId={routeDraftId}>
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

it("reads no branches for a launch that shows no draft, and serves a draft at once", async () => {
  using screen = setup();
  mocks.launchFresh.mockReturnValue(false);
  await screen.renderWithoutDraft();
  expect(screen.current.selectedProject).toBeNull();
  expect(mocks.refs).not.toHaveBeenCalled();
  expect(mocks.readFile).not.toHaveBeenCalled();

  await screen.render(true);
  expect(screen.current.selectedProject).toEqual(screen.projects[0]);
  expect(mocks.refs).toHaveBeenCalled();
});

it("keeps the draft on a project the screen picks as it mounts", async () => {
  using screen = setup();
  await screen.render(true, screen.projects[2]);
  expect(screen.current.selectedProject).toEqual(screen.projects[2]);
  expect(screen.snapshot(screen.current.draftKey).project).toEqual({
    environmentId: "two",
    projectId: "b",
  });
});

it.each(["new", "saved"])("blocks a %s draft after its project is removed", async (source) => {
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
  const originalProject = screen.projects[0]!;
  const project = screen.projects[1]!;
  const routeDraftId =
    source === "saved"
      ? mocks.createDraft({
          environmentId: originalProject.environmentId,
          projectId: originalProject.id,
        })
      : undefined;
  await screen.render(true, source === "new" ? originalProject : undefined, routeDraftId);
  const draftId = screen.current.draftKey!;
  const text = "Update the billing logic in this repository";
  act(() =>
    mocks.writeSettings(draftId, {
      text,
      modelSelection: { instanceId: "codex", model: "test-model" },
      workspaceSelection: { mode: "local", branch: "main", worktreePath: null },
    }),
  );
  expect(screen.current.selectedProject).toEqual(originalProject);
  act(() => screen.current.setProject(project));
  expect(screen.current.selectedProject).toEqual(project);
  const metadata = {
    commandId: "command-1",
    messageId: "message-1",
    threadId: "thread-1",
    createdAt: "2026-10-26T00:00:00Z",
  };
  expect(screen.current.buildPendingTaskMessage(metadata)?.creation?.projectId).toBe(project.id);

  mocks.projects.mockReturnValue(screen.projects.filter((candidate) => candidate !== project));
  await screen.render(true, undefined, routeDraftId);

  expect(screen.snapshot(draftId).project).toEqual({
    environmentId: project.environmentId,
    projectId: project.id,
  });
  expect(screen.current.buildPendingTaskMessage(metadata)).toBeNull();
  expect(screen.current.selectedProject).toBeNull();
  expect(screen.current.unopenableRouteDraft).toEqual({
    flowKey: "test-flow",
    kind: "pickProject",
    draftId,
  });
  expect(screen.current.prompt).toBe(text);

  await act(async () => screen.current.switchEnvironment(EnvironmentId.make("two")));
  expect(screen.current.selectedProject).toBeNull();
  act(() => screen.current.setProject(originalProject));
  expect(screen.current.draftKey).toBe(draftId);
  expect(screen.current.unopenableRouteDraft).toBeNull();
  expect(screen.current.buildPendingTaskMessage(metadata)).toMatchObject({
    text,
    creation: { projectId: originalProject.id },
  });
});

it("selects the checkout an open draft moved to when its own was removed", async () => {
  using screen = setup();
  await screen.render(true, screen.projects[0]);
  const [, kept] = screen.projects;
  act(() =>
    mocks.retargetDraft(screen.current.draftKey, {
      environmentId: kept!.environmentId,
      projectId: kept!.id,
    }),
  );
  mocks.projects.mockReturnValue(screen.projects.slice(1));
  await screen.render(true);

  expect(screen.current.selectedProject).toEqual(kept);
  // Any other key makes the draft screen ask for a project again.
  expect(screen.current.selectedProjectKey).toBe(scopedProjectKey(kept!.environmentId, kept!.id));
});

it("keeps the first line's indentation in a multiline first message", async () => {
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
  const project = screen.projects[0]!;
  const draftId = mocks.createDraft({
    environmentId: project.environmentId,
    projectId: project.id,
  });
  mocks.writeSettings(draftId, {
    text: '\n    if ready:\n        print("go")\n',
    modelSelection: { instanceId: "codex", model: "test-model" },
    workspaceSelection: { mode: "local", branch: "main", worktreePath: null },
  });
  await screen.render(true, undefined, draftId);

  const message = screen.current.buildPendingTaskMessage({
    commandId: "command-1",
    messageId: "message-1",
    threadId: "thread-1",
    createdAt: "2026-10-26T00:00:00Z",
  });
  expect(message?.text).toBe('    if ready:\n        print("go")');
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
  await act(async () => void (await screen.current.switchEnvironment(EnvironmentId.make("two"))));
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

it("lists all enabled environments and switches across unrelated, scratch, and offline hosts", async () => {
  using screen = setup();
  const envOne = EnvironmentId.make("one");
  const envTwo = EnvironmentId.make("two");
  const envEmpty = EnvironmentId.make("empty");
  const envOffline = EnvironmentId.make("offline");
  const envDisabled = EnvironmentId.make("disabled");
  const env = (
    environmentId: EnvironmentId,
    environmentLabel: string,
    connectionState: string,
    isEnabled = true,
  ) => ({
    environmentId,
    environmentLabel,
    isEnabled,
    isPinned: false,
    connectionState,
  });
  const alpha = project("one", "alpha");
  const beta = project("two", "beta");
  const betaActive = project("two", "beta-active");
  const emptyScratch = project("empty", "scratch");
  mocks.projects.mockReturnValue([alpha, beta, betaActive]);
  mocks.threadShells.mockReturnValue([
    {
      environmentId: envTwo,
      projectId: betaActive.id,
      archivedAt: null,
      updatedAt: "2026-10-27T00:00:00Z",
    },
  ]);
  mocks.connectedEnvironments.mockReturnValue([
    env(envOne, "Mac", "offline"),
    env(envTwo, "Linux", "connected"),
    env(envEmpty, "Fresh", "connected"),
    env(envOffline, "Offline", "offline"),
    env(envDisabled, "Disabled", "connected", false),
  ]);
  mocks.serverConfigs.mockReturnValue(
    new Map([[envEmpty, { scratchWorkspaceRoot: emptyScratch.workspaceRoot }]]),
  );
  await screen.render(true, alpha);
  expect(mocks.threadShells).not.toHaveBeenCalled();

  expect(
    screen.current.environments.map(({ environmentId, canSwitch }) => ({
      environmentId,
      canSwitch,
    })),
  ).toEqual([
    { environmentId: envOne, canSwitch: true },
    { environmentId: envTwo, canSwitch: true },
    { environmentId: envEmpty, canSwitch: true },
    { environmentId: envOffline, canSwitch: false },
  ]);

  let switched = false;
  await act(async () => {
    switched = await screen.current.switchEnvironment(envTwo);
  });
  expect(switched).toBe(true);
  expect(screen.current.selectedProject).toEqual(betaActive);

  mocks.openScratch.mockImplementation(async () => {
    mocks.projects.mockReturnValue([alpha, beta, betaActive, emptyScratch]);
    mocks.serverConfig.mockReturnValue({
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [],
      scratchWorkspaceRoot: emptyScratch.workspaceRoot,
    });
    return { _tag: "Success", value: emptyScratch };
  });
  await act(async () => {
    switched = await screen.current.switchEnvironment(envEmpty);
  });
  expect(switched).toBe(true);
  await screen.render(true);
  expect(screen.current.selectedProject).toEqual(emptyScratch);
  expect(screen.current.isScratchDraft).toBe(true);

  await act(async () => {
    switched = await screen.current.switchEnvironment(envOne);
  });
  expect(switched).toBe(true);
  expect(screen.current.selectedProject).toEqual(alpha);

  await act(async () => {
    switched = await screen.current.switchEnvironment(envOffline);
  });
  expect(switched).toBe(false);
  expect(mocks.dialogAlert).toHaveBeenCalledTimes(1);
});
