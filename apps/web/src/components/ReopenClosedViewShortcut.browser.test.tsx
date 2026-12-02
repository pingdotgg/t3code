import { EnvironmentId } from "@t3tools/contracts";
import type { ResolvedKeybindingsConfig, ScopedThreadRef } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import { AsyncResult, type Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";

const state = vi.hoisted(() => ({
  keybindings: [] as ResolvedKeybindingsConfig,
  params: {} as Record<string, string>,
  workspaceAvailable: true,
  deletedThreadIds: [] as ReadonlyArray<string>,
  upstreamSideChatIds: [] as ReadonlyArray<string>,
  navigate: vi.fn(),
  openPreview: vi.fn(),
  setShortcuts: vi.fn(async () => undefined),
  toast: vi.fn(),
  workflowIds: ["remote"],
  shellLive: true,
}));

vi.mock(import("./workflows/useWorkflowEnvironmentIds"), () => ({
  readWorkflowEnvironmentIds: () => state.workflowIds.map((id) => EnvironmentId.make(id)),
}));
vi.mock(import("./preview/openPreviewSession"), async (original) => ({
  ...(await original()),
  openPreviewSession: state.openPreview,
}));
vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => state.keybindings) as never,
}));
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useParams: (() => state.params) as never,
}));
vi.mock(import("../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("../state/preview"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    previewEnvironment: { ...actual.previewEnvironment, open: state.openPreview as never },
  };
});
vi.mock(import("../connection/catalog"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: Atom.make({
        isReady: true,
        entries: new Map([["remote", { target: { _tag: "DirectConnectionTarget" } }]]),
      }) as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const live = Atom.make({ status: "live" });
  const connecting = Atom.make({ status: "connecting" });
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: (() => (state.shellLive ? live : connecting)) as never,
    },
  };
});
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const workflows = Atom.keepAlive(Atom.make<unknown>(null));
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: (() => workflows) as never,
    },
  };
});
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  readThreadShell: ((threadRef: ScopedThreadRef) =>
    state.deletedThreadIds.includes(threadRef.threadId)
      ? null
      : {
          projectId: "project-1",
          worktreePath: null,
          lineage: { sideChat: state.upstreamSideChatIds.includes(threadRef.threadId) },
        }) as never,
  readProject: (() =>
    state.workspaceAvailable ? { workspaceRoot: "/work/project" } : null) as never,
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } };
});

import { useClosedViewStore } from "../closedViewStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { observeNavigationBlockers } from "../lib/navigationBlockers";
import {
  ISSUES_PANEL_REF,
  PULL_REQUESTS_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
  WORKFLOWS_PANEL_REF,
} from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { writePullRequestListPreferences } from "./pullRequest/pullRequestListPreferences";
import { ReopenClosedViewShortcut } from "./ReopenClosedViewShortcut";

const ref = { environmentId: "remote", threadId: "thread-1" } as ScopedThreadRef;
const workflowTab = {
  kind: "panel-tab",
  threadRef: WORKFLOWS_PANEL_REF,
  surface: {
    kind: "workflow-run",
    id: "workflow-run:remote:run-1",
    environmentId: "remote",
    runId: "run-1",
    title: "Quarterly report",
  },
} as const;
const snapshot = {
  threadId: ref.threadId,
  tabId: "closed-tab",
  navStatus: { _tag: "Success", url: "https://example.com", title: "Example" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-09-22T12:00:00.000Z",
} as const;
/** Sets what every environment's workflow run list currently reports. */
function setWorkflowRuns(result: readonly string[] | "pending" | "failed") {
  appAtomRegistry.set(
    // The mock serves one writable atom for every environment.
    serverEnvironment.workflowsLive({
      environmentId: EnvironmentId.make("remote"),
      input: {},
    }) as unknown as Atom.Writable<unknown>,
    result === "pending"
      ? AsyncResult.initial(true)
      : result === "failed"
        ? AsyncResult.failure(Cause.fail(new Error("offline")))
        : AsyncResult.success({
            runs: result.map((runId) => ({ runId })),
            workflows: [],
            questions: [],
          }),
  );
}
let menuAction: ((action: string) => void) | undefined;

function setup() {
  vi.clearAllMocks();
  Object.assign(state, {
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    params: {},
    workspaceAvailable: true,
    deletedThreadIds: [],
    upstreamSideChatIds: [],
    workflowIds: ["remote"],
    shellLive: true,
  });
  setWorkflowRuns(["run-1"]);
  state.navigate.mockResolvedValue(undefined);
  state.openPreview.mockReset();
  useClosedViewStore.setState({ entries: [] });
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
  });
}

async function renderShortcut() {
  await using stack = new AsyncDisposableStack();
  stack.use(vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64"));
  window.desktopBridge = {
    preview: { setForwardedShortcuts: state.setShortcuts },
    onMenuAction: (listener: (action: string) => void) => {
      menuAction = listener;
      return () => {
        menuAction = undefined;
      };
    },
  } as unknown as NonNullable<typeof window.desktopBridge>;
  stack.defer(() => {
    delete window.desktopBridge;
  });
  const screen = stack.use(await render(<ReopenClosedViewShortcut />));
  const environment = stack.move();
  return {
    router: screen.router!,
    /** Attaches an element to the document until the test ends. */
    append(element: HTMLElement) {
      document.body.append(element);
      environment.defer(() => element.remove());
      return element;
    },
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  };
}

function press(target: Element = document.body) {
  const event = new KeyboardEvent("keydown", {
    key: "T",
    ctrlKey: true,
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

describe("root reopen shortcut", () => {
  it.each([
    { action: "switch routes", goBack: false, expectedPath: "/newer", second: "diff" },
    { action: "leave and return", goBack: true, expectedPath: "/", second: "diff" },
    { action: "switch routes", goBack: false, expectedPath: "/newer", second: "workflow" },
  ])(
    "keeps your destination when you $action during a queued $second reopen",
    async ({ goBack, expectedPath, second }) => {
      setup();
      const store = useClosedViewStore.getState();
      const id = store.remember(
        second === "workflow"
          ? workflowTab
          : { kind: "panel-tab", threadRef: ref, surface: { kind: "diff", id: "diff" } },
      );
      store.remember({ kind: "browser", threadRef: ref, snapshot });
      const result = Promise.withResolvers<ReturnType<typeof AsyncResult.success>>();
      state.openPreview.mockReturnValue(result.promise);
      await using view = await renderShortcut();
      const { history } = view.router;
      state.navigate.mockImplementation(async () => {
        history.push("/restored-owner");
      });

      await act(() => {
        press();
        menuAction?.("view.reopenClosed");
      });
      await act(() => {
        history.push("/newer");
        if (goBack) history.back();
      });
      await act(() => result.resolve(AsyncResult.success({ tabId: "new-tab" })));

      expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual(
        second === "workflow" ? [id] : [],
      );
      const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
      expect(panel.surfaces.map((surface) => surface.id)).toEqual(
        expect.arrayContaining(
          second === "workflow" ? ["browser:new-tab"] : ["browser:new-tab", "diff"],
        ),
      );
      expect(history.location.pathname).toBe(expectedPath);
    },
  );

  it("serializes deliberate presses while a browser restore waits for RPC", async () => {
    setup();
    useClosedViewStore
      .getState()
      .remember({ kind: "panel-tab", threadRef: ref, surface: { kind: "files", id: "files" } });
    useClosedViewStore.getState().remember({ kind: "browser", threadRef: ref, snapshot });
    let finish!: (value: ReturnType<typeof AsyncResult.success>) => void;
    state.openPreview.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await using _view = await renderShortcut();
    await act(() => {
      press();
      press();
    });
    expect(state.openPreview).toHaveBeenCalledTimes(1);
    expect(state.navigate).not.toHaveBeenCalled();
    await act(() => {
      finish(AsyncResult.success({ tabId: "new-tab" }));
    });
    expect(state.navigate).toHaveBeenCalledTimes(2);
    expect(useClosedViewStore.getState().entries).toEqual([]);
  });

  it("follows both queued restores from a page with an allowing navigation blocker", async () => {
    setup();
    const olderRef = { ...ref, threadId: "thread-2" } as ScopedThreadRef;
    const store = useClosedViewStore.getState();
    store.remember({
      kind: "panel-tab",
      threadRef: olderRef,
      surface: { kind: "diff", id: "diff" },
    });
    store.remember({ kind: "browser", threadRef: ref, snapshot });
    const opened = Promise.withResolvers<ReturnType<typeof AsyncResult.success>>();
    state.openPreview.mockReturnValue(opened.promise);

    const history = createMemoryHistory({ initialEntries: ["/welcome"] });
    const root = createRootRoute({
      component: () => (
        <>
          <ReopenClosedViewShortcut />
          <Outlet />
        </>
      ),
    });
    const router = createRouter({
      history,
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "welcome" }),
        createRoute({ getParentRoute: () => root, path: "$environmentId/$threadId" }),
      ]),
    });
    state.navigate.mockImplementation(router.navigate);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    // The test supplies its own routes and history.
    await using _view = await render(<RouterProvider router={router} />, { router: false });
    using _blocker = {
      [Symbol.dispose]: history.block({ blockerFn: () => false, enableBeforeUnload: false }),
    };

    await act(() => {
      press();
      press();
    });
    await act(() => opened.resolve(AsyncResult.success({ tabId: "new-tab" })));

    expect(useClosedViewStore.getState().entries).toEqual([]);
    expect(history.location.pathname).toBe("/remote/thread-2");
  });

  it("does not create a second browser when navigation fails after restoring it", async () => {
    setup();
    const store = useClosedViewStore.getState();
    const older = store.remember({
      kind: "panel-tab",
      threadRef: ref,
      surface: { kind: "diff", id: "diff" },
    });
    store.remember({ kind: "browser", threadRef: ref, snapshot });
    state.openPreview.mockResolvedValue(AsyncResult.success({ tabId: "new-tab" }));
    state.navigate.mockRejectedValueOnce(new Error("navigation failed"));
    await using _view = await renderShortcut();
    await act(() => {
      press();
    });
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).activeSurfaceId,
    ).toBe("browser:new-tab");
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Could not reopen view" }),
    );
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([older]);
    await act(() => {
      menuAction?.("view.reopenClosed");
    });
    expect(state.openPreview).toHaveBeenCalledOnce();
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).activeSurfaceId,
    ).toBe("diff");
    expect(useClosedViewStore.getState().entries).toEqual([]);
  });

  it.each(["files", "file", "browser"] as const)(
    "keeps a failed %s restore retryable without blocking older history",
    async (kind) => {
      setup();
      const store = useClosedViewStore.getState();
      const older = store.remember({
        kind: "panel-tab",
        threadRef: ref,
        surface: { kind: "diff", id: "diff" },
      });
      const failed = store.remember(
        kind === "browser"
          ? { kind: "browser", threadRef: ref, snapshot }
          : {
              kind: "panel-tab",
              threadRef: ref,
              surface:
                kind === "files"
                  ? { kind: "files", id: "files" }
                  : {
                      kind: "file",
                      id: "file:src/app.ts",
                      relativePath: "src/app.ts",
                      revealLine: null,
                      revealRequestId: 0,
                    },
            },
      );
      state.workspaceAvailable = false;
      state.openPreview.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("offline"))));
      await using _view = await renderShortcut();
      await act(() => {
        press();
      });
      expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([
        older,
        failed,
      ]);
      expect(state.navigate).not.toHaveBeenCalled();
      await act(() => {
        menuAction?.("view.reopenClosed");
      });
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).activeSurfaceId,
      ).toBe("diff");
      expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([failed]);
      state.workspaceAvailable = true;
      state.openPreview.mockResolvedValue(AsyncResult.success({ ...snapshot, tabId: "new-tab" }));
      await act(() => {
        press();
      });
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).activeSurfaceId,
      ).toBe(
        kind === "browser" ? "browser:new-tab" : kind === "file" ? "file:src/app.ts" : "files",
      );
      expect(useClosedViewStore.getState().entries).toEqual([]);
    },
  );

  it("skips a closed side chat that has since been deleted", async () => {
    setup();
    const store = useClosedViewStore.getState();
    store.remember({ kind: "panel-tab", threadRef: ref, surface: { kind: "diff", id: "diff" } });
    const discarded = store.remember({
      kind: "panel-tab",
      threadRef: ref,
      surface: { id: "side-chat:side-1", kind: "lesson-side-chat", threadId: "side-1" },
    });
    state.deletedThreadIds = ["side-1"];
    await using _view = await renderShortcut();

    await act(() => {
      press();
    });

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).surfaces,
    ).toEqual([{ kind: "diff", id: "diff" }]);
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([discarded]);
  });

  it("reopens an official build's side chat that an older closed view saved as T3 Learn's", async () => {
    setup();
    useClosedViewStore.getState().remember({
      kind: "panel-tab",
      threadRef: ref,
      surface: { id: "side-chat:side-1", kind: "lesson-side-chat", threadId: "side-1" },
    });
    state.upstreamSideChatIds = ["side-1"];
    await using _view = await renderShortcut();

    await act(() => {
      press();
    });

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).surfaces,
    ).toEqual([{ id: "thread:side-1", kind: "thread", threadId: "side-1" }]);
  });

  it("includes the reopened issue selection in the /issues URL", async () => {
    setup();
    const issueSurface = {
      id: "issue:remote:project-1:github:github.com:pingdotgg/t3code:42" as const,
      kind: "issue" as const,
      environmentId: "remote",
      projectId: "project-1",
      tracker: "github",
      host: "github.com",
      scope: "pingdotgg/t3code",
      key: "42",
    };
    useClosedViewStore.getState().remember({
      kind: "panel-tab",
      threadRef: ISSUES_PANEL_REF,
      surface: issueSurface,
    });
    await using _view = await renderShortcut();

    await act(() => {
      press();
    });

    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/issues",
        search: expect.objectContaining({
          selectedEnvironmentId: "remote",
          selectedProjectId: "project-1",
          selectedHost: "github.com",
          tracker: "github",
          scope: "pingdotgg/t3code",
          key: "42",
        }),
      }),
    );
  });

  it("reopens a closed pull request tab from another route with saved list preferences and no foreign search params", async () => {
    setup();
    window.localStorage.removeItem("t3.pullRequests.preferences");
    using _cleanup = {
      [Symbol.dispose]: () => window.localStorage.removeItem("t3.pullRequests.preferences"),
    };
    writePullRequestListPreferences({ involvement: "reviewing", state: "merged" });
    useClosedViewStore.getState().remember({
      kind: "panel-tab",
      threadRef: PULL_REQUESTS_PANEL_REF,
      surface: {
        id: "pull-request:remote:project-1:github.com:pingdotgg/t3code#42",
        kind: "pull-request",
        environmentId: "remote",
        projectId: "project-1",
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 42,
      },
    });

    const history = createMemoryHistory({
      initialEntries: [
        "/issues?who=assigned&status=closed&q=login&host=linear.app&tracker=linear&scope=ENG&key=ENG-12",
      ],
    });
    const root = createRootRoute({
      component: () => (
        <>
          <ReopenClosedViewShortcut />
          <Outlet />
        </>
      ),
    });
    const router = createRouter({
      history,
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "issues" }),
        createRoute({ getParentRoute: () => root, path: "pull-requests" }),
      ]),
    });
    state.navigate.mockImplementation(router.navigate);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using _view = await render(<RouterProvider router={router} />, { router: false });

    await act(() => {
      press();
    });

    expect(router.state.location.pathname).toBe("/pull-requests");
    expect(router.state.location.search).toEqual({
      involvement: "reviewing",
      state: "merged",
      repository: "pingdotgg/t3code",
      number: 42,
      selectedProjectId: "project-1",
      selectedHost: "github.com",
      selectedEnvironmentId: "remote",
    });
  });

  it("keeps a closed run when an unsaved draft blocks the reopen, then reopens it", async () => {
    setup();
    useClosedViewStore.getState().remember(workflowTab);

    const history = observeNavigationBlockers(
      createMemoryHistory({
        initialEntries: ["/workflows?env=local&definitions=true&file=draft.ts"],
      }),
    );
    const root = createRootRoute({
      component: () => (
        <>
          <ReopenClosedViewShortcut />
          <Outlet />
        </>
      ),
    });
    const router = createRouter({
      history,
      routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: "workflows" })]),
    });
    state.navigate.mockImplementation(router.navigate);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using _view = await render(<RouterProvider router={router} />, { router: false });
    let block = true;
    using _blocker = {
      [Symbol.dispose]: history.block({
        blockerFn: async () => block,
        enableBeforeUnload: false,
      }),
    };

    await act(() => {
      press();
    });
    expect(router.state.location.search).toMatchObject({ file: "draft.ts" });
    expect(useClosedViewStore.getState().entries).toHaveLength(1);

    block = false;
    await act(() => {
      press();
    });
    expect(router.state.location.search).toEqual({ env: "remote", run: "run-1" });
    expect(useClosedViewStore.getState().entries).toEqual([]);
  });

  it("skips a closed run the environment no longer has for an older closed run", async () => {
    setup();
    const store = useClosedViewStore.getState();
    store.remember(workflowTab);
    const pruned = store.remember({
      ...workflowTab,
      surface: {
        ...workflowTab.surface,
        id: "workflow-run:remote:pruned-run",
        runId: "pruned-run",
        title: "Skipped report",
      },
    });
    await using _view = await renderShortcut();

    await act(() => {
      press();
    });

    expect(state.navigate).toHaveBeenCalledOnce();
    expect(state.navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ to: "/workflows", search: { env: "remote", run: "run-1" } }),
    );
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toContain(pruned);
  });

  it("keeps closed runs it could not check and restores an older tab instead", async () => {
    setup();
    setWorkflowRuns("failed");
    const store = useClosedViewStore.getState();
    store.remember({ kind: "panel-tab", threadRef: ref, surface: { kind: "diff", id: "diff" } });
    const run = store.remember(workflowTab);
    await using _view = await renderShortcut();

    await act(() => {
      press();
    });
    expect(state.navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ to: "/$environmentId/$threadId" }),
    );
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([run]);
    expect(state.toast).not.toHaveBeenCalled();

    state.navigate.mockClear();
    await act(() => {
      press();
    });
    expect(state.navigate).not.toHaveBeenCalled();
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([run]);
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", title: "Could not reopen view" }),
    );
  });

  it("restores a newer tab without waiting for an older closed run's list", async () => {
    setup();
    setWorkflowRuns("pending");
    const store = useClosedViewStore.getState();
    const run = store.remember(workflowTab);
    store.remember({ kind: "panel-tab", threadRef: ref, surface: { kind: "diff", id: "diff" } });
    await using _view = await renderShortcut();

    await act(() => {
      press();
    });
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).activeSurfaceId,
    ).toBe("diff");
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([run]);
  });

  it("keeps a tab closed while a closed run's list loads", async () => {
    setup();
    setWorkflowRuns("pending");
    useRightPanelStore.getState().open(ref, "files");
    useClosedViewStore.getState().remember({
      ...workflowTab,
      surface: {
        ...workflowTab.surface,
        id: "workflow-run:remote:pruned-run",
        runId: "pruned-run",
      },
    });
    await using _view = await renderShortcut();

    await act(() => {
      press();
    });
    const files = await act(() => {
      useRightPanelStore.setState({ byThreadKey: {} });
      return useClosedViewStore.getState().remember({
        kind: "panel-tab",
        threadRef: ref,
        surface: { kind: "files", id: "files" },
      });
    });
    await act(() => setWorkflowRuns(["run-1"]));

    expect(state.navigate).not.toHaveBeenCalled();
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toContain(files);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).isOpen).toBe(
      false,
    );
  });

  it.each([
    { environmentId: "remote", status: "disabled" },
    { environmentId: "remote", status: "connecting" },
    { environmentId: "removed", status: "removed" },
  ])(
    "handles unavailable workflow history for a $status environment",
    async ({ environmentId, status }) => {
      setup();
      state.workflowIds = [];
      state.shellLive = status !== "connecting";
      const store = useClosedViewStore.getState();
      const older = store.remember({
        kind: "panel-tab",
        threadRef: ref,
        surface: { kind: "diff", id: "diff" },
      });
      const id = store.remember({
        ...workflowTab,
        surface: { ...workflowTab.surface, environmentId },
      });
      await using _view = await renderShortcut();

      await act(() => menuAction?.("view.reopenClosed"));
      if (status === "connecting") {
        expect(state.navigate).not.toHaveBeenCalled();
      } else {
        expect(state.navigate).toHaveBeenLastCalledWith(
          expect.objectContaining({ to: "/$environmentId/$threadId" }),
        );
      }
      expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual(
        status === "connecting" ? [id, older] : status === "disabled" ? [id] : [],
      );
      if (status !== "removed") {
        state.workflowIds = ["remote"];
        state.shellLive = true;
        await act(() => menuAction?.("view.reopenClosed"));
        expect(state.navigate).toHaveBeenLastCalledWith(
          expect.objectContaining({ to: "/workflows", search: { env: "remote", run: "run-1" } }),
        );
      }
    },
  );

  it("forwards address-bar focus, zoom, and panel new and close from a focused desktop page", async () => {
    setup();
    await using _shortcut = await renderShortcut();
    expect(state.setShortcuts).toHaveBeenLastCalledWith(
      expect.arrayContaining(
        [
          "preview.focusUrl",
          "preview.zoomIn",
          "preview.zoomOut",
          "preview.resetZoom",
          "rightPanel.new",
          "rightPanel.close",
        ].map((command) => expect.objectContaining({ command })),
      ),
    );
  });
});
