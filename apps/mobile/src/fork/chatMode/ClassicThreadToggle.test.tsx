import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as React from "react";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import type { ComposerDraft } from "../../state/use-composer-drafts";

const mocks = vi.hoisted(() => ({
  projects: vi.fn(),
  registry: vi.fn(),
  draft: null as unknown as ComposerDraft,
  serverConfig: null as unknown,
  selectDetail: vi.fn(),
  navigation: {
    goBack: vi.fn(),
    getState: () => ({
      routeNames: ["Home", "NewTaskProject"],
      index: 1,
      routes: [
        { key: "home", name: "Home" },
        { key: "picker", name: "NewTaskProject" },
      ],
    }),
    getParent: () => undefined,
    canGoBack: () => true,
    dispatch: vi.fn(),
    navigate: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: (props: {
    accessibilityLabel?: string;
    accessibilityState?: { checked?: boolean };
    disabled?: boolean;
    onPress?: () => void;
    testID?: string;
    children?: ReactNode;
  }) => (
    <button
      aria-checked={props.accessibilityState?.checked}
      aria-label={props.accessibilityLabel}
      data-testid={props.testID}
      disabled={props.disabled}
      onClick={props.onPress}
      type="button"
    >
      {props.children}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string) => ({ type: "PUSH", name }) },
  useFocusEffect: (effect: () => () => void) => React.useEffect(effect, [effect]),
  useIsFocused: () => true,
  useNavigation: () => mocks.navigation,
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: (props: { name: string }) => <span data-symbol={props.name} />,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { testID?: string; children?: ReactNode }) => (
    <span data-testid={props.testID}>{props.children}</span>
  ),
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/NavigationRow", () => ({
  NavigationRow: (props: { title: string; disabled?: boolean; onPress?: () => void }) => (
    <button
      aria-label={props.title}
      disabled={props.disabled === true}
      onClick={props.onPress}
      type="button"
    >
      {props.title}
    </button>
  ),
}));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../../components/ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../../features/connection/environmentStatusText", () => ({
  runtimeConnectionErrorText: () => null,
}));
vi.mock("../../features/sharing/IncomingShareProvider", () => ({
  useIncomingShare: () => ({ getShare: () => null, releaseShareReservation: vi.fn() }),
}));
vi.mock("../../features/layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => mocks.selectDetail,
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
  useEnvironmentServerConfig: () => mocks.serverConfig,
  useServerConfigs: () => new Map([[EnvironmentId.make("env-1"), mocks.serverConfig]]),
}));
vi.mock("../../state/vcs", () => ({
  vcsEnvironment: { status: () => null, listRefs: () => null },
}));
vi.mock("../../state/filesystem", () => ({ filesystemEnvironment: {} }));
vi.mock("../../state/projects", () => ({
  projectEnvironment: { readFile: () => null, openScratch: {} },
}));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: () => Atom.make(null) },
}));
vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: () => ({ presentation: null }),
}));
vi.mock("../../state/orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("../../state/threads", () => ({ olderSettledThreads: {}, threadFamilies: {} }));
vi.mock("../../state/pull-requests", () => ({ composerPullRequests: {} }));
vi.mock("../../state/olderSettledShelf", () => ({ useOlderSettledCount: () => 0 }));
vi.mock("../../state/project-grouping", () => ({
  useMobileProjectGroupingSettings: () => ({ sidebarProjectGroupingMode: "none" }),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../features/triage/usePrepareTriage", () => ({ usePrepareTriage: () => vi.fn() }));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnections: () => ({ savedConnectionsById: {} }),
  useRemoteConnectionStatus: () => ({ connectedEnvironments: [] }),
  setPendingConnectionError: vi.fn(),
}));
vi.mock("../../state/use-model-option-memory", () => ({
  rememberModelOptions: vi.fn(),
  withRememberedModelOptions: (value: unknown) => value,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  composerDraftsLoadedAtom: Atom.make(true),
  useComposerDraft: () => mocks.draft,
  getComposerDraftSnapshot: () => mocks.draft,
  createNewTaskDraft: () => "new-task:draft-1",
  retargetNewTaskDraft: vi.fn(),
  retargetSavedNewTaskDraft: vi.fn(),
  updateComposerDraftSettings: vi.fn(),
  setComposerDraftText: vi.fn(),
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
vi.mock("../../state/peerLinks", () => ({ useLinkedEnvironments: () => new Map() }));
vi.mock("../../state/project-has-threads", () => ({ useProjectHasThreads: () => false }));
vi.mock("../../state/workspace", () => ({
  useConnectionsReady: () => true,
  useWorkspaceEnvironments: () => [],
  useWorkspaceState: () => ({
    state: {
      isLoadingConnections: false,
      hasConnections: true,
      hasReadyEnvironment: true,
      hasConnectingEnvironment: false,
      hasLoadedShellSnapshot: true,
      connectionState: "connected",
      connectionError: null,
    },
  }),
}));
vi.mock("../../state/shell", () => ({
  useEnvironmentShellReadiness: () => ({
    cacheRead: true,
    status: "ready",
    hasError: false,
  }),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: null, isPending: false }),
}));
vi.mock("../../state/queries", () => ({
  useBranches: () => ({ data: null, isPending: false }),
  usePaginatedBranches: () => ({ data: null, refs: [], isPending: false, refresh: vi.fn() }),
  useWorktreeRepositoryChoices: () => ({
    choices: undefined,
    tracksGitRepositories: false,
    refresh: vi.fn(),
  }),
}));
vi.mock("../../features/threads/use-new-task-project-defaults", () => ({
  useNewTaskProjectDefaults: () => ({
    isScratch: false,
    projectSettings: {
      settings: {
        newWorktreeStartFromOrigin: false,
        defaultRuntimeMode: "full-access",
      },
    },
    defaultWorkspaceMode: "local",
  }),
}));
vi.mock("../../lib/clock", () => ({ useNowMinuteMs: () => 0 }));
vi.mock("../../lib/appState", () => ({
  subscribeAppActive: () => () => undefined,
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: Atom.make(AsyncResult.initial()),
}));

import { NewTaskFlowProvider, useNewTaskFlow } from "../../features/threads/new-task-flow-provider";
import { newTaskFlowKey, pruneNewTaskFlowStates } from "../../features/threads/new-task-flow-state";
import { NewTaskRouteScreen } from "../../features/threads/NewTaskRouteScreen";
import { submittedThreadParams } from "../../features/threads/thread-route-state";
import { ChatEditedMark } from "./ChatEditedMark";
import { ClassicThreadHint, ClassicThreadToggle } from "./ClassicThreadToggle";

const envId = EnvironmentId.make("env-1");
const testProject: EnvironmentProject = {
  environmentId: envId,
  id: ProjectId.make("project-1"),
  title: "App",
  workspaceRoot: "/workspace/app",
  repositoryIdentity: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: "local",
  scripts: [],
  createdAt: "2026-11-21T00:00:00.000Z",
  updatedAt: "2026-11-21T00:00:00.000Z",
};
const secondProject: EnvironmentProject = {
  ...testProject,
  id: ProjectId.make("project-2"),
  title: "Server",
  workspaceRoot: "/workspace/server",
};

const metadata = {
  threadId: "thread-new-1",
  commandId: "cmd-new-1",
  messageId: "msg-new-1",
  createdAt: "2026-11-21T00:00:00.000Z",
};

function setupEnvironment(projects: ReadonlyArray<EnvironmentProject> = [testProject]) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  mocks.registry.mockReturnValue(registry);
  mocks.projects.mockReturnValue(projects);
  mocks.selectDetail.mockReset();
  mocks.draft = {
    text: "Ship mobile fix",
    attachments: [],
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  } as ComposerDraft;
  mocks.serverConfig = {
    environment: { environmentId: "env-1", label: "Mac", platform: "darwin" },
    providers: [
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        label: "Codex",
        status: "ready",
        models: [{ slug: "gpt-5.4", name: "GPT-5.4", capabilities: {} }],
      },
    ],
    settings: DEFAULT_SERVER_SETTINGS,
  };
  return registry;
}

describe("ClassicThreadToggle and ChatEditedMark (#511, #514)", () => {
  it("toggles classicThread in NewTaskFlowProvider and stamps Chat vs Classic launch mode (#511)", async () => {
    const registry = setupEnvironment();

    let latestFlow: ReturnType<typeof useNewTaskFlow> | null = null;
    function Harness() {
      latestFlow = useNewTaskFlow();
      return (
        <>
          <ClassicThreadToggle />
          <ClassicThreadHint />
        </>
      );
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    using _cleanup = { [Symbol.dispose]: () => act(() => root.unmount()) };

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <NewTaskFlowProvider active flowKey="classic-toggle-test">
            <Harness />
          </NewTaskFlowProvider>
        </RegistryContext.Provider>,
      );
    });
    await act(async () => {
      latestFlow!.setProject(testProject);
    });

    const toggle = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="classic-thread-toggle"]')!;
    const hint = () => container.querySelector('[data-testid="classic-thread-hint"]');
    const checkmark = () => container.querySelector('[data-symbol="checkmark"]');

    // Default: Chat mode, zero hint chrome on draft canvas.
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(checkmark()).toBeNull();
    expect(hint()).toBeNull();
    expect(latestFlow!.buildPendingTaskMessage(metadata)?.creation?.chat).toBe(true);

    // Flip toggle on -> Classic thread.
    await act(async () => {
      toggle().click();
    });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(checkmark()).not.toBeNull();
    expect(hint()?.textContent).toBe("Classic");
    expect(latestFlow!.buildPendingTaskMessage(metadata)?.creation?.chat).toBe(false);

    // Flip toggle back off -> Chat thread.
    await act(async () => {
      toggle().click();
    });
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(checkmark()).toBeNull();
    expect(hint()).toBeNull();
    expect(latestFlow!.buildPendingTaskMessage(metadata)?.creation?.chat).toBe(true);
  });

  it("resets classicThread when a draft flow is cancelled, switched, or promoted (#511)", async () => {
    const registry = setupEnvironment();
    const routeA = { key: "thread-a", name: "Thread", params: { draft: { requestId: "req-a" } } };
    const routeB = { key: "thread-b", name: "Thread", params: { draft: { requestId: "req-b" } } };
    const flowA = newTaskFlowKey(routeA)!;
    const flowB = newTaskFlowKey(routeB)!;

    let latestFlow: ReturnType<typeof useNewTaskFlow> | null = null;
    function Harness() {
      latestFlow = useNewTaskFlow();
      return (
        <>
          <ClassicThreadToggle />
          <ClassicThreadHint />
        </>
      );
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    using _cleanup = { [Symbol.dispose]: () => act(() => root.unmount()) };

    const renderFlow = async (flowKey: string | undefined) => {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewTaskFlowProvider active={flowKey !== undefined} flowKey={flowKey}>
              <Harness />
            </NewTaskFlowProvider>
          </RegistryContext.Provider>,
        );
      });
    };

    const toggle = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="classic-thread-toggle"]')!;
    const hint = () => container.querySelector('[data-testid="classic-thread-hint"]');

    // Enable Classic mode on draft A.
    await renderFlow(flowA);
    await act(async () => {
      latestFlow!.setProject(testProject);
      toggle().click();
    });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(hint()?.textContent).toBe("Classic");

    // Cancel draft A (route popped back to Home) -> provider stays mounted at app root.
    await act(async () => {
      pruneNewTaskFlowStates({ routes: [{ key: "home", name: "Home" }] });
    });
    await renderFlow(undefined);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(hint()).toBeNull();

    // Open a new draft B -> starts fresh in Chat mode (classicThread: false).
    await renderFlow(flowB);
    await act(async () => {
      latestFlow!.setProject(testProject);
    });
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(hint()).toBeNull();
    expect(latestFlow!.buildPendingTaskMessage(metadata)?.creation?.chat).toBe(true);

    // Enable Classic mode on draft B, then promote it to a live thread -> state is pruned.
    await act(async () => {
      toggle().click();
    });
    expect(latestFlow!.buildPendingTaskMessage(metadata)?.creation?.chat).toBe(false);
    await act(async () => {
      pruneNewTaskFlowStates({
        routes: [
          { key: "home", name: "Home" },
          {
            key: routeB.key,
            name: "Thread",
            params: submittedThreadParams(String(envId), metadata.threadId),
          },
        ],
      });
    });
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(hint()).toBeNull();
  });

  it("preserves classicThread when switching projects within the same active draft (#511)", async () => {
    const registry = setupEnvironment([testProject, secondProject]);
    const draftRoute = {
      key: "thread-switch",
      name: "Thread",
      params: { draft: { requestId: "req-switch" } },
    };
    const flowKey = newTaskFlowKey(draftRoute)!;

    let latestFlow: ReturnType<typeof useNewTaskFlow> | null = null;
    function Harness() {
      latestFlow = useNewTaskFlow();
      return (
        <>
          <ClassicThreadToggle />
          <ClassicThreadHint />
        </>
      );
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    using _cleanup = { [Symbol.dispose]: () => act(() => root.unmount()) };

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <NewTaskFlowProvider active flowKey={flowKey}>
            <Harness />
          </NewTaskFlowProvider>
        </RegistryContext.Provider>,
      );
    });
    await act(async () => {
      latestFlow!.setProject(testProject);
    });

    const toggle = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="classic-thread-toggle"]')!;
    const hint = () => container.querySelector('[data-testid="classic-thread-hint"]');

    await act(async () => {
      toggle().click();
    });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(hint()?.textContent).toBe("Classic");

    // Pick another project inside the same active draft flow.
    await act(async () => {
      latestFlow!.setProject(secondProject);
    });
    expect(latestFlow!.selectedProject?.id).toBe(secondProject.id);
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(hint()?.textContent).toBe("Classic");
    expect(latestFlow!.buildPendingTaskMessage(metadata)?.creation).toMatchObject({
      projectId: secondProject.id,
      chat: false,
    });
  });

  it("hides ClassicThreadToggle when listScopes is empty and hands off Classic from standalone picker (#511)", async () => {
    const registry = setupEnvironment([]);

    const container = document.createElement("div");
    const root = createRoot(container);
    using _cleanup = { [Symbol.dispose]: () => act(() => root.unmount()) };

    const renderPicker = async (flowKey: string | undefined = undefined) => {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewTaskFlowProvider active={flowKey !== undefined} flowKey={flowKey}>
              <NewTaskRouteScreen route={{ params: undefined } as never} />
            </NewTaskFlowProvider>
          </RegistryContext.Provider>,
        );
      });
    };

    const toggle = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="classic-thread-toggle"]');

    // Empty project list -> toggle is hidden under empty/loading states.
    await renderPicker();
    expect(toggle()).toBeNull();

    // Non-empty project list -> toggle renders; toggling ON + picking a project hands off to the new draft flow.
    mocks.projects.mockReturnValue([testProject]);
    await renderPicker();
    expect(toggle()).not.toBeNull();

    // Toggle ON in standalone picker then back out to Home -> resets to false (no leak).
    await act(async () => {
      toggle()!.click();
    });
    expect(toggle()!.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      pruneNewTaskFlowStates({ routes: [{ key: "home", name: "Home" }] });
    });
    await renderPicker();
    expect(toggle()!.getAttribute("aria-checked")).toBe("false");

    // Toggle ON again + pick a project -> hands off to the new draft flow.
    await act(async () => {
      toggle()!.click();
    });
    expect(toggle()!.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="App"]')!.click();
    });
    expect(mocks.selectDetail).toHaveBeenCalledTimes(1);
    const openedDetail = mocks.selectDetail.mock.calls[0]![0] as {
      name: string;
      params: { draft: Record<string, unknown> };
    };
    const openedRoute = { key: "thread-from-picker", name: "Thread", params: openedDetail.params };
    const openedFlowKey = newTaskFlowKey(openedRoute)!;

    await act(async () => {
      pruneNewTaskFlowStates({ routes: [{ key: "home", name: "Home" }, openedRoute] });
    });

    let openedFlow: ReturnType<typeof useNewTaskFlow> | null = null;
    function DraftProbe() {
      openedFlow = useNewTaskFlow();
      return <ClassicThreadHint />;
    }
    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <NewTaskFlowProvider active flowKey={openedFlowKey}>
            <DraftProbe />
          </NewTaskFlowProvider>
        </RegistryContext.Provider>,
      );
    });
    expect(openedFlow!.classicThread).toBe(true);
    expect(container.querySelector('[data-testid="classic-thread-hint"]')?.textContent).toBe(
      "Classic",
    );

    // Cancelling that newly opened draft clears its Classic state completely.
    await act(async () => {
      pruneNewTaskFlowStates({ routes: [{ key: "home", name: "Home" }] });
    });
    expect(openedFlow!.classicThread).toBe(false);
    expect(container.querySelector('[data-testid="classic-thread-hint"]')).toBeNull();
  });

  it("renders ChatEditedMark only when editedAt is defined (#514)", () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    const root = createRoot(container);
    using _cleanup = { [Symbol.dispose]: () => act(() => root.unmount()) };

    act(() => root.render(<ChatEditedMark editedAt={undefined} />));
    expect(container.textContent).toBe("");

    act(() => root.render(<ChatEditedMark editedAt="2026-11-21T00:05:00.000Z" />));
    expect(container.textContent).toBe("Edited");
  });
});
