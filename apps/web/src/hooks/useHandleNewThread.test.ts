import { describe, expect, it, vi } from "vite-plus/test";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";

const testState = vi.hoisted(() => {
  type ProjectFile = { readonly defaultThreadEnvMode?: "local" | "worktree" } | null;
  let completeProjectFileRead: (value: ProjectFile) => void = () => undefined;
  let projectFileRead = Promise.resolve<ProjectFile>(null);
  let draftSession = {
    environmentId: "environment-ssh",
    projectId: "project-remote",
    envMode: "local",
    worktreePath: null,
    branch: null as string | null,
    environmentSelection: undefined as "manual" | undefined,
  };
  let connectedEnvironmentIds = ["environment-primary", "environment-ssh"];
  let targetSettings = {
    defaultThreadEnvMode: "local" as "local" | "worktree" | null,
    newWorktreesStartFromOrigin: false,
    defaultModelSelection: null,
    defaultRuntimeMode: "full-access" as RuntimeMode,
  };
  let storedDraft: {
    readonly draftId: string;
    readonly environmentId: string;
    readonly promotedTo: null;
    readonly threadId: string;
    readonly sandboxTarget?: {
      readonly mode: "local" | "new" | "existing";
      readonly sandboxName?: string;
    };
  } | null = null;
  let openDraftRoute: { readonly kind: "draft"; readonly draftId: string } | null = null;
  let openDraftGroup: { readonly id: string; readonly name: string } | undefined;
  let draftHasExplicitModelPick = false;
  let sandboxEnvironmentIds = new Set<string>();
  let lastUsedNonSandboxEnvironmentId: string | null = null;
  let activeSandboxDispatches = new Set<string>();
  const router = {
    state: {
      location: { href: "/" },
      matches: [{ params: {} }],
    },
    navigate: vi.fn(async (request: { readonly params: { readonly draftId: string } }) => {
      router.state.location.href = `/draft/${request.params.draftId}`;
    }),
    buildLocation: (request: { readonly params: { readonly draftId: string } }) => ({
      href: `/draft/${request.params.draftId}`,
    }),
  };
  const draftStore = {
    getComposerDraft: vi.fn((draftId: string) => ({ draftId })),
    getDraftSessionByLogicalProjectKey: vi.fn(() => storedDraft),
    getDraftSession: vi.fn(() =>
      openDraftRoute === null
        ? { ...draftSession, promotedTo: null, startFromOrigin: false }
        : {
            logicalProjectKey: "remote-project",
            promotedTo: null,
            threadId: "thread-open",
            createdAt: "2026-01-01T00:00:00.000Z",
            runtimeMode: "full-access",
            interactionMode: "default",
            ...(openDraftGroup ? { group: openDraftGroup } : {}),
          },
    ),
    getDraftThread: vi.fn(() => null),
    applyStickyState: vi.fn(),
    setDraftThreadContext: vi.fn(),
    setLogicalProjectDraftThreadId: vi.fn(),
    setModelSelection: vi.fn(),
    setPrompt: vi.fn(),
  };

  return {
    completeProjectFileRead: (value: ProjectFile) => completeProjectFileRead(value),
    discoverBranch(branch: string) {
      draftSession = { ...draftSession, branch };
    },
    keepEarlierManualChoice() {
      draftSession = { ...draftSession, environmentSelection: "manual" };
    },
    pickBranch(branch: string) {
      draftSession = { ...draftSession, branch, environmentSelection: "manual" };
    },
    switchMachine() {
      draftSession = { ...draftSession, environmentId: "environment-primary" };
    },
    draftStore,
    get projectFileRead() {
      return projectFileRead;
    },
    get connectedEnvironmentIds() {
      return connectedEnvironmentIds;
    },
    disconnect(environmentId: string) {
      connectedEnvironmentIds = connectedEnvironmentIds.filter((id) => id !== environmentId);
    },
    get draftHasExplicitModelPick() {
      return draftHasExplicitModelPick;
    },
    get sandboxEnvironmentIds() {
      return sandboxEnvironmentIds;
    },
    get lastUsedNonSandboxEnvironmentId() {
      return lastUsedNonSandboxEnvironmentId;
    },
    setSandboxEnvironmentIds(ids: Iterable<string>) {
      sandboxEnvironmentIds = new Set(ids);
    },
    setLastUsedNonSandboxEnvironmentId(environmentId: string | null) {
      lastUsedNonSandboxEnvironmentId = environmentId;
    },
    get activeSandboxDispatches() {
      return activeSandboxDispatches;
    },
    setActiveSandboxDispatch(draftId: string, active: boolean) {
      if (active) activeSandboxDispatches.add(draftId);
      else activeSandboxDispatches.delete(draftId);
    },
    pickModelInDraft() {
      draftHasExplicitModelPick = true;
    },
    get openDraftRoute() {
      return openDraftRoute;
    },
    openEmptyDraft(draftId: string, group?: typeof openDraftGroup) {
      openDraftRoute = { kind: "draft", draftId };
      openDraftGroup = group;
    },
    get targetSettings() {
      return targetSettings;
    },
    reset(
      nextStoredDraft: typeof storedDraft,
      workspaceDefaults = {
        envMode: "local" as "local" | "worktree" | null,
        startFromOrigin: false,
      },
    ) {
      storedDraft = nextStoredDraft;
      openDraftRoute = null;
      openDraftGroup = undefined;
      draftHasExplicitModelPick = false;
      sandboxEnvironmentIds = new Set<string>();
      lastUsedNonSandboxEnvironmentId = null;
      activeSandboxDispatches = new Set<string>();
      draftSession = {
        environmentId: "environment-ssh",
        projectId: "project-remote",
        envMode: "local",
        worktreePath: null,
        branch: null,
        environmentSelection: undefined,
      };
      connectedEnvironmentIds = ["environment-primary", "environment-ssh"];
      targetSettings = {
        defaultThreadEnvMode: workspaceDefaults.envMode,
        newWorktreesStartFromOrigin: workspaceDefaults.startFromOrigin,
        defaultModelSelection: null,
        defaultRuntimeMode: "full-access",
      };
      router.state.location.href = "/";
      router.navigate.mockClear();
      draftStore.setDraftThreadContext.mockClear();
      draftStore.setLogicalProjectDraftThreadId.mockClear();
      draftStore.setPrompt.mockClear();
      draftStore.applyStickyState.mockClear();
      draftStore.setModelSelection.mockClear();
      projectFileRead = new Promise<ProjectFile>((resolve) => {
        completeProjectFileRead = resolve;
      });
    },
    router,
  };
});

const testServerConfigs = () =>
  new Map([
    [
      "environment-primary",
      {
        settings: {
          ...testState.targetSettings,
          newWorktreesStartFromOrigin: !testState.targetSettings.newWorktreesStartFromOrigin,
        },
      },
    ],
    ["environment-ssh", { settings: testState.targetSettings }],
  ]);

vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) =>
      atom === "connected-environment-ids"
        ? testState.connectedEnvironmentIds
        : atom === "primary-environment-id"
          ? null
          : testServerConfigs(),
  },
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === "primary-settings"
      ? { newWorktreesStartFromOrigin: !testState.targetSettings.newWorktreesStartFromOrigin }
      : testServerConfigs(),
}));
vi.mock("@t3tools/client-runtime/environment", () => ({
  scopedProjectKey: (ref: { environmentId: string; projectId: string }) =>
    `${ref.environmentId}:${ref.projectId}`,
  scopeProjectRef: (environmentId: string, projectId: string) => ({ environmentId, projectId }),
  scopeThreadRef: (environmentId: string, threadId: string) => ({ environmentId, threadId }),
}));
vi.mock("@t3tools/shared/projectSettings", () => ({
  resolveProjectSettings: (
    settings: Record<string, unknown>,
    _projectId: unknown,
    _project: unknown,
    projectFile?: { defaultThreadEnvMode?: "local" | "worktree" } | null,
  ) => ({
    settings:
      projectFile === undefined
        ? settings
        : {
            ...settings,
            defaultThreadEnvMode:
              settings.defaultThreadEnvMode ?? projectFile?.defaultThreadEnvMode ?? "local",
          },
    sources: { defaultModelSelection: "environment", defaultThreadEnvMode: "environment" },
    overrides: {},
  }),
  resolveNewThreadEnvMode: (input: {
    projectSettings: { settings: { defaultThreadEnvMode: "local" | "worktree" } };
  }) => input.projectSettings.settings.defaultThreadEnvMode,
}));
vi.mock("@tanstack/react-router", () => ({
  useParams: () => null,
  useRouter: () => testState.router,
}));
vi.mock("react-dom", () => ({ flushSync: (update: () => void) => update() }));
vi.mock("react", () => ({
  useCallback: <T>(callback: T) => callback,
  useMemo: <T>(factory: () => T) => factory(),
}));
vi.mock("../components/Sidebar.logic", () => ({
  orderItemsByPreferredIds: ({ items }: { items: unknown[] }) => items,
}));
vi.mock("../components/chat/providerSignIn.logic", () => ({
  hasPeerFallbackModels: () => false,
  providerNeedsSignInBeforeSend: () => false,
  withPeerFallbackModels: <T>(models: T) => models,
}));
vi.mock("../components/chat/sandboxDispatchStore", () => ({
  hasActiveSandboxDispatch: (ownerKey: string) => testState.activeSandboxDispatches.has(ownerKey),
}));
vi.mock("../composerDraftStore", () => {
  const useComposerDraftStore = Object.assign(() => null, {
    getState: () => testState.draftStore,
  });
  return {
    composerDraftHasUserContent: () => false,
    markPromotedDraftThreadByRef: vi.fn(),
    useComposerDraftStore,
  };
});
vi.mock("../lib/chatThreadActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/chatThreadActions")>()),
  hasExplicitComposerModelSelection: () => testState.draftHasExplicitModelPick,
  resolveNewThreadModelSelectionOverride: () => ({ instanceId: "codex", model: "project-model" }),
}));
vi.mock("../providerInstances", () => ({
  resolveDefaultProviderModelSelection: () => null,
  resolveProjectDefaultProviderModelSelection: () => null,
}));
vi.mock("../lib/t3ProjectFileDefaults", () => ({
  readT3ProjectFile: () => testState.projectFileRead,
  peekT3ProjectFile: () => undefined,
}));
vi.mock("../lib/utils", () => ({
  newDraftId: () => "draft-delayed",
  newThreadId: () => "thread-delayed",
}));
vi.mock("@t3tools/client-runtime/state/project-grouping", () => ({
  deriveLogicalProjectKeyFromSettings: (project: { readonly logicalGroup?: string }) =>
    project.logicalGroup ?? "remote-project",
  derivePhysicalProjectKey: (project: {
    readonly environmentId: string;
    readonly workspaceRoot: string;
  }) => `${project.environmentId}:${project.workspaceRoot}`,
  getProjectOrderKey: () => "remote-project",
  resolveGroupDefaultProject: (project: unknown) => project,
  selectProjectGroupingSettings: () => ({}),
}));
vi.mock("../state/entities", () => {
  const project = {
    id: "project-remote",
    environmentId: "environment-ssh",
    workspaceRoot: "/remote/project",
    defaultThreadEnvMode: null,
    defaultModelSelection: null,
  };
  return {
    readProjects: () => [project],
    readThreadShell: () => null,
    readThreadShells: () => [],
    useProjects: () => [],
    useThread: () => null,
  };
});
vi.mock("../state/projects", () => ({ defaultProjectFallbackReadyAtom: () => true }));
vi.mock("../state/primaryEnvironment", () => ({
  localEnvironmentIdAtom: "primary-environment-id",
  primaryEnvironmentIdAtom: "primary-environment-id",
}));
vi.mock("../state/sandbox", () => ({
  readLastUsedNonSandboxEnvironmentId: () => testState.lastUsedNonSandboxEnvironmentId,
  readSandboxEnvironmentIds: () => testState.sandboxEnvironmentIds,
  useSandboxEnvironmentIds: () => testState.sandboxEnvironmentIds,
}));
vi.mock("../state/olderSettledShelf", () => ({ readUnloadedThreadCount: () => 0 }));
vi.mock("../state/presentation", () => ({
  environmentSummaries: { connectedEnvironmentIdsAtom: "connected-environment-ids" },
}));
vi.mock("../state/server", () => ({
  environmentServerConfigsAtom: {},
  primaryServerSettingsAtom: "primary-settings",
}));
vi.mock("../threadRoutes", () => ({
  resolveThreadRouteTarget: () => testState.openDraftRoute,
}));
vi.mock("../uiStateStore", () => ({
  legacyProjectCwdPreferenceKey: () => "remote-project",
  useUiStateStore: () => [],
}));
vi.mock("./useSettings", () => ({ getClientSettings: () => ({}) }));

import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
} from "../components/chat/preparingComposerImages";
import { readPendingWorkspaceDefault } from "../lib/draftWorkspaceDefaults";
import {
  preferPrimaryEnvironmentProjectRef,
  resolveDefaultProjectRef,
  useNewThreadHandler,
} from "./useHandleNewThread";

describe.each([
  ["new", null],
  [
    "reusable",
    {
      draftId: "draft-existing",
      environmentId: "environment-ssh",
      promotedTo: null,
      threadId: "thread-existing",
    },
  ],
])("useNewThreadHandler with a %s draft", (_, draft) => {
  it("pins a checkout draft to its initiating environment before navigation", async () => {
    testState.reset(draft);
    const projectRef = { environmentId: "environment-ssh", projectId: "project-remote" } as never;
    const opened = await useNewThreadHandler()(projectRef, { environmentSelection: "manual" });
    const assigned = testState.draftStore.setLogicalProjectDraftThreadId;
    expect(assigned).toHaveBeenCalledWith(
      "remote-project",
      projectRef,
      opened?.draftId,
      expect.objectContaining({ environmentSelection: "manual" }),
    );
    expect(assigned.mock.invocationCallOrder[0]).toBeLessThan(
      testState.router.navigate.mock.invocationCallOrder[0]!,
    );
  });

  it("opens the draft before the project file is read, then applies its workspace default", async () => {
    testState.reset(draft, { envMode: null, startFromOrigin: false });
    const opened = await useNewThreadHandler()({
      environmentId: "environment-ssh",
      projectId: "project-remote",
    } as never);

    expect(testState.router.navigate).toHaveBeenCalledOnce();
    expect(testState.draftStore.setLogicalProjectDraftThreadId).toHaveBeenCalledWith(
      "remote-project",
      expect.anything(),
      opened?.draftId,
      expect.objectContaining({ envMode: "local" }),
    );
    testState.draftStore.setDraftThreadContext.mockClear();

    testState.discoverBranch("main");
    const pendingDefault = readPendingWorkspaceDefault(opened!.draftId);
    expect(pendingDefault).not.toBeNull();
    testState.completeProjectFileRead({ defaultThreadEnvMode: "worktree" });
    await pendingDefault;

    expect(readPendingWorkspaceDefault(opened!.draftId)).toBeNull();

    expect(testState.draftStore.setDraftThreadContext).toHaveBeenCalledWith(opened?.draftId, {
      envMode: "worktree",
      startFromOrigin: false,
    });
  });
});

describe("useNewThreadHandler", () => {
  it("leaves a draft with a preparing screenshot on its original machine", async () => {
    const draftId = "draft-image";
    testState.reset({
      draftId,
      environmentId: "environment-primary",
      promotedTo: null,
      threadId: "thread-image",
    });
    const file = new File(["image"], "screenshot.png", { type: "image/png" });
    addPreparingComposerImages(draftId, [{ id: "image", name: file.name, file, hidden: false }]);
    try {
      const opened = await useNewThreadHandler()(
        { environmentId: "environment-ssh", projectId: "project-remote" } as never,
        { prompt: "Review this issue" },
      );
      expect(opened?.draftId).toBe("draft-delayed");
      expect(testState.draftStore.setPrompt).toHaveBeenCalledExactlyOnceWith(
        "draft-delayed",
        "Review this issue",
      );
    } finally {
      cancelPreparingComposerImages(draftId);
    }
  });

  it("seeds the prompt into the empty draft that is already open", async () => {
    testState.reset(null);
    testState.openEmptyDraft("draft-open");

    const opened = await useNewThreadHandler()(
      { environmentId: "environment-ssh", projectId: "project-remote" } as never,
      { prompt: "Read the playbook. " },
    );

    expect(opened?.draftId).toBe("draft-open");
    expect(testState.draftStore.setPrompt).toHaveBeenCalledWith(
      "draft-open",
      "Read the playbook. ",
    );
  });

  it("opens a new draft instead of reusing an empty draft with an active sandbox dispatch", async () => {
    const dispatchingDraft = {
      draftId: "draft-existing",
      environmentId: "environment-ssh",
      promotedTo: null,
      threadId: "thread-existing",
      sandboxTarget: { mode: "new" as const },
    };
    testState.reset(dispatchingDraft);
    testState.openEmptyDraft(dispatchingDraft.draftId);
    testState.setActiveSandboxDispatch(dispatchingDraft.draftId, true);

    const opened = await useNewThreadHandler()({
      environmentId: "environment-ssh",
      projectId: "project-remote",
    } as never);

    expect(opened?.draftId).toBe("draft-delayed");
    expect(testState.draftStore.setDraftThreadContext).not.toHaveBeenCalled();
    expect(testState.draftStore.setLogicalProjectDraftThreadId).toHaveBeenCalledWith(
      "remote-project",
      expect.anything(),
      "draft-delayed",
      expect.anything(),
    );
  });
});

describe("useNewThreadHandler with a thread group", () => {
  const projectRef = { environmentId: "environment-ssh", projectId: "project-remote" } as never;
  const group = { id: "group-1", name: "Launch" };

  it.each([
    // An ordinary New thread never takes over the group's open draft, nor the reverse.
    { name: "an ordinary thread from a group draft", open: group, ask: undefined, reuses: false },
    { name: "a group thread from an ordinary draft", open: undefined, ask: group, reuses: false },
    {
      name: "a group thread from another group's draft",
      open: { ...group, id: "group-2" },
      ask: group,
      reuses: false,
    },
    { name: "a group thread from that group's draft", open: group, ask: group, reuses: true },
  ])("$name reuses the open empty draft: $reuses", async ({ open, ask, reuses }) => {
    testState.reset(null);
    testState.openEmptyDraft("draft-open", open);

    const opened = await useNewThreadHandler()(projectRef, ask ? { group: ask } : undefined);

    expect(opened?.draftId).toBe(reuses ? "draft-open" : "draft-delayed");
    expect(testState.draftStore.getDraftSessionByLogicalProjectKey).toHaveBeenLastCalledWith(
      "remote-project",
      ask?.id,
    );
    const written = testState.draftStore.setLogicalProjectDraftThreadId.mock.lastCall?.[3];
    expect(written?.group).toEqual(reuses ? undefined : ask);
  });
});

describe("default project selection", () => {
  it("prefers the last used project in its environment and falls back when unavailable", () => {
    const projects = [
      { id: "project", environmentId: "first", workspaceRoot: "/first" },
      { id: "project", environmentId: "last-used", workspaceRoot: "/last-used" },
    ].map((project) => ({
      ...project,
      id: project.id as ProjectId,
      environmentId: project.environmentId as EnvironmentId,
      title: project.environmentId,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-11-09T00:00:00.000Z",
      updatedAt: "2026-11-09T00:00:00.000Z",
    }));
    expect(resolveDefaultProjectRef(projects, [], "last-used:project")).toEqual({
      environmentId: "last-used",
      projectId: "project",
    });
    expect(
      resolveDefaultProjectRef(projects.slice(0, 1), [], "last-used:project", false),
    ).toBeNull();
    expect(resolveDefaultProjectRef(projects.slice(0, 1), [], "last-used:project")).toEqual({
      environmentId: "first",
      projectId: "project",
    });
    expect(
      resolveDefaultProjectRef(
        [projects[0]!, { ...projects[1]!, archivedAt: "2026-11-09T00:00:00.000Z" }],
        [],
        "last-used:project",
      ),
    ).toEqual({ environmentId: "first", projectId: "project" });

    const sandboxId = "sandbox-1" as EnvironmentId;
    const remoteId = "remote-vps" as EnvironmentId;
    const sandboxProject = {
      ...projects[0]!,
      environmentId: sandboxId,
      id: "sandbox-only" as ProjectId,
      workspaceRoot: "/work/sandbox-only",
    };
    const remoteProject = {
      ...projects[0]!,
      environmentId: remoteId,
      id: "remote-only" as ProjectId,
      workspaceRoot: "/srv/remote-only",
    };
    expect(
      resolveDefaultProjectRef(
        [sandboxProject, remoteProject],
        [],
        `${sandboxId}:sandbox-only`,
        true,
        {} as never,
        {
          localEnvironmentId: null,
          sandboxEnvironmentIds: new Set([sandboxId]),
          lastUsedNonSandboxEnvironmentId: remoteId,
        },
      ),
    ).toEqual({ environmentId: remoteId, projectId: "remote-only" });
  });

  it("clears stale sandboxTarget when reusing an empty stored draft for a normal new thread", async () => {
    const draftWithSandbox = {
      draftId: "draft-existing",
      environmentId: "environment-ssh",
      promotedTo: null,
      threadId: "thread-existing",
      sandboxTarget: { mode: "existing" as const, sandboxName: "sbxctl-00d8" },
    };
    testState.reset(draftWithSandbox);
    testState.openEmptyDraft(draftWithSandbox.draftId);

    await useNewThreadHandler()({
      environmentId: "environment-ssh",
      projectId: "project-remote",
    } as never);

    expect(testState.draftStore.setDraftThreadContext).toHaveBeenCalledWith(
      draftWithSandbox.draftId,
      expect.objectContaining({ sandboxTarget: null }),
    );
    expect(testState.draftStore.setLogicalProjectDraftThreadId).toHaveBeenCalledWith(
      "remote-project",
      expect.anything(),
      draftWithSandbox.draftId,
      expect.objectContaining({ sandboxTarget: null }),
    );

    testState.reset(draftWithSandbox);
    testState.openEmptyDraft(draftWithSandbox.draftId);
    await useNewThreadHandler()(
      {
        environmentId: "environment-ssh",
        projectId: "project-remote",
      } as never,
      { preserveEnvironment: true },
    );

    expect(testState.draftStore.setDraftThreadContext).not.toHaveBeenCalled();
  });
});

describe("preferPrimaryEnvironmentProjectRef", () => {
  const macEnv = "environment-primary" as EnvironmentId;
  const sandboxEnv = "environment-sandbox" as EnvironmentId;
  const otherEnv = "environment-other" as EnvironmentId;

  const makeProject = (input: {
    id: string;
    environmentId: EnvironmentId;
    logicalGroup: string;
    isScratch?: boolean;
    archivedAt?: string | null;
  }) =>
    ({
      id: input.id as ProjectId,
      environmentId: input.environmentId,
      title: input.id,
      workspaceRoot: `/${input.environmentId}/${input.id}`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-11-09T00:00:00.000Z",
      updatedAt: "2026-11-09T00:00:00.000Z",
      archivedAt: input.archivedAt ?? null,
      isScratch: input.isScratch ?? false,
      logicalGroup: input.logicalGroup,
    }) as never;

  it("maps a remote project ref back to the matching Mac primary project", () => {
    const macProject = makeProject({
      id: "mac-proj",
      environmentId: macEnv,
      logicalGroup: "repo-a",
    });
    const sandboxProject = makeProject({
      id: "sandbox-proj",
      environmentId: sandboxEnv,
      logicalGroup: "repo-a",
    });

    expect(
      preferPrimaryEnvironmentProjectRef({
        projectRef: { environmentId: sandboxEnv, projectId: "sandbox-proj" as ProjectId },
        projects: [sandboxProject, macProject],
        primaryEnvironmentId: macEnv,
        groupingSettings: {} as never,
      }),
    ).toEqual({ environmentId: macEnv, projectId: "mac-proj" });
  });

  it("preserves the remote project ref when preserveEnvironment is true", () => {
    const macProject = makeProject({
      id: "mac-proj",
      environmentId: macEnv,
      logicalGroup: "repo-a",
    });
    const sandboxProject = makeProject({
      id: "sandbox-proj",
      environmentId: sandboxEnv,
      logicalGroup: "repo-a",
    });

    expect(
      preferPrimaryEnvironmentProjectRef({
        projectRef: { environmentId: sandboxEnv, projectId: "sandbox-proj" as ProjectId },
        projects: [sandboxProject, macProject],
        primaryEnvironmentId: macEnv,
        groupingSettings: {} as never,
        preserveEnvironment: true,
      }),
    ).toEqual({ environmentId: sandboxEnv, projectId: "sandbox-proj" });
  });

  it("keeps the remote project ref for scratch projects or when no live Mac project matches", () => {
    const archivedMacProject = makeProject({
      id: "mac-archived",
      environmentId: macEnv,
      logicalGroup: "repo-a",
      archivedAt: "2026-11-09T00:00:00.000Z",
    });
    const otherMacProject = makeProject({
      id: "mac-other",
      environmentId: macEnv,
      logicalGroup: "repo-b",
    });
    const sandboxProject = makeProject({
      id: "sandbox-proj",
      environmentId: sandboxEnv,
      logicalGroup: "repo-a",
    });
    const sandboxScratch = makeProject({
      id: "sandbox-scratch",
      environmentId: otherEnv,
      logicalGroup: "repo-b",
      isScratch: true,
    });

    expect(
      preferPrimaryEnvironmentProjectRef({
        projectRef: { environmentId: sandboxEnv, projectId: "sandbox-proj" as ProjectId },
        projects: [archivedMacProject, otherMacProject, sandboxProject],
        primaryEnvironmentId: macEnv,
        groupingSettings: {} as never,
      }),
    ).toEqual({ environmentId: sandboxEnv, projectId: "sandbox-proj" });

    const remoteNonSandboxProject = makeProject({
      id: "remote-proj",
      environmentId: otherEnv,
      logicalGroup: "repo-a",
    });
    expect(
      preferPrimaryEnvironmentProjectRef({
        projectRef: { environmentId: sandboxEnv, projectId: "sandbox-proj" as ProjectId },
        projects: [archivedMacProject, otherMacProject, remoteNonSandboxProject, sandboxProject],
        primaryEnvironmentId: macEnv,
        sandboxEnvironmentIds: new Set([sandboxEnv]),
        lastUsedNonSandboxEnvironmentId: otherEnv,
        groupingSettings: {} as never,
      }),
    ).toEqual({ environmentId: otherEnv, projectId: "remote-proj" });

    expect(
      preferPrimaryEnvironmentProjectRef({
        projectRef: { environmentId: otherEnv, projectId: "sandbox-scratch" as ProjectId },
        projects: [otherMacProject, sandboxScratch],
        primaryEnvironmentId: macEnv,
        groupingSettings: {} as never,
      }),
    ).toEqual({ environmentId: otherEnv, projectId: "sandbox-scratch" });
  });
});
