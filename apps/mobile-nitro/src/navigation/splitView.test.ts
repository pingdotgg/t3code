import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "@effect/vitest";

import {
  autoRevealInspectorVisibility,
  clearTabSplitLayout,
  closeInspectorVisibility,
  EMPTY_INSPECTOR_VISIBILITY_STATE,
  EMPTY_MOUNTED_INSPECTOR_STATE,
  FILE_INSPECTOR_MIN_VIEWPORT_WIDTH,
  filterDelegatedNavigationShells,
  getTabSplitController,
  getTabSplitLayout,
  openInspectorVisibility,
  reconcileInspectorVisibility,
  reconcileMountedInspectorPanes,
  registerTabSplitController,
  reportTabSplitLayout,
  resolveSidebarRowThreadKey,
  selectSplitDetail,
  shouldAutoRevealInspector,
  shouldHideComposeTabBar,
  subscribeTabSplitLayout,
  supportsInspectorColumn,
  type TabSplitController,
  unregisterTabSplitController,
} from "./splitView.logic.ts";

describe("shouldHideComposeTabBar", () => {
  it("hides the tab bar on compact phones only when a base detail route is pushed", () => {
    expect(
      shouldHideComposeTabBar({
        platform: "ios",
        splitLayout: { isCollapsed: true, displayMode: "sidebarBesideDetail" },
        visibleBaseRouteCount: 1,
      }),
    ).toBe(false);
    expect(
      shouldHideComposeTabBar({
        platform: "ios",
        splitLayout: { isCollapsed: true, displayMode: "sidebarBesideDetail" },
        visibleBaseRouteCount: 2,
      }),
    ).toBe(true);
    expect(
      shouldHideComposeTabBar({
        platform: "android",
        splitLayout: null,
        visibleBaseRouteCount: 2,
      }),
    ).toBe(true);
  });

  it("keeps the tab bar visible in expanded split view except when iOS hides the sidebar", () => {
    expect(
      shouldHideComposeTabBar({
        platform: "ios",
        splitLayout: { isCollapsed: false, displayMode: "sidebarBesideDetail" },
        visibleBaseRouteCount: 2,
      }),
    ).toBe(false);
    expect(
      shouldHideComposeTabBar({
        platform: "ios",
        splitLayout: { isCollapsed: false, displayMode: "sidebarOverDetail" },
        visibleBaseRouteCount: 3,
      }),
    ).toBe(false);
    expect(
      shouldHideComposeTabBar({
        platform: "ios",
        splitLayout: { isCollapsed: false, displayMode: "detailOnly" },
        visibleBaseRouteCount: 2,
      }),
    ).toBe(true);
    expect(
      shouldHideComposeTabBar({
        platform: "android",
        splitLayout: { isCollapsed: false, displayMode: "detailOnly" },
        visibleBaseRouteCount: 2,
      }),
    ).toBe(false);
  });
});

describe("tab split layout registry", () => {
  it("deduplicates identical updates and notifies subscribers on layout changes", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeTabSplitLayout(listener);
    try {
      clearTabSplitLayout("Chats");
      listener.mockClear();

      reportTabSplitLayout("Chats", { isCollapsed: false, displayMode: "sidebarBesideDetail" });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(getTabSplitLayout("Chats")).toEqual({
        isCollapsed: false,
        displayMode: "sidebarBesideDetail",
      });

      reportTabSplitLayout("Chats", { isCollapsed: false, displayMode: "sidebarBesideDetail" });
      expect(listener).toHaveBeenCalledTimes(1);

      reportTabSplitLayout("Chats", { isCollapsed: true, displayMode: "sidebarBesideDetail" });
      expect(listener).toHaveBeenCalledTimes(2);

      clearTabSplitLayout("Chats");
      expect(listener).toHaveBeenCalledTimes(3);
      expect(getTabSplitLayout("Chats")).toBeNull();
    } finally {
      unsubscribe();
      clearTabSplitLayout("Chats");
    }
  });
});

describe("selectSplitDetail", () => {
  it("dispatches SHOW_DETAIL from sidebar and pushes from detail or non-split contexts", () => {
    const dispatch = vi.fn();
    const push = vi.fn();
    type Routes = { Thread: { readonly id: string }; Settings: undefined };
    const nav = { dispatch, push } as unknown as Parameters<
      typeof selectSplitDetail<Routes, "Thread">
    >[0];

    selectSplitDetail<Routes, "Thread">(nav, "sidebar", "Thread", { id: "t1" });
    expect(dispatch).toHaveBeenCalledWith({
      type: "SHOW_DETAIL",
      payload: { name: "Thread", params: { id: "t1" } },
    });
    expect(push).not.toHaveBeenCalled();

    dispatch.mockClear();
    selectSplitDetail<Routes, "Thread">(nav, "detail", "Thread", { id: "t2" });
    expect(dispatch).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith("Thread", { id: "t2" });

    push.mockClear();
    selectSplitDetail<Routes, "Settings">(nav, null, "Settings", undefined);
    expect(push).toHaveBeenCalledWith("Settings", undefined);
  });
});

describe("reconcileMountedInspectorPanes", () => {
  it("mounts zero panes and preserves state identity while never opened (compact phone / initial mount)", () => {
    const state = reconcileMountedInspectorPanes(EMPTY_MOUNTED_INSPECTOR_STATE, {
      routeKey: "Thread-1",
      activeKey: "files",
      visible: false,
      availableKeys: ["files", "git", "review"],
    });
    expect(state).toBe(EMPTY_MOUNTED_INSPECTOR_STATE);

    const noInspectorRoute = reconcileMountedInspectorPanes(EMPTY_MOUNTED_INSPECTOR_STATE, {
      routeKey: "Settings-1",
      activeKey: null,
      visible: false,
      availableKeys: [],
    });
    expect(noInspectorRoute).toBe(EMPTY_MOUNTED_INSPECTOR_STATE);
  });

  it("retains mounted panes across pane switches and close/reopen toggles for state & scroll preservation", () => {
    const openedFiles = reconcileMountedInspectorPanes(EMPTY_MOUNTED_INSPECTOR_STATE, {
      routeKey: "Thread-1",
      activeKey: "files",
      visible: true,
      availableKeys: ["files", "git", "review"],
    });
    expect(openedFiles).toEqual({ routeKey: "Thread-1", mountedKeys: ["files"] });

    const switchedToGit = reconcileMountedInspectorPanes(openedFiles, {
      routeKey: "Thread-1",
      activeKey: "git",
      visible: true,
      availableKeys: ["files", "git", "review"],
    });
    expect(switchedToGit).toEqual({ routeKey: "Thread-1", mountedKeys: ["files", "git"] });

    // Closing the inspector preserves mounted panes on the same route so reopening keeps scroll state.
    const closed = reconcileMountedInspectorPanes(switchedToGit, {
      routeKey: "Thread-1",
      activeKey: "git",
      visible: false,
      availableKeys: ["files", "git", "review"],
    });
    expect(closed).toBe(switchedToGit);

    // Pruning a pane that is no longer available removes only that pane.
    const pruned = reconcileMountedInspectorPanes(closed, {
      routeKey: "Thread-1",
      activeKey: "files",
      visible: true,
      availableKeys: ["files", "review"],
    });
    expect(pruned).toEqual({ routeKey: "Thread-1", mountedKeys: ["files"] });

    // Switching to another detail route resets mounted panes cleanly.
    const switchedRoute = reconcileMountedInspectorPanes(pruned, {
      routeKey: "Thread-2",
      activeKey: "files",
      visible: false,
      availableKeys: ["files", "git"],
    });
    expect(switchedRoute).toEqual({ routeKey: "Thread-2", mountedKeys: [] });
  });
});

describe("shouldAutoRevealInspector", () => {
  it("auto-reveals once per (routeKey, revealKey) only when expanded", () => {
    const revealed = new Map<string, string>();
    expect(
      shouldAutoRevealInspector({
        isCollapsed: true,
        routeKey: "Review-1",
        revealKey: "env:thread-1",
        revealedByRoute: revealed,
      }),
    ).toBe(false);

    expect(
      shouldAutoRevealInspector({
        isCollapsed: false,
        routeKey: "Review-1",
        revealKey: "env:thread-1",
        revealedByRoute: revealed,
      }),
    ).toBe(true);

    revealed.set("Review-1", "env:thread-1");
    expect(
      shouldAutoRevealInspector({
        isCollapsed: false,
        routeKey: "Review-1",
        revealKey: "env:thread-1",
        revealedByRoute: revealed,
      }),
    ).toBe(false);

    expect(
      shouldAutoRevealInspector({
        isCollapsed: false,
        routeKey: "Review-1",
        revealKey: "env:thread-2",
        revealedByRoute: revealed,
      }),
    ).toBe(true);
  });
});

describe("tab split controller registry", () => {
  it("registers, looks up, and unregisters controllers safely", () => {
    const controller: TabSplitController = {
      isCollapsed: () => false,
      displayMode: () => "sidebarBesideDetail",
      showSidebar: vi.fn(),
      hideSidebar: vi.fn(),
      hasInspector: () => true,
      isInspectorVisible: () => false,
      showInspector: vi.fn(),
      hideInspector: vi.fn(),
      toggleInspector: vi.fn(),
    };
    const other: TabSplitController = { ...controller, toggleInspector: vi.fn() };
    try {
      registerTabSplitController("Chats", controller);
      expect(getTabSplitController("Chats")).toBe(controller);

      // Unregistering a non-matching controller does not clobber the active one.
      unregisterTabSplitController("Chats", other);
      expect(getTabSplitController("Chats")).toBe(controller);

      unregisterTabSplitController("Chats", controller);
      expect(getTabSplitController("Chats")).toBeNull();
    } finally {
      clearTabSplitLayout("Chats");
    }
  });
});

describe("supportsInspectorColumn", () => {
  it("docks inspector column only when expanded and at least 820pt wide", () => {
    // Collapsed (iPhone, Duo folded) always uses sheet presentation.
    expect(
      supportsInspectorColumn({ isCollapsed: true, containerWidth: 900, fallback: true }),
    ).toBe(false);
    // Duo unfolded portrait (~725pt) is expanded but below 820pt -> bottom sheet.
    expect(
      supportsInspectorColumn({ isCollapsed: false, containerWidth: 725, fallback: false }),
    ).toBe(false);
    // Duo unfolded landscape (~960pt) and iPad Pro portrait (834pt) -> 3rd split column.
    expect(
      supportsInspectorColumn({
        isCollapsed: false,
        containerWidth: FILE_INSPECTOR_MIN_VIEWPORT_WIDTH,
        fallback: false,
      }),
    ).toBe(true);
    expect(
      supportsInspectorColumn({ isCollapsed: false, containerWidth: 960, fallback: false }),
    ).toBe(true);
    // Before first layout frame (width 0), uses posture fallback.
    expect(
      supportsInspectorColumn({ isCollapsed: false, containerWidth: 0, fallback: false }),
    ).toBe(false);
    expect(supportsInspectorColumn({ isCollapsed: false, containerWidth: 0, fallback: true })).toBe(
      true,
    );
  });
});

describe("inspector visibility state machine", () => {
  it("preserves inspector column across detail pushes and pops within the same root detail", () => {
    const opened = openInspectorVisibility(EMPTY_INSPECTOR_VISIBILITY_STATE, {
      rootDetailKey: "Thread-1",
      focusedKey: "Thread-1",
      inspectorColumnSupported: true,
    });
    expect(opened).toEqual({
      rootDetailKey: "Thread-1",
      showsColumn: true,
      sheetRouteKey: null,
      autoRevealedRouteKey: null,
    });

    // Push ThreadFile from Thread: root detail stays Thread-1 -> inspector column stays open.
    const pushedFile = reconcileInspectorVisibility(opened, {
      rootDetailKey: "Thread-1",
      baseRouteKeys: new Set(["Chats", "Thread-1", "ThreadFile-1"]),
      inspectorColumnSupported: true,
    });
    expect(pushedFile).toBe(opened);

    // Push full-screen ThreadTerminal (no inspector) then pop back to Thread: still preserved.
    const pushedTerminal = reconcileInspectorVisibility(opened, {
      rootDetailKey: "Thread-1",
      baseRouteKeys: new Set(["Chats", "Thread-1", "ThreadTerminal-1"]),
      inspectorColumnSupported: true,
    });
    expect(pushedTerminal.showsColumn).toBe(true);

    const poppedBack = reconcileInspectorVisibility(pushedTerminal, {
      rootDetailKey: "Thread-1",
      baseRouteKeys: new Set(["Chats", "Thread-1"]),
      inspectorColumnSupported: true,
    });
    expect(poppedBack.showsColumn).toBe(true);
  });

  it("keeps a closed inspector's state while the root detail key changes on every render", () => {
    // A split opened on a nested screen (Home's Add environment, a pairing link) re-keys that
    // route each render until it commits; a new state object per key never let the render settle.
    let visibility = EMPTY_INSPECTOR_VISIBILITY_STATE;
    for (const rootDetailKey of ["Environments-1", "Environments-2", null, "Environments-3"]) {
      const next = reconcileInspectorVisibility(visibility, {
        rootDetailKey,
        baseRouteKeys: new Set(["Settings", ...(rootDetailKey === null ? [] : [rootDetailKey])]),
        inspectorColumnSupported: false,
      });
      expect(next).toBe(visibility);
      visibility = next;
    }
  });

  it("resets inspector visibility when switching root detail from the sidebar", () => {
    const opened = openInspectorVisibility(EMPTY_INSPECTOR_VISIBILITY_STATE, {
      rootDetailKey: "Thread-1",
      focusedKey: "Thread-1",
      inspectorColumnSupported: true,
    });

    const switchedThread = reconcileInspectorVisibility(opened, {
      rootDetailKey: "Thread-2",
      baseRouteKeys: new Set(["Chats", "Thread-2"]),
      inspectorColumnSupported: true,
    });
    expect(switchedThread).toEqual({
      rootDetailKey: "Thread-2",
      showsColumn: false,
      sheetRouteKey: null,
      autoRevealedRouteKey: null,
    });

    // Returning to empty detail placeholder (rootDetailKey = null) also resets cleanly.
    const openedAgain = openInspectorVisibility(switchedThread, {
      rootDetailKey: "Thread-2",
      focusedKey: "Thread-2",
      inspectorColumnSupported: true,
    });
    const emptyDetail = reconcileInspectorVisibility(openedAgain, {
      rootDetailKey: null,
      baseRouteKeys: new Set(["Chats"]),
      inspectorColumnSupported: true,
    });
    expect(emptyDetail).toEqual(EMPTY_INSPECTOR_VISIBILITY_STATE);
  });

  it("clears auto-revealed inspector on pop without clobbering user-opened parent inspectors", () => {
    // Case A: Thread had NO inspector open -> push ThreadReview (auto-reveals) -> pop back closes.
    const initial = reconcileInspectorVisibility(EMPTY_INSPECTOR_VISIBILITY_STATE, {
      rootDetailKey: "Thread-1",
      baseRouteKeys: new Set(["Chats", "Thread-1"]),
      inspectorColumnSupported: true,
    });
    const autoOpened = autoRevealInspectorVisibility(initial, {
      rootDetailKey: "Thread-1",
      routeKey: "ThreadReview-1",
    });
    expect(autoOpened).toEqual({
      rootDetailKey: "Thread-1",
      showsColumn: true,
      sheetRouteKey: null,
      autoRevealedRouteKey: "ThreadReview-1",
    });

    const whileOnReview = reconcileInspectorVisibility(autoOpened, {
      rootDetailKey: "Thread-1",
      baseRouteKeys: new Set(["Chats", "Thread-1", "ThreadReview-1"]),
      inspectorColumnSupported: true,
    });
    expect(whileOnReview.showsColumn).toBe(true);

    const afterPopReview = reconcileInspectorVisibility(whileOnReview, {
      rootDetailKey: "Thread-1",
      baseRouteKeys: new Set(["Chats", "Thread-1"]),
      inspectorColumnSupported: true,
    });
    expect(afterPopReview.showsColumn).toBe(false);
    expect(afterPopReview.autoRevealedRouteKey).toBeNull();

    // Case B: Thread ALREADY had inspector open -> maximize ThreadReview -> pop back restores it.
    const userOpened = openInspectorVisibility(initial, {
      rootDetailKey: "Thread-1",
      focusedKey: "Thread-1",
      inspectorColumnSupported: true,
    });
    const reviewAutoNoop = autoRevealInspectorVisibility(userOpened, {
      rootDetailKey: "Thread-1",
      routeKey: "ThreadReview-2",
    });
    expect(reviewAutoNoop).toBe(userOpened);
    expect(reviewAutoNoop.autoRevealedRouteKey).toBeNull();

    const afterPopMaximized = reconcileInspectorVisibility(reviewAutoNoop, {
      rootDetailKey: "Thread-1",
      baseRouteKeys: new Set(["Chats", "Thread-1"]),
      inspectorColumnSupported: true,
    });
    expect(afterPopMaximized.showsColumn).toBe(true);
  });

  it("handles Duo Landscape <-> Portrait rotation and sheet -> column promotion cleanly", () => {
    // 1. Open in Landscape column -> rotate to Portrait: no sheet opens, column preference stays true.
    const landscapeOpen = openInspectorVisibility(EMPTY_INSPECTOR_VISIBILITY_STATE, {
      rootDetailKey: "Thread-1",
      focusedKey: "Thread-1",
      inspectorColumnSupported: true,
    });
    const rotatedToPortrait = reconcileInspectorVisibility(landscapeOpen, {
      rootDetailKey: "Thread-1",
      baseRouteKeys: new Set(["Chats", "Thread-1"]),
      inspectorColumnSupported: false,
    });
    expect(rotatedToPortrait.showsColumn).toBe(true);
    expect(rotatedToPortrait.sheetRouteKey).toBeNull();

    // Rotate back to Landscape -> column automatically returns.
    const rotatedBackToLandscape = reconcileInspectorVisibility(rotatedToPortrait, {
      rootDetailKey: "Thread-1",
      baseRouteKeys: new Set(["Chats", "Thread-1"]),
      inspectorColumnSupported: true,
    });
    expect(rotatedBackToLandscape.showsColumn).toBe(true);
    expect(rotatedBackToLandscape.sheetRouteKey).toBeNull();

    // 2. Open explicitly as a bottom sheet in Portrait -> rotate to Landscape: promotes into column.
    const portraitSheet = openInspectorVisibility(EMPTY_INSPECTOR_VISIBILITY_STATE, {
      rootDetailKey: "Thread-1",
      focusedKey: "Thread-1",
      inspectorColumnSupported: false,
    });
    expect(portraitSheet.showsColumn).toBe(true);
    expect(portraitSheet.sheetRouteKey).toBe("Thread-1");

    const promotedToColumn = reconcileInspectorVisibility(portraitSheet, {
      rootDetailKey: "Thread-1",
      baseRouteKeys: new Set(["Chats", "Thread-1"]),
      inspectorColumnSupported: true,
    });
    expect(promotedToColumn.showsColumn).toBe(true);
    expect(promotedToColumn.sheetRouteKey).toBeNull();

    // Explicit close clears both column preference and sheet route.
    const closed = closeInspectorVisibility(portraitSheet);
    expect(closed.showsColumn).toBe(false);
    expect(closed.sheetRouteKey).toBeNull();
  });
});

describe("delegated thread sidebar parity helpers", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const parentId = ThreadId.make("thread-parent");
  const subagentId = ThreadId.make("thread-subagent");
  const remoteChildId = ThreadId.make("thread-remote-child");
  const orphanRemoteChildId = ThreadId.make("thread-orphan-remote");
  const archivedParentId = ThreadId.make("thread-archived-parent");

  const threads = [
    {
      environmentId: envA,
      id: parentId,
      archivedAt: null,
      delegatedFrom: undefined,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: parentId },
    },
    {
      environmentId: envA,
      id: subagentId,
      archivedAt: null,
      delegatedFrom: undefined,
      lineage: {
        parentThreadId: parentId,
        relationshipToParent: "subagent" as const,
        rootThreadId: parentId,
      },
    },
    {
      environmentId: envB,
      id: remoteChildId,
      archivedAt: null,
      delegatedFrom: { environmentId: envA, threadId: parentId, title: "Parent" },
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: remoteChildId },
    },
    {
      environmentId: envA,
      id: archivedParentId,
      archivedAt: "2026-06-01T00:00:00.000Z",
      delegatedFrom: undefined,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: archivedParentId,
      },
    },
    {
      environmentId: envB,
      id: orphanRemoteChildId,
      archivedAt: null,
      delegatedFrom: { environmentId: envA, threadId: archivedParentId, title: "Archived parent" },
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: orphanRemoteChildId,
      },
    },
  ];

  it("resolves open subagent and remote delegated threads to their listed ancestor sidebar row", () => {
    expect(resolveSidebarRowThreadKey(null, threads)).toBeNull();
    expect(resolveSidebarRowThreadKey(`${envA}:${parentId}`, threads)).toBe(`${envA}:${parentId}`);
    expect(resolveSidebarRowThreadKey(`${envA}:${subagentId}`, threads)).toBe(
      `${envA}:${parentId}`,
    );
    expect(resolveSidebarRowThreadKey(`${envB}:${remoteChildId}`, threads)).toBe(
      `${envA}:${parentId}`,
    );
    expect(resolveSidebarRowThreadKey(`${envB}:${orphanRemoteChildId}`, threads)).toBe(
      `${envB}:${orphanRemoteChildId}`,
    );
  });

  it("filters remote delegated threads out of steady navigation shells without reallocating when unchanged", () => {
    const steady = [threads[0]!, threads[2]!, threads[4]!];
    const empty = new Set<string>();
    expect(filterDelegatedNavigationShells(steady, empty)).toBe(steady);

    const delegatedUnderParent = new Set([
      threadKey({ environmentId: envB, threadId: remoteChildId }),
    ]);
    expect(filterDelegatedNavigationShells(steady, delegatedUnderParent).map((t) => t.id)).toEqual([
      parentId,
      orphanRemoteChildId,
    ]);

    const alreadyListed = [threads[0]!, threads[4]!];
    expect(filterDelegatedNavigationShells(alreadyListed, delegatedUnderParent)).toBe(
      alreadyListed,
    );
  });
});
