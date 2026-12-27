import { describe, expect, it, vi } from "vite-plus/test";
import * as routing from "@t3tools/client-runtime/state/new-thread-project";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { DraftEnvironmentSelection } from "../composerDraftStore";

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
    readonly projectId?: string;
    readonly environmentSelection?: DraftEnvironmentSelection;
    readonly branch?: string | null;
    readonly loadBalancedEnvironmentId?: string | null;
  } | null = null;
  let openDraftRoute: { readonly kind: "draft"; readonly draftId: string } | null = null;
  let openDraftGroup: { readonly id: string; readonly name: string } | undefined;
  let draftHasExplicitModelPick = false;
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
            ...(storedDraft?.draftId === openDraftRoute.draftId ? storedDraft : {}),
            ...(openDraftGroup ? { group: openDraftGroup } : {}),
          },
    ),
    applyStickyState: vi.fn(),
    setDraftThreadContext: vi.fn(),
    setLogicalProjectDraftThreadId: vi.fn(),
    setModelSelection: vi.fn(),
    setPrompt: vi.fn(),
  };

  return {
    projectDefaultEnvironmentIds: {} as Record<string, string>,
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
      this.projectDefaultEnvironmentIds = {};
      openDraftRoute = null;
      openDraftGroup = undefined;
      draftHasExplicitModelPick = false;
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
        providers: [],
        settings: {
          ...testState.targetSettings,
          newWorktreesStartFromOrigin: !testState.targetSettings.newWorktreesStartFromOrigin,
        },
      },
    ],
    [
      "environment-ssh",
      {
        settings: {
          ...testState.targetSettings,
          projectSettingsOverrides: {},
          providerInstances: {},
        },
        providers: [
          {
            driver: "codex",
            instanceId: "codex",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [],
          },
        ],
      },
    ],
  ]);

vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) =>
      atom === "connected-environment-ids"
        ? testState.connectedEnvironmentIds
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
vi.mock(import("@t3tools/client-runtime/state/project-grouping"), async (original) => ({
  ...(await original()),
  deriveLogicalProjectKeyFromSettings: () => "remote-project",
  getProjectOrderKey: () => "remote-project",
  selectProjectGroupingSettings: () => ({
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  }),
}));
vi.mock("../state/entities", () => {
  const project = {
    id: "project-remote",
    environmentId: "environment-ssh",
    workspaceRoot: "/remote/project",
    repositoryIdentity: { canonicalKey: "remote-project" },
    defaultThreadEnvMode: null,
    defaultModelSelection: null,
  };
  return {
    readProject: (ref: { environmentId: string; projectId: string }) =>
      readProjects().find(
        (candidate) =>
          candidate.environmentId === ref.environmentId && candidate.id === ref.projectId,
      ) ?? null,
    readProjects: () => [
      project,
      {
        ...project,
        id: "local",
        environmentId: "environment-primary",
        workspaceRoot: "/local/project",
      },
    ],
    readThreadShell: () => null,
    readThreadShells: () => [],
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
vi.mock("../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("./useSettings", () => ({
  getClientSettings: () => ({
    projectDefaultEnvironmentIds: testState.projectDefaultEnvironmentIds,
  }),
}));

import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
} from "../components/chat/preparingComposerImages";
import { readPendingWorkspaceDefault } from "../lib/draftWorkspaceDefaults";
import { openBackgroundDraft, openScopedNewThread } from "../lib/newThreadProject";
import { readProjects } from "../state/entities";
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
  it("falls back outside a machine filter only when the visible machine has no provider", async () => {
    const [remote, local] = readProjects();
    const ref = { environmentId: local!.environmentId, projectId: local!.id };
    const excluded = new Set([remote!.environmentId]);
    testState.reset(null);
    testState.projectDefaultEnvironmentIds = { other: remote!.environmentId };
    await openScopedNewThread(useNewThreadHandler(), ref, excluded);
    expect(testState.draftStore.setLogicalProjectDraftThreadId.mock.lastCall?.[1]).toEqual({
      environmentId: remote!.environmentId,
      projectId: remote!.id,
    });
    testState.projectDefaultEnvironmentIds = { "remote-project": remote!.environmentId };
    await openScopedNewThread(useNewThreadHandler(), ref, excluded);
    expect(testState.draftStore.setLogicalProjectDraftThreadId.mock.lastCall?.[1]).toEqual({
      environmentId: remote!.environmentId,
      projectId: remote!.id,
    });
    using _ready = vi.spyOn(routing, "projectHasReadyProvider").mockReturnValue(true);
    await openScopedNewThread(useNewThreadHandler(), ref, excluded);
    expect(testState.draftStore.setLogicalProjectDraftThreadId.mock.lastCall?.[1]).toEqual(ref);
  });

  it("releases a filtered draft when New thread runs again without the filter", async () => {
    using _ready = vi.spyOn(routing, "projectHasReadyProvider").mockReturnValue(true);
    const [remote, local] = readProjects();
    const ref = { environmentId: local!.environmentId, projectId: local!.id };
    testState.reset(null);
    testState.projectDefaultEnvironmentIds = { "remote-project": remote!.environmentId };
    await openScopedNewThread(useNewThreadHandler(), ref, new Set([remote!.environmentId]));
    const selection =
      testState.draftStore.setLogicalProjectDraftThreadId.mock.lastCall?.[3]?.environmentSelection;
    testState.reset({
      ...ref,
      environmentSelection: selection,
      draftId: "empty",
      threadId: "stored",
      promotedTo: null,
    });
    testState.openEmptyDraft("empty");
    testState.projectDefaultEnvironmentIds = { "remote-project": remote!.environmentId };
    await openScopedNewThread(useNewThreadHandler(), ref, new Set());
    expect(testState.draftStore.setLogicalProjectDraftThreadId.mock.lastCall?.[3]).toMatchObject({
      environmentSelection: "project-default",
    });
  });

  it("uses the destination workspace after a background send from a one-off machine", async () => {
    testState.reset(null);
    testState.projectDefaultEnvironmentIds = { "remote-project": "environment-ssh" };
    const source = readProjects()[1]!;
    await openBackgroundDraft(useNewThreadHandler(), source, {
      envMode: "worktree",
      branch: "source-only",
      startFromOrigin: true,
    });
    expect(testState.draftStore.setLogicalProjectDraftThreadId.mock.lastCall).toMatchObject([
      "remote-project",
      { environmentId: "environment-ssh", projectId: "project-remote" },
      "draft-delayed",
      {
        environmentSelection: "project-default",
        envMode: "local",
        branch: null,
        startFromOrigin: false,
      },
    ]);
  });

  it("keeps the background workspace eligible for balancing without a machine preference", async () => {
    testState.reset(null);
    const workspace = { envMode: "worktree", branch: null, startFromOrigin: true } as const;
    await openBackgroundDraft(useNewThreadHandler(), readProjects()[0]!, workspace);
    const opened = testState.draftStore.setLogicalProjectDraftThreadId.mock.lastCall?.[3];
    expect(opened).toMatchObject({ ...workspace, worktreePath: null });
    expect(opened.environmentSelection ?? "auto").toBe("auto");
  });

  it("keeps a carried branch automatic only for a project with an offline default", async () => {
    testState.reset(null);
    const [remote, local] = readProjects();
    testState.disconnect(remote!.environmentId);
    const workspace = { envMode: "local", branch: "main", startFromOrigin: false } as const;
    const open = async () => {
      await openBackgroundDraft(useNewThreadHandler(), local!, workspace);
      const written = testState.draftStore.setLogicalProjectDraftThreadId.mock.lastCall;
      expect(written?.[1]).toEqual({ environmentId: local!.environmentId, projectId: local!.id });
      expect(written?.[3]).toMatchObject(workspace);
      return written?.[3].environmentSelection;
    };
    testState.projectDefaultEnvironmentIds = { other: remote!.environmentId };
    expect(await open()).toBeUndefined();
    testState.projectDefaultEnvironmentIds = { "remote-project": remote!.environmentId };
    expect(await open()).toBe("auto");
  });

  it("pins a new draft to the ready project default", async () => {
    const ref = { environmentId: "environment-ssh", projectId: "project-remote" };
    testState.reset(null);
    testState.projectDefaultEnvironmentIds = { "remote-project": ref.environmentId };
    await useNewThreadHandler()(ref as never);
    expect(
      testState.draftStore.setLogicalProjectDraftThreadId.mock.lastCall?.[3]?.environmentSelection,
    ).toBe("project-default");
  });

  it("clears a stale machine choice when reusing an empty draft after clearing a default", async () => {
    const ref = { environmentId: "environment-ssh", projectId: "project-remote" };
    testState.reset({
      ...ref,
      draftId: "empty",
      threadId: "stored",
      promotedTo: null,
      environmentSelection: "project-default",
    });
    await useNewThreadHandler()(ref as never);
    expect(testState.draftStore.setLogicalProjectDraftThreadId.mock.lastCall?.[3]).toMatchObject({
      environmentSelection: "auto",
      loadBalancedEnvironmentId: null,
    });
  });

  it.each([null, "environment-primary"])(
    "applies a newly ready default to an open automatic draft balanced on %s",
    async (loadBalancedEnvironmentId) => {
      testState.reset({
        environmentId: "environment-primary",
        projectId: "local",
        draftId: "empty",
        threadId: "stored",
        promotedTo: null,
        environmentSelection: "auto",
        loadBalancedEnvironmentId,
        branch: "auto-filled",
      });
      testState.openEmptyDraft("empty");
      testState.projectDefaultEnvironmentIds = { "remote-project": "environment-ssh" };
      const target = { environmentId: "environment-ssh", projectId: "project-remote" };
      await useNewThreadHandler()(target as never);
      expect(testState.draftStore.setLogicalProjectDraftThreadId.mock.lastCall).toMatchObject([
        "remote-project",
        target,
        "empty",
        { environmentSelection: "project-default", loadBalancedEnvironmentId: null, branch: null },
      ]);
    },
  );

  it.each(["manual", "user-auto", "auto"] as const)(
    "preserves an open %s draft's machine and balance marker",
    async (environmentSelection) => {
      const ref = { environmentId: "environment-primary", projectId: "local" };
      testState.reset({
        ...ref,
        draftId: "empty",
        threadId: "stored",
        promotedTo: null,
        environmentSelection,
        loadBalancedEnvironmentId: environmentSelection === "manual" ? null : ref.environmentId,
      });
      testState.openEmptyDraft("empty");
      const target = { environmentId: "environment-ssh", projectId: "project-remote" };
      if (environmentSelection !== "auto")
        testState.projectDefaultEnvironmentIds = { "remote-project": target.environmentId };
      const opened = await useNewThreadHandler()(
        (environmentSelection === "auto" ? ref : target) as never,
        {
          prompt: "Keep it",
        },
      );
      expect(opened?.draftId).toBe("empty");
      expect(testState.draftStore.setPrompt).toHaveBeenCalledWith("empty", "Keep it");
      expect(testState.draftStore.setLogicalProjectDraftThreadId).not.toHaveBeenCalled();
      expect(testState.draftStore.setDraftThreadContext).not.toHaveBeenCalled();
    },
  );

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
