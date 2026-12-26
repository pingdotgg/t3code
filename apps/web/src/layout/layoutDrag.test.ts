import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { useDiffPanelStore } from "../diffPanelStore";
import {
  fileSurface,
  isPreviewFileSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { createLayoutNewTabContent } from "./layoutActions";
import { useLayoutBehaviorStore } from "./layoutBehavior";
import {
  commitLayoutDrop,
  commitLayoutSnap,
  isLayoutDropUseful,
  type LayoutDragSource,
  type LayoutDragSurface,
} from "./layoutDrag";
import { SNAP_PRESETS, snapPicker } from "./layoutSnap";
import {
  createLayoutState,
  createLayoutTab,
  findLayoutChatForThread,
  findLayoutTab,
  findLayoutTabByContent,
  selectFocusedTab,
  selectFocusedWorkspace,
  type LayoutColumn,
  type LayoutState,
  type LayoutTab,
} from "./layoutModel";
import { useLayoutStore } from "./layoutStore";

const threadRef = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("chat"));

function setup() {
  const layout = useLayoutStore.getState().layout;
  useLayoutStore.setState({ layout: createLayoutState() });
  useLayoutStore.getState().openTab({ kind: "chat", target: { kind: "server", threadRef } });
  const chatPaneId = findLayoutChatForThread(useLayoutStore.getState().layout, threadRef)!.pane.id;
  return { chatPaneId, [Symbol.dispose]: () => useLayoutStore.setState({ layout }) };
}

describe("layout drops from sidebar buttons", () => {
  it("places the pull requests page, then moves its one tab instead of opening another", () => {
    using fixture = setup();
    const { chatPaneId } = fixture;
    const source: LayoutDragSource = { kind: "pull-requests" };
    const page = () =>
      findLayoutTab(
        useLayoutStore.getState().layout,
        (tab) => tab.content.kind === "pull-requests",
      );
    const pageTabCount = () =>
      useLayoutStore
        .getState()
        .layout.workspaces.flatMap((workspace) => workspace.columns)
        .flatMap((column) => column.panes)
        .flatMap((pane) => pane.tabs)
        .filter((tab) => tab.content.kind === "pull-requests").length;

    expect(commitLayoutDrop(source, { kind: "side", paneId: chatPaneId, side: "right" })).toBe(
      true,
    );
    expect(page()!.pane.id).not.toBe(chatPaneId);
    expect(page()!.workspace.columns).toHaveLength(2);
    expect(selectFocusedTab(useLayoutStore.getState().layout)?.content.kind).toBe("pull-requests");

    const layout = useLayoutStore.getState().layout;
    const pagePaneId = page()!.pane.id;
    expect(isLayoutDropUseful(layout, source, { kind: "into", paneId: pagePaneId })).toBe(false);
    expect(
      isLayoutDropUseful(layout, source, { kind: "side", paneId: pagePaneId, side: "down" }),
    ).toBe(false);
    expect(commitLayoutDrop(source, { kind: "into", paneId: pagePaneId })).toBe(false);
    expect(useLayoutStore.getState().layout).toBe(layout);

    expect(commitLayoutDrop(source, { kind: "into", paneId: chatPaneId })).toBe(true);
    expect(page()!.pane.id).toBe(chatPaneId);
    expect(page()!.workspace.columns).toHaveLength(1);
    expect(pageTabCount()).toBe(1);
  });

  it("moves the pull requests page out of another workspace to the focused workspace's edges", () => {
    const behavior = useLayoutBehaviorStore.getState().behavior;
    using _fixture = setup();
    using _restore = { [Symbol.dispose]: () => useLayoutBehaviorStore.setState({ behavior }) };
    useLayoutBehaviorStore.setState({ behavior: { ...behavior, scrollingWorkspaces: true } });
    const column = (id: string, tabs: LayoutTab[]): LayoutColumn => ({
      id,
      width: 1,
      panes: [{ id: `${id}-pane`, tabs, activeTabId: tabs[0]!.id, size: 1 }],
    });
    const workspace = (id: string, columns: LayoutColumn[]) => ({
      id,
      name: null,
      focusedPaneId: columns[0]?.panes[0]!.id ?? null,
      cameraWidth: null,
      columns,
    });
    const page = createLayoutTab({ kind: "pull-requests" });
    const layout: LayoutState = {
      focusedWorkspaceId: "focused",
      workspaces: [
        workspace("focused", [
          column("chat", [
            createLayoutTab({ kind: "chat", target: { kind: "server", threadRef } }),
          ]),
        ]),
        workspace("other", [
          column("page", [page]),
          column("other-chat", [
            createLayoutTab({
              kind: "chat",
              target: {
                kind: "server",
                threadRef: scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("other")),
              },
            }),
          ]),
        ]),
        workspace("trailing", []),
      ],
    };
    const source: LayoutDragSource = { kind: "pull-requests" };

    expect(isLayoutDropUseful(layout, source, { kind: "extend", edge: "left" })).toBe(true);
    expect(isLayoutDropUseful(layout, source, { kind: "extend", edge: "right" })).toBe(true);
    expect(isLayoutDropUseful(layout, source, { kind: "extend", edge: "bottom" })).toBe(true);

    useLayoutStore.setState({ layout });
    expect(commitLayoutDrop(source, { kind: "extend", edge: "right" })).toBe(true);
    const moved = findLayoutTab(useLayoutStore.getState().layout, (tab) => tab.id === page.id)!;
    expect(moved.workspace.id).toBe("focused");
    expect(moved.workspace.columns.at(-1)!.panes[0]!.tabs.map((tab) => tab.id)).toEqual([page.id]);
  });
});

describe("layout drops of a new tab from the + button", () => {
  const newTab = () => ({ kind: "new-tab", content: createLayoutNewTabContent() }) as const;
  const placed = (source: ReturnType<typeof newTab>) =>
    findLayoutTabByContent(useLayoutStore.getState().layout, source.content);
  const blankTabCount = () =>
    useLayoutStore
      .getState()
      .layout.workspaces.flatMap((workspace) => workspace.columns)
      .flatMap((column) => column.panes)
      .flatMap((pane) => pane.tabs)
      .filter((tab) => tab.content.kind === "launcher").length;

  it("opens a blank tab for the chat at the tab row's insertion index and focuses it", () => {
    using fixture = setup();
    const source = newTab();
    expect(source.content.context).toEqual({ kind: "server", threadRef });

    expect(commitLayoutDrop(source, { kind: "into", paneId: fixture.chatPaneId, index: 0 })).toBe(
      true,
    );
    const tab = placed(source)!;
    expect(tab.pane.id).toBe(fixture.chatPaneId);
    expect(tab.tabIndex).toBe(0);
    expect(tab.pane.tabs).toHaveLength(2);
    expect(selectFocusedTab(useLayoutStore.getState().layout)?.id).toBe(tab.tab.id);
  });

  it("opens a blank tab in a new pane beside a pane, or a new column at an edge", () => {
    using fixture = setup();
    const beside = newTab();
    expect(
      commitLayoutDrop(beside, { kind: "side", paneId: fixture.chatPaneId, side: "down" }),
    ).toBe(true);
    const below = placed(beside)!;
    expect(below.column.panes.map((pane) => pane.tabs.length)).toEqual([1, 1]);
    expect(below.column.panes[1]!.id).toBe(below.pane.id);
    expect(selectFocusedTab(useLayoutStore.getState().layout)?.id).toBe(below.tab.id);

    const edge = newTab();
    expect(commitLayoutDrop(edge, { kind: "extend", edge: "left" })).toBe(true);
    const left = placed(edge)!;
    expect(left.workspace.columns).toHaveLength(2);
    expect(left.workspace.columns[0]!.panes[0]!.tabs.map((tab) => tab.id)).toEqual([left.tab.id]);
    expect(selectFocusedTab(useLayoutStore.getState().layout)?.id).toBe(left.tab.id);
    expect(placed(beside)).not.toBeNull();
  });

  it("adds another blank tab beside a pane's blank tab, as clicking + does", () => {
    using fixture = setup();
    const first = newTab();
    commitLayoutDrop(first, { kind: "into", paneId: fixture.chatPaneId });
    const layout = useLayoutStore.getState().layout;
    const second = newTab();
    expect(isLayoutDropUseful(layout, second, { kind: "into", paneId: fixture.chatPaneId })).toBe(
      true,
    );
    expect(commitLayoutDrop(second, { kind: "into", paneId: fixture.chatPaneId, index: 1 })).toBe(
      true,
    );
    expect(placed(first)!.pane.tabs.map((tab) => tab.content.kind)).toEqual([
      "chat",
      "launcher",
      "launcher",
    ]);
    expect(placed(second)!.tabIndex).toBe(1);
    expect(blankTabCount()).toBe(3);
  });

  it("goes to the blank workspace below at the bottom edge instead of doubling it", () => {
    const behavior = useLayoutBehaviorStore.getState().behavior;
    using _restore = { [Symbol.dispose]: () => useLayoutBehaviorStore.setState({ behavior }) };
    useLayoutBehaviorStore.setState({ behavior: { ...behavior, scrollingWorkspaces: true } });
    using _fixture = setup();
    const spare = createLayoutState().workspaces[0]!;
    const filled = useLayoutStore.getState().layout;
    useLayoutStore.setState({ layout: { ...filled, workspaces: [...filled.workspaces, spare] } });
    const before = useLayoutStore.getState().layout;

    expect(commitLayoutDrop(newTab(), { kind: "extend", edge: "bottom" })).toBe(true);
    const after = useLayoutStore.getState().layout;
    expect(after.workspaces.map((workspace) => workspace.id)).toEqual(
      before.workspaces.map((workspace) => workspace.id),
    );
    expect(selectFocusedWorkspace(after).id).toBe(spare.id);
    expect(selectFocusedWorkspace(after).columns).toEqual(spare.columns);
  });
});

describe("layout drops of a thread's surfaces", () => {
  const surfaceThreadRef = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("surfaces"));
  const runId = RunId.make("run-1");

  function setupSurfaceDrop() {
    const stack = new DisposableStack();
    const { chatPaneId } = stack.use(setup());
    const panels = useRightPanelStore.getState();
    const diffs = useDiffPanelStore.getState();
    const terminals = useTerminalUiStateStore.getState();
    stack.defer(() => useRightPanelStore.setState(panels));
    stack.defer(() => useDiffPanelStore.setState(diffs));
    stack.defer(() => useTerminalUiStateStore.setState(terminals));
    useRightPanelStore.setState({ byThreadKey: {} });
    useDiffPanelStore.setState({ byThreadKey: {} });
    useTerminalUiStateStore.setState({ terminalUiStateByThreadKey: {} });
    useTerminalUiStateStore.getState().ensureTerminal(surfaceThreadRef, "default");
    useTerminalUiStateStore.getState().setTerminalOpen(surfaceThreadRef, false);
    return { chatPaneId, [Symbol.dispose]: () => stack.dispose() };
  }

  const panel = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, surfaceThreadRef);
  const terminalOpen = () =>
    selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      surfaceThreadRef,
    ).terminalOpen;

  it.each<{
    name: string;
    surface: LayoutDragSurface;
    resolvesTo?: LayoutDragSurface;
    opened: () => void;
  }>([
    {
      name: "a file link at the path its click resolves, at its line",
      surface: fileSurface("cloud/http.ts", 42, 0),
      resolvesTo: fileSurface("packages/app/cloud/http.ts", 42, 0),
      opened: () =>
        expect(panel().surfaces).toEqual([
          expect.objectContaining({ id: "file:packages/app/cloud/http.ts", revealLine: 42 }),
        ]),
    },
    {
      name: "a turn's diff at its file",
      surface: { id: "diff", kind: "diff", runId, filePath: "src/app.ts" },
      opened: () =>
        expect(useDiffPanelStore.getState().byThreadKey).toEqual({
          "env:surfaces": expect.objectContaining({
            kind: "turn",
            turnId: runId,
            filePath: "src/app.ts",
          }),
        }),
    },
    {
      name: "the thread's hidden terminal",
      surface: { id: "thread-terminal", kind: "thread-terminal" },
      opened: () => expect(terminalOpen()).toBe(true),
    },
    {
      name: "a browser tab",
      surface: { id: "browser:tab-1", kind: "preview", resourceId: "tab-1" },
      opened: () => {},
    },
  ])("opens $name when dropped", async ({ surface, resolvesTo, opened }) => {
    using fixture = setupSurfaceDrop();
    const { chatPaneId } = fixture;
    const resolved = resolvesTo && Promise.resolve(resolvesTo);
    const source: LayoutDragSource = {
      kind: "surface",
      threadRef: surfaceThreadRef,
      surface,
      ...(resolved ? { resolve: () => resolved } : {}),
    };
    expect(terminalOpen()).toBe(false);

    expect(commitLayoutDrop(source, { kind: "side", paneId: chatPaneId, side: "right" })).toBe(
      true,
    );
    await resolved;
    const opens = resolvesTo ?? surface;
    if (opens.kind !== "thread-terminal") {
      expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: opens.id });
    }
    opened();
  });

  function resolvingFileDrop(path: string) {
    let settle!: (surface: LayoutDragSurface) => void;
    const resolved = new Promise<LayoutDragSurface>((resolve) => {
      settle = resolve;
    });
    const source: LayoutDragSource = {
      kind: "surface",
      threadRef: surfaceThreadRef,
      surface: fileSurface("cloud/http.ts", 3, 0),
      resolve: () => resolved,
    };
    return { source, settle: () => settle(fileSurface(path, 3, 0)), resolved };
  }

  it("lands a resolving drop in the workspace focused at the drop after focus moves", async () => {
    using _fixture = setupSurfaceDrop();
    const column = (id: string, tabs: LayoutTab[]): LayoutColumn => ({
      id,
      width: 1,
      panes: [{ id: `${id}-pane`, tabs, activeTabId: tabs[0]!.id, size: 1 }],
    });
    const workspace = (id: string, columns: LayoutColumn[]) => ({
      id,
      name: null,
      focusedPaneId: columns[0]!.panes[0]!.id,
      cameraWidth: null,
      columns,
    });
    const fileTab = createLayoutTab({
      kind: "surface",
      threadRef: surfaceThreadRef,
      surfaceId: "file:packages/app/cloud/http.ts",
    });
    useLayoutStore.setState({
      layout: {
        focusedWorkspaceId: "dropped",
        workspaces: [
          workspace("dropped", [
            column("chat", [
              createLayoutTab({ kind: "chat", target: { kind: "server", threadRef } }),
            ]),
          ]),
          workspace("other", [
            column("file", [fileTab]),
            column("other-chat", [
              createLayoutTab({
                kind: "chat",
                target: { kind: "server", threadRef: surfaceThreadRef },
              }),
            ]),
          ]),
        ],
      },
    });
    useRightPanelStore.getState().openFile(surfaceThreadRef, "packages/app/cloud/http.ts", 1);
    const drop = resolvingFileDrop("packages/app/cloud/http.ts");

    expect(commitLayoutDrop(drop.source, { kind: "extend", edge: "right" })).toBe(true);
    useLayoutStore.setState({
      layout: { ...useLayoutStore.getState().layout, focusedWorkspaceId: "other" },
    });
    drop.settle();
    await drop.resolved;

    const moved = findLayoutTab(useLayoutStore.getState().layout, (tab) => tab.id === fileTab.id)!;
    expect(moved.workspace.id).toBe("dropped");
    expect(moved.workspace.columns.at(-1)!.panes[0]!.tabs.map((tab) => tab.id)).toEqual([
      fileTab.id,
    ]);
  });

  it("drops nothing when the pane a resolving drop targets closes before it resolves", async () => {
    using fixture = setupSurfaceDrop();
    const drop = resolvingFileDrop("packages/app/cloud/http.ts");

    expect(
      commitLayoutDrop(drop.source, { kind: "side", paneId: fixture.chatPaneId, side: "right" }),
    ).toBe(true);
    const closed = createLayoutState();
    useLayoutStore.setState({ layout: closed });
    drop.settle();
    await drop.resolved;

    expect(useLayoutStore.getState().layout).toBe(closed);
    expect(panel().surfaces).toEqual([]);
  });
});

describe("layout drops of multi-selected tabs", () => {
  it("reorders, moves and splits selected tabs together in pane order", () => {
    using fixture = setup();
    const { chatPaneId } = fixture;
    const store = useLayoutStore.getState();
    store.openTab({ kind: "issues" }, { placement: "active-pane", position: "end" });
    store.openTab({ kind: "pull-requests" }, { placement: "active-pane", position: "end" });
    store.openTab({ kind: "workflows" }, { placement: "active-pane", position: "end" });
    const paneTabs = () =>
      useLayoutStore.getState().layout.workspaces[0]!.columns[0]!.panes[0]!.tabs;
    const [chatTab, issuesTab, prsTab, workflowsTab] = paneTabs();
    store.focusTab(chatTab!.id);

    const reorderSource: LayoutDragSource = {
      kind: "tab",
      tabId: issuesTab!.id,
      tabIds: [chatTab!.id, issuesTab!.id],
    };
    expect(
      isLayoutDropUseful(useLayoutStore.getState().layout, reorderSource, {
        kind: "into",
        paneId: chatPaneId,
        index: 0,
      }),
    ).toBe(false);
    expect(
      isLayoutDropUseful(useLayoutStore.getState().layout, reorderSource, {
        kind: "into",
        paneId: chatPaneId,
        index: 2,
      }),
    ).toBe(true);
    expect(commitLayoutDrop(reorderSource, { kind: "into", paneId: chatPaneId, index: 2 })).toBe(
      true,
    );
    expect(paneTabs().map((tab) => tab.id)).toEqual([
      prsTab!.id,
      workflowsTab!.id,
      chatTab!.id,
      issuesTab!.id,
    ]);
    // Same-pane reorder keeps the active tab unchanged.
    expect(selectFocusedTab(useLayoutStore.getState().layout)?.id).toBe(chatTab!.id);

    // Splitting with the selected pair puts both in the new column together.
    expect(
      commitLayoutDrop(reorderSource, { kind: "side", paneId: chatPaneId, side: "right" }),
    ).toBe(true);
    const columns = useLayoutStore.getState().layout.workspaces[0]!.columns;
    expect(columns).toHaveLength(2);
    expect(columns[0]!.panes[0]!.tabs.map((tab) => tab.id)).toEqual([prsTab!.id, workflowsTab!.id]);
    expect(columns[1]!.panes[0]!.tabs.map((tab) => tab.id)).toEqual([chatTab!.id, issuesTab!.id]);
  });

  it("promotes a preview file tab to permanent when dragged to reorder or split", () => {
    using fixture = setup();
    const { chatPaneId } = fixture;
    const panelsBefore = useRightPanelStore.getState();
    using _restore = { [Symbol.dispose]: () => useRightPanelStore.setState(panelsBefore) };
    useRightPanelStore.setState({ byThreadKey: {} });
    useRightPanelStore.getState().openFile(threadRef, "src/preview.ts", undefined, "preview");
    const store = useLayoutStore.getState();
    store.openTab(
      { kind: "surface", threadRef, surfaceId: "file:src/preview.ts" },
      { placement: "active-pane", position: "end" },
    );
    const previewTab = findLayoutTab(
      useLayoutStore.getState().layout,
      (tab) => tab.content.kind === "surface" && tab.content.surfaceId === "file:src/preview.ts",
    )!;
    const readSurface = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces[0];
    expect(isPreviewFileSurface(readSurface()!)).toBe(true);

    expect(
      commitLayoutDrop(
        { kind: "tab", tabId: previewTab.tab.id },
        { kind: "into", paneId: chatPaneId, index: 0 },
      ),
    ).toBe(true);
    expect(isPreviewFileSurface(readSurface()!)).toBe(false);
  });
});

describe("top-edge snap picker", () => {
  const wideStrip = { left: 0, top: 0, right: 1460, bottom: 820 };

  it("opens at the top edge, stays open over tiles, and closes when dragged away", () => {
    expect(snapPicker(wideStrip, { x: 730, y: 12 }, false)).toBeNull();
    const opened = snapPicker(wideStrip, { x: 730, y: 4 }, false)!;
    expect(opened).not.toBeNull();
    expect(opened.tiles).toHaveLength(7);

    const tile = opened.tiles[3]![2]!;
    const hovered = snapPicker(
      wideStrip,
      { x: opened.left + tile.rect.left + 8, y: opened.top + tile.rect.top + 8 },
      true,
    );
    expect(hovered?.slot?.preset).toBe(SNAP_PRESETS[3]);
    expect(hovered?.slot?.column).toBe(1);
    expect(hovered?.slot?.row).toBe(1);

    expect(snapPicker(wideStrip, { x: 730, y: 240 }, true)).toBeNull();
  });

  it("snaps into a preset slot, preserves extra tabs on shrink, and fills open slots", () => {
    using _fixture = setup();
    const store = useLayoutStore.getState();
    const extraA = createLayoutTab({
      kind: "chat",
      target: {
        kind: "server",
        threadRef: scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("extra-a")),
      },
    });
    const extraB = createLayoutTab({
      kind: "chat",
      target: {
        kind: "server",
        threadRef: scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("extra-b")),
      },
    });
    store.openTab(extraA.content, { placement: "new-column" });
    store.openTab(extraB.content, { placement: "new-column" });
    // Mark opened tabs as provisional ghosts to confirm folding promotes them to permanent.
    useLayoutStore.setState((state) => ({
      layout: {
        ...state.layout,
        workspaces: state.layout.workspaces.map((workspace) => ({
          ...workspace,
          columns: workspace.columns.map((column) => ({
            ...column,
            panes: column.panes.map((pane) => ({
              ...pane,
              tabs: pane.tabs.map((tab) => ({ ...tab, ghostOf: null })),
            })),
          })),
        })),
      },
    }));

    const threePanePreset = SNAP_PRESETS[3]!;
    expect(
      commitLayoutSnap(
        {
          kind: "thread",
          threadRef: scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("extra-b")),
        },
        { preset: threePanePreset, column: 1, row: 1 },
      ),
    ).toBe(true);
    let workspace = selectFocusedWorkspace(useLayoutStore.getState().layout);
    expect(workspace.columns.map((column) => column.panes.length)).toEqual([1, 2]);
    expect(workspace.columns.map((column) => column.width)).toEqual([0.5, 0.5]);
    expect(workspace.columns[1]!.panes[1]!.tabs.map((tab) => tab.content)).toEqual([
      extraB.content,
    ]);

    const twoPanePreset = SNAP_PRESETS[0]!;
    expect(
      commitLayoutSnap(
        {
          kind: "thread",
          threadRef: scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("extra-a")),
        },
        { preset: twoPanePreset, column: 0, row: 0 },
      ),
    ).toBe(true);
    workspace = selectFocusedWorkspace(useLayoutStore.getState().layout);
    expect(workspace.columns.map((column) => column.panes.length)).toEqual([1, 1]);
    const allTabs = workspace.columns.flatMap((column) =>
      column.panes.flatMap((pane) => pane.tabs),
    );
    expect(allTabs).toHaveLength(3);
    expect(workspace.columns[0]!.panes[0]!.tabs).toHaveLength(2);
    expect(workspace.columns[0]!.panes[0]!.tabs.every((tab) => tab.ghostOf === undefined)).toBe(
      true,
    );
    expect(selectFocusedTab(useLayoutStore.getState().layout)?.content).toEqual(extraA.content);
  });

  it("moves an existing tab group into a snap slot and reuses its pane when alone", () => {
    using fixture = setup();
    const firstChat = findLayoutTab(
      useLayoutStore.getState().layout,
      (tab) => tab.content.kind === "chat",
    )!;
    expect(
      commitLayoutSnap(
        { kind: "tab", tabId: firstChat.tab.id },
        { preset: SNAP_PRESETS[6]!, column: 0, row: 1 },
      ),
    ).toBe(true);
    const workspace = selectFocusedWorkspace(useLayoutStore.getState().layout);
    expect(workspace.columns).toHaveLength(1);
    expect(workspace.columns[0]!.panes).toHaveLength(2);
    expect(workspace.columns[0]!.panes[0]!.tabs[0]!.content.kind).toBe("launcher");
    expect(workspace.columns[0]!.panes[1]!.id).toBe(fixture.chatPaneId);
    expect(workspace.columns[0]!.panes[1]!.tabs[0]!.id).toBe(firstChat.tab.id);
  });
});
