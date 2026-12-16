import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { DraftId } from "./composerDraftStore";
import {
  closeSplitPane,
  emptySplitLayout,
  layoutSplitTree,
  moveSplitPane,
  navigateSplitLayout,
  openSplitPane,
  promoteSplitPane,
  restoreSplitLayout,
} from "./splitWorkspace";
import {
  placeSplitTreePane,
  presetSplitTree,
  removeSplitTreePane,
  resizeSplitTree,
  splitGeometry,
} from "./splitWorkspaceGeometry";
import type { ThreadRouteTarget } from "./threadRoutes";

const server = (id: string, environment = "local") => ({
  kind: "server" as const,
  threadRef: { environmentId: EnvironmentId.make(environment), threadId: ThreadId.make(id) },
});
const identity = (target: ThreadRouteTarget) => target;

describe("split workspace", () => {
  it("opens distinct scoped conversations, focuses duplicates, and limits the workspace to four", () => {
    const first = server("first");
    const remote = server("first", "remote");
    let layout = navigateSplitLayout(emptySplitLayout, first, identity);
    for (const target of [remote, server("third"), server("fourth")]) {
      layout = openSplitPane(layout, target, identity);
    }
    expect(layout.panes).toHaveLength(4);
    expect(openSplitPane(layout, server("fifth"), identity)).toBe(layout);
    const focused = openSplitPane(layout, remote, identity);
    expect(focused.panes).toBe(layout.panes);
    expect(focused.active).toBe(layout.panes[1]?.id);
  });

  it("preserves the focused pane when it moves and chooses an adjacent pane when it closes", () => {
    let layout = navigateSplitLayout(emptySplitLayout, server("first"), identity);
    layout = openSplitPane(layout, server("second"), identity);
    const [first, second] = layout.panes;
    const reordered = moveSplitPane(layout, second!.id, first!.id);
    expect(reordered.panes).toEqual([second, first]);
    expect(reordered.active).toBe(second!.id);
    expect(closeSplitPane(reordered, first!.id).active).toBe(second!.id);
    const closed = closeSplitPane(reordered, second!.id);
    expect(closed.active).toBe(first!.id);
    expect(closeSplitPane(closed, second!.id)).toBe(closed);
  });

  it("uses an existing pane on navigation and replaces only the active slot for a new target", () => {
    const initial = navigateSplitLayout(emptySplitLayout, server("first"), identity);
    const split = openSplitPane(initial, server("second"), identity);
    const focusFirst = navigateSplitLayout(split, server("first"), identity);
    const remote = server("new", "remote");
    const replaced = navigateSplitLayout(focusFirst, remote, identity);
    expect(replaced.panes[0]).toEqual({ id: focusFirst.active, target: remote });
    expect(replaced.panes[1]).toBe(split.panes[1]);
  });

  it("promotes a draft in place and deduplicates its server identity without moving focus", () => {
    const initial = navigateSplitLayout(emptySplitLayout, server("first"), identity);
    const draft = { kind: "draft" as const, draftId: DraftId.make("draft") };
    const draftPane = openSplitPane(initial, draft, identity);
    const id = draftPane.active!;
    const thread = server("promoted");
    const layout = navigateSplitLayout(draftPane, server("first"), identity);
    const resolved = promoteSplitPane(layout, id, thread.threadRef);
    expect(resolved.active).toBe(initial.active);
    expect(resolved.panes[1]).toEqual({ id, target: thread });
    expect(openSplitPane(resolved, thread, identity).panes).toBe(resolved.panes);
  });

  it("places an incoming thread in the previewed half and retains that layout on reload", () => {
    const initial = navigateSplitLayout(emptySplitLayout, server("first"), identity);
    const first = initial.active!;
    const second = openSplitPane(initial, server("second"), identity, {
      paneId: first,
      edge: "right",
    });
    const tree = layoutSplitTree(second)!;
    const preview = placeSplitTreePane(tree, "", second.active!, "bottom", false);
    const opened = openSplitPane(second, server("third"), identity, {
      paneId: second.active!,
      edge: "bottom",
    });
    const restored = restoreSplitLayout(opened);
    const bounds = splitGeometry(layoutSplitTree(restored)).panes;
    expect(bounds.get(opened.active!)).toEqual(splitGeometry(preview).panes.get(""));
    expect(bounds.get(first)).toEqual({ x: 0, y: 0, width: 0.5, height: 1 });

    const moved = moveSplitPane(restored, opened.active!, first, "left");
    expect(splitGeometry(layoutSplitTree(moved)).panes.get(opened.active!)?.x).toBe(0);
    const closed = closeSplitPane(moved, opened.active!);
    expect(splitGeometry(layoutSplitTree(closed)).panes.get(first)).toEqual(bounds.get(first));
  });

  it("balances only the columns adjacent to a docked or closed pane", () => {
    const outer = resizeSplitTree(presetSplitTree(["a", "b", "d"], "beside")!, "", 0.6);
    const nested = placeSplitTreePane(outer, "c", "b", "right", false);
    expect(splitGeometry(nested).panes.get("a")?.width).toBe(0.6);

    const resized = resizeSplitTree(nested, "10", 0.75);
    const closed = splitGeometry(removeSplitTreePane(resized, "d"));
    expect(closed.panes.get("a")?.width).toBe(0.6);
    expect(closed.panes.get("b")?.width).toBeCloseTo(0.3);
  });

  it("shares space across a surviving run only when it lost a pane", () => {
    const columns = resizeSplitTree(presetSplitTree(["a", "b", "c"], "columns")!, "1", 0.75);
    expect(splitGeometry(removeSplitTreePane(columns, "a")).panes.get("b")?.width).toBe(0.5);

    const stacked = placeSplitTreePane(columns, "d", "a", "bottom", false);
    expect(removeSplitTreePane(stacked, "d")).toEqual(columns);
  });

  it.each([
    ["left", 0, 0],
    ["right", 0, 1],
    ["right", 1, 2],
  ] as const)("docks on the %s of column %i as equal column %i", (edge, over, position) => {
    const tree = presetSplitTree(["a", "b"], "columns")!;
    const { panes } = splitGeometry(
      placeSplitTreePane(tree, "new", ["a", "b"][over]!, edge, false),
    );
    expect(panes.get("new")?.x).toBeCloseTo(position / 3);
    for (const bounds of panes.values()) {
      expect(bounds).toMatchObject({ y: 0, height: 1 });
      expect(bounds.width).toBeCloseTo(1 / 3);
    }
  });

  it("restores the order, mode and ratios while discarding invalid pane references", () => {
    const first = navigateSplitLayout(emptySplitLayout, server("first"), identity);
    const [pane] = first.panes;
    const restored = restoreSplitLayout({
      ...first,
      panes: [pane!, { id: "duplicate", target: pane!.target }],
      active: "duplicate",
      rows: 0.63,
      columns: 12,
      orientation: "rows",
    });
    expect(restored).toEqual({ ...first, orientation: "rows", rows: 0.63, columns: 0.75 });
  });
});
