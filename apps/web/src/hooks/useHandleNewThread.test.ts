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
  const connectionListeners = new Set<(ids: ReadonlyArray<string>) => void>();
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
  } | null = null;
  let openDraftRoute: { readonly kind: "draft"; readonly draftId: string } | null = null;
  let openDraftGroup: { readonly id: string; readonly name: string } | undefined;
  let draftHasExplicitModelPick = false;
  let threadShells: ReadonlyArray<Record<string, unknown>> = [];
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
    setRuntimeMode: vi.fn(),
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
    connect(environmentId: string) {
      connectedEnvironmentIds = [...connectedEnvironmentIds, environmentId];
      for (const listener of connectionListeners) listener(connectedEnvironmentIds);
    },
    connectionListeners,
    get draftHasExplicitModelPick() {
      return draftHasExplicitModelPick;
    },
    pickModelInDraft() {
      draftHasExplicitModelPick = true;
    },
    get threadShells() {
      return threadShells;
    },
    useThreadInProject(shell: Record<string, unknown>) {
      threadShells = [shell];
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
      threadShells = [];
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
        : testServerConfigs(),
    subscribe: (_atom: unknown, listener: (ids: ReadonlyArray<string>) => void) => {
      testState.connectionListeners.add(listener);
      return () => testState.connectionListeners.delete(listener);
    },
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
    sources: {
      defaultModelSelection: "environment",
      defaultThreadEnvMode: "environment",
      defaultRuntimeMode: "environment",
    },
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
vi.mock("../providerInstances", () => ({ resolveDefaultProviderModelSelection: () => null }));
vi.mock("../lib/t3ProjectFileDefaults", () => ({
  readT3ProjectFile: () => testState.projectFileRead,
  peekT3ProjectFile: () => undefined,
}));
vi.mock("../lib/utils", () => ({
  newDraftId: () => "draft-delayed",
  newThreadId: () => "thread-delayed",
}));
vi.mock("@t3tools/client-runtime/state/project-grouping", () => ({
  deriveLogicalProjectKeyFromSettings: () => "remote-project",
  getProjectOrderKey: () => "remote-project",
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
    readThreadShells: () => testState.threadShells,
    useProjects: () => [],
    useThread: () => null,
  };
});
vi.mock("../state/projects", () => ({ defaultProjectFallbackReadyAtom: () => true }));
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
  lastUsedRuntimeModeInProject,
  resolveInheritedRuntimeMode,
} from "@t3tools/client-runtime/state/newThreadRuntimeMode";
import { resolveDefaultProjectRef, useNewThreadHandler } from "./useHandleNewThread";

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
  it("applies the project file's workspace default to a draft opened before connecting", async () => {
    testState.reset(null, { envMode: null, startFromOrigin: false });
    testState.disconnect("environment-ssh");
    testState.completeProjectFileRead({ defaultThreadEnvMode: "worktree" });
    const opened = await useNewThreadHandler()({
      environmentId: "environment-ssh",
      projectId: "project-remote",
    } as never);
    testState.draftStore.setDraftThreadContext.mockClear();
    // A send now is refused at once, so nothing holds it.
    expect(readPendingWorkspaceDefault(opened!.draftId)).toBeNull();

    testState.connect("environment-ssh");
    await readPendingWorkspaceDefault(opened!.draftId);

    expect(testState.draftStore.setDraftThreadContext).toHaveBeenCalledExactlyOnceWith(
      opened?.draftId,
      { envMode: "worktree", startFromOrigin: false },
    );
  });

  it("starts with the permission mode last used in the project", async () => {
    testState.reset(null);
    testState.useThreadInProject({
      id: "thread-used",
      environmentId: "environment-ssh",
      projectId: "project-remote",
      runtimeMode: "auto",
      interactionMode: "default",
      modelSelection: { instanceId: "codex", model: "project-model" },
      createdBy: "user",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      latestUserMessageAt: "2026-01-01T00:01:00.000Z",
      latestRun: { status: "completed" },
      itemCount: 2,
      lineage: { parentThreadId: null },
      archivedAt: null,
      deletedAt: null,
    });

    const opened = await useNewThreadHandler()({
      environmentId: "environment-ssh",
      projectId: "project-remote",
    } as never);

    expect(testState.draftStore.setLogicalProjectDraftThreadId).toHaveBeenCalledWith(
      "remote-project",
      expect.anything(),
      opened?.draftId,
      expect.objectContaining({ runtimeMode: "auto" }),
    );
  });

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
  });
});

describe("new thread runtime mode", () => {
  const project = { environmentId: "environment-ssh", projectId: "project-remote" } as never;
  const started = (overrides: Record<string, unknown>) => ({
    environmentId: "environment-ssh",
    projectId: "project-remote",
    runtimeMode: "auto",
    lineage: { parentThreadId: null },
    delegatedFrom: null,
    latestUserMessageAt: "2027-01-02T10:00:00.000Z",
    ...overrides,
  });

  it("keeps a mode picked in the unsent draft, including Full access after Auto", () => {
    expect(
      resolveInheritedRuntimeMode({
        picked: "full-access",
        projectDefaultSet: false,
        projectDefault: "full-access",
        lastUsed: "auto",
      }),
    ).toBe("full-access");
  });

  it("starts in the mode last used in the project when no default is set", () => {
    expect(
      resolveInheritedRuntimeMode({
        picked: null,
        projectDefaultSet: false,
        projectDefault: "full-access",
        lastUsed: "auto",
      }),
    ).toBe("auto");
  });

  it("lets a default the user set beat the mode last used", () => {
    expect(
      resolveInheritedRuntimeMode({
        picked: null,
        projectDefaultSet: true,
        projectDefault: "full-access",
        lastUsed: "auto",
      }),
    ).toBe("full-access");
  });

  it("falls back to the policy-clamped default when the ceiling refuses the mode last used", () => {
    const managedPolicy = {
      organization: "Corp",
      lockedSettings: [],
      limits: { maxRuntimeMode: "auto" as const },
    };
    expect(
      resolveInheritedRuntimeMode({
        picked: null,
        projectDefaultSet: false,
        projectDefault: "auto",
        lastUsed: "full-access",
        managedPolicy,
      }),
    ).toBe("auto");
  });

  it("falls back to the general default with no mode last used", () => {
    expect(
      resolveInheritedRuntimeMode({
        picked: null,
        projectDefaultSet: false,
        projectDefault: "full-access",
        lastUsed: null,
      }),
    ).toBe("full-access");
  });

  it("takes the last used mode of the latest thread the user wrote in", () => {
    const shells = [
      started({
        runtimeMode: "approval-required",
        latestUserMessageAt: "2027-01-01T10:00:00.000Z",
      }),
      started({ runtimeMode: "auto", latestUserMessageAt: "2027-01-02T10:00:00.000Z" }),
    ];
    expect(lastUsedRuntimeModeInProject(project, shells as never)).toBe("auto");
  });

  it("counts a user fork as last used, since it is not a subagent", () => {
    const shells = [
      started({
        runtimeMode: "auto",
        lineage: { parentThreadId: "thread-parent", relationshipToParent: "fork" },
      }),
    ];
    expect(lastUsedRuntimeModeInProject(project, shells as never)).toBe("auto");
  });

  it("ignores subagent threads, threads the user never wrote in and other projects", () => {
    const shells = [
      started({
        runtimeMode: "approval-required",
        lineage: { parentThreadId: "thread-parent", relationshipToParent: "subagent" },
      }),
      started({ runtimeMode: "approval-required", delegatedFrom: { threadId: "thread-parent" } }),
      started({ runtimeMode: "approval-required", latestUserMessageAt: null }),
      started({ runtimeMode: "approval-required", projectId: "project-other" }),
    ];
    expect(lastUsedRuntimeModeInProject(project, shells as never)).toBeNull();
  });
});
